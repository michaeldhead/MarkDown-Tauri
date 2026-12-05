import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Root as HastRoot } from 'hast'
import {
  createLocalImageStore,
  displayImagePath,
  isLocalImageSrc,
  resolveImagePath,
  resolveLocalImages,
  type ImageReader,
} from './localImages'
import { renderMarkdownWithLocalImages } from './preview'

const FIXTURE_ROOT = resolve(__dirname, '../../test-fixtures/relative-images')
const DOC_PATH = join(FIXTURE_ROOT, 'docs', 'guide.md')
const GUIDE = readFileSync(DOC_PATH, 'utf8')

// Stands in for the Rust command: reads relative to the document's folder.
// Confinement itself is tested on the Rust side; here `relPath` never climbs
// out because resolveImagePath already refused it.
function fixtureReader() {
  return vi.fn<ImageReader>(async (docPath, relPath) => {
    const bytes = readFileSync(join(docPath, '..', relPath))
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  })
}

function callsFor(read: ReturnType<typeof fixtureReader>, relPath: string): number {
  return read.mock.calls.filter(([, rel]) => rel === relPath).length
}

const SIGN_IN = 'screenshots/clerk/clerk-01a-sign-in-email.png'
const SIGN_IN_2 = 'screenshots/clerk/sign in (2).png'

function fakeUrls() {
  let n = 0
  const revoked: string[] = []
  return {
    revoked,
    create: vi.fn(() => `blob:test/${++n}`),
    revoke: vi.fn((url: string) => {
      revoked.push(url)
    }),
  }
}

describe('isLocalImageSrc', () => {
  it('accepts relative paths and rejects schemes', () => {
    expect(isLocalImageSrc('screenshots/a.png')).toBe(true)
    expect(isLocalImageSrc('./a.png')).toBe(true)
    expect(isLocalImageSrc('../a.png')).toBe(true)
    expect(isLocalImageSrc('https://e.com/a.png')).toBe(false)
    expect(isLocalImageSrc('http://e.com/a.png')).toBe(false)
    expect(isLocalImageSrc('data:image/png;base64,AAAA')).toBe(false)
    expect(isLocalImageSrc('blob:http://x/1')).toBe(false)
    expect(isLocalImageSrc('//cdn.example.com/a.png')).toBe(false)
    expect(isLocalImageSrc('')).toBe(false)
  })
})

describe('resolveImagePath', () => {
  it('keeps a plain relative path', () => {
    expect(resolveImagePath('screenshots/clerk/clerk-01a-sign-in-email.png')).toBe(
      'screenshots/clerk/clerk-01a-sign-in-email.png',
    )
  })

  it('resolves ./ and ../ inside the folder', () => {
    expect(resolveImagePath('./a/./b/../c.png')).toBe('a/c.png')
    expect(resolveImagePath('a\\b\\..\\c.png')).toBe('a/c.png')
  })

  it('decodes percent-encoding and strips query and hash', () => {
    expect(resolveImagePath('sign%20in%20(2).png?v=2#top')).toBe('sign in (2).png')
    expect(resolveImagePath('a.png#x?y')).toBe('a.png')
    // Encoded ? and # are part of the file name, not a query or hash.
    expect(resolveImagePath('what%3F%23.png')).toBe('what?#.png')
  })

  it('refuses paths that leave the folder or are absolute', () => {
    expect(resolveImagePath('../outside.png')).toBeNull()
    expect(resolveImagePath('a/../../outside.png')).toBeNull()
    expect(resolveImagePath('%2E%2E/outside.png')).toBeNull()
    expect(resolveImagePath('a%2F..%2F..%2Fx.png')).toBeNull()
    expect(resolveImagePath('/root.png')).toBeNull()
    expect(resolveImagePath('C%3A/x.png')).toBeNull()
    expect(resolveImagePath('./')).toBeNull()
  })

  it('leaves malformed percent-encoding as written', () => {
    expect(resolveImagePath('100%.png')).toBe('100%.png')
  })
})

describe('displayImagePath', () => {
  it('shows the decoded path without query or hash', () => {
    expect(displayImagePath('screenshots/my%20shot.png?v=1#h')).toBe('screenshots/my shot.png')
  })
})

