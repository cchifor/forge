/**
 * `liveQuery(options, { topics, ids?, reconcile? })` marks a query as one that
 * follows the server's hints: it merges `{ live }` into the query's `meta`,
 * keeps every other key there (`suppressToast`, for one), and changes nothing
 * else. The query keeps its polling; a hint only brings its next read forward.
 *
 * It declares no `Register` augmentation: the application's `query-client.ts`
 * declares `queryMeta`, and a second declaration would not type-check. Put it
 * in the shared query factory so each observer receives the declaration. The
 * bridge reads observer options; an imperative fetch can replace cache meta.
 */
import { computed, isReactive, isRef, unref } from 'vue'

/** What a consumer follows. */
export interface LiveDeclaration {
  /** The topics whose hints re-read this consumer. */
  topics: readonly string[]
  /** Only hints naming one of these ids (or naming none) re-read it. */
  ids?: readonly string[]
  /**
   * Re-read on `hello` and `gap`, and on hints while not polling: for a
   * consumer that does not poll and relies on the stream alone.
   */
  reconcile?: boolean
}

type Meta = Record<string, unknown> | undefined

function merge(meta: unknown, live: LiveDeclaration): Record<string, unknown> {
  return { ...((meta as Meta) ?? {}), live }
}

function mergeOptions<T>(options: T, live: LiveDeclaration): T {
  const meta = (options as { meta?: unknown }).meta
  return {
    ...options,
    meta: isRef(meta) ? computed(() => merge(unref(meta), live)) : merge(meta, live),
  }
}

/**
 * The query options with `live` in their `meta`, of the same type. Options may
 * be a plain object (refs inside are kept), a reactive object, a getter, or a
 * ref; `meta` may itself be a ref. Reactive objects return computed options.
 */
export function liveQuery<T>(options: T, live: LiveDeclaration): T {
  if (typeof options === 'function') {
    const getter = options as () => unknown
    return (() => mergeOptions(getter(), live)) as T
  }
  if (isRef(options)) {
    return computed(() => mergeOptions(options.value, live)) as T
  }
  if (isReactive(options)) return computed(() => mergeOptions(options, live)) as T
  return mergeOptions(options, live)
}

/** The declaration in a `meta`, if it holds a valid one. */
export function liveOf(meta: unknown): LiveDeclaration | undefined {
  const live = (meta as { live?: unknown } | undefined)?.live as LiveDeclaration | undefined
  if (!live || !Array.isArray(live.topics)) return undefined
  return live
}
