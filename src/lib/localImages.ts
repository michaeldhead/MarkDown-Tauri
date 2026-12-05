import { invoke } from '@tauri-apps/api/core'
import { visit } from 'unist-util-visit'
import type { Element, ElementContent, Root as HastRoot } from 'hast'

// Images that Markdown links by a path relative to the open document.
//
// The preview runs this AFTER rehype-sanitize: the sanitizer strips `blob:`
// URLs, so the swap from a relative `src` to a blob URL must come last. Files
// are read by the native `read_document_image` command, which only serves
// image files inside the document's folder and its subfolders.

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const DRIVE_RE = /^[a-z]:/i

/** True for a `src` that names a local file: no scheme and not protocol-relative. */
export function isLocalImageSrc(src: string): boolean {
  return src.trim() !== '' && !SCHEME_RE.test(src) && !src.startsWith('//')
}

/** The path as the author wrote it: `?query` and `#hash` removed, percent-encoding decoded. */
export function displayImagePath(src: string): string {
  const cut = src.search(/[?#]/)
  const path = cut >= 0 ? src.slice(0, cut) : src
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/**
 * Normalizes a local image `src` to a forward-slash path relative to the
 * document's folder, resolving `.` and `..`. Returns null for absolute paths
 * and for paths that climb out of the folder.
 */
export function resolveImagePath(src: string): string | null {
  const path = displayImagePath(src).replace(/\\/g, '/')
  if (path.startsWith('/') || DRIVE_RE.test(path)) return null
  const out: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (out.length === 0) return null
      out.pop()
      continue
    }
    out.push(segment)
  }
  return out.length > 0 ? out.join('/') : null
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

export function imageMimeType(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return MIME_BY_EXT[ext] ?? ''
}

export type ImageReader = (docPath: string, relPath: string) => Promise<ArrayBuffer>

export const readDocumentImage: ImageReader = async (docPath, relPath) => {
  const bytes = await invoke<unknown>('read_document_image', { docPath, relPath })
  if (!(bytes instanceof ArrayBuffer)) throw new Error('read_document_image returned no data')
  return bytes
}

type ObjectUrls = {
  create: (blob: Blob) => string
  revoke: (url: string) => void
}

const browserObjectUrls: ObjectUrls = {
  create: (blob) => URL.createObjectURL(blob),
  revoke: (url) => URL.revokeObjectURL(url),
}

/**
 * One document's images, cached per relative path: the file's bytes as a
 * `Blob` (`read`, used by exports) and a blob URL for it (`resolve`, used by
 * on-screen previews). Each file is read at most once while it stays cached.
 * Switching documents revokes every URL and drops every cached file.
 * `retainOnly` revokes the URLs a new render no longer uses and drops those
 * files. Failed reads are not cached, so an image added later shows up on the
 * next render.
 */
export type LocalImageStore = {
  setDocument: (docPath: string | null) => void
  read: (relPath: string) => Promise<Blob | null>
  resolve: (relPath: string) => Promise<string | null>
  retainOnly: (urls: Iterable<string>) => void
  isLive: (url: string) => boolean
  readonly documentPath: string | null
  dispose: () => void
}

export function createLocalImageStore(
  readFile: ImageReader = readDocumentImage,
  objectUrls: ObjectUrls = browserObjectUrls,
): LocalImageStore {
  let docPath: string | null = null
  let generation = 0
  const files = new Map<string, Promise<Blob | null>>() // relPath -> bytes
  const pending = new Map<string, Promise<string | null>>() // relPath -> url
  const live = new Map<string, string>() // url -> relPath

  const revokeAll = () => {
    for (const url of live.keys()) objectUrls.revoke(url)
    live.clear()
    pending.clear()
    files.clear()
    generation++
  }

  const read = (relPath: string): Promise<Blob | null> => {
    const doc = docPath
    if (doc === null) return Promise.resolve(null)
    const cached = files.get(relPath)
    if (cached) return cached
    const gen = generation
    const promise = readFile(doc, relPath).then(
      (bytes) => (gen === generation ? new Blob([bytes], { type: imageMimeType(relPath) }) : null),
      () => null,
    )
    files.set(relPath, promise)
    void promise.then((blob) => {
      if (blob === null && files.get(relPath) === promise) files.delete(relPath)
    })
    return promise
  }

  return {
    get documentPath() {
      return docPath
    },
    setDocument(next) {
      if (next === docPath) return
      revokeAll()
      docPath = next
    },
    read,
    resolve(relPath) {
      if (docPath === null) return Promise.resolve(null)
      const cached = pending.get(relPath)
      if (cached) return cached
      const gen = generation
      const promise = read(relPath).then((blob) => {
        if (blob === null || gen !== generation) return null
        const url = objectUrls.create(blob)
        live.set(url, relPath)
        return url
      })
      pending.set(relPath, promise)
      void promise.then((url) => {
        if (url === null && pending.get(relPath) === promise) pending.delete(relPath)
      })
      return promise
    },
    retainOnly(urls) {
      const keep = new Set(urls)
      for (const [url, relPath] of live) {
        if (keep.has(url)) continue
        objectUrls.revoke(url)
        live.delete(url)
        pending.delete(relPath)
        files.delete(relPath)
      }
    },
    isLive(url) {
      return live.has(url)
    },
    dispose() {
      revokeAll()
      docPath = null
    },
  }
}

const NOTE_STYLE = 'font-size:0.8em;font-style:italic;opacity:0.75'

/** Alt text plus a small `image not found: <path>` note, replacing an image that can't load. */
export function missingImageNode(alt: string, path: string): Element {
  const children: ElementContent[] = []
  if (alt !== '') children.push({ type: 'text', value: `${alt} ` })
  children.push({
    type: 'element',
    tagName: 'small',
    properties: { className: ['image-missing-note'], style: NOTE_STYLE },
    children: [{ type: 'text', value: `image not found: ${path}` }],
  })
  return {
    type: 'element',
    tagName: 'span',
    properties: { className: ['image-missing'] },
    children,
  }
}

/** How `swapLocalImages` treats each local image. */
export type LocalImageSwap = {
  /** The new `src` for the image at `relPath` (relative to the document's folder), or null if it can't load. */
  src: (relPath: string) => Promise<string | null>
  /** What replaces an image that can't load: outside the folder, missing, or unreadable. */
  missing: (alt: string, path: string) => ElementContent
}

/**
 * Swaps every local `<img src>` in a sanitized hast tree using `swap`.
 * Images with a scheme (http, https, data) or no `src` are left alone.
 * Returns the new `src` values the tree now uses.
 */
export async function swapLocalImages(
  tree: HastRoot,
  swap: LocalImageSwap,
): Promise<string[]> {
  const targets: { node: Element; parent: Element | HastRoot; src: string }[] = []
  visit(tree, 'element', (node, _index, parent) => {
    if (node.tagName !== 'img' || !parent) return
    const src = node.properties.src
    if (typeof src !== 'string' || !isLocalImageSrc(src)) return
    targets.push({ node, parent, src })
  })

  const used: string[] = []
  await Promise.all(
    targets.map(async ({ node, parent, src }) => {
      const relPath = resolveImagePath(src)
      const next = relPath === null ? null : await swap.src(relPath)
      if (next !== null) {
        node.properties.src = next
        used.push(next)
        return
      }
      const index = parent.children.indexOf(node)
      const alt = typeof node.properties.alt === 'string' ? node.properties.alt : ''
      if (index >= 0) parent.children[index] = swap.missing(alt, displayImagePath(src))
    }),
  )
  return used
}

/**
 * Swaps every local `<img src>` in a sanitized hast tree for a blob URL from
 * `store`, or replaces the image with a missing-image note. Images with a
 * scheme (http, https, data) or no `src` are left alone. Returns the blob URLs
 * the tree now uses.
 */
export function resolveLocalImages(tree: HastRoot, store: LocalImageStore): Promise<string[]> {
  return swapLocalImages(tree, { src: store.resolve, missing: missingImageNode })
}
