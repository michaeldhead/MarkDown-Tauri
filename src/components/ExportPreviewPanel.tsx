import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { buildHtmlPreview, type HtmlPreview } from '../lib/export/html'
import type { LocalImageStore } from '../lib/localImages'
import { buildPlainText } from '../lib/export/plainText'
import { deriveExportBaseName } from '../lib/export/fileName'
import { handlePreviewLinkEvent } from '../lib/links'
import { buildPdfBlob } from '../lib/export/pdf'
import { buildWordPreview } from '../lib/export/wordPreview'
import {
  PREVIEW_DEBOUNCE_MS,
  PREVIEW_FORMATS,
  createDebouncer,
  createPreviewCache,
  type PreviewFormat,
} from '../lib/export/previewCache'

type ExportPreviewPanelProps = {
  content: string
  filePath: string | null
  /** The open document's image cache, owned by App and shared with the exports. */
  images: LocalImageStore
  onClose: () => void
  onExport: (format: PreviewFormat) => void
  otherModalOpen: boolean
}

type Built = string | Blob | HtmlPreview

function isHtmlPreview(value: Built): value is HtmlPreview {
  return typeof value === 'object' && !(value instanceof Blob)
}

const WORD_NOTE =
  'Approximate preview - actual Word formatting may differ slightly from what is shown here.'

async function build(
  format: PreviewFormat,
  content: string,
  title: string,
  docPath: string | null,
  images: LocalImageStore,
): Promise<Built> {
  switch (format) {
    case 'pdf':
      return buildPdfBlob(content, title, { docPath, store: images })
    case 'docx':
      return buildWordPreview(content, title, docPath, images)
    case 'html-styled':
      return buildHtmlPreview(content, title, true, docPath, images)
    case 'html-clean':
      return buildHtmlPreview(content, title, false, docPath, images)
    case 'text':
      return buildPlainText(content)
  }
}

const frameStyle = {
  flex: 1,
  width: '100%',
  border: 'none',
  background: '#ffffff',
} as const

// Sandboxed srcDoc iframes can't run scripts, so the parent attaches the link listeners.
function attachLinkHandlers(e: React.SyntheticEvent<HTMLIFrameElement>) {
  const doc = e.currentTarget.contentDocument
  if (!doc) return
  const scrollContainer = doc.scrollingElement ?? doc.documentElement
  const listener = (event: Event) =>
    handlePreviewLinkEvent(event as MouseEvent, { root: doc, scrollContainer })
  for (const type of ['click', 'auxclick', 'mousedown']) doc.addEventListener(type, listener)
}

// Builds depend on the document's folder (its images) as well as its text.
function cacheKey(content: string, docPath: string | null): string {
  return `${docPath ?? ''}\n${content}`
}

