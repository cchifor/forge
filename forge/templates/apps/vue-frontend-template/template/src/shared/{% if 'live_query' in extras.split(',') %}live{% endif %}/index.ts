/**
 * The `live_query` extra (ADR-016): server hints that bring TanStack Query
 * reads forward, over the `event_stream` extra's transport.
 *
 * The application composes it; nothing generated imports it:
 *
 *     // once, where the signed-in shell mounts
 *     createLive({
 *       url: '/api/live/v1/stream',
 *       queryClient: useQueryClient(),
 *       scope: () => (tenant.value ? ['app', tenant.value] : []),
 *       headers: () => ({ 'X-Tenant': tenant.value ?? '' }),
 *       enabled: () => signedIn.value && tenant.value !== null,
 *     })
 *
 *     // in a query factory: the query keeps its polling
 *     useQuery(liveQuery({ queryKey, queryFn, refetchInterval: 60_000 }, { topics: ['orders'] }))
 *
 *     // in a test
 *     const live = installFakeLive()
 */
export { createLive, type CreateLiveOptions, type Live, type LiveTelemetryEvent } from './createLive'
export { liveQuery, type LiveDeclaration } from './liveQuery'
export { useLiveRefresh, type UseLiveRefreshOptions } from './useLiveRefresh'
export { useLiveStatus, type LiveState, type LiveStatus } from './useLiveStatus'
export type { ReadCause } from './bridge'
export {
  LIVE_PROTOCOL_VERSION,
  parseFrame,
  type ByeFrame,
  type GapFrame,
  type HelloFrame,
  type HintFrame,
  type LiveFrame,
  type StatusFrame,
  type UnsupportedHello,
} from './protocol'
