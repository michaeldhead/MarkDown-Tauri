import { describe, expect, it } from 'vitest'
import { flattenPngOnWhite } from './pngFlatten'
import { buildPdfBlob, buildPdfDocument, loadPdfImages } from './pdf'
import * as lib from '@react-pdf/renderer'
import { createLocalImageStore, type ImageReader } from '../localImages'
import { decodeSimplePng, encodePng, makePng } from './imageFixtures.testutil'

const over = (c: number, a: number) => Math.round((c * a + 255 * (255 - a)) / 255)

describe('flattenPngOnWhite', () => {
  it('composites RGBA onto white as RGB, undoing every row filter', async () => {
    const width = 5
    const rows = Array.from({ length: 5 }, (_, y) =>
      Uint8Array.from({ length: width * 4 }, (_, i) => (i % 4 === 3 ? [0, 64, 128, 200, 255][(i >> 2) % 5] : (y * 53 + i * 31) & 255)),
    )
    const png = encodePng({ width, height: 5, colorType: 6, rows, filters: [0, 1, 2, 3, 4] })
    const out = decodeSimplePng(await flattenPngOnWhite(png))
    expect(out).toMatchObject({ width, height: 5, bitDepth: 8, colorType: 2 })
    expect(out.chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
    rows.forEach((row, y) => {
      const expected: number[] = []
      for (let x = 0; x < width; x++) {
        for (let k = 0; k < 3; k++) expected.push(over(row[x * 4 + k], row[x * 4 + 3]))
      }
      expect(out.rows[y]).toEqual(expected)
    })
  })

  it('flattens 16-bit gray + alpha to 8-bit gray', async () => {
    // One pixel: gray 0x80ff at alpha 0x7fff.
    const png = encodePng({
      width: 1,
      height: 1,
      colorType: 4,
      bitDepth: 16,
      rows: [new Uint8Array([0x80, 0xff, 0x7f, 0xff])],
    })
    const out = decodeSimplePng(await flattenPngOnWhite(png))
    expect(out).toMatchObject({ bitDepth: 8, colorType: 0 })
    expect(out.rows[0]).toEqual([over(0x80, 0x7f)])
  })

  it('blends a transparent palette instead of decoding pixels', async () => {
    const png = encodePng({
      width: 2,
      height: 1,
      colorType: 3,
      rows: [new Uint8Array([0, 1])],
      extra: [
        { type: 'PLTE', data: new Uint8Array([255, 0, 0, 0, 0, 255]) },
        { type: 'tRNS', data: new Uint8Array([0]) },
      ],
    })
    const out = decodeSimplePng(await flattenPngOnWhite(png))
    expect(out.chunks.map((c) => c.type)).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND'])
    // Entry 0 fully transparent becomes white; entry 1 has no tRNS byte, so it's opaque.
    expect([...out.chunks[1].data]).toEqual([255, 255, 255, 0, 0, 255])
    expect(out.rows[0]).toEqual([0, 1])
  })

  it('returns opaque, interlaced and malformed files untouched', async () => {
    const opaque = makePng(4, 4)
    expect(await flattenPngOnWhite(opaque)).toBe(opaque)
    const interlaced = encodePng({
      width: 1,
      height: 1,
      colorType: 6,
      rows: [new Uint8Array([1, 2, 3, 4])],
      interlace: true,
    })
    expect(await flattenPngOnWhite(interlaced)).toBe(interlaced)
    const truncated = encodePng({ width: 1, height: 1, colorType: 6, rows: [new Uint8Array(4)] }).subarray(0, 40)
    expect(await flattenPngOnWhite(truncated)).toBe(truncated)
  })
})

describe('PDF transparency', () => {
  const rgba = encodePng({
    width: 8,
    height: 4,
    colorType: 6,
    rows: Array.from({ length: 4 }, () => Uint8Array.from({ length: 32 }, (_, i) => (i % 4 === 3 ? 128 : 200))),
  })
  const read: ImageReader = async () => rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer

  it('embeds RGBA screenshots flattened, so pdfkit needs no soft mask', async () => {
    const source = { docPath: 'C:\\docs\\a.md', store: createLocalImageStore(read) }
    const images = await loadPdfImages('![a](a.png)', source)
    const image = images.get('a.png')!
    expect(image).toMatchObject({ format: 'png', width: 8, height: 4 })
    expect(decodeSimplePng(image.data).colorType).toBe(2)
    expect(buildPdfDocument('![a](a.png)', 'T', lib, images)).toBeTruthy()

    const blob = await buildPdfBlob('![a](a.png)', 'T', {
      docPath: 'C:\\docs\\a.md',
      store: createLocalImageStore(read),
    })
    const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1')
    expect(pdf).toContain('/Subtype /Image')
    expect(pdf).not.toContain('/SMask')
  })
})