export default function ExportPreviewPanel({
  content,
  filePath,
  images: imageStore,
  onClose,
  onExport,
  otherModalOpen,
}: ExportPreviewPanelProps) {
  const [active, setActive] = useState<PreviewFormat>('pdf')
  // `value` is the text, srcDoc or object URL to display for `format`.
  const [shown, setShown] = useState<{ format: PreviewFormat; value: string } | null>(null)
  const [building, setBuilding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const cacheRef = useRef(createPreviewCache<Built>())
  const debouncerRef = useRef(createDebouncer(PREVIEW_DEBOUNCE_MS))
  const mountedRef = useRef(false)
  const activeRef = useRef(active)
  const contentRef = useRef(content)
  const filePathRef = useRef(filePath)
  const tokenRef = useRef(0)
  const requestedRef = useRef<{
    format: PreviewFormat
    content: string
    filePath: string | null
  } | null>(null)
  const urlRef = useRef<string | null>(null)
  const onCloseRef = useRef(onClose)
  const otherModalRef = useRef(otherModalOpen)
  activeRef.current = active
  contentRef.current = content
  filePathRef.current = filePath
  onCloseRef.current = onClose
  otherModalRef.current = otherModalOpen

  const revokeUrl = useCallback(() => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
  }, [])

  const display = useCallback(
    (format: PreviewFormat, value: Built) => {
      if (typeof value === 'string') {
        setShown({ format, value })
        return
      }
      if (isHtmlPreview(value)) {
        // Revoke blob URLs that no shown or cached page can still need.
        imageStore.retainOnly(value.imageUrls)
        setShown({ format, value: value.html })
        return
      }
      revokeUrl()
      urlRef.current = URL.createObjectURL(value)
      setShown({ format, value: urlRef.current })
    },
    [revokeUrl, imageStore],
  )

  const load = useCallback(
    async (format: PreviewFormat, text: string) => {
      const token = ++tokenRef.current
      const docPath = filePathRef.current
      requestedRef.current = { format, content: text, filePath: docPath }
      setError(null)
      const key = cacheKey(text, docPath)
      const cached = cacheRef.current.get(format, key)
      // A cached web page is only reusable for the same document while every
      // blob URL it references is still live.
      const cacheUsable =
        cached !== undefined &&
        (!isHtmlPreview(cached) ||
          (cached.docPath === docPath && cached.imageUrls.every(imageStore.isLive)))
      if (cached !== undefined && cacheUsable) {
        setBuilding(false)
        display(format, cached)
        return
      }
      setBuilding(true)
      const isStale = () =>
        !mountedRef.current ||
        activeRef.current !== format ||
        tokenRef.current !== token
      try {
        const title = deriveExportBaseName(text, docPath)
        const built = await build(format, text, title, docPath, imageStore)
        // A document switch mid-build leaves its images unread; don't keep it.
        if (imageStore.documentPath === docPath) cacheRef.current.set(format, key, built)
        if (isStale()) return
        display(format, built)
        setBuilding(false)
      } catch (err) {
        console.error('Preview build failed:', err)
        if (isStale()) return
        setError('Preview failed. Try editing the document or switching tabs.')
        setBuilding(false)
      }
    },
    [display, imageStore],
  )

  // Open or tab switch: show from cache or build immediately.
  useEffect(() => {
    mountedRef.current = true
    if (active !== 'pdf') {
      revokeUrl()
      setShown(null)
    }
    void load(active, contentRef.current)
  }, [active, load, revokeUrl])

  // Editing or switching files: rebuild only the active tab after the debounce.
  useEffect(() => {
    const req = requestedRef.current
    if (
      req &&
      req.format === activeRef.current &&
      req.content === content &&
      req.filePath === filePath
    ) {
      return
    }
    debouncerRef.current.schedule(() => {
      void load(activeRef.current, contentRef.current)
    })
  }, [content, filePath, load])

  useEffect(() => {
    const debouncer = debouncerRef.current
    const cache = cacheRef.current
    return () => {
      mountedRef.current = false
      debouncer.cancel()
      revokeUrl()
      cache.clear()
    }
  }, [revokeUrl])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !otherModalRef.current &&
        !e.defaultPrevented &&
        !(e.target as Element | null)?.closest?.('.cm-panels')
      ) {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const activeLabel = PREVIEW_FORMATS.find((f) => f.id === active)?.label ?? ''
  const current = shown && shown.format === active ? shown.value : null

  const renderBody = () => {
    if (error) {
      return (
        <div role="alert" style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
          {error}
        </div>
      )
    }
    if (current === null) return null
    switch (active) {
      case 'pdf':
        return <iframe title="PDF preview" src={current} style={frameStyle} />
      case 'docx':
        return (
          <>
            <div
              style={{
                padding: '6px 12px',
                fontSize: 12,
                color: 'var(--text-primary)',
                backgroundColor: 'var(--bg-elevated)',
                borderBottom: '1px solid var(--border)',
              }}
            >
              {WORD_NOTE}
            </div>
            <iframe
              title="Word Document preview"
              sandbox="allow-same-origin"
              srcDoc={current}
              onLoad={attachLinkHandlers}
              style={frameStyle}
            />
          </>
        )
      case 'html-styled':
        return (
          <iframe
            title="Web Page (Styled) preview"
            sandbox="allow-same-origin"
            srcDoc={current}
            onLoad={attachLinkHandlers}
            style={frameStyle}
          />
        )
      case 'html-clean':
        return (
          <iframe
            title="Web Page (Clean) preview"
            sandbox="allow-same-origin"
            srcDoc={current}
            onLoad={attachLinkHandlers}
            style={frameStyle}
          />
        )
      case 'text':
        return (
          <pre
            aria-label="Plain Text preview"
            style={{
              flex: 1,
              margin: 0,
              padding: 12,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              fontFamily: 'Consolas, "Courier New", monospace',
              fontSize: 12,
              color: 'var(--text-primary)',
            }}
          >
            {current}
          </pre>
        )
    }
  }

  return (
    <aside
      role="complementary"
      aria-label="Preview & Export"
      style={{
        width: 'clamp(280px, 35vw, 480px)',
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        borderLeft: '1px solid var(--border)',
        backgroundColor: 'var(--bg-surface)',
        color: 'var(--text-primary)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>Preview &amp; Export</span>
        {building && (
          <Loader2
            role="status"
            aria-label="Generating preview"
            size={14}
            className="animate-spin"
            color="var(--accent)"
          />
        )}
        <button
          type="button"
          aria-label="Close preview panel"
          onClick={onClose}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--text-muted)',
            cursor: 'pointer',
            display: 'flex',
          }}
        >
          <X size={14} />
        </button>
      </div>

      <div
        role="tablist"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 2,
          padding: '6px 8px 0',
          borderBottom: '1px solid var(--border)',
        }}
      >
        {PREVIEW_FORMATS.map((f) => {
          const selected = f.id === active
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActive(f.id)}
              style={{
                background: 'transparent',
                border: 'none',
                borderBottom: `2px solid ${selected ? 'var(--accent)' : 'transparent'}`,
                color: selected ? 'var(--text-primary)' : 'var(--text-muted)',
                fontSize: 12,
                padding: '4px 8px',
                cursor: 'pointer',
                fontWeight: selected ? 600 : 400,
              }}
            >
              {f.label}
            </button>
          )
        })}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {renderBody()}
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 8,
          padding: '10px 12px',
          borderTop: '1px solid var(--border)',
        }}
      >
        <button
          type="button"
          onClick={onClose}
          style={{
            background: 'transparent',
            color: 'var(--text-muted)',
            border: '1px solid var(--border)',
            borderRadius: 4,
            fontSize: 12,
            padding: '4px 12px',
            cursor: 'pointer',
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onExport(active)}
          style={{
            background: 'var(--accent)',
            color: 'var(--bg-primary)',
            border: 'none',
            borderRadius: 4,
            fontSize: 12,
            fontWeight: 600,
            padding: '4px 12px',
            cursor: 'pointer',
          }}
        >
          Export {activeLabel}
        </button>
      </div>
    </aside>
  )
}
