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
 * - With no enabled poller, any enabled observer's configured closed gate
 *   holds the query, reconciliation included. An open poller permits a read.
 * - On return to a visible tab, non-polling reconcilers make up skipped reads,
 *   unless a read that started after the hint (a focus refetch, say) has
 *   already updated the data (a `setQueryData` write does not count); polling
 *   consumers wait for their next poll.
 * - A query with no enabled observer is only marked stale.
 *
 * **When.** Each consumer has a trailing debounce (250 ms, at most 2 s after
 * the first hint of a burst), and its hint-driven reads are at least
 * `minSpacingMs` (5 s) apart: hints within that spacing collapse into one read.
 * A consumer already reading is marked dirty and read again after that read
 * ends; nothing is cancelled. A store runs one refresh at a time: neither a
 * `reset()` (an `enabled` toggle) nor a scope switch starts a second beside it.
 *
 * **`hello` and `gap`.** Only consumers that declared `reconcile: true` read
 * again (on `gap` at a random moment within its spread). Without an enabled
 * poller, a configured closed gate holds reconciliation too.
 */
import {
  focusManager,
  hashKey,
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
  /** Bind a store to this instance and its current scope, until removed. */
  registerRefresher(refresher: LiveRefresher): () => void
  hint(topic: string, ids?: readonly string[]): void
  /** `hello` (no spread) or `gap` (reads spread over `spreadMs`): reconciling consumers only. */
  reconcile(cause: 'hello' | 'gap', spreadMs?: number): void
  /** Drop every pending read: the scope changed or the stream stopped. */
  reset(): void
  dispose(): void
}

interface Slot {
  timer: ReturnType<typeof setTimeout> | null
  dueAt: number
  resume: boolean
  /** A hidden hint is made up unless the query's `dataUpdateCount` has passed this; each manual write raises it. */
  resumeAbove: number
  firstAt: number | null
  lastReadAt: number
  dirty: boolean
  reconcile: boolean
  cause: ReadCause
}

interface Registration {
  consumer: LiveRefresher
  scope: string
}

type Mode = 'read' | 'stale' | 'skip'

const enabledOf = (observer: QueryObserver, query: Query) => {
  const enabled = observer.options.enabled as unknown
  return (typeof enabled === 'function' ? enabled(query) : enabled) !== false
}

const enabledObservers = (query: Query) =>
  (query.observers as unknown as QueryObserver[]).filter((o) => enabledOf(o, query))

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
  const observers = enabledObservers(query)
  if (observers.length === 0) return { mode: 'stale' }
  const pollers = observers.filter((o) => intervalOf(o, query) !== null)
  const background = pollers.find((o) => o.options.refetchIntervalInBackground)
  if (background) return { mode: 'read', observer: background }
  const visible = focusManager.isFocused()
  if (pollers.length > 0) return visible ? { mode: 'read', observer: pollers[0] } : { mode: 'stale' }
  // No enabled observer polls: any enabled observer's configured gate holds
  // reconciliation too. Literal false includes vue-query's unwrapped ref gates.
  const gated = observers.some((o) => o.options.refetchInterval !== undefined)
  if (reconcile && !gated) return visible ? { mode: 'read', observer: observers[0] } : { mode: 'stale' }
  return { mode: 'skip' }
}