describe('renderMarkdownWithLocalImages on the fixture', () => {
  it('swaps found images for blob URLs after sanitizing', async () => {
    const read = fixtureReader()
    const urls = fakeUrls()
    const store = createLocalImageStore(read, urls)
    const { html, imageUrls } = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)

    // Inline and reference-style both point at clerk-01a and share one blob URL.
    expect(html).toMatch(/<img src="blob:test\/\d+" alt="Sign in page">/)
    expect(html).toMatch(/<img src="blob:test\/\d+" alt="Sign in again">/)
    expect(html).toMatch(/<img src="blob:test\/\d+" alt="Second sign in">/)
    expect(new Set(imageUrls).size).toBe(2)
    expect(read).toHaveBeenCalledWith(DOC_PATH, SIGN_IN)
    expect(read).toHaveBeenCalledWith(DOC_PATH, SIGN_IN_2)
    expect(callsFor(read, SIGN_IN)).toBe(1)
    // Found images, plus the attempt at the missing one.
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('shows alt text and a note for missing and outside images', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read, fakeUrls())
    const { html } = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)

    expect(html).toContain(
      '<span class="image-missing">Missing shot <small class="image-missing-note"',
    )
    expect(html).toContain('image not found: screenshots/clerk/missing.png</small>')
    expect(html).toContain('image not found: ../outside.png</small>')
    // The outside path never reaches the native reader.
    expect(read.mock.calls.some(([, rel]) => rel.includes('outside'))).toBe(false)
  })

  it('leaves remote images unchanged', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read, fakeUrls())
    const { html } = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)
    expect(html).toContain('<img src="https://example.com/logo.png" alt="Remote">')
  })

  it('shows the note for every relative image in an untitled document', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read, fakeUrls())
    const { html, imageUrls } = await renderMarkdownWithLocalImages(GUIDE, null, store)
    expect(read).not.toHaveBeenCalled()
    expect(imageUrls).toEqual([])
    expect(html).toContain('image not found: screenshots/clerk/clerk-01a-sign-in-email.png')
    expect(html).toContain('image not found: ./screenshots/x/../clerk/sign in (2).png')
    expect(html).toContain('<img src="https://example.com/logo.png" alt="Remote">')
  })

  it('escapes the alt text and path in the note', async () => {
    const store = createLocalImageStore(fixtureReader(), fakeUrls())
    const { html } = await renderMarkdownWithLocalImages('![<b>x</b>](%3Cb%3E.png)', null, store)
    expect(html).toContain('&#x3C;b>x&#x3C;/b> ')
    expect(html).toContain('image not found: &#x3C;b>.png')
    expect(html).not.toContain('<b>')
  })
})

describe('resolveLocalImages', () => {
  it('does not touch data: or http(s) images', async () => {
    const read = fixtureReader()
    const store = createLocalImageStore(read, fakeUrls())
    store.setDocument(DOC_PATH)
    const tree: HastRoot = {
      type: 'root',
      children: [
        { type: 'element', tagName: 'img', properties: { src: 'data:image/png;base64,AAAA' }, children: [] },
        { type: 'element', tagName: 'img', properties: { src: 'http://e.com/a.png' }, children: [] },
        { type: 'element', tagName: 'img', properties: {}, children: [] },
      ],
    }
    expect(await resolveLocalImages(tree, store)).toEqual([])
    expect(read).not.toHaveBeenCalled()
    expect(tree.children.map((c) => c.type === 'element' && c.properties.src)).toEqual([
      'data:image/png;base64,AAAA',
      'http://e.com/a.png',
      undefined,
    ])
  })
})

describe('createLocalImageStore', () => {
  it('caches blob URLs per path across renders', async () => {
    const read = fixtureReader()
    const urls = fakeUrls()
    const store = createLocalImageStore(read, urls)
    const first = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)
    store.retainOnly(first.imageUrls)
    const second = await renderMarkdownWithLocalImages(`${GUIDE}\nmore`, DOC_PATH, store)
    store.retainOnly(second.imageUrls)
    expect(second.imageUrls.sort()).toEqual(first.imageUrls.sort())
    expect(callsFor(read, SIGN_IN)).toBe(1)
    expect(callsFor(read, SIGN_IN_2)).toBe(1)
    // The missing image is retried on each render, so adding it later works.
    expect(callsFor(read, 'screenshots/clerk/missing.png')).toBe(2)
    expect(urls.revoked).toEqual([])
  })

  it('revokes URLs a re-render no longer uses', async () => {
    const urls = fakeUrls()
    const store = createLocalImageStore(fixtureReader(), urls)
    const first = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)
    store.retainOnly(first.imageUrls)
    const one = '![a](screenshots/clerk/clerk-01a-sign-in-email.png)'
    const second = await renderMarkdownWithLocalImages(one, DOC_PATH, store)
    store.retainOnly(second.imageUrls)
    expect(second.imageUrls).toHaveLength(1)
    expect(urls.revoked).toHaveLength(1)
    expect(store.isLive(second.imageUrls[0])).toBe(true)
    expect(store.isLive(urls.revoked[0])).toBe(false)
  })

  it('revokes every URL when another file opens, and on dispose', async () => {
    const urls = fakeUrls()
    const store = createLocalImageStore(fixtureReader(), urls)
    const first = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)
    store.retainOnly(first.imageUrls)
    store.setDocument(join(FIXTURE_ROOT, 'other.md'))
    expect(urls.revoked.sort()).toEqual([...new Set(first.imageUrls)].sort())
    const again = await renderMarkdownWithLocalImages(GUIDE, DOC_PATH, store)
    store.dispose()
    expect(again.imageUrls.every((u) => urls.revoked.includes(u))).toBe(true)
  })

  it('does not cache failed reads', async () => {
    const read = vi.fn<ImageReader>().mockRejectedValueOnce(new Error('nope'))
    read.mockResolvedValue(new ArrayBuffer(1))
    const store = createLocalImageStore(read, fakeUrls())
    store.setDocument(DOC_PATH)
    expect(await store.resolve('a.png')).toBeNull()
    expect(await store.resolve('a.png')).toBe('blob:test/1')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('drops a read that finishes after the document changed', async () => {
    let finish: (b: ArrayBuffer) => void = () => {}
    const read = vi.fn<ImageReader>(() => new Promise((r) => (finish = r)))
    const urls = fakeUrls()
    const store = createLocalImageStore(read, urls)
    store.setDocument(DOC_PATH)
    const pending = store.resolve('a.png')
    store.setDocument(null)
    finish(new ArrayBuffer(1))
    expect(await pending).toBeNull()
    expect(urls.create).not.toHaveBeenCalled()
  })
})
