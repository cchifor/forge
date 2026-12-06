/**
 * `installFakeLive()` replaces the network stream for tests: every stream
 * `createLive` opens afterwards connects to the fake, and the test sends its
 * frames. The frames take the real path (validation, generation, the bridge),
 * so a test of the application's composition exercises everything but the
 * network.
 *
 *     const live = installFakeLive()
 *     // mount the component that calls createLive and the queries
 *     live.hello(['orders'])
 *     live.hint('orders', ['o-1'])
 *     await vi.advanceTimersByTimeAsync(250) // the bridge's debounce
 *     live.uninstall()
 */
import { setLiveSourceFactory, type LiveSourceOptions } from './createLive'
import { LIVE_PROTOCOL_VERSION, type HelloFrame } from './protocol'

export interface FakeLive {
  /** Whether a stream is connected to the fake now. */
  readonly connected: boolean
  /** How many streams connected (reconnects included). */
  readonly connects: number
  /** The headers of the last connect, once its `headers()` resolved. */
  readonly headers: Record<string, string> | undefined
  /** The idle timeout the stream set last (twice the `hello`'s heartbeat). */
  readonly idleTimeoutMs: number | undefined
  hello(topics?: readonly string[], frame?: Partial<HelloFrame>): void
  hint(topic: string, ids?: readonly string[]): void
  status(topics: readonly string[]): void
  gap(spreadMs?: number): void
  bye(reason?: string, retryMs?: number): void
  /** Any event, valid or not, as the server would send it. */
  send(event: string, data: string): void
  /** Restore the network source and disconnect. */
  uninstall(): void
}

export function installFakeLive(): FakeLive {
  let current: LiveSourceOptions | null = null
  let connects = 0
  let headers: Record<string, string> | undefined
  let idleTimeoutMs: number | undefined

  const connect = (options: LiveSourceOptions) => {
    current = options
    connects += 1
    void Promise.resolve(options.headers?.()).then((resolved) => {
      if (current === options) headers = resolved
    })
    options.onStateChange('open')
  }

  setLiveSourceFactory((options) => {
    connect(options)
    return {
      close() {
        if (current === options) current = null
        options.onStateChange('closed')
      },
      reconnect() {
        if (current === options) connect(options)
      },
      setIdleTimeout(ms) {
        idleTimeoutMs = ms
      },
    }
  })

  const send = (event: string, data: string) => {
    if (!current) throw new Error('installFakeLive: no stream is connected (is createLive enabled?)')
    current.onMessage({ id: '', event, data })
  }
  const frame = (event: string, data: object) => send(event, JSON.stringify(data))

  return {
    get connected() {
      return current !== null
    },
    get connects() {
      return connects
    },
    get headers() {
      return headers
    },
    get idleTimeoutMs() {
      return idleTimeoutMs
    },
    hello(topics = [], extra = {}) {
      frame('hello', { v: LIVE_PROTOCOL_VERSION, topics, heartbeat_s: 15, rotate_in_s: 240, ...extra })
    },
    hint(topic, ids) {
      frame('hint', ids === undefined ? { topic } : { topic, ids })
    },
    status(topics) {
      frame('status', { topics })
    },
    gap(spreadMs = 0) {
      frame('gap', { spread_ms: spreadMs })
    },
    bye(reason = 'rotate', retryMs = 0) {
      frame('bye', { reason, retry_ms: retryMs })
    },
    send,
    uninstall() {
      setLiveSourceFactory(null)
      current = null
    },
  }
}
