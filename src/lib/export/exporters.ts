import { buildHtmlClean, buildHtmlStyled } from './html'
import { buildPlainText } from './plainText'
import { deriveExportBaseName } from './fileName'
import { buildPdfBlob } from './pdf'
import { buildDocxBlob } from './docx'
import { saveBinaryExport, saveUtf8Export, type SaveFilter } from './save'
import {
  createLocalImageStore,
  readDocumentImage,
  type ImageReader,
  type LocalImageStore,
} from '../localImages'
import type { ImageSource } from './images'

export interface ExportDoc {
  markdown: string
  filePath: string | null
  /**
   * Cache of the document's relative images, shared with the Export Preview
   * Panel so an export reuses what a preview already read. Either way the
   * export reads each image at most once.
   */
  images?: LocalImageStore
}

type Save = (
  defaultName: string,
  filters: SaveFilter[],
  text: string,
) => Promise<void>

type BinarySave = (
  defaultName: string,
  filters: SaveFilter[],
  bytes: Uint8Array,
) => Promise<void>

type HtmlBuild = (markdown: string, title: string, images: ImageSource) => Promise<string>
type TextBuild = (markdown: string) => string
type PdfBuild = (markdown: string, title: string, images: ImageSource) => Promise<Blob>
type DocxBuild = (markdown: string, title: string, images: ImageSource) => Promise<Blob>

interface Deps<B> {
  build?: B
  save?: Save
}

const PDF_FILTERS: SaveFilter[] = [{ name: 'PDF', extensions: ['pdf'] }]
const DOCX_FILTERS: SaveFilter[] = [
  { name: 'Word Document', extensions: ['docx'] },
]
const HTML_FILTERS: SaveFilter[] = [{ name: 'HTML', extensions: ['html', 'htm'] }]
const TEXT_FILTERS: SaveFilter[] = [{ name: 'Text', extensions: ['txt'] }]

/**
 * Reads through `shared`'s cache when it holds the same document, and from
 * disk otherwise (or when the cache has nothing). The export's own store keeps
 * the result, so switching documents mid-export can't drop its images.
 */
export function readThrough(
  shared: LocalImageStore,
  fallback: ImageReader = readDocumentImage,
): ImageReader {
  return async (docPath, relPath) => {
    if (shared.documentPath === docPath) {
      const blob = await shared.read(relPath)
      if (blob) return blob.arrayBuffer()
    }
    return fallback(docPath, relPath)
  }
}

async function withImages<T>(doc: ExportDoc, fn: (images: ImageSource) => Promise<T>): Promise<T> {
  const store = createLocalImageStore(doc.images ? readThrough(doc.images) : undefined)
  try {
    return await fn({ docPath: doc.filePath, store })
  } finally {
    store.dispose()
  }
}

async function exportHtml(
  doc: ExportDoc,
  build: HtmlBuild,
  save: Save,
): Promise<void> {
  const base = deriveExportBaseName(doc.markdown, doc.filePath)
  const html = await withImages(doc, (images) => build(doc.markdown, base, images))
  await save(`${base}.html`, HTML_FILTERS, html)
}

export function exportHtmlStyled(
  doc: ExportDoc,
  deps: Deps<HtmlBuild> = {},
): Promise<void> {
  return exportHtml(doc, deps.build ?? buildHtmlStyled, deps.save ?? saveUtf8Export)
}

export function exportHtmlClean(
  doc: ExportDoc,
  deps: Deps<HtmlBuild> = {},
): Promise<void> {
  return exportHtml(doc, deps.build ?? buildHtmlClean, deps.save ?? saveUtf8Export)
}

export async function exportPlainText(
  doc: ExportDoc,
  deps: Deps<TextBuild> = {},
): Promise<void> {
  const build = deps.build ?? buildPlainText
  const save = deps.save ?? saveUtf8Export
  const base = deriveExportBaseName(doc.markdown, doc.filePath)
  await save(`${base}.txt`, TEXT_FILTERS, build(doc.markdown))
}

export async function exportToPdf(
  doc: ExportDoc,
  deps: { build?: PdfBuild; save?: BinarySave } = {},
): Promise<void> {
  const build = deps.build ?? buildPdfBlob
  const save = deps.save ?? saveBinaryExport
  const base = deriveExportBaseName(doc.markdown, doc.filePath)
  const blob = await withImages(doc, (images) => build(doc.markdown, base, images))
  const bytes = new Uint8Array(await blob.arrayBuffer())
  await save(`${base}.pdf`, PDF_FILTERS, bytes)
}

export async function exportToDocx(
  doc: ExportDoc,
  deps: { build?: DocxBuild; save?: BinarySave } = {},
): Promise<void> {
  const build = deps.build ?? buildDocxBlob
  const save = deps.save ?? saveBinaryExport
  const base = deriveExportBaseName(doc.markdown, doc.filePath)
  const blob = await withImages(doc, (images) => build(doc.markdown, base, images))
  const bytes = new Uint8Array(await blob.arrayBuffer())
  await save(`${base}.docx`, DOCX_FILTERS, bytes)
}
