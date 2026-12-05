import { cloneElement, type ReactElement, type ReactNode } from 'react'
import type {
  Document,
  DocumentProps,
  Image,
  Link,
  Page,
  Text,
  View,
} from '@react-pdf/renderer'
import type { List, ListItem, Nodes, Table } from 'mdast'
import { parseMarkdown, walk } from './parse'
import { stripTags } from './htmlText'
import {
  embeddedImage,
  fitSize,
  imagePlaceholder,
  loadExportImages,
  type ExportImage,
  type ExportImages,
  type ImageSource,
  type ImageTarget,
} from './images'
import { flattenPngOnWhite } from './pngFlatten'

export interface PdfComponents {
  Document: typeof Document
  Page: typeof Page
  View: typeof View
  Text: typeof Text
  Link: typeof Link
  Image: typeof Image
}

type Style = Record<string, string | number>
type Definitions = Map<string, string>

interface Ctx {
  bold: boolean
  italic: boolean
  strike: boolean
}

interface Env {
  c: PdfComponents
  defs: Definitions
  images: ExportImages
  // Width (pt) available to a block here, so images fit lists, quotes and cells.
  width: number
  // Text color override: muted in blockquotes, white in the table header.
  color?: string
}

const BLUE = '#1D4ED8'
const GRAY = '#F3F4F6'
const RULE = '#D1D5DB'
const MUTED = '#6B7280'

// US Letter is 612 x 792 pt; the page has a 72 pt margin all round.
const PAGE_PADDING = 72
const CONTENT_WIDTH = 612 - 2 * PAGE_PADDING
const CONTENT_HEIGHT = 792 - 2 * PAGE_PADDING
// Images are never split, so one taller than the page is shrunk to fit.
const MAX_IMAGE_HEIGHT = CONTENT_HEIGHT - 20
// CSS pixels are 1/96 in; PDF points are 1/72 in.
const PT_PER_PX = 72 / 96

// react-pdf embeds PNG and JPEG; anything else is re-encoded as PNG. PNG
// transparency is flattened onto the white page first, so pdfkit doesn't
// decode every screenshot synchronously (see pngFlatten.ts).
const PDF_IMAGES: ImageTarget = {
  id: 'pdf',
  accept: new Set(['png', 'jpg']),
  async prepare(image) {
    if (image.format !== 'png') return image
    const data = await flattenPngOnWhite(image.data)
    if (data === image.data) return image
    return { ...image, data, blob: new Blob([data as Uint8Array<ArrayBuffer>], { type: 'image/png' }) }
  },
}

const PAGE: Style = {
  padding: PAGE_PADDING,
  fontFamily: 'Helvetica',
  fontSize: 11,
  color: '#1F2937',
}
const BLOCK: Style = { marginBottom: 10 }
const BODY_LINE_HEIGHT = 1.6
const PARAGRAPH: Style = { ...BLOCK, lineHeight: BODY_LINE_HEIGHT }
const HEADINGS: Style[] = [
  {
    ...BLOCK,
    fontSize: 24,
    fontFamily: 'Helvetica-Bold',
    color: BLUE,
    paddingBottom: 4,
  },
  { ...BLOCK, fontSize: 20, fontFamily: 'Helvetica-Bold' },
  { ...BLOCK, fontSize: 16, fontFamily: 'Helvetica-Bold' },
  { ...BLOCK, fontSize: 13, fontFamily: 'Helvetica-Bold' },
]
const H1_RULE: Style = {
  borderBottomWidth: 1,
  borderBottomColor: BLUE,
  marginBottom: 10,
}
const INLINE_CODE: Style = {
  fontFamily: 'Courier',
  backgroundColor: GRAY,
  color: '#991B1B',
}
const CODE_BOX: Style = {
  ...BLOCK,
  backgroundColor: GRAY,
  padding: 8,
  borderRadius: 3,
}
const CODE_LABEL: Style = { fontSize: 8, color: MUTED, marginBottom: 4 }
const CODE_TEXT: Style = { fontFamily: 'Courier', fontSize: 9.5 }
const QUOTE_BORDER = 3
const QUOTE_PADDING = 10
const QUOTE: Style = {
  ...BLOCK,
  borderLeftWidth: QUOTE_BORDER,
  borderLeftColor: RULE,
  paddingLeft: QUOTE_PADDING,
}
const MARKER_WIDTH = 24
const NESTED_INDENT = 12
const LIST_ITEM: Style = { marginBottom: 4 }
const LIST_HEAD: Style = { flexDirection: 'row' }
const LIST_MARKER: Style = { width: MARKER_WIDTH }
// A marker beside a paragraph uses the paragraph's line height, so the two
// lines are the same height and fit, or don't fit, a page together.
const LIST_MARKER_LINE: Style = { width: MARKER_WIDTH, lineHeight: BODY_LINE_HEIGHT }
const LIST_BODY: Style = { flex: 1 }
const LIST_REST: Style = { marginLeft: MARKER_WIDTH }
const LIST_NESTED: Style = { ...BLOCK, marginLeft: NESTED_INDENT }
const IMAGE: Style = { marginBottom: 10 }
const RULE_STYLE: Style = {
  borderBottomWidth: 1,
  borderBottomColor: RULE,
  marginVertical: 12,
}
const LINK: Style = { color: BLUE, textDecoration: 'underline' }
const ROW: Style = { flexDirection: 'row' }
const CELL_PADDING = 4
const CELL_BORDER = 0.5
const CELL: Style = {
  flex: 1,
  padding: CELL_PADDING,
  borderWidth: CELL_BORDER,
  borderColor: RULE,
}
const HEADER_CELL: Style = { ...CELL, backgroundColor: BLUE }

