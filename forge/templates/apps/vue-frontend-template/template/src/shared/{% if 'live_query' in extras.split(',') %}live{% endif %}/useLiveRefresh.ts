/**
 * `useLiveRefresh({ live, topics, refresh })` follows hints for a store that is not a
 * single query: `refresh` runs as a query's read would (debounced, at least
 * 5 s apart, never while the previous refresh is in flight, never in a hidden
 * tab), while `polling()` is true, or always with `reconcile: true`.
 *
 * Call it in a component's setup or an effect scope (it stops with them), or
 * keep the returned function and call it to stop. The registration belongs to
 * `live` and follows its current scope, dropping pending work on each switch.
 */
import { getCurrentScope, onScopeDispose, watch } from 'vue'

import type { LiveRefresher } from './bridge'
import type { Live } from './createLive'

export interface UseLiveRefreshOptions extends LiveRefresher {
  live: Live
}

export function useLiveRefresh(options: UseLiveRefreshOptions): () => void {
  const stop = watch(
    () => options.live.scopeHash,
    (_scope, _previous, onCleanup) => {
      onCleanup(options.live.registerRefresher(options))
    },
    { immediate: true },
  )
  if (getCurrentScope()) onScopeDispose(stop)
  return stop
}
