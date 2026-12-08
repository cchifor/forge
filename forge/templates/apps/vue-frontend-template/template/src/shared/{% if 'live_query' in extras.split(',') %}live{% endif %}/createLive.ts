/**
 * `createLive({ url, queryClient, scope, headers, enabled })` runs the
 * application's live stream: one `text/event-stream` connection on the
 * `event_stream` extra's transport, its frames validated against the protocol
 * (`protocol.ts`) and handed to the bridge (`bridge.ts`).
 *
 * - `enabled()` (default: always) and `scope()` are watched. A change of
 *   either drops the stream and every pending read, then opens a new stream
 *   if enabled, so a switch from tenant A to B and back never mixes A's and
 *   B's frames: each stream's frames carry its generation, and an earlier
 *   generation's are dropped.
 * - The transport reconnects without a budget (full jitter, 1 s to 30 s, reset
 *   after 60 s open), honours `retry:`, `Retry-After` and `online`, closes after
 *   the tab stays hidden `hiddenDelayMs` (60 s), and closes a stream silent for
 *   twice the `heartbeat_s` its `hello` announced. A 401 or 403 backs off and
 *   calls no session endpoint.
 * - `bye` reconnects after its `retry_ms`, held to 500 ms–10 min whatever the
 *   backoff cap, plus a random part up to the first backoff's ceiling,
 *   `min(baseMs, capMs)` (1 s by default), so the tabs one `bye` reaches do not
 *   come back together; neither going back online nor a return to the tab
 *   connects before that random part is over. A `hello` whose `v` is another
 *   protocol version, whatever its other fields, stops the stream until
 *   `enabled()` or `scope()` changes, and every query keeps polling.
 *
 * Called in a component's setup or an effect scope, it stops with them;
 * otherwise call `stop()` (on sign-out, for one).
 */
import {
  hashKey,
  type QueryClient,
  type QueryKey,
} from '@tanstack/vue-query'
import { effectScope, getCurrentScope, onScopeDispose, watch, type Ref } from 'vue'

import type { EventStreamMessage } from '@/shared/composables/eventStreamParser'
import {
  clampStreamDelay,
  openEventStream,
  type EventStreamError,
  type EventStreamFailure,
  type EventStreamState,
  type ReconnectPolicy,
} from '@/shared/composables/openEventStream'

import { createBridge, type Bridge, type ReadCause } from './bridge'
import { parseFrame } from './protocol'
import { setLiveStatus, useLiveStatus, type LiveState, type LiveStatus } from './useLiveStatus'

// A gap's spread is a server-supplied delay too. Zero stays zero (read at
// once); above 10 min it is held to 10 min, well under the native 2^31 - 1 ms
// timer limit, past which a browser fires every reconciling read at once.
const MAX_GAP_SPREAD_MS = 600_000

export type LiveTelemetryEvent =
  | { kind: 'state'; state: LiveState }
  | { kind: 'reconnect'; cause: EventStreamFailure | 'bye' }
  | { kind: 'read'; cause: ReadCause }
  | { kind: 'ignored'; event: string }

export interface CreateLiveOptions {
  /** The stream's address, e.g. `/api/live/v1/stream`. */
  url: string
  queryClient: QueryClient
  /** The query-key prefix of the current tenant, or `[]` for every query. */
  scope: () => QueryKey
  /** The request headers, called on every connect. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>
  /** Whether a stream should run now. Default: always. */
  enabled?: () => boolean
  /** Close the stream after the tab stays hidden this long. Default 60 000 ms. */
  hiddenDelayMs?: number
  /** Default `{ baseMs: 1000, capMs: 30000, resetAfterMs: 60000, onlineJitterMs: 3000 }`. */
  reconnect?: ReconnectPolicy
  /** Least time between two hint-driven reads of one consumer. Default 5 000 ms. */
  minSpacingMs?: number
  /** Trailing debounce of a consumer's hints. Default 250 ms. */
  debounceMs?: number
  /** Longest a burst of hints delays a read. Default 2 000 ms. */
  maxDebounceMs?: number
  /** Reconnects by cause, reads by cause, state changes and ignored frames; no tenant data. */
  onTelemetry?: (event: LiveTelemetryEvent) => void
}

export interface Live {
  /** Reactive hash of the current query-key scope, for store registrations. */
  readonly scopeHash: string
  /** Register a store against this live instance and its current scope. */
  registerRefresher: Bridge['registerRefresher']
  readonly status: Readonly<Ref<LiveStatus>>
  /** Close the stream and drop pending reads for good. */
  stop(): void
}

/** What a stream source offers `createLive`: the transport, or `installFakeLive`'s fake. */
export interface LiveSource {
  close(): void
  reconnect(delayMs?: number): void
  setIdleTimeout(ms: number): void
}

