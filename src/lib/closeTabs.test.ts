import { describe, expect, it, vi } from 'vitest'
import { newTab, type Tab } from './tabs'
import {
  removeTabs,
  settleUnsaved,
  tabsToClose,
  unsavedFileNames,
  type CloseScope,
  type UnsavedChoice,
  type UnsavedHandlers,
} from './closeTabs'

// Runs a close the way App.tsx does: pick, settle, remove. Returns null when
// nothing closes.
async function runClose(
  tabs: Tab[],
  activeId: string,
  scope: CloseScope,
  targetId: string,
  handlers: UnsavedHandlers,
): Promise<{ tabs: Tab[]; activeId: string } | null> {
  const closing = tabsToClose(tabs, scope, targetId)
  if (closing.length === 0) return null
  if (!(await settleUnsaved(closing, handlers))) return null
  return removeTabs(tabs, new Set(closing.map((t) => t.id)), activeId, fallback)
}

const fallback = newTab({ id: 'fresh' })

function tab(id: string, opts: Partial<Tab> = {}): Tab {
  return newTab({ id, filePath: `C:\\docs\\${id}.md`, content: id, ...opts })
}

function handlers(choice: UnsavedChoice, saveResults: Record<string, boolean> = {}) {
  const prompt = vi.fn(async (_dirty: Tab[]) => choice)
  const save = vi.fn(async (t: Tab) => saveResults[t.id] ?? true)
  return { prompt, save }
}

const ids = (tabs: Tab[]) => tabs.map((t) => t.id)

describe('tabsToClose', () => {
  const tabs = [tab('a'), tab('b'), tab('c'), tab('d')]

  it('picks one tab, the others, the tabs to the right, or all', () => {
    expect(ids(tabsToClose(tabs, 'tab', 'b'))).toEqual(['b'])
    expect(ids(tabsToClose(tabs, 'others', 'b'))).toEqual(['a', 'c', 'd'])
    expect(ids(tabsToClose(tabs, 'right', 'b'))).toEqual(['c', 'd'])
    expect(ids(tabsToClose(tabs, 'all', ''))).toEqual(['a', 'b', 'c', 'd'])
  })

  it('closes nothing to the right of the last tab or for a tab that is gone', () => {
    expect(tabsToClose(tabs, 'right', 'd')).toEqual([])
    expect(tabsToClose(tabs, 'tab', 'zz')).toEqual([])
    expect(tabsToClose(tabs, 'others', 'zz')).toEqual([])
  })
})

describe('removeTabs', () => {
  const tabs = [tab('a'), tab('b'), tab('c'), tab('d')]

  it('keeps the active tab when it survives', () => {
    expect(removeTabs(tabs, new Set(['a', 'd']), 'b', fallback)).toEqual({
      tabs: [tabs[1], tabs[2]],
      activeId: 'b',
    })
  })

  it('moves to the next tab after a closed active tab, as a single close always did', () => {
    expect(removeTabs(tabs, new Set(['b']), 'b', fallback).activeId).toBe('c')
    expect(removeTabs(tabs, new Set(['d']), 'd', fallback).activeId).toBe('c')
  })

  it('skips over other closed tabs to find the next one', () => {
    expect(removeTabs(tabs, new Set(['b', 'c']), 'b', fallback).activeId).toBe('d')
    expect(removeTabs(tabs, new Set(['c', 'd']), 'd', fallback).activeId).toBe('b')
  })

  it('leaves one fresh Untitled tab when every tab closes', () => {
    expect(removeTabs(tabs, new Set(ids(tabs)), 'b', fallback)).toEqual({
      tabs: [fallback],
      activeId: 'fresh',
    })
    expect(fallback).toMatchObject({ filePath: null, content: '', isDirty: false })
  })
})

