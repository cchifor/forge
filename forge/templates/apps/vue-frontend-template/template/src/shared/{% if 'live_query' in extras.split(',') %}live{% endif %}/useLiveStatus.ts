/**
 * The live layer's state, for tests and telemetry. Nothing in the generated
 * application renders it: a screen keeps its own loading and error states.
 */
import { shallowReadonly, shallowRef, type Ref } from 'vue'

/**
 * `off` no stream should run; `connecting` a stream is opening or open without
 * its `hello`; `live` the subscription is confirmed; `reconnecting` waiting to
 * connect again; `paused` the tab is hidden; `stopped` the stream gave up (a
 * `hello` of another protocol version, or `stop()`).
 */
export type LiveState = 'off' | 'connecting' | 'live' | 'reconnecting' | 'paused' | 'stopped'

export interface LiveStatus {
  state: LiveState
  /** The topics the server delivers now (`hello`, then `status`); `[]` unless live. */
  topics: readonly string[]
}

const status = shallowRef<LiveStatus>({ state: 'off', topics: [] })

/** For `createLive` and `installFakeLive` only. */
export function setLiveStatus(next: Partial<LiveStatus>): void {
  const merged = { ...status.value, ...next }
  if (merged.state !== 'live') merged.topics = []
  status.value = merged
}

export function useLiveStatus(): Readonly<Ref<LiveStatus>> {
  return shallowReadonly(status)
}
