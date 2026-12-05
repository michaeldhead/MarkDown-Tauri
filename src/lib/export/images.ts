import type { Nodes } from 'mdast'
import { parseMarkdown, walk } from './parse'
import {
  imageMimeType,
  isLocalImageSrc,
  resolveImagePath,
  type LocalImageStore,
} from '../localImages'

// Images that exports embed: those linked by a path relative to the open
// document. Files come from a `LocalImageStore`, which owns path resolution,
// folder confinement (via `read_document_image`) and the per-path cache, so
// an image already read for a preview isn't read again for the export.

/** Where an export reads the open document's relative images from. */
export type ImageSource = { docPath: string | null; store: LocalImageStore }

export type ImageFormat = 'png' | 'jpg' | 'gif' | 'bmp'

export type ExportImage = {
  data: Uint8Array
  /** The same bytes, typed with `format`'s MIME type. */
  blob: Blob
  format: ImageFormat
  /** Pixels, read from the image data. */
  width: number
  height: number
}

/** Embeddable images by path relative to the document's folder. */
export type ExportImages = Map<string, ExportImage>

/** Text that stands in for an image an export can't or doesn't embed. */
export function imagePlaceholder(alt: string): string {
  return `[image: ${alt}]`
}

const FORMAT_MIME: Record<ImageFormat, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
}

/** The store key for an image `src`, or null for remote, data, absolute or escaping paths. */
export function localImageKey(src: string): string | null {
  return isLocalImageSrc(src) ? resolveImagePath(src) : null
}

/** The `src` of an `image` or `imageReference` node, or undefined for any other node. */
export function imageNodeUrl(node: Nodes, defs: Map<string, string>): string | undefined {
  if (node.type === 'image') return node.url
  if (node.type === 'imageReference') return defs.get(node.identifier)
  return undefined
}

/** The embeddable image an `image`/`imageReference` node points at, if any. */
export function embeddedImage(
  node: Nodes,
  defs: Map<string, string>,
  images: ExportImages,
): ExportImage | undefined {
  const url = imageNodeUrl(node, defs)
  const key = url === undefined ? null : localImageKey(url)
  return key === null ? undefined : images.get(key)
}

function u16be(b: Uint8Array, i: number) {
  return (b[i] << 8) | b[i + 1]
}
function u32be(b: Uint8Array, i: number) {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
}
function u16le(b: Uint8Array, i: number) {
  return b[i] | (b[i + 1] << 8)
}
function i32le(b: Uint8Array, i: number) {
  return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
// JPEG start-of-frame markers; C4 (DHT), C8 (JPG) and CC (DAC) are not frames.
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    if (marker === 0xff) {
      i++ // fill byte
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2 // no length
      continue
    }
    if (JPEG_SOF.has(marker)) return { height: u16be(b, i + 5), width: u16be(b, i + 7) }
    i += 2 + u16be(b, i + 2)
  }
  return null
}

/**
 * Format and pixel size from an image file's own header, for the formats
 * Word embeds natively (PNG, JPEG, GIF, BMP). Null for anything else or a
 * truncated header.
 */
export function imageInfo(
  b: Uint8Array,
): { format: ImageFormat; width: number; height: number } | null {
  let out: { format: ImageFormat; width: number; height: number } | null = null
  if (b.length >= 24 && PNG_SIGNATURE.every((v, i) => b[i] === v)) {
    out = { format: 'png', width: u32be(b, 16), height: u32be(b, 20) }
  } else if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    const size = jpegSize(b)
    if (size) out = { format: 'jpg', ...size }
  } else if (b.length >= 10 && String.fromCharCode(...b.subarray(0, 4)) === 'GIF8') {
    out = { format: 'gif', width: u16le(b, 6), height: u16le(b, 8) }
  } else if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
    const core = i32le(b, 14) === 12
    out = core
      ? { format: 'bmp', width: u16le(b, 18), height: u16le(b, 20) }
      : { format: 'bmp', width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) }
  }
  return out && out.width > 0 && out.height > 0 ? out : null
}

const MAX_RASTER_SIDE = 4096

/**
 * Re-encodes an image the target can't embed (WebP, SVG, AVIF, ICO, and GIF
 * or BMP for PDF) as PNG by drawing it on a canvas. Needs a DOM; returns null
 * without one, or if the browser can't decode the image.
 */
