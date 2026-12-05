/**
 * `useLiveRefresh({ topics, refresh })` follows hints for a store that is not a
 * single query: `refresh` runs as a query's read would (debounced, at least
 * 5 s apart, never while the previous refresh is in flight, never in a hidden
 * tab), while `polling()` is true, or always with `reconcile: true`.
 *
 * Call it in a component's setup or an effect scope (it stops with them), or
 * keep the returned function and call it to stop.
 */
import { getCurrentScope, onScopeDispose } from 'vue'

import { registerRefresher, type LiveRefresher } from './bridge'

export type UseLiveRefreshOptions = LiveRefresher

export function useLiveRefresh(options: UseLiveRefreshOptions): () => void {
  const stop = registerRefresher(options)
  if (getCurrentScope()) onScopeDispose(stop)
  return stop
}
