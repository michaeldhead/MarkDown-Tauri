import { describe, expect, it, vi } from 'vitest'
import { exportToDocx } from './exporters'

const MD = '# My Doc\n\nHello.\n'
const doc = { markdown: MD, filePath: 'C:\\x\\file.md' }

describe('exportToDocx', () => {
  it('builds once and saves the blob bytes', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])])
    const build = vi.fn(async () => blob)
    const save = vi.fn(async () => {})
    await exportToDocx(doc, { build, save })
    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith(MD, 'My Doc', {
      docPath: doc.filePath,
      store: expect.objectContaining({ read: expect.any(Function) }),
    })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(
      'My Doc.docx',
      [{ name: 'Word Document', extensions: ['docx'] }],
      new Uint8Array([1, 2, 3, 4]),
    )
    const bytes = (save.mock.calls[0] as unknown[])[2]
    expect(bytes).toBeInstanceOf(Uint8Array)
  })

  it('propagates save errors', async () => {
    const build = vi.fn(async () => new Blob(['x']))
    const save = vi.fn(async () => {
      throw new Error('disk full')
    })
    await expect(exportToDocx(doc, { build, save })).rejects.toThrow('disk full')
  })
})