export async function rasterizeToPng(blob: Blob): Promise<ExportImage | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    let width = img.naturalWidth
    let height = img.naturalHeight
    if (!width || !height) return null
    const scale = Math.min(1, MAX_RASTER_SIDE / Math.max(width, height))
    width = Math.max(1, Math.round(width * scale))
    height = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, width, height)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) return null
    return { data: new Uint8Array(await png.arrayBuffer()), blob: png, format: 'png', width, height }
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** The relative paths of every local image the Markdown links, inline or by reference. */
export function localImagePaths(markdown: string): string[] {
  const root = parseMarkdown(markdown)
  const defs = new Map<string, string>()
  walk(root, (node) => {
    if (node.type === 'definition') defs.set(node.identifier, node.url)
  })
  const paths = new Set<string>()
  walk(root, (node) => {
    const url = imageNodeUrl(node, defs)
    const key = url === undefined ? null : localImageKey(url)
    if (key !== null) paths.add(key)
  })
  return [...paths]
}

/** What one export format can embed, and how to get other images into that shape. */
export type ImageTarget = {
  /** Names the target in the per-image cache. */
  id: string
  accept: ReadonlySet<ImageFormat>
  /** Re-encodes an image whose format isn't accepted. Defaults to `rasterizeToPng`. */
  convert?: (blob: Blob) => Promise<ExportImage | null>
  /** Final adjustment of an accepted image, such as flattening transparency. */
  prepare?: (image: ExportImage) => Promise<ExportImage>
}

// Decoded images per file per target. Keyed by the store's cached Blob, so an
// entry lives exactly as long as the store keeps that file, and a preview
// rebuilt on every edit doesn't decode or convert the same file again.
const decoded = new WeakMap<Blob, Map<string, Promise<ExportImage | null>>>()

async function decode(blob: Blob, relPath: string, target: ImageTarget): Promise<ExportImage | null> {
  const data = new Uint8Array(await blob.arrayBuffer())
  const info = imageInfo(data)
  let image: ExportImage | null = null
  if (info && target.accept.has(info.format)) {
    const type = FORMAT_MIME[info.format]
    image = { data, blob: blob.type === type ? blob : new Blob([data], { type }), ...info }
  } else {
    const convert = target.convert ?? rasterizeToPng
    const converted = await convert(blob.type ? blob : new Blob([data], { type: imageMimeType(relPath) }))
    if (converted && target.accept.has(converted.format)) image = converted
  }
  return image && target.prepare ? target.prepare(image) : image
}

function decodeCached(blob: Blob, relPath: string, target: ImageTarget): Promise<ExportImage | null> {
  let byTarget = decoded.get(blob)
  if (!byTarget) decoded.set(blob, (byTarget = new Map()))
  let image = byTarget.get(target.id)
  if (!image) {
    image = decode(blob, relPath, target)
    byTarget.set(target.id, image)
    void image.catch(() => byTarget.delete(target.id))
  }
  return image
}

// Concurrent native reads. Enough to overlap IPC with decoding, few enough
// that a guide with a hundred screenshots doesn't hold them all in flight.
const READ_CONCURRENCY = 4

/**
 * Reads every local image `markdown` links, once each, through `source.store`
 * (reusing whatever it has cached) and keeps those `target` can embed, as
 * they are or after conversion. Images that are missing, outside the
 * document's folder, unreadable or undecodable are simply absent from the
 * result, and the builders fall back to `imagePlaceholder`. An untitled
 * document (`docPath` null) embeds nothing.
 */
export async function loadExportImages(
  markdown: string,
  source: ImageSource | undefined,
  target: ImageTarget,
): Promise<ExportImages> {
  const images: ExportImages = new Map()
  if (!source || source.docPath === null) return images
  const { store } = source
  store.setDocument(source.docPath)
  const queue = localImagePaths(markdown)

  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      try {
        const blob = await store.read(next)
        const image = blob && (await decodeCached(blob, next, target))
        if (image) images.set(next, image)
      } catch (err) {
        console.error('Could not embed image', next, err)
      }
    }
  }
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker))
  return images
}

/** Fits `w`×`h` inside `maxW`×`maxH`, keeping the aspect ratio and never enlarging. */
export function fitSize(
  w: number,
  h: number,
  maxW: number,
  maxH: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxW / w, maxH / h)
  return { width: w * scale, height: h * scale }
}

/** A `data:` URI for `blob`, for self-contained HTML. */
export async function blobToDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
  }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`
}
