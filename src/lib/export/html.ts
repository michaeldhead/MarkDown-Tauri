import type { ElementContent } from 'hast'
import {
  renderMarkdownSwappingImages,
  renderMarkdownWithLocalImages,
  wrapAsCleanHtml,
  wrapAsStyledHtml,
} from '../preview'
import type { LocalImageStore } from '../localImages'
import { blobToDataUrl, imagePlaceholder, type ImageSource } from './images'

/** The `[image: alt]` text that replaces an image an export can't embed. */
export function imagePlaceholderNode(alt: string): ElementContent {
  return { type: 'text', value: imagePlaceholder(alt) }
}

/**
 * Sanitized HTML for a file export, with every image linked by a path relative
 * to the document embedded as a base64 `data:` URI, so the page stands alone.
 * Images that can't be read (missing, outside the folder, or any relative
 * image in an untitled document) become `[image: alt]`. Remote images keep
 * their URL.
 */
export async function renderMarkdownForExport(
  markdown: string,
  images?: ImageSource,
): Promise<string> {
  const docPath = images?.docPath ?? null
  const store = docPath === null ? null : images!.store
  store?.setDocument(docPath)
  const dataUrls = new Map<string, Promise<string | null>>()
  const { html } = await renderMarkdownSwappingImages(markdown, {
    src: (relPath) => {
      if (!store) return Promise.resolve(null)
      let url = dataUrls.get(relPath)
      if (!url) {
        url = store.read(relPath).then((blob) => (blob ? blobToDataUrl(blob) : null))
        dataUrls.set(relPath, url)
      }
      return url
    },
    missing: imagePlaceholderNode,
  })
  return html
}

export async function buildHtmlStyled(
  markdown: string,
  title: string,
  images?: ImageSource,
): Promise<string> {
  return wrapAsStyledHtml(await renderMarkdownForExport(markdown, images), title)
}

export async function buildHtmlClean(
  markdown: string,
  title: string,
  images?: ImageSource,
): Promise<string> {
  return wrapAsCleanHtml(await renderMarkdownForExport(markdown, images), title)
}

export type HtmlPreview = { html: string; imageUrls: string[]; docPath: string | null }

/**
 * Web Page tab of the Export Preview Panel: the same page as the export, but
 * with relative images swapped for blob URLs from `store`. Never save this
 * output; its blob URLs die with the store.
 */
export async function buildHtmlPreview(
  markdown: string,
  title: string,
  styled: boolean,
  docPath: string | null,
  store: LocalImageStore,
): Promise<HtmlPreview> {
  const { html, imageUrls } = await renderMarkdownWithLocalImages(markdown, docPath, store)
  const page = styled ? wrapAsStyledHtml(html, title) : wrapAsCleanHtml(html, title)
  return { html: page, imageUrls, docPath }
}
