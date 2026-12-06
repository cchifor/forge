import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  focusManager,
  QueryClient,
  QueryObserver,
  useQuery,
  type QueryKey,
  type QueryObserverOptions,
} from '@tanstack/vue-query'

import { effectScope, nextTick, reactive, ref } from 'vue'

import { createBridge, type BridgeOptions, type ReadCause } from './bridge'
import { liveQuery, type LiveDeclaration } from './liveQuery'

let client: QueryClient
let scope: QueryKey
let reads: ReadCause[]
let bridge: ReturnType<typeof createBridge>
const cleanups: (() => void)[] = []

function start(options: Partial<BridgeOptions> = {}) {
  bridge = createBridge({
    queryClient: client,
    scope: () => scope,
    onRead: (cause) => reads.push(cause),
    ...options,
  })
}

/** An active observer of `key`, as a mounted `useQuery` would be. */
function observe(
  key: QueryKey,
  live: LiveDeclaration | null,
  options: Partial<QueryObserverOptions> = {},
  queryFn = vi.fn(async () => 'data'),
) {
  const base = { queryKey: key, queryFn, ...options } as QueryObserverOptions
  const observer = new QueryObserver(client, live ? liveQuery(base, live) : base)
  const unsubscribe = observer.subscribe(() => {})
  cleanups.push(unsubscribe)
  return { observer, queryFn, unsubscribe }
}

const settle = () => vi.advanceTimersByTimeAsync(0)
const POLL = { refetchInterval: 600_000 }

