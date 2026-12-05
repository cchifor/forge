/**
 * The bridge from live frames to TanStack Query and to `useLiveRefresh` stores.
 *
 * **Which consumers a hint reaches.** A query whose key starts with the scope,
 * whose observers' `meta.live` lists the topic, and whose declared ids meet the
 * hint's (or either side names none). `live` is read from the observers'
 * options, never from the cache entry's: an imperative `fetchQuery` replaces
 * the entry's options, `meta` included. A query without observers is judged by
 * its entry's `meta`.
 *
 * **What a hint does to it.**
 * - A query is polling when one of its enabled observers' `refetchInterval`
 *   resolves to a number and the tab is visible, or that observer polls in the
 *   background too. A polling query is read again, through that observer: the
 *   same options and the same request as its next poll.
 * - A query that would poll but whose tab is hidden is only marked stale.
 * - A query that does not poll (no interval, or its gate is closed) is left
 *   alone, unless it declared `reconcile: true`.
 * - A query with no enabled observer is only marked stale.
 *
 * **When.** Each consumer has a trailing debounce (250 ms, at most 2 s after
 * the first hint of a burst), and its hint-driven reads are at least
 * `minSpacingMs` (5 s) apart: hints within that spacing collapse into one read.
 * A consumer already reading is marked dirty and read again after that read
 * ends; nothing is cancelled.
 *
 * **`hello` and `gap`.** Only consumers that declared `reconcile: true` read
 * again (on `gap` at a random moment within its spread). A poller whose gate
 * is closed is never taken for such a consumer.
 */
import {
  focusManager,
  partialMatchKey,
  type Query,
  type QueryClient,
  type QueryKey,
  type QueryObserver,
} from '@tanstack/vue-query'

import { liveOf, type LiveDeclaration } from './liveQuery'

export type ReadCause = 'hint' | 'hello' | 'gap'

/** A store that is not one query: what `useLiveRefresh` registers. */
export interface LiveRefresher {
  topics: readonly string[]
  ids?: readonly string[]
  /** Re-read on `hello` and `gap`, and on hints while not polling. */
  reconcile?: boolean
  /** Read the store again; a returned promise marks the read in flight. */
  refresh: () => unknown
  /** Whether the store polls right now. Default: always. */
  polling?: () => boolean
}

const refreshers = new Map<number, LiveRefresher>()
let nextRefresher = 0

/** Register a store with whichever live source runs; returns its removal. */
export function registerRefresher(refresher: LiveRefresher): () => void {
  const id = nextRefresher++
  refreshers.set(id, refresher)
  return () => {
    refreshers.delete(id)
  }
}

export interface BridgeOptions {
  queryClient: QueryClient
  /** The query-key prefix of the current tenant, or `[]`. */
  scope: () => QueryKey
  /** Least time between two hint-driven reads of one consumer. Default 5 000 ms. */
  minSpacingMs?: number
  /** Trailing debounce of a consumer's hints. Default 250 ms. */
  debounceMs?: number
  /** Longest a burst of hints delays a read. Default 2 000 ms. */
  maxDebounceMs?: number
  /** Each read the bridge starts, for telemetry. */
  onRead?: (cause: ReadCause) => void
}

export interface Bridge {
  hint(topic: string, ids?: readonly string[]): void
  /** `hello` (no spread) or `gap` (reads spread over `spreadMs`): reconciling consumers only. */
  reconcile(cause: 'hello' | 'gap', spreadMs?: number): void
  /** Drop every pending read: the scope changed or the stream stopped. */
  reset(): void
  dispose(): void
}

interface Slot {
  timer: ReturnType<typeof setTimeout> | null
  firstAt: number | null
  lastReadAt: number
  dirty: boolean
  reconcile: boolean
  cause: ReadCause
  inFlight: boolean
}

type Mode = 'read' | 'stale' | 'skip'

const enabledOf = (observer: QueryObserver, query: Query) => {
  const enabled = observer.options.enabled as unknown
  return (typeof enabled === 'function' ? enabled(query) : enabled) !== false
}

const intervalOf = (observer: QueryObserver, query: Query) => {
  const interval = observer.options.refetchInterval as unknown
  const value = typeof interval === 'function' ? interval(query) : interval
  return typeof value === 'number' && value > 0 && Number.isFinite(value) ? value : null
}

const idsMeet = (declared?: readonly string[], hinted?: readonly string[]) =>
  !declared?.length || !hinted?.length || declared.some((id) => hinted.includes(id))

function declarationsOf(query: Query): LiveDeclaration[] {
  const observers = query.observers as unknown as QueryObserver[]
  if (observers.length === 0) {
    const live = liveOf(query.meta)
    return live ? [live] : []
  }
  return observers.map((observer) => liveOf(observer.options.meta)).filter((d) => d !== undefined)
}

/** The observer a read goes through, and whether the query reads, goes stale or is left alone. */
function judge(query: Query, reconcile: boolean): { mode: Mode; observer?: QueryObserver } {
  const observers = (query.observers as unknown as QueryObserver[]).filter((o) => enabledOf(o, query))
  if (observers.length === 0) return { mode: 'stale' }
  const pollers = observers.filter((o) => intervalOf(o, query) !== null)
  const background = pollers.find((o) => o.options.refetchIntervalInBackground)
  if (background) return { mode: 'read', observer: background }
  const visible = focusManager.isFocused()
  if (pollers.length > 0) return visible ? { mode: 'read', observer: pollers[0] } : { mode: 'stale' }
  if (reconcile) return visible ? { mode: 'read', observer: observers[0] } : { mode: 'stale' }
  return { mode: 'skip' }
}