const SAFE_URL = /^(https?|mailto):/i

function collectDefinitions(root: Nodes): Definitions {
  const defs: Definitions = new Map()
  walk(root, (node) => {
    if (node.type === 'definition') defs.set(node.identifier, node.url)
  })
  return defs
}

function fontFor(ctx: Ctx): string {
  if (ctx.bold && ctx.italic) return 'Helvetica-BoldOblique'
  if (ctx.bold) return 'Helvetica-Bold'
  if (ctx.italic) return 'Helvetica-Oblique'
  return 'Helvetica'
}

function run(
  env: Env,
  text: string,
  ctx: Ctx,
  key: string,
  code = false,
): ReactElement {
  const { Text } = env.c
  const style: Style = code ? { ...INLINE_CODE } : { fontFamily: fontFor(ctx) }
  if (ctx.strike) style.textDecoration = 'line-through'
  return (
    <Text key={key} style={style}>
      {text}
    </Text>
  )
}

function inlineRuns(
  nodes: Nodes[],
  env: Env,
  ctx: Ctx,
  prefix: string,
): ReactElement[] {
  return nodes.flatMap((n, i) => inline(n, env, ctx, `${prefix}-${i}`))
}

function childRuns(node: Nodes, env: Env, ctx: Ctx, key: string): ReactElement[] {
  if (!('children' in node)) return []
  return inlineRuns(node.children as Nodes[], env, ctx, key)
}

function linkRuns(
  node: Nodes,
  url: string | undefined,
  env: Env,
  ctx: Ctx,
  key: string,
): ReactElement[] {
  const runs = childRuns(node, env, ctx, key)
  if (!url || !SAFE_URL.test(url)) return runs
  const { Link } = env.c
  return [
    <Link key={key} src={url} style={LINK}>
      {runs}
    </Link>,
  ]
}

function inline(node: Nodes, env: Env, ctx: Ctx, key: string): ReactElement[] {
  switch (node.type) {
    case 'text':
      return [run(env, node.value, ctx, key)]
    case 'inlineCode':
      return [run(env, node.value, ctx, key, true)]
    case 'break':
      return [run(env, '\n', ctx, key)]
    case 'html':
      return [run(env, stripTags(node.value), ctx, key)]
    case 'image':
    case 'imageReference':
      return [run(env, imagePlaceholder(node.alt ?? ''), ctx, key)]
    case 'strong':
      return childRuns(node, env, { ...ctx, bold: true }, key)
    case 'emphasis':
      return childRuns(node, env, { ...ctx, italic: true }, key)
    case 'delete':
      return childRuns(node, env, { ...ctx, strike: true }, key)
    case 'link':
      return linkRuns(node, node.url, env, ctx, key)
    case 'linkReference':
      return linkRuns(node, env.defs.get(node.identifier), env, ctx, key)
    default:
      return childRuns(node, env, ctx, key)
  }
}

function textBlock(
  env: Env,
  nodes: Nodes[],
  ctx: Ctx,
  style: Style,
  key: string,
): ReactElement {
  const { Text } = env.c
  const merged = env.color ? { ...style, color: env.color } : style
  return (
    <Text key={key} style={merged}>
      {inlineRuns(nodes, env, ctx, key)}
    </Text>
  )
}

