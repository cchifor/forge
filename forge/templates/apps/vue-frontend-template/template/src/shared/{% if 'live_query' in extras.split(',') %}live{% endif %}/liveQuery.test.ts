import { describe, expect, it } from 'vitest'
import { computed, isRef, ref, type Ref } from 'vue'

import { liveOf, liveQuery } from './liveQuery'

const live = { topics: ['orders'], ids: ['o1'] }

describe('liveQuery', () => {
  it('merges live into the existing meta and changes nothing else', () => {
    const queryKey = computed(() => ['app', 'a'])
    const options = { queryKey, refetchInterval: 60_000, meta: { suppressToast: true } }
    const result = liveQuery(options, live)
    expect(result).toEqual({ queryKey, refetchInterval: 60_000, meta: { suppressToast: true, live } })
    expect(result.queryKey).toBe(queryKey)
    expect(options.meta).toEqual({ suppressToast: true })
  })

  it('adds a meta where there was none', () => {
    expect(liveQuery({ queryKey: ['k'] }, { topics: ['t'] })).toEqual({ queryKey: ['k'], meta: { live: { topics: ['t'] } } })
  })

  it('keeps a getter a getter, and a ref a ref', () => {
    let interval = 1000
    const getter = liveQuery(() => ({ queryKey: ['k'], refetchInterval: interval }), live)
    interval = 2000
    expect(getter()).toEqual({ queryKey: ['k'], refetchInterval: 2000, meta: { live } })
    const source = ref({ queryKey: ['k'], meta: { suppressToast: true } as Record<string, unknown> })
    const reffed = liveQuery(source as Ref<{ queryKey: string[]; meta: Record<string, unknown> }>, live)
    expect(isRef(reffed)).toBe(true)
    source.value = { queryKey: ['k2'], meta: {} }
    expect(reffed.value).toEqual({ queryKey: ['k2'], meta: { live } })
  })

  it('follows a meta given as a ref', () => {
    const meta = ref<Record<string, unknown>>({ suppressToast: false })
    const result = liveQuery({ queryKey: ['k'], meta }, live)
    const merged = result.meta as unknown as Ref<Record<string, unknown>>
    meta.value = { suppressToast: true }
    expect(merged.value).toEqual({ suppressToast: true, live })
  })
})

describe('liveOf', () => {
  it('reads a declaration, and nothing else', () => {
    expect(liveOf({ live })).toBe(live)
    expect(liveOf(undefined)).toBeUndefined()
    expect(liveOf({ live: { topics: 'orders' } })).toBeUndefined()
    expect(liveOf({ suppressToast: true })).toBeUndefined()
  })
})