export interface LiveSourceOptions {
  url: string
  headers?: () => Record<string, string> | Promise<Record<string, string>>
  reconnect: ReconnectPolicy
  hiddenDelayMs: number
  idleTimeoutMs: number
  onMessage: (message: EventStreamMessage) => void
  onStateChange: (state: EventStreamState) => void
  onError: (error: EventStreamError) => void
}

export type LiveSourceFactory = (options: LiveSourceOptions) => LiveSource

const networkSource: LiveSourceFactory = (options) =>
  openEventStream({
    url: options.url,
    headers: options.headers,
    reconnect: options.reconnect,
    visibleOnly: { hiddenDelayMs: options.hiddenDelayMs },
    idleTimeoutMs: options.idleTimeoutMs,
    onMessage: options.onMessage,
    onStateChange: options.onStateChange,
    onError: options.onError,
  })

let sourceFactory: LiveSourceFactory = networkSource

/** Replace the stream source (`installFakeLive` does); `null` restores the network. */
export function setLiveSourceFactory(factory: LiveSourceFactory | null): void {
  sourceFactory = factory ?? networkSource
}

const DEFAULT_RECONNECT: ReconnectPolicy = {
  baseMs: 1000,
  capMs: 30_000,
  resetAfterMs: 60_000,
  onlineJitterMs: 3000,
}
/** Until a `hello` announces the heartbeat, a stream may stay silent twice 15 s. */
const DEFAULT_HEARTBEAT_S = 15

const STATE: Record<EventStreamState, LiveState | null> = {
  connecting: 'connecting',
  open: 'connecting',
  waiting: 'reconnecting',
  paused: 'paused',
  closed: null,
  error: 'stopped',
}

export function createLive(options: CreateLiveOptions): Live {
  const telemetry = options.onTelemetry ?? (() => {})
  const bridge = createBridge({
    queryClient: options.queryClient,
    scope: options.scope,
    minSpacingMs: options.minSpacingMs,
    debounceMs: options.debounceMs,
    maxDebounceMs: options.maxDebounceMs,
    onRead: (cause) => telemetry({ kind: 'read', cause }),
  })
  let generation = 0
  let source: LiveSource | null = null
  let stopped = false

  const setState = (state: LiveState, topics?: readonly string[]) => {
    setLiveStatus(topics === undefined ? { state } : { state, topics })
    telemetry({ kind: 'state', state })
  }

  const close = () => {
    const previous = source
    source = null
    previous?.close()
  }

  const open = (gen: number) => {
    source = sourceFactory({
      url: options.url,
      headers: options.headers,
      reconnect: options.reconnect ?? DEFAULT_RECONNECT,
      hiddenDelayMs: options.hiddenDelayMs ?? 60_000,
      idleTimeoutMs: DEFAULT_HEARTBEAT_S * 2000,
      onStateChange: (state) => {
        const mapped = STATE[state]
        if (gen === generation && mapped) setState(mapped)
      },
      onError: (error) => {
        if (gen === generation) telemetry({ kind: 'reconnect', cause: error.kind })
      },
      onMessage: (message) => {
        if (gen !== generation) return
        const frame = parseFrame(message.event, message.data)
        if (!frame) {
          telemetry({ kind: 'ignored', event: message.event })
          return
        }
        switch (frame.type) {
          case 'unsupported':
            // Another protocol version, whatever shape its hello has: none of its frames are read.
            close()
            setState('stopped')
            return
          case 'hello':
            source?.setIdleTimeout(clampStreamDelay(frame.heartbeat_s * 2000))
            setState('live', frame.topics)
            bridge.reconcile('hello')
            return
          case 'hint':
            bridge.hint(frame.topic, frame.ids)
            return
          case 'status':
            setLiveStatus({ topics: frame.topics })
            return
          case 'gap':
            bridge.reconcile('gap', Math.min(frame.spread_ms, MAX_GAP_SPREAD_MS))
            return
          case 'bye':
            telemetry({ kind: 'reconnect', cause: 'bye' })
            setState('reconnecting')
            // The server's wait, held to 500 ms–10 min: the backoff cap does not shorten it, and
            // the transport adds up to `min(baseMs, capMs)` above it, so one `bye` spreads its tabs.
            source?.reconnect(clampStreamDelay(frame.retry_ms))
            return
        }
      },
    })
  }

  const scope = effectScope(true)
  scope.run(() => {
    watch(
      [() => options.enabled?.() ?? true, () => hashKey(options.scope())],
      ([on]) => {
        generation += 1
        bridge.reset()
        close()
        if (on) {
          setState('connecting')
          open(generation)
        } else {
          setState('off')
        }
      },
      { immediate: true },
    )
  })

  const stop = () => {
    if (stopped) return
    stopped = true
    scope.stop()
    generation += 1
    close()
    bridge.dispose()
    setState('off')
  }

  if (getCurrentScope()) onScopeDispose(stop)

  return {
    get scopeHash() { return hashKey(options.scope()) },
    status: useLiveStatus(),
    registerRefresher: bridge.registerRefresher,
    stop,
  }
}
