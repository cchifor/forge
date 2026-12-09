import { describe, expect, it } from 'vitest'

import { LIVE_PROTOCOL_VERSION, parseFrame } from './protocol'

describe('parseFrame', () => {
  it('reads the five frames of version 1', () => {
    expect(LIVE_PROTOCOL_VERSION).toBe(1)
    expect(parseFrame('hello', '{"v":1,"topics":["a"],"heartbeat_s":15,"rotate_in_s":240}')).toEqual({
      type: 'hello',
      v: 1,
      topics: ['a'],
      heartbeat_s: 15,
      rotate_in_s: 240,
    })
    expect(parseFrame('hint', '{"topic":"a","ids":["1","2"]}')).toEqual({ type: 'hint', topic: 'a', ids: ['1', '2'] })
    expect(parseFrame('hint', '{"topic":"a"}')).toEqual({ type: 'hint', topic: 'a' })
    expect(parseFrame('status', '{"topics":[]}')).toEqual({ type: 'status', topics: [] })
    expect(parseFrame('gap', '{"spread_ms":5000}')).toEqual({ type: 'gap', spread_ms: 5000 })
    expect(parseFrame('bye', '{"reason":"rotate","retry_ms":1200}')).toEqual({
      type: 'bye',
      reason: 'rotate',
      retry_ms: 1200,
    })
  })

  it('drops keys it does not know, so a server may add some', () => {
    expect(parseFrame('hint', '{"topic":"a","extra":true}')).toEqual({ type: 'hint', topic: 'a' })
  })

  it('reads a hello’s version before its other fields, so createLive can refuse another version of any shape', () => {
    expect(parseFrame('hello', '{"v":2,"topics":[],"heartbeat_s":15,"rotate_in_s":0}')).toEqual({ type: 'unsupported', v: 2 })
    expect(parseFrame('hello', '{"v":2,"topics":["a"],"heartbeat_s":15,"rotate_in":"PT4M"}')).toEqual({
      type: 'unsupported',
      v: 2,
    })
    expect(parseFrame('hello', '{"v":2}')).toEqual({ type: 'unsupported', v: 2 })
    expect(parseFrame('hello', '{"v":"1","topics":["a"],"heartbeat_s":15,"rotate_in_s":240}')).toEqual({
      type: 'unsupported',
      v: '1',
    })
    // A hello that advertises no version, or version 1 in another shape, is no frame at all.
    expect(parseFrame('hello', '{"topics":["a"],"heartbeat_s":15,"rotate_in_s":240}')).toBeNull()
    expect(parseFrame('hello', '[2]')).toBeNull()
    expect(parseFrame('hello', '{"v":1,"topics":["a"],"heartbeat_s":15,"rotate_in":"PT4M"}')).toBeNull()
  })

  it('ignores unknown events, invalid JSON and invalid frames', () => {
    expect(parseFrame('', '{"topic":"a"}')).toBeNull()
    expect(parseFrame('message', '{"topic":"a"}')).toBeNull()
    expect(parseFrame('toString', '{}')).toBeNull()
    expect(parseFrame('hint', 'not json')).toBeNull()
    expect(parseFrame('hint', '{"topic":""}')).toBeNull()
    expect(parseFrame('hint', '{"topic":"a","ids":[1]}')).toBeNull()
    expect(parseFrame('hello', '{"v":1,"topics":["a"],"heartbeat_s":0,"rotate_in_s":1}')).toBeNull()
    expect(parseFrame('gap', '{"spread_ms":-1}')).toBeNull()
    expect(parseFrame('bye', '{"reason":"rotate"}')).toBeNull()
  })
})