export function createBridge(options: BridgeOptions): Bridge {
  const { queryClient } = options
  const minSpacingMs = options.minSpacingMs ?? 5000
  const debounceMs = options.debounceMs ?? 250
  const maxDebounceMs = options.maxDebounceMs ?? 2000
  const slots = new Map<string, Slot>()
  let generation = 0

  const inScope = (query: Query) => partialMatchKey(query.queryKey, options.scope())

  const slotOf = (key: string): Slot => {
    let slot = slots.get(key)
    if (!slot) {
      slot = {
        timer: null,
        firstAt: null,
        lastReadAt: Number.NEGATIVE_INFINITY,
        dirty: false,
        reconcile: false,
        cause: 'hint',
        inFlight: false,
      }
      slots.set(key, slot)
    }
    return slot
  }

  const markStale = (query: Query) =>
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'none' })

  const schedule = (key: string, slot: Slot, delay = 0) => {
    const now = Date.now()
    if (slot.firstAt === null) slot.firstAt = now
    const due = Math.max(
      Math.min(now + debounceMs, slot.firstAt + maxDebounceMs),
      now + delay,
      slot.lastReadAt + minSpacingMs,
    )
    if (slot.timer !== null) clearTimeout(slot.timer)
    const at = generation
    slot.timer = setTimeout(() => {
      if (at === generation) fire(key)
    }, due - now)
  }

  const fire = (key: string) => {
    const slot = slots.get(key)
    if (!slot) return
    slot.timer = null
    slot.firstAt = null
    if (key.startsWith('q:')) fireQuery(key, slot)
    else fireRefresher(key, slot)
  }

  const fireQuery = (key: string, slot: Slot) => {
    const query = queryClient.getQueryCache().get(key.slice(2))
    if (!query || !inScope(query)) {
      slots.delete(key)
      return
    }
    const { mode, observer } = judge(query, slot.reconcile)
    slot.reconcile = false
    if (mode === 'stale') markStale(query)
    if (mode !== 'read' || !observer) return
    if (query.state.fetchStatus !== 'idle') {
      slot.dirty = true
      return
    }
    slot.lastReadAt = Date.now()
    options.onRead?.(slot.cause)
    void observer.refetch({ cancelRefetch: false })
  }

  const fireRefresher = (key: string, slot: Slot) => {
    const refresher = refreshers.get(Number(key.slice(2)))
    if (!refresher) {
      slots.delete(key)
      return
    }
    const polling = refresher.polling?.() ?? true
    const reconcile = slot.reconcile
    slot.reconcile = false
    if (!(polling || reconcile) || !focusManager.isFocused()) return
    if (slot.inFlight) {
      slot.dirty = true
      return
    }
    slot.lastReadAt = Date.now()
    options.onRead?.(slot.cause)
    const at = generation
    let result: unknown
    try {
      result = refresher.refresh()
    } catch (err) {
      console.warn('live refresh threw', err)
      return
    }
    if (!(result instanceof Promise)) return
    slot.inFlight = true
    result
      .catch(() => {})
      .finally(() => {
        slot.inFlight = false
        if (at === generation && slot.dirty) {
          slot.dirty = false
          schedule(key, slot)
        }
      })
  }

  // A query read while another read was in flight is read again once it ends.
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    const key = 'q:' + event.query.queryHash
    if (event.type === 'removed') {
      const slot = slots.get(key)
      if (slot?.timer) clearTimeout(slot.timer)
      slots.delete(key)
      return
    }
    if (event.type !== 'updated') return
    const slot = slots.get(key)
    if (!slot?.dirty || event.query.state.fetchStatus !== 'idle') return
    slot.dirty = false
    schedule(key, slot)
  })

  const offer = (key: string, cause: ReadCause, reconcile: boolean, delay = 0) => {
    const slot = slotOf(key)
    slot.cause = cause
    slot.reconcile ||= reconcile
    schedule(key, slot, delay)
  }

  const reset = () => {
    generation += 1
    for (const slot of slots.values()) if (slot.timer !== null) clearTimeout(slot.timer)
    slots.clear()
  }

  return {
    hint(topic, ids) {
      for (const query of queryClient.getQueryCache().getAll()) {
        if (!inScope(query)) continue
        const matching = declarationsOf(query).filter((d) => d.topics.includes(topic) && idsMeet(d.ids, ids))
        if (matching.length === 0) continue
        const reconcile = matching.some((d) => d.reconcile === true)
        const { mode } = judge(query, reconcile)
        if (mode === 'stale') markStale(query)
        else if (mode === 'read') offer('q:' + query.queryHash, 'hint', reconcile)
      }
      for (const [id, refresher] of refreshers) {
        if (refresher.topics.includes(topic) && idsMeet(refresher.ids, ids)) {
          offer('r:' + id, 'hint', refresher.reconcile === true)
        }
      }
    },
    reconcile(cause, spreadMs = 0) {
      const delay = () => (spreadMs > 0 ? Math.random() * spreadMs : 0)
      for (const query of queryClient.getQueryCache().getAll()) {
        if (!inScope(query)) continue
        if (!declarationsOf(query).some((d) => d.reconcile === true)) continue
        const { mode } = judge(query, true)
        if (mode === 'stale') markStale(query)
        else if (mode === 'read') offer('q:' + query.queryHash, cause, true, delay())
      }
      for (const [id, refresher] of refreshers) {
        if (refresher.reconcile === true) offer('r:' + id, cause, true, delay())
      }
    },
    reset,
    dispose() {
      reset()
      unsubscribe()
    },
  }
}
