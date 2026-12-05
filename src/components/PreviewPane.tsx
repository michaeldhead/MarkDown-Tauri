import { forwardRef, useEffect, useRef, useState } from 'react'
import { renderMarkdownWithLocalImages } from '../lib/preview'
import { handlePreviewLinkEvent } from '../lib/links'
import { createLocalImageStore } from '../lib/localImages'

type PreviewPaneProps = {
  content: string
  /** The open document's path; relative image links resolve against its folder. */
  filePath: string | null
  onScroll?: (event: React.UIEvent<HTMLDivElement>) => void
  onHeadingClick?: (line: number) => void
  activeSourceLine?: number | null
  /** Called (at most once per frame) after an image loads or fails and the page height may have changed. */
  onLayoutChange?: () => void
}

const HEADING_TAG_RE = /^H[1-6]$/

const PreviewPane = forwardRef<HTMLDivElement, PreviewPaneProps>(function PreviewPane(
  { content, filePath, onScroll, onHeadingClick, activeSourceLine, onLayoutChange },
  ref,
) {
  const [html, setHtml] = useState<string>('')
  const localRef = useRef<HTMLDivElement | null>(null)
  const [imageStore] = useState(() => createLocalImageStore())
  const onLayoutChangeRef = useRef(onLayoutChange)
  onLayoutChangeRef.current = onLayoutChange

  useEffect(() => {
    let cancelled = false
    renderMarkdownWithLocalImages(content, filePath, imageStore)
      .then((out) => {
        if (cancelled) return
        // Revoke the blob URLs the previous render used but this one doesn't.
        imageStore.retainOnly(out.imageUrls)
        setHtml(out.html)
      })
      .catch((err) => {
        if (!cancelled) setHtml(`<pre>Preview error: ${String(err)}</pre>`)
      })
    return () => {
      cancelled = true
    }
  }, [content, filePath, imageStore])

  useEffect(() => () => imageStore.dispose(), [imageStore])

  // Images decode after the HTML commits and change the page height, which
  // moves every scroll-sync anchor below them. `load`/`error` don't bubble, so
  // listen in the capture phase and let the owner re-apply its sync.
  useEffect(() => {
    const container = localRef.current
    if (!container) return
    let frame = 0
    const onImageSettled = (e: Event) => {
      if ((e.target as Element | null)?.tagName !== 'IMG') return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => onLayoutChangeRef.current?.())
    }
    container.addEventListener('load', onImageSettled, true)
    container.addEventListener('error', onImageSettled, true)
    return () => {
      container.removeEventListener('load', onImageSettled, true)
      container.removeEventListener('error', onImageSettled, true)
      cancelAnimationFrame(frame)
    }
  }, [])

  // Apply / move the .preview-heading-active class to the heading whose
  // source line matches the editor's active section. Re-runs when html
  // changes so newly rendered headings get the class.
  useEffect(() => {
    const container = localRef.current
    if (!container) return
    container.querySelectorAll('.preview-heading-active').forEach((el) => {
      el.classList.remove('preview-heading-active')
    })
    if (activeSourceLine == null) return
    const target = container.querySelector(`[data-source-line="${activeSourceLine}"]`)
    if (target) target.classList.add('preview-heading-active')
  }, [activeSourceLine, html])

  const setRefs = (node: HTMLDivElement | null) => {
    localRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }

  const handleLinkEvent = (e: React.MouseEvent<HTMLDivElement>) =>
    handlePreviewLinkEvent(e, { root: e.currentTarget, scrollContainer: e.currentTarget })

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (handleLinkEvent(e)) return
    if (!onHeadingClick) return
    let target: HTMLElement | null = e.target as HTMLElement | null
    while (target && target !== e.currentTarget) {
      if (HEADING_TAG_RE.test(target.tagName)) {
        const raw = target.getAttribute('data-source-line')
        if (raw) {
          const lineNum = parseInt(raw, 10)
          if (!Number.isNaN(lineNum)) onHeadingClick(lineNum)
        }
        return
      }
      target = target.parentElement
    }
  }

  return (
    <div
      ref={setRefs}
      onScroll={onScroll}
      onClick={handleClick}
      onAuxClick={handleLinkEvent}
      onMouseDown={handleLinkEvent}
      className="preview-content"
      style={{
        height: '100%',
        overflowY: 'auto',
        padding: '24px 32px',
        backgroundColor: 'var(--bg-primary)',
        color: 'var(--text-primary)',
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

export default PreviewPane
