// PNG preparation for the PDF export.
//
// pdfkit (inside react-pdf) embeds an opaque, non-interlaced PNG's compressed
// data as it is, but decodes the whole image synchronously when it has an
// alpha channel or palette transparency, to split out a soft mask. A guide
// full of RGBA screenshots then blocks the UI for seconds. A PDF page is
// white, so this flattens such images onto white first, asynchronously and
// one image at a time: inflate and deflate run in the browser's native
// (De)CompressionStream, and only unfiltering the rows runs in JS.

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

type Chunk = { type: string; data: Uint8Array }

function readChunks(png: Uint8Array): Chunk[] | null {
  if (png.length < 8 || !SIGNATURE.every((v, i) => png[i] === v)) return null
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const chunks: Chunk[] = []
  let at = 8
  while (at + 12 <= png.length) {
    const length = view.getUint32(at)
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8))
    if (at + 12 + length > png.length) return null
    chunks.push({ type, data: png.subarray(at + 8, at + 8 + length) })
    at += 12 + length
    if (type === 'IEND') return chunks
  }
  return null
}

let crcTable: Uint32Array | null = null
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function writePng(chunks: Chunk[]): Uint8Array {
  const size = 8 + chunks.reduce((n, c) => n + 12 + c.data.length, 0)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  out.set(SIGNATURE, 0)
  let at = 8
  for (const { type, data } of chunks) {
    view.setUint32(at, data.length)
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i)
    out.set(data, at + 8)
    view.setUint32(at + 8 + data.length, crc32(out.subarray(at + 4, at + 8 + data.length)))
    at += 12 + data.length
  }
  return out
}

async function pipe(
  data: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const body = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)
  return new Uint8Array(await new Response(body).arrayBuffer())
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Reverses PNG row filters; returns the rows without their filter bytes, or null if malformed. */
function unfilter(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array | null {
  const stride = width * bpp
  if (raw.length < (stride + 1) * height) return null
  const out = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const row = y * stride
    const prev = row - stride
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x]
      const a = x >= bpp ? out[row + x - bpp] : 0
      const b = y > 0 ? out[prev + x] : 0
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0
      let p: number
      switch (filter) {
        case 0:
          p = 0
          break
        case 1:
          p = a
          break
        case 2:
          p = b
          break
        case 3:
          p = (a + b) >> 1
          break
        case 4: {
          const e = a + b - c
          const pa = Math.abs(e - a)
          const pb = Math.abs(e - b)
          const pc = Math.abs(e - c)
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
          break
        }
        default:
          return null
      }
      out[row + x] = (v + p) & 0xff
    }
  }
  return out
}

/** `color` over white at `alpha` (both 0-255). */
function overWhite(color: number, alpha: number): number {
  return Math.round((color * alpha + 255 * (255 - alpha)) / 255)
}

/**
 * The same picture with no alpha channel and no palette transparency,
 * composited onto white, for the PDF export. Returns `png` itself when there
 * is nothing to flatten, and also for interlaced or malformed files, which
 * pdfkit handles (slowly) as before.
 */
export async function flattenPngOnWhite(png: Uint8Array): Promise<Uint8Array> {
  const chunks = readChunks(png)
  const ihdr = chunks?.find((c) => c.type === 'IHDR')
  if (!chunks || !ihdr || ihdr.data.length < 13) return png
  const view = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, 13)
  const width = view.getUint32(0)
  const height = view.getUint32(4)
  const bitDepth = ihdr.data[8]
  const colorType = ihdr.data[9]
  const interlaced = ihdr.data[12] !== 0
  if (interlaced) return png
  const trns = chunks.find((c) => c.type === 'tRNS')
  const plte = chunks.find((c) => c.type === 'PLTE')
  const idat = chunks.filter((c) => c.type === 'IDAT')

  // Palette with transparency: blend the palette, keep the pixel data.
  if (colorType === 3 && trns && plte) {
    const palette = new Uint8Array(plte.data)
    for (let i = 0; i * 3 < palette.length; i++) {
      const alpha = i < trns.data.length ? trns.data[i] : 255
      for (let k = 0; k < 3; k++) palette[i * 3 + k] = overWhite(palette[i * 3 + k], alpha)
    }
    return writePng([ihdr, { type: 'PLTE', data: palette }, ...idat, { type: 'IEND', data: new Uint8Array() }])
  }

  // Gray + alpha (4) or RGB + alpha (6), 8 or 16 bits per sample.
  if ((colorType !== 4 && colorType !== 6) || (bitDepth !== 8 && bitDepth !== 16)) return png
  try {
    const colors = colorType === 6 ? 3 : 1
    const bytes = bitDepth / 8
    const bpp = (colors + 1) * bytes
    const pixels = unfilter(
      await pipe(concat(idat.map((c) => c.data)), new DecompressionStream('deflate')),
      width,
      height,
      bpp,
    )
    if (!pixels) return png
    const stride = width * colors + 1
    const raw = new Uint8Array(stride * height) // filter byte 0 (None) per row
    for (let y = 0, src = 0; y < height; y++) {
      let dst = y * stride + 1
      for (let x = 0; x < width; x++, src += bpp) {
        const alpha = pixels[src + colors * bytes]
        for (let k = 0; k < colors; k++) raw[dst++] = overWhite(pixels[src + k * bytes], alpha)
      }
    }
    const header = new Uint8Array(ihdr.data)
    header[8] = 8
    header[9] = colorType === 6 ? 2 : 0
    const data = await pipe(raw, new CompressionStream('deflate'))
    return writePng([
      { type: 'IHDR', data: header },
      { type: 'IDAT', data },
      { type: 'IEND', data: new Uint8Array() },
    ])
  } catch {
    return png
  }
}
