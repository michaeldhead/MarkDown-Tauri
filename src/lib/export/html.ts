import {
  renderMarkdown,
  renderMarkdownWithLocalImages,
  wrapAsCleanHtml,
  wrapAsStyledHtml,
} from '../preview'
import type { LocalImageStore } from '../localImages'

export async function buildHtmlStyled(
  markdown: string,
  title: string,
): Promise<string> {
  return wrapAsStyledHtml(await renderMarkdown(markdown), title)
}

export async function buildHtmlClean(
  markdown: string,
  title: string,
): Promise<string> {
  return wrapAsCleanHtml(await renderMarkdown(markdown), title)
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
