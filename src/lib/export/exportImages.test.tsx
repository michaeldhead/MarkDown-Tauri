import { inflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import JSZip from 'jszip'
import * as lib from '@react-pdf/renderer'
import * as docxLib from 'docx'
import { createLocalImageStore, type ImageReader } from '../localImages'
import { buildPdfBlob, buildPdfDocument, loadPdfImages, type PdfComponents } from './pdf'
import { buildDocxBlob, buildDocxDocument } from './docx'
import { buildHtmlClean, buildHtmlStyled } from './html'
import { buildWordPreview } from './wordPreview'
import { buildPlainText } from './plainText'
import { exportHtmlStyled, exportToDocx, exportToPdf, readThrough } from './exporters'
import type { ExportImages } from './images'
import {
  DOC_PATH,
  GUIDE,
  SIGN_IN,
  SIGN_IN_2,
  fixtureReader,
  makePng,
} from './imageFixtures.testutil'

const components: PdfComponents = lib

function all(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    node.forEach((c) => all(c, out))
    return out
  }
  if (!isValidElement(node)) return out
  out.push(node as ReactElement)
  all((node.props as { children?: ReactNode }).children, out)
  return out
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return isValidElement(node) ? textOf((node.props as { children?: ReactNode }).children) : ''
}

type ImageProps = { src: Blob; style: { width: number; height: number } }
const pdfImages = (tree: ReactElement) =>
  all(tree)
    .filter((e) => e.type === components.Image)
    .map((e) => e.props as ImageProps)

function source(read: ImageReader = fixtureReader()) {
  return { docPath: DOC_PATH, store: createLocalImageStore(read) }
}

function bigImages(width: number, height: number, key = 'big.png'): ExportImages {
  const data = makePng(width, height)
  return new Map([
    [key, { data, blob: new Blob([data], { type: 'image/png' }), format: 'png', width, height }],
  ])
}

async function zipOf(blob: Blob) {
  return JSZip.loadAsync(await blob.arrayBuffer())
}

const PLACEHOLDERS = ['[image: Missing shot]', '[image: Outside]', '[image: Remote]']