function imageBlock(env: Env, image: ExportImage, key: string): ReactElement {
  const { Image } = env.c
  const size = fitSize(
    image.width * PT_PER_PX,
    image.height * PT_PER_PX,
    env.width,
    MAX_IMAGE_HEIGHT,
  )
  return <Image key={key} src={image.blob} style={{ ...IMAGE, ...size }} />
}

function isBlank(node: Nodes): boolean {
  return node.type === 'break' || (node.type === 'text' && node.value.trim() === '')
}

/**
 * A paragraph (or table cell) as blocks: text runs in `Text`, with each
 * embeddable image it holds directly as its own `Image` block between them.
 * Images react-pdf can't hold inside text, nested in links or emphasis, or
 * not embeddable stay `[image: alt]`. Without images this is one `Text`.
 */
function flowBlocks(
  env: Env,
  nodes: Nodes[],
  ctx: Ctx,
  style: Style,
  key: string,
): ReactElement[] {
  const images = nodes.map((n) => embeddedImage(n, env.defs, env.images))
  if (images.every((img) => img === undefined)) {
    return [textBlock(env, nodes, ctx, style, key)]
  }
  const out: ReactElement[] = []
  let pending: Nodes[] = []
  const flush = () => {
    if (pending.some((n) => !isBlank(n))) {
      out.push(textBlock(env, pending, ctx, style, `${key}-${out.length}`))
    }
    pending = []
  }
  nodes.forEach((node, i) => {
    const image = images[i]
    if (!image) {
      pending.push(node)
      return
    }
    flush()
    out.push(imageBlock(env, image, `${key}-${out.length}`))
  })
  flush()
  return out
}

function blocks(
  nodes: Nodes[],
  env: Env,
  ctx: Ctx,
  prefix: string,
): ReactElement[] {
  return nodes.flatMap((n, i) => block(n, env, ctx, `${prefix}-${i}`))
}

function tableBlock(node: Table, env: Env, ctx: Ctx, key: string): ReactElement {
  const { View } = env.c
  const columns = Math.max(1, ...node.children.map((r) => r.children.length))
  const cellWidth = env.width / columns - 2 * (CELL_PADDING + CELL_BORDER)
  return (
    <View key={key} style={BLOCK}>
      {node.children.map((row, r) => (
        <View key={`${key}-${r}`} style={ROW}>
          {row.children.map((cell, i) => {
            const head = r === 0
            const cellKey = `${key}-${r}-${i}`
            const cellCtx = head ? { ...ctx, bold: true } : ctx
            const cellEnv = { ...env, width: cellWidth, color: head ? '#FFFFFF' : env.color }
            return (
              <View key={cellKey} style={head ? HEADER_CELL : CELL}>
                {flowBlocks(cellEnv, cell.children, cellCtx, {}, `${cellKey}-t`)}
              </View>
            )
          })}
        </View>
      ))}
    </View>
  )
}

function listMarker(list: List, item: ListItem, i: number): string {
  let marker = list.ordered ? `${(list.start ?? 1) + i}.` : '•'
  if (item.checked != null) {
    const box = item.checked ? '☑' : '☐'
    marker = list.ordered ? `${marker} ${box}` : box
  }
  return marker
}

/**
 * One list item. The marker and the item's first block sit in a head row; the
 * rest of the item follows, indented to match. react-pdf splits a row's
 * children independently, so the head is built so that the marker can't stay
 * on one page while the first line moves to the next:
 * - first block a paragraph: the marker gets the paragraph's line height and
 *   the paragraph may split after any line (orphans and widows of 1), so the
 *   marker and the first line fit, or move, together;
 * - first block an image or heading: the head row doesn't wrap at all.
 * Other first blocks (code, quote, table, nested list) keep a breakable row.
 */