beforeEach(async () => {
  vi.useFakeTimers()
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
  scope = ['app', 'a']
  reads = []
  focusManager.setFocused(true)
  start()
})

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  bridge.dispose()
  client.clear()
  focusManager.setFocused(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the bridge: which queries a hint reaches', () => {
  it('reads a polling query of the scope that lists the topic, after the debounce', async () => {
    const { queryFn } = observe(['app', 'a', 'orders'], { topics: ['orders'] }, POLL)
    await settle()
    expect(queryFn).toHaveBeenCalledTimes(1)
    bridge.hint('orders')
    await vi.advanceTimersByTimeAsync(249)
    expect(queryFn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['hint'])
  })

  it('leaves queries of another scope, another topic or no declaration alone', async () => {
    const other = observe(['app', 'b', 'orders'], { topics: ['orders'] }, POLL)
    const topic = observe(['app', 'a', 'tickets'], { topics: ['tickets'] }, POLL)
    const plain = observe(['app', 'a', 'plain'], null, POLL)
    await settle()
    bridge.hint('orders')
    await vi.advanceTimersByTimeAsync(5000)
    expect(other.queryFn).toHaveBeenCalledTimes(1)
    expect(topic.queryFn).toHaveBeenCalledTimes(1)
    expect(plain.queryFn).toHaveBeenCalledTimes(1)
  })

  it('follows a scope switch from A to B and back, dropping pending reads', async () => {
    const a = observe(['app', 'a', 'orders'], { topics: ['orders'] }, POLL)
    const b = observe(['app', 'b', 'orders'], { topics: ['orders'] }, POLL)
    await settle()
    bridge.hint('orders')
    scope = ['app', 'b']
    bridge.reset()
    await vi.advanceTimersByTimeAsync(5000)
    expect(a.queryFn).toHaveBeenCalledTimes(1)
    bridge.hint('orders')
    await vi.advanceTimersByTimeAsync(250)
    expect(b.queryFn).toHaveBeenCalledTimes(2)
    scope = ['app', 'a']
    bridge.reset()
    bridge.hint('orders')
    await vi.advanceTimersByTimeAsync(250)
    expect(a.queryFn).toHaveBeenCalledTimes(2)
    expect(b.queryFn).toHaveBeenCalledTimes(2)
  })

  it('takes an empty scope as every query', async () => {
    scope = []
    const { queryFn } = observe(['anything'], { topics: ['t'] }, POLL)
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('matches ids when both sides name some, and always otherwise', async () => {
    const one = observe(['app', 'a', 'o', 1], { topics: ['o'], ids: ['o1'] }, POLL)
    const list = observe(['app', 'a', 'o', 'list'], { topics: ['o'] }, POLL)
    await settle()
    bridge.hint('o', ['o2'])
    await vi.advanceTimersByTimeAsync(250)
    expect(one.queryFn).toHaveBeenCalledTimes(1)
    expect(list.queryFn).toHaveBeenCalledTimes(2)
    bridge.hint('o', ['o3', 'o1'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(one.queryFn).toHaveBeenCalledTimes(2)
    bridge.hint('o')
    await vi.advanceTimersByTimeAsync(5000)
    expect(one.queryFn).toHaveBeenCalledTimes(3)
  })
})

describe('the bridge: what a hint does to a query', () => {
  it('does nothing to a query that does not poll', async () => {
    const { queryFn, observer } = observe(['app', 'a', 'x'], { topics: ['t'] })
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(false)
  })

  it('only marks an inactive query stale, judged by its entry', async () => {
    const { queryFn, unsubscribe, observer } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL)
    await settle()
    unsubscribe()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
  })

  it('only marks a disabled query stale', async () => {
    const { queryFn, observer } = observe(['app', 'a', 'x'], { topics: ['t'] }, { ...POLL, enabled: false })
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).not.toHaveBeenCalled()
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
  })

  it('drops a read whose gate closed before it was due', async () => {
    let open = true
    const { queryFn } = observe(['app', 'a', 'x'], { topics: ['t'] }, { refetchInterval: () => (open ? 30_000 : false) })
    await settle()
    bridge.hint('t')
    open = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('only marks a polling query stale in a hidden tab, unless it polls in the background', async () => {
    const foreground = observe(['app', 'a', 'fg'], { topics: ['t'] }, POLL)
    const background = observe(['app', 'a', 'bg'], { topics: ['t'] }, { ...POLL, refetchIntervalInBackground: true })
    await settle()
    focusManager.setFocused(false)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(foreground.queryFn).toHaveBeenCalledTimes(1)
    expect(foreground.observer.getCurrentQuery().state.isInvalidated).toBe(true)
    expect(background.queryFn).toHaveBeenCalledTimes(2)
  })

  it('judges the polling state from every observer, and reads once for several', async () => {
    const queryFn = vi.fn(async () => 'data')
    observe(['app', 'a', 'x'], { topics: ['t'] }, {}, queryFn)
    observe(['app', 'a', 'x'], { topics: ['t'] }, POLL, queryFn)
    observe(['app', 'a', 'x'], { topics: ['t'] }, {}, queryFn)
    await settle()
    expect(queryFn).toHaveBeenCalledTimes(1)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('keeps meta: the read goes through the observer, after a fetchQuery replaced the entry', async () => {
    const { queryFn, observer } = observe(['app', 'a', 'x'], { topics: ['t'] }, { ...POLL, meta: { suppressToast: true } })
    await settle()
    expect(observer.options.meta).toEqual({ suppressToast: true, live: { topics: ['t'] } })
    await client.fetchQuery({ queryKey: ['app', 'a', 'x'], queryFn, meta: { suppressToast: false }, staleTime: 0 })
    expect(observer.getCurrentQuery().meta).toEqual({ suppressToast: false })
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(3)
    expect(observer.getCurrentQuery().meta).toEqual({ suppressToast: true, live: { topics: ['t'] } })
  })
})

describe('the bridge: when it reads', () => {
  it('keeps a consumer’s hint-driven reads 5 s apart, collapsing the hints between', async () => {
    const { queryFn } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL)
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 8; i++) {
      bridge.hint('t')
      await vi.advanceTimersByTimeAsync(500)
    }
    // t = 4250: the next read waits for 250 + 5000.
    expect(queryFn).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(queryFn).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(queryFn).toHaveBeenCalledTimes(3)
  })

  it('debounces a burst, at most 2 s after its first hint', async () => {
    const { queryFn } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL)
    await settle()
    for (let i = 0; i < 12; i++) {
      bridge.hint('t')
      await vi.advanceTimersByTimeAsync(200)
    }
    // Hints every 200 ms: the read happened at 2 s, not 250 ms after the last.
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['hint'])
  })

  it('takes the spacing and debounce it is given', async () => {
    bridge.dispose()
    start({ minSpacingMs: 0, debounceMs: 0, maxDebounceMs: 0 })
    const { queryFn } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL)
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(1)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(1)
    expect(queryFn).toHaveBeenCalledTimes(3)
  })

  it('marks a consumer already reading dirty and reads again after, without cancelling', async () => {
    const signals: AbortSignal[] = []
    let finish!: () => void
    const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal)
      return new Promise<string>((resolve) => (finish = () => resolve('data')))
    })
    const { observer } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL, queryFn as never)
    await settle()
    finish()
    await settle()
    void observer.refetch()
    expect(queryFn).toHaveBeenCalledTimes(2)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(signals[1]!.aborted).toBe(false)
    finish()
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(3)
    expect(reads).toEqual(['hint'])
  })

  it('forgets a query removed from the cache', async () => {
    const { queryFn, unsubscribe } = observe(['app', 'a', 'x'], { topics: ['t'] }, POLL)
    await settle()
    bridge.hint('t')
    unsubscribe()
    client.removeQueries({ queryKey: ['app', 'a', 'x'] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })
})

