import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusManager, QueryClient, QueryObserver, type QueryObserverOptions } from '@tanstack/vue-query'
import { effectScope, nextTick, ref } from 'vue'

import { createLive, setLiveSourceFactory, type Live, type LiveSourceOptions, type LiveTelemetryEvent } from './createLive'
import { liveQuery, useLiveRefresh, useLiveStatus } from './index'
import { installFakeLive, type FakeLive } from './testing'

let client: QueryClient
let fake: FakeLive
let live: Live | undefined
let telemetry: LiveTelemetryEvent[]
const vendor = ref<string | null>('a')
const enabled = ref(true)

function start(extra: Partial<Parameters<typeof createLive>[0]> = {}) {
  live = createLive({
    url: '/api/live/v1/stream',
    queryClient: client,
    scope: () => (vendor.value ? ['app', vendor.value] : []),
    headers: () => ({ 'X-Tenant': vendor.value ?? '' }),
    enabled: () => enabled.value,
    onTelemetry: (event) => telemetry.push(event),
    ...extra,
  })
  return live
}

function poll(key: unknown[], topics: string[]) {
  const queryFn = vi.fn(async () => 'data')
  const observer = new QueryObserver(
    client,
    liveQuery({ queryKey: key, queryFn, refetchInterval: 600_000 } as QueryObserverOptions, { topics }),
  )
  const unsubscribe = observer.subscribe(() => {})
  return { queryFn, unsubscribe }
}

beforeEach(() => {
  vi.useFakeTimers()
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
  telemetry = []
  vendor.value = 'a'
  enabled.value = true
  focusManager.setFocused(true)
  fake = installFakeLive()
})

