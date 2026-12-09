# Forge: an application-wide `event_stream` transport and a `live_query` extra

Base: 5b6b671f (`kartrainc/forge` main, PR #27).

Date: 2026-12-04. Status: accepted. The owner accepted
[ADR-016](../docs/architecture-decisions/ADR-016-a-live-query-extra-for-the-vue-template.md) on 2026-12-05, with
kartra-ai decisions 0071 and 0072.

Requested scope: the client half of `kartrainc/kartra-ai`'s live updates (its decisions 0071 and 0072). The console
must keep every screen and every request as it is. So every item here is opt-in, and three rules hold:

1. An `app-shell` render without the extras is byte-identical to today's. A regeneration of kartra-ai's recipe
   (`extras: []`) proves it before this pull request merges.
2. The extras only add files: no emitted file is edited when they are on.
3. The generated API client (`src/shared/api/client.ts`), `query-client.ts` and `package.json.jinja` are not touched:
   no dependency is added, and no `Register` augmentation is declared.

| Item | Change | Default |
| --- | --- | --- |
| F-01 | The `event_stream` transport, `openEventStream.ts`, which `useEventStream.ts` runs on when an option asks for it: `fetch` with an abort signal, its own event-stream parser with bounded line and frame sizes (`eventStreamParser.ts`, in `src/shared/composables/`, no dependency), a status and `Content-Type` check, an idle watchdog, options for unbounded full-jitter reconnects with a cap (`retry:`, `Retry-After`, `online`), a visible-tab-only mode, and headers from a function. A 401 or 403 backs off and never calls the session refresh. | today's retry schedule, hidden-tab behaviour and fixed headers |
| F-02 | The `live_query` extra: `src/shared/live/` with `protocol.ts` (the version-1 frames and their zod schemas), `createLive.ts`, `liveQuery.ts`, `useLiveRefresh.ts`, `useLiveStatus.ts`, `bridge.ts`, `testing.ts` (`installFakeLive`). `liveQuery` merges `{ live }` into the existing `meta` and declares no augmentation; the bridge reads `live` from the observers' options, which an imperative `fetchQuery` cannot replace. Re-reads on `hello` and `gap` happen only for consumers that opt in with `reconcile: true`. A query counts as polling when one of its observers polls and the tab is visible. A consumer's hint-driven reads are at least 5 s apart. | off; `app-shell` only, by `extras` |
| F-03 | `forge/frontend_app.py`: `live_query` in `EXTRAS`; validation refuses `live_query` without `event_stream`; `crud-app`'s implicit set excludes `live_query`. `package.json.jinja` is unchanged. | — |
| F-04 | `docs/guides/frontend-layouts.md` (the extras list and a composition example) and a `CHANGELOG.md` entry under Unreleased; `UPGRADING.md` lists breaking changes, and nothing here breaks | — |

## Tests

- **`tests/test_frontend_app_shell.py`.** It covers:
  - the validation (`live_query` without `event_stream`, a repeated name);
  - `resolved_extras` for `crud-app`;
  - the rendered file set with the extras on and off;
  - byte equality of an `app-shell` render without them, against the base.
- **The rendered Vue lane** (`scripts/check_generated_quality.py --language vue`) with the extras on, covering:
  - the transport: fragmented UTF-8 and SSE, oversized and malformed frames, the watchdog, abort, backoff and its cap,
    `Retry-After`, 401 and 403 without any call to `/auth/userinfo`, and hidden tabs;
  - the bridge, part 1:
    - scope matching and a scope switch (A → B → A);
    - lists and ids;
    - inactive, disabled and non-polling queries;
    - a gate that closes mid-stream;
    - a hidden tab, and observers with and without an interval;
    - the 5 s spacing;
    - `meta` merged with an existing `suppressToast`, and an imperative `fetchQuery` replacing the entry's `meta`;
    - the opt-in reconciliation, and a closed gate that is not taken for a consumer that does not poll;
  - the bridge, part 2:
    - several observers sharing `meta`;
    - debounce and the dirty flag;
    - `hello` and `gap` for queries that do not poll;
    - an unknown `v` and unknown events;
  - a Playwright test against a fixture SSE endpoint served by the test harness.
- **The lane** takes `--extras` for the `app-shell` reference; the workflow's `app-shell-live` lane renders it with
  `event_stream` and `live_query`.
- **Coverage** above 80 % on the rendered application, as the lane requires.

## Review round 1

Codex and Fable reviewed the pull request. The accepted findings and what changed:

- **Transport.** T1: every `data:` line counts toward the event bound, so empty lines cannot grow the buffer. T2: the
  idle watchdog also bounds connection setup (no new option). T3: a reconnect clears a pending retry timer. T4:
  `close()` inside `onStateChange` or `onError` stops the attempt: no read, no timer, no state reversal. T5: the last
  `retry:` persists across connections and interruptions, as a floor under the jittered backoff. T6: server delays
  (`retry:`, `Retry-After`, `bye.retry_ms`, the heartbeat's watchdog) are bounded to 500 ms–10 min, `retry:` and
  `bye` also by the policy's cap, and `Retry-After` gets jitter on top. T7: an id-only block or an empty `id:` updates
  the reconnect cursor.
- **Bridge.** B1: a reconciling consumer that turns dirty during a read keeps its eligibility. B2: a non-polling
  reconciling consumer makes up, on return to a visible tab, a read it missed while hidden; pollers wait for their next
  poll. B3: an equal `enabled` or scope value does not reconnect. B4: `useLiveRefresh({ live, … })` binds a store to
  that instance and its scope at registration, so a store of tenant A never runs for B (round 2 follows scope changes).
  B5: if no enabled observer polls, any enabled observer's configured closed gate holds the query, reconciliation
  included. Another enabled observer with an open interval permits reads by polling parity. Gates are checked
  again when a read is due. B7: a `gap` spread never postpones a pending hint. B8: ref, getter and reactive options stay reactive through
  `liveQuery`.
- **Docs.** The `liveQuery.ts` comment; `queryClient` in ADR-016's `createLive` signature.
- **Rejected.** B6, stop hint-driven reads in a hidden tab for an observer with `refetchIntervalInBackground`: that
  observer reads in the background anyway, and the hint only brings its read forward. ADR-016 states the exception.

## Review round 2

Final review; the accepted findings and their regression coverage in the existing rendered test files:

- **R2-1.** `useLiveRefresh` watches the live instance's scope hash and replaces its registration on changes.
  Stores registered under `[]` now refresh when the tenant resolves; retained stores follow A → B → A. Each
  registration belongs only to the current scope, and resets drop pending reads and frames from earlier streams.
- **R2-2.** Cap server floors before adding jitter, preserving spread when `retry:` reaches the policy cap or
  `Retry-After` reaches 10 min, including overflowing values. The maximum is twice the policy cap for `retry:`
  (60 s by default), or 10 min plus the cap for `Retry-After` (10 min 30 s by default, at most 20 min).
  Fixed-schedule added delays are bounded by 10 min too.
- **R2-3.** Hidden catch-up and read eligibility use the same enabled observers. A disabled observer's interval
  must not suppress a non-polling reconciler's catch-up, whether the hint arrives hidden or hiding occurs during debounce.
- **R2-4.** At fire time, skip catch-up when the query's invalidation has already been cleared. This avoids a
  second read after TanStack's focus refetch; a fresh hint still requests its own read.
- **R2-5.** On `openEventStream` only, propagate completed-block cursor updates into `useEventStream.lastEventId`,
  including id-only blocks and empty resets. The default fetch-event-source path is unchanged.
- **R2-6.** Capture and clear `Retry-After` before calling `onError`, so a callback's `reconnect()` cannot carry
  that failed attempt's delay into a later failure.
- **Documented, no gate behavior change: open poller parity.** An enabled observer with an open interval permits
  a read even when another enabled observer has a closed gate and reconciliation is enabled: a hint only brings
  forward the open observer's next read. If no enabled observer polls, any enabled observer's configured closed
  gate holds the query, reconciliation included. A regression test records the open-poller case.
- **Documented, no gate behavior change: literal false.** `refetchInterval: false` is a configured closed gate;
  vue-query unwraps ref-based gates to literal false at the observer. Treating it as unset would bypass that gate.
  Thus `refetchInterval: () => live ? false : n` holds reconciliation while live unless another enabled observer polls.

ADR-016's `liveQuery` signature includes `reconcile?`; the guide's store example follows scope changes. Transport
docs state that idle timeouts also bound connection setup and that `clampStreamDelay` raises nonzero idle timeouts
and `reconnect(0)` to 500 ms (zero disables the watchdog; an omitted reconnect delay connects immediately).

## Gate

Before this pull request merges, kartra-ai's recipe is regenerated twice with its build, and the output is attached
to the pull request:

- with `extras: []`, the only differences allowed are the three generator keys of `.forge/quality.json`, `_src_path`
  in the 18 `.copier-answers.yml` files and their records in `forge.toml`, and the first pass writes no sidecar;
- with `extras: [event_stream, live_query]`, only the extras' files, their records and the recorded extras.

## Release

One pull request. kartra-ai pins its head commit while both pull requests are open, then its merge commit on `main`.
The next minor version's changelog names the two extras and the `crud-app` change to `useEventStream.ts`, whose defaults
are unchanged. kartra-ai then moves its pin in two steps: the pin alone, proven to change only its generator metadata,
then its `extras`.