describe('Close All Tabs', () => {
  it('closes every clean tab without prompting and leaves one Untitled tab', async () => {
    const tabs = [tab('a'), tab('b'), newTab({ id: 'u' })]
    const h = handlers('cancel')
    const result = await runClose(tabs, 'b', 'all', '', h)
    expect(result).toEqual({ tabs: [fallback], activeId: 'fresh' })
    expect(h.prompt).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
  })

  const mixed = () => [
    tab('a', { isDirty: true }),
    tab('b'),
    newTab({ id: 'u', isDirty: true, content: 'draft' }),
    tab('c', { isDirty: true }),
  ]

  it('asks once, listing only the dirty tabs', async () => {
    const tabs = mixed()
    const h = handlers('discard')
    await runClose(tabs, 'b', 'all', '', h)
    expect(h.prompt).toHaveBeenCalledTimes(1)
    const dirty = h.prompt.mock.calls[0][0]
    expect(ids(dirty)).toEqual(['a', 'u', 'c'])
    expect(unsavedFileNames(dirty)).toEqual(['a.md', 'Untitled', 'c.md'])
  })

  it('Cancel closes nothing and saves nothing', async () => {
    const h = handlers('cancel')
    expect(await runClose(mixed(), 'b', 'all', '', h)).toBeNull()
    expect(h.save).not.toHaveBeenCalled()
  })

  it("Don't Save closes everything without saving", async () => {
    const h = handlers('discard')
    expect(await runClose(mixed(), 'b', 'all', '', h)).toEqual({
      tabs: [fallback],
      activeId: 'fresh',
    })
    expect(h.save).not.toHaveBeenCalled()
  })

  it('Save All saves each dirty tab in order, then closes everything', async () => {
    const h = handlers('save')
    expect(await runClose(mixed(), 'b', 'all', '', h)).toEqual({
      tabs: [fallback],
      activeId: 'fresh',
    })
    expect(h.save.mock.calls.map(([t]) => t.id)).toEqual(['a', 'u', 'c'])
  })

  it('Save All stops at a cancelled Save As and closes nothing', async () => {
    const h = handlers('save', { u: false })
    expect(await runClose(mixed(), 'b', 'all', '', h)).toBeNull()
    expect(h.save.mock.calls.map(([t]) => t.id)).toEqual(['a', 'u'])
  })

  it('Save All stops at a failed save and closes nothing', async () => {
    const h = handlers('save', { a: false })
    expect(await runClose(mixed(), 'b', 'all', '', h)).toBeNull()
    expect(h.save.mock.calls.map(([t]) => t.id)).toEqual(['a'])
  })

  it('a prompt that fails counts as Cancel', async () => {
    const h = handlers('discard')
    h.prompt.mockRejectedValueOnce(new Error('no dialog'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await runClose(mixed(), 'b', 'all', '', h)).toBeNull()
    expect(h.save).not.toHaveBeenCalled()
    errors.mockRestore()
  })
})

describe('Close Others', () => {
  it('keeps only the target tab and makes it active', async () => {
    const tabs = [tab('a'), tab('b'), tab('c')]
    const h = handlers('cancel')
    expect(await runClose(tabs, 'c', 'others', 'b', h)).toEqual({
      tabs: [tabs[1]],
      activeId: 'b',
    })
    expect(h.prompt).not.toHaveBeenCalled()
  })

  it('does not prompt about the target tab being dirty', async () => {
    const tabs = [tab('a'), tab('b', { isDirty: true }), tab('c', { isDirty: true })]
    const h = handlers('discard')
    const result = await runClose(tabs, 'b', 'others', 'b', h)
    expect(ids(h.prompt.mock.calls[0][0])).toEqual(['c'])
    expect(result).toEqual({ tabs: [tabs[1]], activeId: 'b' })
  })

  it('Cancel keeps every tab', async () => {
    const tabs = [tab('a', { isDirty: true }), tab('b')]
    expect(await runClose(tabs, 'b', 'others', 'b', handlers('cancel'))).toBeNull()
  })
})

describe('Close Tabs to the Right', () => {
  it('closes only the tabs after the target', async () => {
    const tabs = [tab('a'), tab('b'), tab('c'), tab('d')]
    const result = await runClose(tabs, 'a', 'right', 'b', handlers('cancel'))
    expect(result).toEqual({ tabs: [tabs[0], tabs[1]], activeId: 'a' })
  })

  it('moves to the target when the active tab was to its right', async () => {
    const tabs = [tab('a'), tab('b'), tab('c'), tab('d')]
    const result = await runClose(tabs, 'd', 'right', 'b', handlers('cancel'))
    expect(result?.activeId).toBe('b')
  })

  it('prompts only about dirty tabs to the right', async () => {
    const tabs = [tab('a', { isDirty: true }), tab('b'), tab('c', { isDirty: true })]
    const h = handlers('save')
    const result = await runClose(tabs, 'a', 'right', 'b', h)
    expect(ids(h.prompt.mock.calls[0][0])).toEqual(['c'])
    expect(h.save.mock.calls.map(([t]) => t.id)).toEqual(['c'])
    expect(ids(result!.tabs)).toEqual(['a', 'b'])
  })

  it('does nothing from the last tab', async () => {
    const tabs = [tab('a'), tab('b')]
    expect(await runClose(tabs, 'a', 'right', 'b', handlers('discard'))).toBeNull()
  })
})

describe('Close (one tab)', () => {
  it('closing the last tab leaves one Untitled tab, like Close All', async () => {
    const tabs = [tab('a', { isDirty: true })]
    const result = await runClose(tabs, 'a', 'tab', 'a', handlers('discard'))
    expect(result).toEqual({ tabs: [fallback], activeId: 'fresh' })
  })
})