afterEach(() => {
  live?.stop()
  live = undefined
  fake.uninstall()
  client.clear()
  focusManager.setFocused(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createLive', () => {
  it('connects with the headers, goes live on hello, and sets the idle timeout from its heartbeat', async () => {
    const { status } = start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.connected).toBe(true)
    expect(fake.headers).toEqual({ 'X-Tenant': 'a' })
    expect(status.value.state).toBe('connecting')
    fake.hello(['orders'], { heartbeat_s: 20 })
    expect(status.value).toEqual({ state: 'live', topics: ['orders'] })
    expect(fake.idleTimeoutMs).toBe(40_000)
    fake.status([])
    expect(status.value).toEqual({ state: 'live', topics: [] })
    expect(useLiveStatus().value).toBe(status.value)
  })

  it('reads a polling query on a hint of the current scope', async () => {
    const { queryFn } = poll(['app', 'a', 'orders'], ['orders'])
    const other = poll(['app', 'b', 'orders'], ['orders'])
    start()
    await vi.advanceTimersByTimeAsync(0)
    fake.hint('orders')
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(other.queryFn).toHaveBeenCalledTimes(1)
    expect(telemetry).toContainEqual({ kind: 'read', cause: 'hint' })
  })

  it('opens no stream while disabled, and opens one when enabled', async () => {
    enabled.value = false
    const { status } = start()
    expect(fake.connected).toBe(false)
    expect(status.value.state).toBe('off')
    expect(() => fake.hint('orders')).toThrow(/no stream is connected/)
    enabled.value = true
    await nextTick()
    expect(fake.connected).toBe(true)
    enabled.value = false
    await nextTick()
    expect(fake.connected).toBe(false)
    expect(status.value.state).toBe('off')
  })

  it('reconnects on a scope switch and drops every frame of an earlier stream', async () => {
    const streams: LiveSourceOptions[] = []
    setLiveSourceFactory((options) => {
      streams.push(options)
      return { close() {}, reconnect() {}, setIdleTimeout() {} }
    })
    const a = poll(['app', 'a', 'orders'], ['orders'])
    const b = poll(['app', 'b', 'orders'], ['orders'])
    start()
    vendor.value = 'b'
    await nextTick()
    vendor.value = 'a'
    await nextTick()
    expect(streams).toHaveLength(3)
    const hint = { id: '', event: 'hint', data: '{"topic":"orders"}' }
    // A late frame of the first stream (A) and of the second (B): both dropped.
    streams[0]!.onMessage(hint)
    streams[1]!.onMessage(hint)
    streams[0]!.onStateChange('waiting')
    await vi.advanceTimersByTimeAsync(5000)
    expect(a.queryFn).toHaveBeenCalledTimes(1)
    expect(b.queryFn).toHaveBeenCalledTimes(1)
    expect(live!.status.value.state).toBe('connecting')
    streams[2]!.onMessage(hint)
    await vi.advanceTimersByTimeAsync(250)
    expect(a.queryFn).toHaveBeenCalledTimes(2)
  })

  it('drops a pending read when the scope switches', async () => {
    const { queryFn } = poll(['app', 'a', 'orders'], ['orders'])
    start()
    fake.hint('orders')
    vendor.value = 'b'
    await nextTick()
    await vi.advanceTimersByTimeAsync(5000)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('stops on a hello of another version, until the scope changes', async () => {
    const { status } = start()
    fake.hello([], { v: 2 })
    expect(status.value.state).toBe('stopped')
    expect(fake.connected).toBe(false)
    vendor.value = 'b'
    await nextTick()
    expect(fake.connected).toBe(true)
    expect(fake.connects).toBe(2)
  })

  it.each([
    ['a renamed required field', '{"v":2,"topics":["orders"],"heartbeat_s":15,"rotate_in":"PT4M"}'],
    ['nothing but its version', '{"v":2}'],
  ])('stops on a hello of another version with %s, reading its version first', (_shape, data) => {
    const { status } = start()
    fake.send('hello', data)
    expect(status.value.state).toBe('stopped')
    expect(fake.connected).toBe(false)
    expect(telemetry.filter((e) => e.kind === 'ignored')).toEqual([])
  })

  it('ignores a version-1 hello it cannot read, and stays connected', () => {
    const { status } = start()
    fake.send('hello', '{"v":1,"topics":["orders"],"heartbeat_s":15,"rotate_in":"PT4M"}')
    expect(telemetry).toContainEqual({ kind: 'ignored', event: 'hello' })
    expect(status.value.state).toBe('connecting')
    expect(fake.connected).toBe(true)
  })

  it('reconnects on bye, and reports the cause', () => {
    const { status } = start()
    fake.hello(['orders'])
    fake.bye('rotate', 1000)
    expect(fake.connects).toBe(2)
    expect(telemetry).toContainEqual({ kind: 'reconnect', cause: 'bye' })
    expect(status.value.state).toBe('connecting')
  })

  it('reconciles on gap, and ignores unknown events and invalid frames', async () => {
    const queryFn = vi.fn(async () => 'data')
    const observer = new QueryObserver(
      client,
      liveQuery({ queryKey: ['app', 'a', 'r'], queryFn } as QueryObserverOptions, { topics: ['t'], reconcile: true }),
    )
    const unsubscribe = observer.subscribe(() => {})
    start()
    await vi.advanceTimersByTimeAsync(0)
    fake.send('mystery', '{}')
    fake.send('hint', '{"nope":1}')
    expect(telemetry.filter((e) => e.kind === 'ignored')).toEqual([
      { kind: 'ignored', event: 'mystery' },
      { kind: 'ignored', event: 'hint' },
    ])
    fake.gap(0)
    await vi.advanceTimersByTimeAsync(250)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(telemetry).toContainEqual({ kind: 'read', cause: 'gap' })
    unsubscribe()
  })

  it('holds a gap spread to 10 min, so a spread past the timer limit still spreads the reads', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const queryFn = vi.fn(async () => 'data')
    const observer = new QueryObserver(
      client,
      liveQuery({ queryKey: ['app', 'a', 'r'], queryFn } as QueryObserverOptions, { topics: ['t'], reconcile: true }),
    )
    const unsubscribe = observer.subscribe(() => {})
    start()
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(1)
    fake.gap(2 ** 32)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(queryFn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(telemetry).toContainEqual({ kind: 'read', cause: 'gap' })
    unsubscribe()
  })

  it('refreshes a store registered with useLiveRefresh until its scope stops', async () => {
    const refresh = vi.fn()
    const scope = effectScope()
    const instance = start()
    scope.run(() => useLiveRefresh({ live: instance, topics: ['orders'], refresh }))
    fake.hint('orders')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(1)
    scope.stop()
    fake.hint('orders')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    const stop = useLiveRefresh({ live: instance, topics: ['orders'], refresh })
    fake.hint('orders')
    await vi.advanceTimersByTimeAsync(250)
    expect(refresh).toHaveBeenCalledTimes(2)
    stop()
  })

  it('stops with the effect scope it was created in, and once', () => {
    const scope = effectScope()
    scope.run(() => start())
    expect(fake.connected).toBe(true)
    scope.stop()
    expect(fake.connected).toBe(false)
    expect(useLiveStatus().value.state).toBe('off')
    live!.stop()
    expect(telemetry.filter((e) => e.kind === 'state' && e.state === 'off')).toHaveLength(1)
  })

  it('maps the transport’s states, and reports its failures', () => {
    const streams: LiveSourceOptions[] = []
    setLiveSourceFactory((options) => {
      streams.push(options)
      return { close() {}, reconnect() {}, setIdleTimeout() {} }
    })
    const { status } = start({ hiddenDelayMs: 5000 })
    expect(streams[0]!.hiddenDelayMs).toBe(5000)
    expect(streams[0]!.idleTimeoutMs).toBe(30_000)
    expect(streams[0]!.reconnect).toEqual({ baseMs: 1000, capMs: 30_000, resetAfterMs: 60_000, onlineJitterMs: 3000 })
    streams[0]!.onError({ kind: 'unauthorized', status: 401 })
    streams[0]!.onStateChange('waiting')
    expect(status.value.state).toBe('reconnecting')
    streams[0]!.onStateChange('paused')
    expect(status.value.state).toBe('paused')
    streams[0]!.onStateChange('error')
    expect(status.value.state).toBe('stopped')
    streams[0]!.onStateChange('closed')
    expect(status.value.state).toBe('stopped')
    expect(telemetry).toContainEqual({ kind: 'reconnect', cause: 'unauthorized' })
  })

  it('runs on the event_stream transport without a fake', async () => {
    fake.uninstall()
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: hello\ndata: {"v":1,"topics":["orders"],"heartbeat_s":15,"rotate_in_s":240}\n\n'))
      },
    })
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    const { status } = start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/live/v1/stream')
    expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ 'X-Tenant': 'a', Accept: 'text/event-stream' })
    expect(status.value).toEqual({ state: 'live', topics: ['orders'] })
  })
})

