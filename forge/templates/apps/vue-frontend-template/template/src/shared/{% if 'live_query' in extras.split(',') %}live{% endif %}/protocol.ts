/**
 * The live-query protocol, version 1 (ADR-016): server-sent events whose `data`
 * is a JSON object.
 *
 * | Event   | Data                                     | Meaning                                              |
 * | ------- | ---------------------------------------- | ---------------------------------------------------- |
 * | `hello` | `{v, topics, heartbeat_s, rotate_in_s}`  | the subscription is live; the topics this client gets |
 * | `hint`  | `{topic, ids?}`                          | re-read what depends on `topic`                      |
 * | `status`| `{topics}`                               | the live set changed (`[]`: none)                    |
 * | `gap`   | `{spread_ms}`                            | hints may have been missed                           |
 * | `bye`   | `{reason, retry_ms}`                     | the server closes; reconnect after `retry_ms`        |
 *
 * A server sends `hello` only once its subscription is live, and a keepalive
 * comment within `heartbeat_s` of silence. Unknown events, unknown keys and
 * topics no consumer declares are ignored. A `hello`'s `v` is read before its
 * other fields: a `hello` whose `v` is not 1 closes the stream, whatever the
 * rest of it looks like.
 */
import { z } from 'zod'

export const LIVE_PROTOCOL_VERSION = 1

const topic = z.string().min(1)
const ids = z.array(z.string().min(1))

export const helloFrame = z.object({
  v: z.number().int(),
  topics: z.array(topic),
  heartbeat_s: z.number().finite().positive(),
  rotate_in_s: z.number().finite().nonnegative(),
})

export const hintFrame = z.object({ topic, ids: ids.optional() })

export const statusFrame = z.object({ topics: z.array(topic) })

export const gapFrame = z.object({ spread_ms: z.number().finite().nonnegative() })

export const byeFrame = z.object({ reason: z.string(), retry_ms: z.number().finite().nonnegative() })

export type HelloFrame = z.infer<typeof helloFrame>
export type HintFrame = z.infer<typeof hintFrame>
export type StatusFrame = z.infer<typeof statusFrame>
export type GapFrame = z.infer<typeof gapFrame>
export type ByeFrame = z.infer<typeof byeFrame>

/** A `hello` that advertises another version: only its `v` is read. */
export interface UnsupportedHello {
  v: unknown
}

export type LiveFrame =
  | ({ type: 'hello' } & HelloFrame)
  | ({ type: 'unsupported' } & UnsupportedHello)
  | ({ type: 'hint' } & HintFrame)
  | ({ type: 'status' } & StatusFrame)
  | ({ type: 'gap' } & GapFrame)
  | ({ type: 'bye' } & ByeFrame)

const SCHEMAS = {
  hello: helloFrame,
  hint: hintFrame,
  status: statusFrame,
  gap: gapFrame,
  bye: byeFrame,
} as const

export type LiveFrameType = keyof typeof SCHEMAS

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * One SSE event as a frame: `null` for an unknown event or data that is not a
 * valid frame of its kind. A `hello` that advertises a `v` other than
 * `LIVE_PROTOCOL_VERSION` is `unsupported` before any other field is checked,
 * since another version may give them another shape.
 */
export function parseFrame(event: string, data: string): LiveFrame | null {
  if (!Object.hasOwn(SCHEMAS, event)) return null
  const type = event as LiveFrameType
  let json: unknown
  try {
    json = JSON.parse(data)
  } catch {
    return null
  }
  if (type === 'hello' && isRecord(json) && Object.hasOwn(json, 'v') && json.v !== LIVE_PROTOCOL_VERSION) {
    return { type: 'unsupported', v: json.v }
  }
  const parsed = SCHEMAS[type].safeParse(json)
  return parsed.success ? ({ type, ...parsed.data } as LiveFrame) : null
}
