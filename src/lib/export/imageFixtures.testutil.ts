// Shared by the export image tests: the #45 fixture and generated PNGs.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import { expect, vi } from 'vitest'
import type { ImageReader } from '../localImages'

export const FIXTURE_ROOT = resolve(__dirname, '../../../test-fixtures/relative-images')
export const DOC_PATH = join(FIXTURE_ROOT, 'docs', 'guide.md')
export const GUIDE = readFileSync(DOC_PATH, 'utf8')
export const SIGN_IN = 'screenshots/clerk/clerk-01a-sign-in-email.png'
export const SIGN_IN_2 = 'screenshots/clerk/sign in (2).png'
export const MISSING = 'screenshots/clerk/missing.png'

// Stands in for the Rust command, reading relative to the document's folder.
export function fixtureReader() {
  return vi.fn<ImageReader>(async (docPath, relPath) => {
    const bytes = readFileSync(join(docPath, '..', relPath))
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  })
}

function crc32(bytes: Uint8Array): number {
  let c = ~0
  for (const b of bytes) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

/** A valid grayscale PNG of the given size. */
export function makePng(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    Buffer.from(data).copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // grayscale
  const raw = Buffer.alloc((width + 1) * height, 0x80)
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0 // filter: none
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', new Uint8Array()),
    ]),
  )
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Encodes `rows` (unfiltered scanlines) as a PNG, applying `filters[y]`
 * (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth) to each row.
 */
export function encodePng(opts: {
  width: number
  height: number
  colorType: number
  bitDepth?: number
  rows: Uint8Array[]
  filters?: number[]
  extra?: { type: string; data: Uint8Array }[]
  interlace?: boolean
}): Uint8Array {
  const { width, height, colorType, rows } = opts
  const bitDepth = opts.bitDepth ?? 8
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]!
  const bpp = Math.max(1, (channels * bitDepth) / 8)
  const parts: Buffer[] = []
  rows.forEach((row, y) => {
    const f = opts.filters?.[y] ?? 0
    const prev = y > 0 ? rows[y - 1] : new Uint8Array(row.length)
    const out = Buffer.alloc(row.length + 1)
    out[0] = f
    for (let x = 0; x < row.length; x++) {
      const a = x >= bpp ? row[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      const p = [0, a, b, (a + b) >> 1, paeth(a, b, c)][f]
      out[x + 1] = (row[x] - p) & 0xff
    }
    parts.push(out)
  })
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    Buffer.from(data).copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  ihdr[12] = opts.interlace ? 1 : 0
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      ...(opts.extra ?? []).map((c) => chunk(c.type, c.data)),
      chunk('IDAT', deflateSync(Buffer.concat(parts))),
      chunk('IEND', new Uint8Array()),
    ]),
  )
}

/** Chunks of a PNG, and its pixel rows with the filter bytes removed (filter 0 only). */
export function decodeSimplePng(png: Uint8Array) {
  const buf = Buffer.from(png)
  const chunks: { type: string; data: Buffer }[] = []
  for (let at = 8; at < buf.length; ) {
    const len = buf.readUInt32BE(at)
    chunks.push({ type: buf.toString('latin1', at + 4, at + 8), data: buf.subarray(at + 8, at + 8 + len) })
    at += 12 + len
  }
  const ihdr = chunks.find((c) => c.type === 'IHDR')!.data
  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)))
  const stride = raw.length / height
  const rows = Array.from({ length: height }, (_, y) => {
    expect(raw[y * stride]).toBe(0)
    return [...raw.subarray(y * stride + 1, (y + 1) * stride)]
  })
  return { chunks, width, height, bitDepth: ihdr[8], colorType: ihdr[9], rows }
}