it('reconnects only when enabled or the scope value changes', async () => {
  const settings = ref({ on: true, tenant: 'a' })
  start({ enabled: () => settings.value.on, scope: () => ['app', settings.value.tenant] })
  expect(fake.connects).toBe(1)
  settings.value = { on: true, tenant: 'a' }
  await nextTick()
  expect(fake.connects).toBe(1)
  settings.value = { on: true, tenant: 'b' }
  await nextTick()
  expect(fake.connects).toBe(2)
  settings.value.on = false
  await nextTick()
  expect(fake.connected).toBe(false)
})

it.each([['0', 500], ['60000', 60_000], ['4294967296', 600_000], ['9'.repeat(400), null]] as const)(
  'bounds or rejects a bye delay of %s', (retry, expected) => {
    const reconnect = vi.fn()
    let source!: LiveSourceOptions
    setLiveSourceFactory((options) => {
      source = options
      return { reconnect, close() {}, setIdleTimeout() {} }
    })
    start()
    source.onMessage({ id: '', event: 'bye', data: `{"reason":"rotate","retry_ms":${retry}}` })
    if (expected === null) expect(reconnect).not.toHaveBeenCalled()
    else expect(reconnect).toHaveBeenCalledWith(expected)
  },
)

/** A network whose first stream says hello and then `bye` with this `retry_ms`; later streams stay open. */
function stubByeNetwork(retryMs: number) {
  fake.uninstall()
  const encoder = new TextEncoder()
  const frames = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: hello\ndata: {"v":1,"topics":["orders"],"heartbeat_s":15,"rotate_in_s":240}\n\n'))
      controller.enqueue(encoder.encode(`event: bye\ndata: {"reason":"rotate","retry_ms":${retryMs}}\n\n`))
    },
  })
  const headers = { 'Content-Type': 'text/event-stream' }
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(frames, { headers }))
    .mockImplementation(async () => new Response(new ReadableStream<Uint8Array>(), { headers }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

it.each([[60_000, 60_000], [900_000, 600_000]])(
  'waits a bye of %s ms for %s ms on the event_stream transport, past the 30 s backoff cap', async (retryMs, wait) => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const fetchMock = stubByeNetwork(retryMs)
    const { status } = start()
    await vi.advanceTimersByTimeAsync(0)
    expect(telemetry).toContainEqual({ kind: 'reconnect', cause: 'bye' })
    expect(status.value.state).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(wait - 1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  },
)

it('spreads the tabs one bye reaches above its retry_ms, never before it', async () => {
  const times: number[] = []
  for (const random of [0.1, 0.5, 0.9]) {
    vi.spyOn(Math, 'random').mockReturnValue(random)
    const fetchMock = stubByeNetwork(60_000)
    const t0 = Date.now()
    start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (let step = 0; step < 10 && fetchMock.mock.calls.length < 2; step += 1) {
      await vi.advanceTimersToNextTimerAsync()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const reconnectedAfter = Date.now() - t0
    // The bye's 60 s, then random × the default backoff base (1 s).
    expect(reconnectedAfter).toBeGreaterThanOrEqual(60_000)
    expect(reconnectedAfter).toBe(60_000 + random * 1000)
    times.push(reconnectedAfter)
    live!.stop()
  }
  expect(new Set(times).size).toBe(times.length)
})

it.each([[0.00001, 500], [Number.MAX_VALUE, 600_000]])('bounds the heartbeat watchdog for %s seconds', (heartbeat, expected) => {
  start()
  fake.hello([], { heartbeat_s: heartbeat })
  expect(fake.idleTimeoutMs).toBe(expected)
})

it('refreshes a store registered before its tenant is known', async () => {
  vendor.value = null
  const instance = start({ enabled: () => vendor.value !== null })
  const refresh = vi.fn()
  const stop = useLiveRefresh({ live: instance, topics: ['orders'], refresh })
  vendor.value = 'a'
  await nextTick()
  fake.hint('orders')
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh).toHaveBeenCalledTimes(1)
  stop()
})

it.each(['hello', 'hint'] as const)('runs one store refresh at a time across an enabled toggle (%s)', async (frame) => {
  let running = 0
  let most = 0
  const pending: (() => void)[] = []
  const refresh = vi.fn(() => {
    running += 1
    most = Math.max(most, running)
    return new Promise<void>((resolve) => pending.push(() => {
      running -= 1
      resolve()
    }))
  })
  const instance = start()
  const stop = useLiveRefresh({ live: instance, topics: ['orders'], reconcile: true, refresh })
  fake.hint('orders')
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh).toHaveBeenCalledTimes(1)
  enabled.value = false
  await nextTick()
  enabled.value = true
  await nextTick()
  if (frame === 'hello') fake.hello(['orders'])
  else fake.hint('orders')
  await vi.advanceTimersByTimeAsync(10_000)
  // The first refresh is still pending: the new stream's trigger waits for it.
  expect(refresh).toHaveBeenCalledTimes(1)
  pending.shift()!()
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(most).toBe(1)
  pending.shift()!()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(refresh).toHaveBeenCalledTimes(2)
  stop()
})

it('runs one store refresh at a time across a scope switch: B’s once, after A’s settles', async () => {
  let running = 0
  let most = 0
  const tenants: (string | null)[] = []
  const pending: (() => void)[] = []
  const refresh = vi.fn(() => {
    running += 1
    most = Math.max(most, running)
    tenants.push(vendor.value)
    return new Promise<void>((resolve) => pending.push(() => {
      running -= 1
      resolve()
    }))
  })
  const instance = start()
  const stop = useLiveRefresh({ live: instance, topics: ['orders'], refresh })
  fake.hint('orders')
  await vi.advanceTimersByTimeAsync(250)
  expect(tenants).toEqual(['a'])
  vendor.value = 'b'
  await nextTick()
  fake.hint('orders')
  await vi.advanceTimersByTimeAsync(10_000)
  // A's refresh is still pending: B's waits for it.
  expect(tenants).toEqual(['a'])
  pending.shift()!()
  await vi.advanceTimersByTimeAsync(250)
  expect(tenants).toEqual(['a', 'b'])
  expect(most).toBe(1)
  pending.shift()!()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(refresh).toHaveBeenCalledTimes(2)
  stop()
})

it('moves a store registration through A → B → A, dropping pending work and old frames', async () => {
  const streams: LiveSourceOptions[] = []
  setLiveSourceFactory((options) => {
    streams.push(options)
    return { close() {}, reconnect() {}, setIdleTimeout() {} }
  })
  const instance = start()
  const refresh = vi.fn(() => vendor.value)
  const stop = useLiveRefresh({ live: instance, topics: ['orders'], refresh })
  const hint = { id: '', event: 'hint', data: '{"topic":"orders"}' }
  streams[0]!.onMessage(hint)
  vendor.value = 'b'
  await nextTick()
  streams[0]!.onMessage(hint)
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh).not.toHaveBeenCalled()
  streams[1]!.onMessage(hint)
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh.mock.results.map((r) => r.value)).toEqual(['b'])
  streams[1]!.onMessage(hint) // Pending B work must not follow the store to A.
  vendor.value = 'a'
  await nextTick()
  streams[0]!.onMessage(hint)
  streams[1]!.onMessage(hint)
  await vi.advanceTimersByTimeAsync(5000)
  expect(refresh).toHaveBeenCalledTimes(1)
  streams[2]!.onMessage(hint)
  await vi.advanceTimersByTimeAsync(250)
  expect(refresh.mock.results.map((r) => r.value)).toEqual(['b', 'a'])
  stop()
  vendor.value = 'b'
  await nextTick()
  streams[3]!.onMessage(hint)
  await vi.advanceTimersByTimeAsync(5000)
  expect(refresh).toHaveBeenCalledTimes(2)
})