export function createBridge(options: BridgeOptions): Bridge {
  const { queryClient } = options
  const minSpacingMs = options.minSpacingMs ?? 5000
  const debounceMs = options.debounceMs ?? 250
  const maxDebounceMs = options.maxDebounceMs ?? 2000
  const slots = new Map<string, Slot>()
  const refreshers = new Map<number, Registration>()
  // A store's refresh lock belongs to the store, not to a registration: it
  // outlives the slots a reset drops and the registration a scope switch replaces.
  const locks = new WeakMap<LiveRefresher, { inFlight: boolean }>()
  const lockOf = (consumer: LiveRefresher) => {
    let lock = locks.get(consumer)
    if (!lock) locks.set(consumer, (lock = { inFlight: false }))
    return lock
  }
  let nextRefresher = 0
  let disposed = false
  const scopeKey = () => hashKey(options.scope())
  const refresherOf = (id: number) => {
    const registration = refreshers.get(id)
    return registration?.scope === scopeKey() ? registration.consumer : undefined
  }
  let generation = 0

  const inScope = (query: Query) => partialMatchKey(query.queryKey, options.scope())

  const slotOf = (key: string): Slot => {
    let slot = slots.get(key)
    if (!slot) {
      slot = {
        timer: null,
        dueAt: 0,
        resume: false,
        resumeAbove: 0,
        firstAt: null,
        lastReadAt: Number.NEGATIVE_INFINITY,
        dirty: false,
        reconcile: false,
        cause: 'hint',
      }
      slots.set(key, slot)
    }
    return slot
  }

  const markStale = (query: Query) =>
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'none' })

  const schedule = (key: string, slot: Slot, delay = 0) => {
    if (key.startsWith('r:') && !refresherOf(Number(key.slice(2)))) return
    const now = Date.now()
    if (slot.firstAt === null) slot.firstAt = now
    let due = Math.max(
      Math.min(now + debounceMs, slot.firstAt + maxDebounceMs),
      now + delay,
      slot.lastReadAt + minSpacingMs,
    )
    // A spread may bring a pending read forward, but must not postpone it.
    if (delay > 0 && slot.timer !== null) due = Math.min(due, slot.dueAt)
    if (slot.timer !== null) clearTimeout(slot.timer)
    slot.dueAt = due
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
    if (slot.resume && query.state.dataUpdateCount > slot.resumeAbove) {
      // A focus refetch (or another read) that started after the hidden hint satisfied it.
      slot.resume = false
      slot.reconcile = false
      return
    }
    const { mode, observer } = judge(query, slot.reconcile)
    if (mode === 'stale') {
      markStale(query)
      rememberHidden(key, slot.cause, slot.reconcile, query)
    }
    if (mode !== 'read' || !observer) return
    if (query.state.fetchStatus !== 'idle') {
      slot.dirty = true
      return
    }
    slot.reconcile = false
    slot.resume = false
    slot.lastReadAt = Date.now()
    options.onRead?.(slot.cause)
    void observer.refetch({ cancelRefetch: false })
  }

  const fireRefresher = (key: string, slot: Slot) => {
    const refresher = refresherOf(Number(key.slice(2)))
    if (!refresher) {
      slots.delete(key)
      return
    }
    const lock = lockOf(refresher)
    const polling = refresher.polling?.() ?? true
    const reconcile = slot.reconcile
    if (!focusManager.isFocused()) {
      slot.resume = reconcile && !polling
      return
    }
    if (!(polling || reconcile)) return
    if (lock.inFlight) {
      slot.dirty = true
      return
    }
    slot.reconcile = false
    slot.resume = false
    slot.lastReadAt = Date.now()
    options.onRead?.(slot.cause)
    let result: unknown
    try {
      result = refresher.refresh()
    } catch (err) {
      console.warn('live refresh threw', err)
      return
    }
    if (!(result instanceof Promise)) return
    // Neither a reset (an `enabled` toggle) nor a scope switch starts a second
    // refresh of this store beside this one.
    lock.inFlight = true
    result
      .catch(() => {})
      .finally(() => {
        lock.inFlight = false
        // A trigger while it ran, for any current registration of this store,
        // reads once more; a reset dropped earlier ones with their slots.
        for (const [id, registration] of refreshers) {
          if (registration.consumer !== refresher) continue
          const pending = 'r:' + id
          const current = slots.get(pending)
          if (current?.dirty) {
            current.dirty = false
            schedule(pending, current)
          }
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
    // A write (`setQueryData`) also counts as a data update, but it is no read:
    // it must not satisfy a remembered hidden hint.
    if (slot?.resume && event.action.type === 'success' && event.action.manual) slot.resumeAbove += 1
    if (!slot?.dirty || event.query.state.fetchStatus !== 'idle') return
    slot.dirty = false
    schedule(key, slot)
  })

  const offer = (key: string, cause: ReadCause, reconcile: boolean, delay = 0) => {
    const slot = slotOf(key)
    slot.resume = false // A new hint or reconciliation still needs its own read.
    slot.cause = cause
    slot.reconcile ||= reconcile
    schedule(key, slot, delay)
  }

  const rememberHidden = (key: string, cause: ReadCause, reconcile: boolean, query: Query) => {
    if (!reconcile || focusManager.isFocused()) return
    // Pollers (including closed gates) keep their normal next-poll behaviour.
    const observers = enabledObservers(query)
    if (!observers.length || observers.some((o) => o.options.refetchInterval !== undefined)) return
    const slot = slotOf(key)
    slot.cause = cause
    slot.reconcile = true
    slot.resume = true
    // Only data from a read that started after this hint satisfies it: a request
    // in flight now may answer with what predates the change.
    slot.resumeAbove = query.state.dataUpdateCount + (query.state.fetchStatus === 'fetching' ? 1 : 0)
  }

  const unsubscribeFocus = focusManager.subscribe((focused) => {
    if (!focused) return
    for (const [key, slot] of slots) {
      if (!slot.resume) continue
      schedule(key, slot)
    }
  })

  const reset = () => {
    generation += 1
    for (const slot of slots.values()) if (slot.timer !== null) clearTimeout(slot.timer)
    slots.clear()
  }

  return {
    registerRefresher(consumer) {
      if (disposed) return () => {}
      const id = nextRefresher++
      refreshers.set(id, { consumer, scope: scopeKey() })
      return () => {
        refreshers.delete(id)
        const key = 'r:' + id
        const slot = slots.get(key)
        if (slot && slot.timer !== null) clearTimeout(slot.timer)
        slots.delete(key)
      }
    },
    hint(topic, ids) {
      for (const query of queryClient.getQueryCache().getAll()) {
        if (!inScope(query)) continue
        const matching = declarationsOf(query).filter((d) => d.topics.includes(topic) && idsMeet(d.ids, ids))
        if (matching.length === 0) continue
        const reconcile = matching.some((d) => d.reconcile === true)
        const { mode } = judge(query, reconcile)
        if (mode === 'stale') {
          markStale(query)
          rememberHidden('q:' + query.queryHash, 'hint', reconcile, query)
        } else if (mode === 'read') offer('q:' + query.queryHash, 'hint', reconcile)
      }
      for (const id of refreshers.keys()) {
        const refresher = refresherOf(id)
        if (!refresher) continue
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
        if (mode === 'stale') {
          markStale(query)
          rememberHidden('q:' + query.queryHash, cause, true, query)
        } else if (mode === 'read') offer('q:' + query.queryHash, cause, true, delay())
      }
      for (const id of refreshers.keys()) {
        const refresher = refresherOf(id)
        if (!refresher) continue
        if (refresher.reconcile === true) offer('r:' + id, cause, true, delay())
      }
    },
    reset,
    dispose() {
      disposed = true
      reset()
      refreshers.clear()
      unsubscribeFocus()
      unsubscribe()
    },
  }
}
