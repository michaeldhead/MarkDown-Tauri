import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createLocalImageStore, type ImageReader } from '../localImages'
import {
  blobToDataUrl,
  fitSize,
  imageInfo,
  loadExportImages,
  localImagePaths,
  type ExportImage,
  type ImageTarget,
} from './images'
import {
  DOC_PATH,
  GUIDE,
  MISSING,
  SIGN_IN,
  SIGN_IN_2,
  fixtureReader,
  makePng,
} from './imageFixtures.testutil'

describe('imageInfo', () => {
  it('reads PNG size from the fixture files', () => {
    const png = (rel: string) => new Uint8Array(readFileSync(join(DOC_PATH, '..', rel)))
    expect(imageInfo(png(SIGN_IN))).toEqual({ format: 'png', width: 240, height: 120 })
    expect(imageInfo(png(SIGN_IN_2))).toEqual({ format: 'png', width: 160, height: 80 })
    expect(imageInfo(makePng(1600, 800))).toEqual({ format: 'png', width: 1600, height: 800 })
  })

  it('reads JPEG size from the frame header, skipping other segments', () => {
    const jpeg = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 with 2 bytes of data
      0xff, 0xc4, 0x00, 0x03, 0x00, // DHT, not a frame
      0xff, 0xc2, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(imageInfo(jpeg)).toEqual({ format: 'jpg', width: 800, height: 600 })
  })

  it('reads GIF and BMP sizes', () => {
    const gif = new Uint8Array([...Buffer.from('GIF89a'), 0x2c, 0x01, 0xc8, 0x00])
    expect(imageInfo(gif)).toEqual({ format: 'gif', width: 300, height: 200 })
    const bmp = Buffer.alloc(26)
    bmp.write('BM', 0, 'latin1')
    bmp.writeInt32LE(40, 14)
    bmp.writeInt32LE(640, 18)
    bmp.writeInt32LE(-480, 22) // top-down
    expect(imageInfo(new Uint8Array(bmp))).toEqual({ format: 'bmp', width: 640, height: 480 })
  })

  it('returns null for other formats and truncated or empty images', () => {
    expect(imageInfo(new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeNull()
    expect(imageInfo(makePng(10, 10).subarray(0, 20))).toBeNull()
    expect(imageInfo(makePng(1, 1).map((b, i) => (i >= 16 && i < 20 ? 0 : b)))).toBeNull()
    expect(imageInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull()
  })
})

describe('localImagePaths', () => {
  it('lists each local image once, inline or by reference, and skips remote and escaping ones', () => {
    expect(localImagePaths(GUIDE).sort()).toEqual([SIGN_IN, MISSING, SIGN_IN_2].sort())
  })
})

describe('loadExportImages', () => {
  const PNG_ONLY: ImageTarget = { id: 'test-png', accept: new Set(['png']) }

  it('loads the fixture images with their pixel size and skips missing ones', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read)
    const images = await loadExportImages(GUIDE, { docPath: DOC_PATH, store }, PNG_ONLY)
    expect([...images.keys()].sort()).toEqual([SIGN_IN, SIGN_IN_2].sort())
    expect(images.get(SIGN_IN)).toMatchObject({ format: 'png', width: 240, height: 120 })
    expect(images.get(SIGN_IN)?.blob.type).toBe('image/png')
    expect(read.mock.calls.some(([, rel]) => rel.includes('outside'))).toBe(false)
  })

  it('reuses what the store already read', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read)
    await loadExportImages(GUIDE, { docPath: DOC_PATH, store }, PNG_ONLY)
    await loadExportImages(GUIDE, { docPath: DOC_PATH, store }, PNG_ONLY)
    expect(read.mock.calls.filter(([, rel]) => rel === SIGN_IN)).toHaveLength(1)
    expect(read.mock.calls.filter(([, rel]) => rel === SIGN_IN_2)).toHaveLength(1)
  })

  it('embeds nothing for an untitled document', async () => {
    const read = fixtureReader()
    const images = await loadExportImages(
      GUIDE,
      { docPath: null, store: createLocalImageStore(read) },
      PNG_ONLY,
    )
    expect(images.size).toBe(0)
    expect(read).not.toHaveBeenCalled()
  })

  it('converts formats the target cannot embed, and drops them when that fails', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
    const read = vi.fn<ImageReader>(async () => svg.buffer as ArrayBuffer)
    const md = '![a](a.svg)\n\n![b](b.svg)'
    const converted: ExportImage = {
      data: makePng(4, 2),
      blob: new Blob([makePng(4, 2)], { type: 'image/png' }),
      format: 'png',
      width: 4,
      height: 2,
    }
    const convert = vi.fn(async (blob: Blob) => (blob.type === 'image/svg+xml' ? converted : null))
    const source = { docPath: DOC_PATH, store: createLocalImageStore(read) }
    const images = await loadExportImages(md, source, { ...PNG_ONLY, id: 'test-convert', convert })
    expect([...images.keys()].sort()).toEqual(['a.svg', 'b.svg'])
    expect(convert).toHaveBeenCalledTimes(2)

    const none = await loadExportImages(
      md,
      { docPath: DOC_PATH, store: createLocalImageStore(read) },
      { ...PNG_ONLY, id: 'test-no-convert', convert: async () => null },
    )
    expect(none.size).toBe(0)
  })

  it('decodes each cached file once per target and applies its final step', async () => {
    const store = createLocalImageStore(fixtureReader())
    const prepare = vi.fn(async (image: ExportImage) => ({ ...image, width: image.width * 2 }))
    const target: ImageTarget = { ...PNG_ONLY, id: 'test-prepare', prepare }
    const first = await loadExportImages(GUIDE, { docPath: DOC_PATH, store }, target)
    const again = await loadExportImages(GUIDE, { docPath: DOC_PATH, store }, target)
    expect(prepare).toHaveBeenCalledTimes(2) // two files, once each
    expect(first.get(SIGN_IN)?.width).toBe(480)
    expect(again.get(SIGN_IN)).toBe(first.get(SIGN_IN))
  })
})

describe('fitSize', () => {
  it('shrinks to the width or height limit, keeping the aspect ratio, and never enlarges', () => {
    expect(fitSize(1600, 800, 624, 860)).toEqual({ width: 624, height: 312 })
    expect(fitSize(400, 2000, 624, 860)).toEqual({ width: 172, height: 860 })
    expect(fitSize(240, 120, 624, 860)).toEqual({ width: 240, height: 120 })
  })
})

describe('blobToDataUrl', () => {
  it('encodes the bytes with the blob type', async () => {
    const bytes = makePng(3, 3)
    const url = await blobToDataUrl(new Blob([bytes], { type: 'image/png' }))
    expect(url.startsWith('data:image/png;base64,')).toBe(true)
    expect(Buffer.from(url.split(',')[1], 'base64').equals(Buffer.from(bytes))).toBe(true)
  })
})