function listItemBlock(
  list: List,
  item: ListItem,
  i: number,
  env: Env,
  ctx: Ctx,
  key: string,
): ReactElement {
  const { View, Text } = env.c
  const body: ReactElement[] = item.children.flatMap((child, j) =>
    child.type === 'list'
      ? [listBlock(child, env, ctx, `${key}-${j}`, true)]
      : block(child, env, ctx, `${key}-${j}`),
  )
  const [first, ...rest] = body
  const firstNode = item.children[0]
  const textFirst = firstNode?.type === 'paragraph' && first?.type === Text
  const atomicFirst =
    first !== undefined &&
    !textFirst &&
    (first.type === env.c.Image || firstNode?.type === 'heading')
  const head =
    textFirst && first
      ? cloneElement(first as ReactElement<{ orphans?: number; widows?: number }>, {
          orphans: 1,
          widows: 1,
        })
      : first
  // react-pdf reads `'wrap' in props`, so a `wrap={undefined}` would also
  // forbid wrapping. Pass the prop only to forbid it.
  const headProps = atomicFirst ? { wrap: false } : {}
  return (
    <View key={key} style={LIST_ITEM}>
      <View style={LIST_HEAD} {...headProps}>
        <Text style={textFirst ? LIST_MARKER_LINE : LIST_MARKER}>
          {listMarker(list, item, i)}
        </Text>
        <View style={LIST_BODY}>{head}</View>
      </View>
      {rest.length > 0 ? <View style={LIST_REST}>{rest}</View> : null}
    </View>
  )
}

function listBlock(
  node: List,
  env: Env,
  ctx: Ctx,
  key: string,
  nested: boolean,
): ReactElement {
  const { View } = env.c
  const width = (nested ? env.width - NESTED_INDENT : env.width) - MARKER_WIDTH
  const itemEnv = { ...env, width }
  return (
    <View key={key} style={nested ? LIST_NESTED : BLOCK}>
      {node.children.map((item, i) =>
        listItemBlock(node, item, i, itemEnv, ctx, `${key}-${i}`),
      )}
    </View>
  )
}

function block(node: Nodes, env: Env, ctx: Ctx, key: string): ReactElement[] {
  const { View, Text } = env.c
  switch (node.type) {
    case 'definition':
      return []
    case 'paragraph':
      return flowBlocks(env, node.children, ctx, PARAGRAPH, key)
    case 'heading': {
      const hctx = { ...ctx, bold: true }
      const style = HEADINGS[Math.min(node.depth, 4) - 1]
      if (node.depth !== 1) return [textBlock(env, node.children, hctx, style, key)]
      return [
        <View key={key} style={H1_RULE}>
          {textBlock(
            env,
            node.children,
            hctx,
            { ...style, marginBottom: 0 },
            `${key}-h`,
          )}
        </View>,
      ]
    }
    case 'code': {
      const label: ReactNode = node.lang ? (
        <Text style={CODE_LABEL}>{node.lang}</Text>
      ) : null
      return [
        <View key={key} style={CODE_BOX}>
          {label}
          <Text style={CODE_TEXT}>{node.value}</Text>
        </View>,
      ]
    }
    case 'blockquote':
      return [
        <View key={key} style={QUOTE}>
          {blocks(
            node.children,
            { ...env, color: MUTED, width: env.width - QUOTE_BORDER - QUOTE_PADDING },
            { ...ctx, italic: true },
            key,
          )}
        </View>,
      ]
    case 'list':
      return [listBlock(node, env, ctx, key, false)]
    case 'thematicBreak':
      return [<View key={key} style={RULE_STYLE} />]
    case 'table':
      return [tableBlock(node, env, ctx, key)]
    default:
      if (!('children' in node)) {
        return [textBlock(env, [node], ctx, PARAGRAPH, key)]
      }
      return blocks(node.children as Nodes[], env, ctx, key)
  }
}

export function buildPdfDocument(
  markdown: string,
  title: string,
  components: PdfComponents,
  images: ExportImages = new Map(),
): ReactElement {
  const { Document, Page } = components
  const root = parseMarkdown(markdown)
  const env: Env = {
    c: components,
    defs: collectDefinitions(root),
    images,
    width: CONTENT_WIDTH,
  }
  const ctx: Ctx = { bold: false, italic: false, strike: false }
  return (
    <Document title={title}>
      <Page size="LETTER" style={PAGE}>
        {blocks(root.children, env, ctx, 'b')}
      </Page>
    </Document>
  )
}

/** Reads and decodes the images a PDF of `markdown` embeds. */
export function loadPdfImages(markdown: string, source?: ImageSource): Promise<ExportImages> {
  return loadExportImages(markdown, source, PDF_IMAGES)
}

export async function buildPdfBlob(
  markdown: string,
  title: string,
  images?: ImageSource,
): Promise<Blob> {
  const [lib, embedded] = await Promise.all([
    import('@react-pdf/renderer'),
    loadPdfImages(markdown, images),
  ])
  const doc = buildPdfDocument(markdown, title, lib, embedded)
  return lib.pdf(doc as ReactElement<DocumentProps>).toBlob()
}