describe('the bridge: hello and gap', () => {
  it('re-reads only consumers that opted in with reconcile, polling or not', async () => {
    const reconciling = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    const poller = observe(['app', 'a', 'p'], { topics: ['t'] }, POLL)
    let open = false
    const closedGate = observe(['app', 'a', 'g'], { topics: ['t'] }, { refetchInterval: () => (open ? 30_000 : false) })
    await settle()
    bridge.reconcile('hello')
    await vi.advanceTimersByTimeAsync(250)
    expect(reconciling.queryFn).toHaveBeenCalledTimes(2)
    expect(poller.queryFn).toHaveBeenCalledTimes(1)
    expect(closedGate.queryFn).toHaveBeenCalledTimes(1)
    expect(reads).toEqual(['hello'])
    open = true
  })

  it('spreads gap reads over the spread', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { queryFn } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    await settle()
    bridge.reconcile('gap', 10_000)
    await vi.advanceTimersByTimeAsync(4999)
    expect(queryFn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['gap'])
  })

  it('lets a reconciling consumer take hints while it does not poll; hidden, it goes stale', async () => {
    const { queryFn, observer } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    focusManager.setFocused(false)
    bridge.reconcile('hello')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
  })
})

describe('the bridge: stores (useLiveRefresh)', () => {
  it('refreshes a store on its topics and ids, debounced and spaced', async () => {
    const refresh = vi.fn()
    cleanups.push(bridge.registerRefresher({ topics: ['t'], ids: ['x'], refresh }))
    bridge.hint('other')
    bridge.hint('t', ['y'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(refresh).not.toHaveBeenCalled()
    bridge.hint('t', ['x'])
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(1)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(4999)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('waits for a refresh in flight, then refreshes again', async () => {
    let finish!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    bridge.dispose()
    start({ minSpacingMs: 0 })
    cleanups.push(bridge.registerRefresher({ topics: ['t'], refresh }))
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('skips a store that does not poll unless it reconciles, and any store in a hidden tab', async () => {
    const quiet = vi.fn()
    const reconciling = vi.fn()
    cleanups.push(bridge.registerRefresher({ topics: ['t'], refresh: quiet, polling: () => false }))
    cleanups.push(bridge.registerRefresher({ topics: ['t'], refresh: reconciling, polling: () => false, reconcile: true }))
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(quiet).not.toHaveBeenCalled()
    expect(reconciling).toHaveBeenCalledTimes(1)
    bridge.reconcile('gap')
    await vi.advanceTimersByTimeAsync(5000)
    expect(reconciling).toHaveBeenCalledTimes(2)
    focusManager.setFocused(false)
    bridge.reconcile('hello')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reconciling).toHaveBeenCalledTimes(2)
  })

  it('survives a store whose refresh throws, and forgets a removed store', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const refresh = vi.fn(() => {
      throw new Error('store bug')
    })
    const remove = bridge.registerRefresher({ topics: ['t'], refresh })
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalled()
    bridge.hint('t')
    remove()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('bridge regressions', () => {
  it.each([false, true])('ignores a disabled poller for hidden catch-up (hidden during debounce: %s)', async (duringDebounce) => {
    const key = ['app', 'a', 'r']
    const { queryFn, observer } = observe(key, { topics: ['t'], reconcile: true }, { refetchOnWindowFocus: false })
    observe(key, null, { enabled: false, refetchInterval: 60_000 }, queryFn)
    await settle()
    if (!duringDebounce) focusManager.setFocused(false)
    bridge.hint('t')
    focusManager.setFocused(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['hint'])
  })

  it('lets a focus refetch satisfy a hidden hint, but still reads for a new hint', async () => {
    client.mount()
    cleanups.push(() => client.unmount())
    const { queryFn, observer } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, { refetchOnWindowFocus: true })
    await settle()
    focusManager.setFocused(false)
    bridge.hint('t')
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(false)
    expect(reads).toEqual([])

    focusManager.setFocused(false)
    bridge.hint('t')
    focusManager.setFocused(true)
    await settle() // Focus read completes before the catch-up debounce.
    expect(queryFn).toHaveBeenCalledTimes(3)
    bridge.hint('t') // A fresh visible hint still needs its own read.
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(4)
    expect(reads).toEqual(['hint'])
  })

  it('still makes up a hidden hint when the request in flight at the hint resolves', async () => {
    let finish!: (value: string) => void
    const queryFn = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    const { observer } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, { refetchOnWindowFocus: false }, queryFn)
    await settle()
    finish('first')
    await settle()
    void observer.refetch()
    expect(queryFn).toHaveBeenCalledTimes(2)
    focusManager.setFocused(false)
    bridge.hint('t')
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(true)
    // The request started before the hint: its answer may predate the change.
    finish('second')
    await settle()
    expect(observer.getCurrentQuery().state.isInvalidated).toBe(false)
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(3)
    expect(reads).toEqual(['hint'])
    finish('third')
  })

  it('still makes up a hidden hint after a manual write: only a read satisfies it', async () => {
    const key = ['app', 'a', 'r']
    const { queryFn } = observe(key, { topics: ['t'], reconcile: true }, { refetchOnWindowFocus: false })
    await settle()
    focusManager.setFocused(false)
    bridge.hint('t')
    client.setQueryData(key, 'optimistic')
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['hint'])
  })

  it.each([false, () => false] as const)('reads through an open poller despite another observer’s closed gate: %s', async (gate) => {
    const key = ['app', 'a', 'r']
    const queryFn = vi.fn(async () => 'data')
    observe(key, { topics: ['t'], reconcile: true }, { refetchInterval: gate }, queryFn)
    observe(key, null, POLL, queryFn)
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(reads).toEqual(['hint'])
  })

  it('retains reconciliation while a non-polling query is dirty during a fetch', async () => {
    let finish!: (value: string) => void
    const queryFn = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, {}, queryFn)
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    finish('first')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    finish('second')
  })

  it('retains reconciliation while a non-polling store is dirty during a fetch', async () => {
    let finish!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    cleanups.push(bridge.registerRefresher({ topics: ['t'], reconcile: true, polling: () => false, refresh }))
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    finish()
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(2)
    finish()
  })

  it.each([false, true])('makes up hidden reads for non-polling reconcilers only (hidden during debounce: %s)', async (duringDebounce) => {
    const reconciling = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, { refetchOnWindowFocus: false })
    const polling = observe(['app', 'a', 'p'], { topics: ['t'], reconcile: true }, { ...POLL, refetchOnWindowFocus: false })
    const refresh = vi.fn()
    const pollRefresh = vi.fn()
    cleanups.push(bridge.registerRefresher({ topics: ['t'], reconcile: true, polling: () => false, refresh }))
    cleanups.push(bridge.registerRefresher({ topics: ['t'], reconcile: true, refresh: pollRefresh }))
    await settle()
    if (!duringDebounce) focusManager.setFocused(false)
    bridge.hint('t')
    focusManager.setFocused(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(reconciling.queryFn).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(reconciling.queryFn).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(polling.queryFn).toHaveBeenCalledTimes(1)
    expect(pollRefresh).not.toHaveBeenCalled()
  })

  it('respects spacing and gates when returning to the tab', async () => {
    const { queryFn, observer } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    focusManager.setFocused(false)
    bridge.hint('t')
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(4999)
    expect(queryFn).toHaveBeenCalledTimes(2)
    observer.setOptions({ ...observer.options, enabled: false })
    await vi.advanceTimersByTimeAsync(1)
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it.each(['hint', 'hello', 'gap'] as const)('respects a configured closed gate for %s reconciliation', async (cause) => {
    let gate = false
    const { queryFn } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, { refetchInterval: () => gate ? 60_000 : false })
    await settle()
    const offer = () => cause === 'hint' ? bridge.hint('t') : bridge.reconcile(cause)
    offer()
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(1)
    gate = true
    offer()
    gate = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('holds a query whose other observer has a closed gate, even for one that does not poll', async () => {
    const free = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true }, { refetchInterval: () => false })
    await settle()
    bridge.hint('t')
    bridge.reconcile('hello')
    await vi.advanceTimersByTimeAsync(5000)
    expect(free.queryFn).toHaveBeenCalledTimes(1)
  })

  it('never postpones a pending hint for a gap spread', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9)
    const { queryFn } = observe(['app', 'a', 'r'], { topics: ['t'], reconcile: true })
    await settle()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(200)
    bridge.reconcile('gap', 10_000)
    await vi.advanceTimersByTimeAsync(50)
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('binds stores to their bridge and registration scope through A → B → A', async () => {
    const refresh = vi.fn()
    cleanups.push(bridge.registerRefresher({ topics: ['t'], reconcile: true, refresh }))
    const other = createBridge({ queryClient: client, scope: () => scope })
    cleanups.push(() => other.dispose())
    other.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).not.toHaveBeenCalled()
    bridge.hint('t')
    scope = ['app', 'b'] // Execution checks scope even before reset runs.
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).not.toHaveBeenCalled()
    bridge.reset()
    bridge.hint('t')
    bridge.reconcile('hello')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).not.toHaveBeenCalled()
    scope = ['app', 'a']
    bridge.reset()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it.each(['ref', 'getter', 'reactive'] as const)('tracks %s options through useQuery and the bridge', async (form) => {
    const queryFn = vi.fn(async () => 'data')
    const options = reactive({
      queryKey: ['app', 'a', 'r'], queryFn, enabled: true,
      refetchInterval: 60_000 as number | false, refetchOnWindowFocus: false,
      meta: { suppressToast: true },
    })
    const input = form === 'ref' ? ref(options) : form === 'getter' ? () => options : options
    const scope = effectScope()
    scope.run(() => useQuery(liveQuery(input, { topics: ['t'], reconcile: true }), client))
    cleanups.push(() => scope.stop())
    await settle()
    options.enabled = false
    await nextTick()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(1)
    options.enabled = true
    options.refetchInterval = false
    await nextTick()
    await settle()
    const before = queryFn.mock.calls.length
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(before)
    options.refetchInterval = 60_000
    await nextTick()
    bridge.hint('t')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(before + 1)
    expect(client.getQueryCache().getAll()[0]!.meta).toMatchObject({ suppressToast: true, live: { topics: ['t'] } })
  })
})
