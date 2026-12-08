# ADR-016: A live-query extra for the Vue template

- Status: Accepted
- Author: forge team
- Date: 2026-12-04
- Accepted: by the owner on 2026-12-05, with kartra-ai decisions 0071 and 0072
- Scope: the `event_stream` extra's transport
  (`src/shared/composables/useEventStream.ts`, and the new
  `openEventStream.ts` and `eventStreamParser.ts` beside it), a new `live_query` extra
  (`src/shared/live/`), `EXTRAS` and its validation in
  `forge/frontend_app.py`, `docs/guides/frontend-layouts.md`, and the
  generated-quality lane for Vue
- Related: [[ADR-007]] (separate frontend templates), [[ADR-011]] (the UI
  kit option), [[ADR-015]] (application templates and extras)

## Context

A generated Vue application reads server state through TanStack Query, and
learns about server-side changes by polling: each screen chooses its own
`refetchInterval`. The template has two pieces of a push path, and neither is
enough on its own.

- **`event_stream`.** This extra emits `useEventStream`. Its transport is
  `@microsoft/fetch-event-source` with three retries (2, 5 and 10 s), after
  which the stream stays down. It keeps streams open in hidden tabs, and its
  headers are fixed at connect.
- **The `notifications` component.** It maps an event's `entity_type` to
  query keys (`registerInvalidation`), but only inside a bell, a centre and
  toasts on the shadcn kit.

