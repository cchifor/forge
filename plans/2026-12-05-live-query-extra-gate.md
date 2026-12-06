# Gate of ADR-016: kartra-ai's recipe regenerated with this build

Date: 2026-12-05. Build: `kartrainc/forge` `feat/live-query-extra` at 4cae0864 (PR #29), after review round 2, the last. Plan:
[2026-12-04-live-query-extra.md](2026-12-04-live-query-extra.md), section *Gate*.

Result: **both runs pass.** With `extras: []` the update changes only the generator metadata. With
`extras: [event_stream, live_query]` it adds only the extras' 22 files and their records, and records the extras.
Neither run writes a sidecar, and a second update changes nothing.

The earlier runs, at 89d3119d and after round 1 at 1a0b38fb, gave the same result. The review fixes change what the
extras' files contain, not which files there are: every run lists the same paths, the same records and the same
answers.

## Method

kartra-ai at a3cea5a (`git archive`), at its checkout path `/workspace/c4/wt/kartra-ai-forge`, in a `python:3.13.14`
container with uv 0.11.14 and `SOURCE_DATE_EPOCH=1791742105`. Each run commits the baseline, then runs kartra's own
entry point, `sh scripts/forge.sh --update --project-path . --json`, with
`FORGE_REQUIREMENT="forge-cli @ git+https://github.com/kartrainc/forge.git@4cae08649c8db0511bdaae08ce1a9f4c20dab9d8"`.
It stages everything (`git add -A`), records the status and the diff, commits, and runs the update a second time.

- **Off:** the recipe as committed (`config.frontend.extras: []`).
- **On:** first a commit that sets `extras: [event_stream, live_query]` in `.forge/quality.json` (the frontend
  entry) and in `deploy/forge/stack.yaml`: 2 files, 9 insertions, 3 deletions. Then the update.

The forge.toml comparison parses the file before and after with `tomllib`, record by record.

## Files every update writes, whatever the build

Both runs also add ten files. Kartra-ai's update guide (`docs/guides/update-forge.md`, steps on `_tasks`, `items`
and the workflows) already deletes them after every update, at any forge revision:

- `.github/workflows/ci-node.yml`, `.github/workflows/quality.yml`;
- `services/mailer/src/routes/items.ts`, `services/mailer/tests/integration/items.test.ts`;
- `services/webhooks/src/routes/items.ts`, `services/webhooks/tests/integration/items.test.ts`;
- `tests/e2e/_tasks/answers.json`, `tests/e2e/_tasks/post_generate.py`, `tests/e2e/_tasks/spec_templates.py`,
  `tests/e2e/tests/.gitkeep`.

Their records are the same before and after (the two workflows have one; the other eight none), and they are left
out of the counts below.

## Off: `extras: []`

| | |
| --- | --- |
| first update | exit 0, no `.forge-merge` sidecar |
| second update | exit 0, no change |
| `.forge/quality.json` | `generator_requirement` and `generator_sha256` (the version stays 1.2.0) |
| `.copier-answers.yml` | the 18 files: `_src_path` only (the build's virtual-environment hash) |
| `forge.toml` | the 18 answers files' records: `sha256` only; no record added, removed or otherwise changed |
| other files | none |

This is the plan's rule 1: an `app-shell` render without the extras is byte-identical to the base's.

## On: `extras: [event_stream, live_query]`

| | |
| --- | --- |
| first update | exit 0, no `.forge-merge` sidecar |
| second update | exit 0, no change |
| `.forge/quality.json` | `generator_requirement` and `generator_sha256` |
| `.copier-answers.yml` | the 18 files: `_src_path`; `apps/frontend`'s also `extras: ''` → `extras: event_stream,live_query` |
| `forge.toml` | the same 18 `sha256` changes, and 22 records added; none removed or otherwise changed |
| files added | 22, all under `apps/frontend/` |
| files changed | none |

The 22 files, by the ownership recorded for them:

- **generated (11):** `src/shared/composables/useEventStream.ts`, `openEventStream.ts`, `eventStreamParser.ts`;
  `src/shared/live/index.ts`, `protocol.ts`, `createLive.ts`, `liveQuery.ts`, `bridge.ts`, `useLiveRefresh.ts`,
  `useLiveStatus.ts`, `testing.ts`.
- **scaffold (11):** `src/shared/composables/useEventStream.test.ts`, `openEventStream.test.ts`,
  `eventStreamParser.test.ts`; `src/shared/live/protocol.test.ts`, `liveQuery.test.ts`, `bridge.test.ts`,
  `createLive.test.ts`; `tests/integration/live.test.ts`; `tests/e2e/live.spec.ts`, `live.html`, `live-fixture.ts`.

This is the plan's rule 2: the extras only add files. No emitted file changes, `package.json` included.

## For kartra-ai

- `tests/e2e/live.spec.ts` runs in the browser suite of `playwright.quality.config.ts`, whose `testDir` is
  `./tests/e2e`. It needs the dev server to serve `tests/e2e/live.html`, which Vite does by default. The production
  run (`playwright.csp.config.ts`) lists its specs, so it leaves the spec out; were it listed, its tests would be
  skipped, not failed.
- The scaffold tests count toward the console's coverage like its own.
- Kartra's own deletions above stay as they are.