describe('PDF images', () => {
  it('embeds every resolved fixture image and keeps [image: alt] for the rest', async () => {
    const images = await loadPdfImages(GUIDE, source())
    const tree = buildPdfDocument(GUIDE, 'T', components, images)
    const embedded = pdfImages(tree)
    // Inline, ./../%20?#, and reference-style: three images from two files.
    expect(embedded).toHaveLength(3)
    expect(embedded.map((p) => p.style)).toEqual([
      expect.objectContaining({ width: 180, height: 90 }),
      expect.objectContaining({ width: 120, height: 60 }),
      expect.objectContaining({ width: 180, height: 90 }),
    ])
    expect(embedded.every((p) => p.src instanceof Blob && p.src.type === 'image/png')).toBe(true)
    const text = textOf(tree)
    for (const p of PLACEHOLDERS) expect(text).toContain(p)
    expect(text).not.toContain('[image: Sign in page]')
  })

  it('scales a wide image to the content width, keeping its aspect ratio', () => {
    const images = bigImages(1600, 800)
    const [top] = pdfImages(buildPdfDocument('![w](big.png)', 'T', components, images))
    expect(top.style).toMatchObject({ width: 468, height: 234 })
    // In a list the marker column takes 24 pt; in a quote the rule and padding 13 pt.
    const [inList] = pdfImages(buildPdfDocument('- ![w](big.png)', 'T', components, images))
    expect(inList.style).toMatchObject({ width: 444, height: 222 })
    const [inQuote] = pdfImages(buildPdfDocument('> ![w](big.png)', 'T', components, images))
    expect(inQuote.style).toMatchObject({ width: 455, height: 227.5 })
  })

  it('shrinks an image taller than the page so it fits one page unsplit', () => {
    const [tall] = pdfImages(buildPdfDocument('![t](big.png)', 'T', components, bigImages(400, 4000)))
    expect(tall.style.height).toBeLessThanOrEqual(792 - 144)
    expect(tall.style.width / tall.style.height).toBeCloseTo(0.1)
  })

  it('splits a paragraph around its images and keeps the surrounding text', () => {
    const images = bigImages(100, 50)
    const tree = buildPdfDocument('Before ![a](big.png) after', 'T', components, images)
    const page = all(tree).find((e) => e.type === components.Page)!
    const blocks = all((page.props as { children?: ReactNode }).children).filter(
      (e) => e.type === components.Image || (e.props as { style?: { lineHeight?: number } }).style?.lineHeight,
    )
    const kinds = blocks.map((e) => (e.type === components.Image ? 'image' : textOf(e).trim()))
    expect(kinds).toEqual(['Before', 'image', 'after'])
  })

  it('writes the images into the PDF file', async () => {
    const blob = await buildPdfBlob(GUIDE, 'T', source())
    const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1')
    expect(pdf.startsWith('%PDF')).toBe(true)
    expect(pdf.match(/\/Subtype \/Image/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
  })

  it('exports an untitled document with placeholders and no reads', async () => {
    const read = fixtureReader()
    const blob = await buildPdfBlob(GUIDE, 'T', {
      docPath: null,
      store: createLocalImageStore(read),
    })
    expect(Buffer.from(await blob.arrayBuffer()).toString('latin1')).not.toContain('/Subtype /Image')
    expect(read).not.toHaveBeenCalled()
  })
})

// The text drawn on each page of a react-pdf file. Standard-font text is
// written as hex strings inside each page's deflated content stream.
function pageTexts(pdf: Uint8Array): string[] {
  const s = Buffer.from(pdf).toString('latin1')
  const pages: string[] = []
  const re = /<<([^]*?)>>\s*stream\r?\n/g
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (/\/Subtype/.test(m[1])) continue
    const start = m.index + m[0].length
    const raw = Buffer.from(s.slice(start, s.indexOf('endstream', start)), 'latin1')
    let body: string
    try {
      body = inflateSync(raw).toString('latin1')
    } catch {
      continue
    }
    if (!body.includes('BT')) continue
    pages.push(
      [...body.matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''),
    )
  }
  return pages
}

describe('PDF list items across page breaks', () => {
  const WORDS =
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau '

  // A code block of `filler` lines moves the list down in small steps, so
  // over the range every item's first line meets the page bottom somewhere.
  function doc(filler: number): string {
    const lines = ['# Title', '', '```', ...Array.from({ length: filler }, (_, i) => `l${i}`), '```', '']
    for (let p = 0; p < 15; p++) lines.push(`Paragraph ${p} words words.`, '')
    for (let k = 0; k < 12; k++) {
      lines.push(`${101 + k}. Item${101 + k} ${WORDS.repeat(1 + (k % 3))}`)
    }
    return lines.join('\n')
  }

  it('never leaves a number on one page and its first line on the next', async () => {
    const split: string[] = []
    for (let filler = 0; filler < 30; filler++) {
      const blob = await buildPdfBlob(doc(filler), 'T')
      const pages = pageTexts(new Uint8Array(await blob.arrayBuffer()))
      expect(pages.length).toBeGreaterThan(1)
      for (let k = 101; k < 113; k++) {
        const marker = pages.findIndex((p) => p.includes(`${k}.`))
        const text = pages.findIndex((p) => p.includes(`Item${k}`))
        if (marker !== text) split.push(`filler ${filler}: ${k}. on page ${marker + 1}, text on ${text + 1}`)
      }
    }
    expect(split).toEqual([])
  }, 60_000)

  it('still flows a first paragraph longer than a page across pages', async () => {
    const md = `1. Item900 ${WORDS.repeat(60)} ENDWORD\n`
    const pages = pageTexts(new Uint8Array(await (await buildPdfBlob(md, 'T')).arrayBuffer()))
    expect(pages.length).toBeGreaterThan(1)
    expect(pages[0]).toContain('1.')
    expect(pages[0]).toContain('Item900')
    expect(pages[pages.length - 1]).toContain('ENDWORD')
  })

  it('keeps an image-first item whole', () => {
    const tree = buildPdfDocument('- ![a](big.png)', 'T', components, bigImages(100, 50))
    const rows = all(tree).filter(
      (e) =>
        e.type === components.View &&
        'wrap' in (e.props as object) &&
        all((e.props as { children?: ReactNode }).children).some((c) => c.type === components.Image),
    )
    expect(rows).toHaveLength(1)
    const head = rows[0]
    expect((head?.props as { wrap?: boolean }).wrap).toBe(false)
  })
})

describe('DOCX images', () => {
  const EMU_PER_PX = 9525

  it('embeds every resolved fixture image under word/media at its pixel size', async () => {
    const zip = await zipOf(await buildDocxBlob(GUIDE, 'T', source()))
    const media = Object.keys(zip.files).filter((f) => f.startsWith('word/media/'))
    expect(media.length).toBeGreaterThanOrEqual(2)
    const xml = await zip.file('word/document.xml')!.async('string')
    expect(xml.match(/<w:drawing>/g)).toHaveLength(3)
    expect(xml).toContain(`cx="${240 * EMU_PER_PX}" cy="${120 * EMU_PER_PX}"`)
    expect(xml).toContain(`cx="${160 * EMU_PER_PX}" cy="${80 * EMU_PER_PX}"`)
    for (const p of PLACEHOLDERS) expect(xml).toContain(p)
  })

  it('scales a wide image to the 6.5-inch content width, keeping its aspect ratio', async () => {
    const doc = buildDocxDocument('![w](big.png)', 'T', docxLib, bigImages(1600, 800))
    const xml = await (await zipOf(await docxLib.Packer.toBlob(doc)))
      .file('word/document.xml')!
      .async('string')
    // 6.5 in at 96 px/in is 624 px.
    expect(xml).toContain(`cx="${624 * EMU_PER_PX}" cy="${312 * EMU_PER_PX}"`)
  })

  it('exports an untitled document with placeholders and no media', async () => {
    const read = fixtureReader()
    const zip = await zipOf(
      await buildDocxBlob(GUIDE, 'T', { docPath: null, store: createLocalImageStore(read) }),
    )
    expect(Object.keys(zip.files).some((f) => f.startsWith('word/media/'))).toBe(false)
    const xml = await zip.file('word/document.xml')!.async('string')
    expect(xml).toContain('[image: Sign in page]')
    expect(read).not.toHaveBeenCalled()
  })
})

describe('HTML images', () => {
  const dataSrcs = (html: string) => html.match(/src="data:image\/png;base64,[A-Za-z0-9+/=]+"/g) ?? []

  it('embeds relative images as data: URIs in both HTML exports', async () => {
    for (const build of [buildHtmlStyled, buildHtmlClean]) {
      const html = await build(GUIDE, 'T', source())
      expect(dataSrcs(html)).toHaveLength(3)
      expect(html).not.toContain('screenshots/clerk')
      expect(html).toContain('[image: Missing shot]')
      expect(html).toContain('[image: Outside]')
      expect(html).toContain('src="https://example.com/logo.png"')
      expect(html).not.toContain('[image: Remote]')
    }
  })

  it('still strips data: images written in the Markdown itself', async () => {
    const html = await buildHtmlClean('<img src="data:image/png;base64,AAAA">', 'T', source())
    expect(html).not.toContain('data:image')
  })

  it('uses [image: alt] for every relative image in an untitled document', async () => {
    const html = await buildHtmlStyled(GUIDE, 'T', {
      docPath: null,
      store: createLocalImageStore(fixtureReader()),
    })
    expect(dataSrcs(html)).toHaveLength(0)
    expect(html).toContain('[image: Sign in page]')
    expect(html).toContain('[image: Second sign in]')
  })
})

describe('Word Document preview', () => {
  it('shows images from blob URLs and [image: alt] where the .docx will', async () => {
    let n = 0
    const store = createLocalImageStore(fixtureReader(), {
      create: () => `blob:test/${++n}`,
      revoke: () => {},
    })
    const out = await buildWordPreview(GUIDE, 'T', DOC_PATH, store)
    expect(out.imageUrls).toHaveLength(3)
    expect(out.html).toContain('src="blob:test/')
    expect(out.html).toContain('[image: Missing shot]')
    expect(out.html).not.toContain('image not found')
    expect(out.docPath).toBe(DOC_PATH)
  })
})

describe('Plain Text', () => {
  it('keeps [image: alt]', () => {
    expect(buildPlainText(GUIDE)).toContain('[image: Sign in page]')
  })
})

describe('shared image cache', () => {
  it('reads each file once across preview builds and every export', async () => {
    const read = fixtureReader()
    const shared = createLocalImageStore(read)
    await buildPdfBlob(GUIDE, 'T', { docPath: DOC_PATH, store: shared })
    const doc = { markdown: GUIDE, filePath: DOC_PATH, images: shared }
    const save = vi.fn(async () => {})
    await exportToPdf(doc, { save })
    await exportToDocx(doc, { save })
    await exportHtmlStyled(doc, { save })
    expect(save).toHaveBeenCalledTimes(3)
    expect(read.mock.calls.filter(([, rel]) => rel === SIGN_IN)).toHaveLength(1)
    expect(read.mock.calls.filter(([, rel]) => rel === SIGN_IN_2)).toHaveLength(1)
  })

  it('reads from disk when the shared cache holds another document', async () => {
    const shared = createLocalImageStore(fixtureReader())
    shared.setDocument('C:\\other\\doc.md')
    const fallback = fixtureReader()
    const bytes = await readThrough(shared, fallback)(DOC_PATH, SIGN_IN)
    expect(bytes.byteLength).toBeGreaterThan(0)
    expect(fallback).toHaveBeenCalledWith(DOC_PATH, SIGN_IN)
  })

  it('still exports when an image read fails', async () => {
    const read = vi.fn<ImageReader>(async () => {
      throw new Error('Image is outside the document folder')
    })
    const save = vi.fn(async () => {})
    const doc = { markdown: GUIDE, filePath: DOC_PATH, images: createLocalImageStore(read) }
    await exportToDocx(doc, { save })
    await exportToPdf(doc, { save })
    expect(save).toHaveBeenCalledTimes(2)
  })
})