`kartrainc/kartra-ai` asked for a push path for the screens it already has,
with no visible change ([its decision 0072](https://github.com/kartrainc/kartra-ai/blob/develop/docs/decisions/0072-build-the-live-update-client-in-forge-and-the-hint-stream-in-a-kartra-unit.md)).
It needs a transport that survives an application's whole session, and a
bridge from server hints to TanStack Query. Its server half (tenancy, its
bus, its authorization) stays in the project, so the client must speak a
documented protocol rather than one server's private format.

The backend `streaming.sse` option is out of scope. Options are project-wide,
so it would add the endpoint to every Python backend. Its bus is one Postgres
channel, and its own docstring rules out a shared multi-tenant bus.

## Decision

1. **`event_stream` gets a transport fit for an application-wide stream,
   behind options whose defaults keep today's behaviour.** The transport is
   `openEventStream` (`openEventStream.ts`), its parser `eventStreamParser.ts`.
   `useEventStream` runs on it only when an option asks for it (`reconnect`,
   `visibleOnly`, `idleTimeoutMs`, a line or event bound, or `headers` as a
   function); without one it keeps `@microsoft/fetch-event-source` unchanged,
   so its defaults are today's by construction, not by imitation.
   - It uses `fetch` with an abort signal and parses the body incrementally
     with its own event-stream parser, which bounds line and frame sizes. No
     dependency is added.
   - It checks the status and `Content-Type` before a stream counts as open.
   - The idle watchdog also bounds connection setup, before a response arrives.
     After opening it closes the stream after twice the server's heartbeat.
   - Reconnects can be unbounded, with full-jitter backoff and a cap,
     honouring `retry:`, `Retry-After` and `online`. Going back `online`
     shortens the backoff, never a `retry:` or `Retry-After` floor or a delay
     given to `reconnect()` (a `bye`'s), and while such a floor is pending it
     keeps the jitter the wait drew above it. Many tabs can get one
     `Retry-After` or one `bye` at once, so such a wait is due at its floor plus
     the jitter it drew above it; going back `online` never connects before
     then, even after the floor itself has ended: those tabs must not reconnect
     together the moment it ends. The last `retry:` persists across connections
     and interruptions, as a floor with jitter on top; it is the stream's own,
     so once that floor has ended, going back `online` shortens the jitter above
     it like any backoff.
     Server reconnect delays have a 500 ms floor. `retry:` is capped by the
     policy (30 s by default), itself bounded to 500 ms–10 min; `bye.retry_ms`,
     like any delay given to `reconnect()`, is held to 500 ms–10 min whatever
     the policy's cap, in `createLive` and in the transport. One `bye` can
     reach every tab at once, so under a backoff policy the transport adds the
     first backoff's draw above that delay: a random part up to that backoff's
     ceiling, `min(baseMs, capMs)` (1 s by default), never before the delay and
     at most 10 min plus that ceiling. With a fixed schedule, which draws no
     jitter anywhere, it waits the delay exactly.
     The floor is capped before adding jitter, so the spread survives at the
     ceiling: `retry:` waits at most twice the policy cap (60 s by default).
     `Retry-After` caps its floor at 10 min, then adds jitter up to the policy
     cap (10 min 30 s maximum by default, 20 min at the largest policy cap).
     With a fixed schedule, the added delay is also bounded by 10 min.
     Heartbeat-derived watchdogs use 500 ms–10 min too, below the native
     2^31−1 ms timer limit. `clampStreamDelay` raises nonzero idle timeouts and
     `reconnect(0)` to 500 ms; a zero idle timeout disables the watchdog, and
     `reconnect()` without a delay connects immediately.
     Non-finite JSON durations are rejected; overflowing numeric SSE/header
     delays saturate at the ceiling. Empty ids reset the reconnect cursor, and
     id-only completed blocks update it too.
   - A visible-tab-only mode closes the stream after a hidden delay and
     reopens it on return, after the rest of a `retry:`, `Retry-After` or
     `reconnect()` floor it interrupted and the jitter drawn above it. A
     `Retry-After` or `reconnect()` wait is due at its floor plus that jitter,
     so a return after the floor has ended still waits out the rest of the
     jitter; after a `retry:` floor has ended, it reopens at once. A fixed
     schedule draws no jitter; it goes on where it was, and a stream stopped
     after it stays stopped.
   - Headers can come from a function, called on each connect.
   - The transport never calls the API client's session refresh and never
     signs anyone out: a 401 or 403 backs off. The application's own requests
     stay the only path that refreshes or ends a session.
2. **A new `live_query` extra**, which requires `event_stream`, emits
   `src/shared/live/`:
   - **The protocol**, version 1: SSE events whose `data` is a JSON object,
     validated with zod:

     | Event | Data | Meaning |
     | --- | --- | --- |
     | `hello` | `{v, topics, heartbeat_s, rotate_in_s}` | the subscription is live; the topics this client receives |
     | `hint` | `{topic, ids?}` | re-read what depends on `topic` |
     | `status` | `{topics}` | the live set changed (`[]`: none) |
     | `gap` | `{spread_ms}` | hints may have been missed |
     | `bye` | `{reason, retry_ms}` | the server closes; reconnect after `retry_ms` |

     Unknown events and topics are ignored. A `hello`'s `v` is read before
     its other fields, since another version may give them another shape: a
     `v` other than 1 closes the stream, whatever the rest of the frame holds.
   - **`createLive({ url, queryClient, scope, headers, enabled })`.** `queryClient`
     is required. `scope` returns the
     query-key prefix of the current tenant (or `[]`), `headers` the request
     headers, and `enabled` whether a stream should run.
   - **`liveQuery(options, { topics, ids?, reconcile? })`.** It merges `{ live }` into the
     query's existing `meta`, keeping every other key, and changes nothing
     else. It declares no `Register` augmentation: the template's
     `query-client.ts` already declares `queryMeta`, and a second
     declaration would not type-check. The bridge reads `live` from the
     query's observers' options, never from the cache entry's: an imperative
     `fetchQuery` replaces the entry's options, including `meta`. Plain, ref,
     getter and reactive options retain their reactivity through `useQuery`.
     `useLiveRefresh({ live, topics, refresh })` serves stores that are not a
     single query. It watches that live instance's scope hash and replaces its
     registration on a change, including `[]` resolving to a tenant. Each
     registration belongs only to the current scope; scope is checked before
     scheduling and executing, and a reset drops pending work from the old scope.
     `useLiveStatus()` serves tests and telemetry.
   - **The bridge's matching.**
     - A query matches a hint when its key starts with `scope`, it lists the
       topic, the hint's ids intersect its declared ids (or either side has
       none), and it is polling.
     - A query is polling when at least one of its enabled observers'
       `refetchInterval` resolves to a number and the tab is visible, unless
       that observer sets `refetchIntervalInBackground`. Every observer is
       considered, not only the options last written to the cache entry. In
       a hidden tab a hint only marks the query stale, except for an observer
       with `refetchIntervalInBackground`: its hint brings forward a read it
       would make while hidden anyway.
     - A consumer's hint-driven reads are at least 5 s apart (configurable).
       Hints within that spacing collapse into one read.
     - A consumer re-reads on `hello` and `gap` only when it opts in with
       `reconcile: true`. Such a consumer also takes hints while it does not
       poll, in a visible tab, when none of the query's enabled observers
       configures a `refetchInterval`. If no enabled observer polls, any enabled
       observer's configured interval whose gate is closed holds the query:
       hints, `hello` and `gap` read nothing, reconciliation included. Another
       enabled observer with an open polling interval permits the read: the
       hint only brings forward a read that observer would make anyway (parity).
       Literal `refetchInterval: false` is a configured closed gate, because
       vue-query unwraps a ref-based gate to literal false at the observer.
       Thus `refetchInterval: () => live ? false : n` (poll only when the stream
       is down) holds reconciliation while live, unless another enabled observer
       polls. Gates are checked again when a read is due.
     - On return to a visible tab, non-polling reconciling queries and stores
       make up reads marked stale or skipped while hidden, respecting spacing
       and gates, considering only enabled observers. At fire time, a catch-up
       read is skipped if a read that started after the hint (a focus refetch
       or another) has already updated the query's data; neither a request in
       flight at the hint nor a `setQueryData` write counts. Polling consumers
       keep their next-poll behaviour.
     - Each consumer has a 250 ms trailing debounce (2 s maximum). A consumer
       already reading keeps its reconciliation eligibility, is marked dirty
       and re-reads after that read, never cancelled; a store's lock belongs to
       the store, so neither a reset (an `enabled` toggle) nor a scope switch
       runs two of its refreshes at once. A gap spread cannot postpone a pending
       hint. Inactive queries are only marked stale.
     - A generation counter drops frames from an earlier scope. Only changes
       in enabled or the scope's hash reset the stream, not equal replacements.
   - **`installFakeLive()`**, for tests: `hint()`, `gap()`, `hello()` and
     `status()`.
3. **Extras add files only.** Neither extra edits `main.ts`, `App.vue` or any
   other emitted file. The application composes them. An `app-shell` render
   without them is byte-identical to today's, and `live_query` is opt-in in
   `crud-app` too, which otherwise renders every extra.
4. **No dependency changes.** `package.json.jinja` is not touched. The
   transport carries its own parser, and the existing
   `@microsoft/fetch-event-source` line stays as it is. A new dependency would
   give every project that edited its `package.json` a merge sidecar and
   lockfile changes on update.

## Alternatives considered

- **Add `eventsource-parser`.** It was rejected because of the dependency
  change described in decision 4. An event-stream parser with bounds is small
  and fully testable in the template.
- **Keep `@microsoft/fetch-event-source` and wrap it.** It accepts a custom
  `fetch`, an `onopen` check and a backoff from `onerror`. It was rejected
  because its parser buffers without bounds, and abort and watchdog handling
  would sit around a library rather than in the transport.
- **Generalise the `notifications` component's `registerInvalidation`.** It
  maps entities to keys globally, with no tenant scope, no protocol and no
  rule for queries that are not polling. It also ships inside new UI.
- **Push full payloads and write them into the cache.** That is a second
  authorization path and a second schema per screen. Hints plus re-reads
  through the API keep one of each.
- **A generated hub service** (a Python application template that speaks
  the protocol). It is not now: the one consumer binds tenancy, its bus and
  authorization in its own service. It is reconsidered when a second project
  needs it, and the protocol is the contract that makes the change possible.

## Consequences

- An application can follow server changes with one line per query factory,
  keeping its polling. Reducing polling becomes a per-query choice made later,
  with the protocol's `status` frame to drive it.
- The protocol is versioned. A server is expected to send `hello` only after
  its subscription is live, and a keepalive comment within `heartbeat_s`.
- The `event_stream` transport changes inside `crud-app` renders, which emit
  every extra but `live_query`: an update adds `openEventStream.ts`,
  `eventStreamParser.ts` and their tests, and changes `useEventStream.ts` and
  its test. Its defaults keep today's behaviour, and the change is listed in
  the changelog.
- The generated-quality lane renders the Vue template with the extras on and
  off.
- The pull request that carries this work is gated on a regeneration of
  kartra-ai's recipe, attached to the pull request:
  - with `extras: []`, no difference beyond the generator metadata (the three
    generator keys of `.forge/quality.json`, `_src_path` in the answers files,
    and their records in `forge.toml`);
  - with both extras, only their files and the recorded extras.

## References

- [kartra-ai decision 0071](https://github.com/kartrainc/kartra-ai/blob/develop/docs/decisions/0071-deliver-live-updates-to-the-console-as-invalidation-hints-over-sse.md)
  and [its architecture note](https://github.com/kartrainc/kartra-ai/blob/develop/docs/architecture/live-updates.md)
- `forge/frontend_app.py` (`EXTRAS`, `resolved_extras`)
- `forge/templates/apps/vue-frontend-template/template/package.json.jinja`
- `tests/test_frontend_app_shell.py`
