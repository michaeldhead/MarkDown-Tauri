import { tabBasename, type Tab } from './tabs'

// The one close path for every way of closing tabs: the tab's ×, middle-click,
// the tab right-click menu (Close, Close Others, Close Tabs to the Right,
// Close All Tabs), File > Close All Tabs, Ctrl+Shift+W and the Command
// Palette. A close runs three steps: tabsToClose picks the tabs,
// settleUnsaved handles the dirty ones (App.tsx supplies the prompt and the
// save), and removeTabs drops them inside a state updater.

/** Which tabs a close command affects, relative to the tab it targets. */
export type CloseScope = 'tab' | 'others' | 'right' | 'all'

/** The answer to the unsaved-changes prompt. */
export type UnsavedChoice = 'save' | 'discard' | 'cancel'

/** The tabs `scope` closes, in tab order. Empty if `targetId` isn't open (except for 'all'). */
export function tabsToClose(tabs: readonly Tab[], scope: CloseScope, targetId: string): Tab[] {
  if (scope === 'all') return [...tabs]
  const idx = tabs.findIndex((t) => t.id === targetId)
  if (idx < 0) return []
  switch (scope) {
    case 'tab':
      return [tabs[idx]]
    case 'others':
      return tabs.filter((t) => t.id !== targetId)
    case 'right':
      return tabs.slice(idx + 1)
  }
}

/**
 * Removes `ids` from `tabs` and picks the tab to show. The active tab stays
 * active if it survives. Otherwise the nearest surviving tab after it wins,
 * then the nearest before it. If nothing survives, `fallback` (a fresh
 * Untitled tab) becomes the only tab. Pass `fallback` in rather than creating
 * it here so a React state updater that runs twice returns the same tab.
 */
export function removeTabs(
  tabs: readonly Tab[],
  ids: ReadonlySet<string>,
  activeId: string,
  fallback: Tab,
): { tabs: Tab[]; activeId: string } {
  const next = tabs.filter((t) => !ids.has(t.id))
  if (next.length === 0) return { tabs: [fallback], activeId: fallback.id }
  if (!ids.has(activeId) && next.some((t) => t.id === activeId)) {
    return { tabs: next, activeId }
  }
  const idx = tabs.findIndex((t) => t.id === activeId)
  const after = tabs.slice(idx + 1).find((t) => !ids.has(t.id))
  const before = tabs
    .slice(0, Math.max(idx, 0))
    .reverse()
    .find((t) => !ids.has(t.id))
  return { tabs: next, activeId: (after ?? before ?? next[0]).id }
}

export type UnsavedHandlers = {
  /** Asks once about every dirty tab. A rejection counts as Cancel. */
  prompt: (dirty: Tab[]) => Promise<UnsavedChoice>
  /** Saves one tab (Save As for an untitled one). False if cancelled or failed. */
  save: (tab: Tab) => Promise<boolean>
}

/**
 * Settles the dirty tabs among `closing` before they close. Returns true if
 * the close may go ahead: nothing was dirty, the user chose Don't Save, or
 * Save All saved every dirty tab. Returns false (close nothing) on Cancel or
 * as soon as one save is cancelled or fails; the tabs after it are not saved.
 */
export async function settleUnsaved(
  closing: readonly Tab[],
  handlers: UnsavedHandlers,
): Promise<boolean> {
  const dirty = closing.filter((t) => t.isDirty)
  if (dirty.length === 0) return true
  let choice: UnsavedChoice
  try {
    choice = await handlers.prompt(dirty)
  } catch (err) {
    console.error('Unsaved-changes prompt failed:', err)
    return false
  }
  if (choice === 'discard') return true
  if (choice !== 'save') return false
  for (const tab of dirty) {
    if (!(await handlers.save(tab))) return false
  }
  return true
}

/** The names the unsaved-changes prompt lists, one per dirty tab. */
export function unsavedFileNames(dirty: readonly Tab[]): string[] {
  return dirty.map(tabBasename)
}
