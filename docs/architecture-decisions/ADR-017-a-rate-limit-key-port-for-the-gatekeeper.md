# ADR-017: A rate-limit key port for the gatekeeper

- Status: Proposed
- Author: forge team
- Date: 2026-12-08
- Scope: the gatekeeper template's `src/app/gatekeeper/ratelimit.py`,
  `src/app/gatekeeper/routes.py` (`/auth`), `src/app/gatekeeper/metrics.py`,
  `src/app/gatekeeper/redis.py` (the fallback and reconnection counters),
  `src/app/core/errors.py` and its `README.md`
- Related: [[ADR-002]] (ports and adapters), [[ADR-004]] (module-level
  registries)

## Context

The generated gatekeeper's `/auth` is Traefik's ForwardAuth check. After it
verifies a request, it counts it in a fixed one-minute window in Redis,
`ratelimit:<tenant>:<window>`, against the tenant's quota
(`tenant_tier:<tenant>`, else the host's `rate_limit`, 600 by default). It
counts refused requests too.

- **The key is fixed.** Every request of a tenant shares one bucket. A project
  whose sign-in host gives every token the same tenant claim puts all its users
  in one bucket. `kartrainc/kartra-ai`'s console does: every vendor shares one
  600-a-minute bucket, and its load test measured that bucket refusing ordinary
  reads at about 1,150 open live streams
  ([its decision 0071](https://github.com/kartrainc/kartra-ai/blob/develop/docs/decisions/0071-deliver-live-updates-to-the-console-as-invalidation-hints-over-sse.md#consequences),
  corrected 2026-12-07).
- **A project cannot fix it after the check.** The check runs before any project
  code and has already charged the shared bucket, refused requests included. A
  per-user limiter behind it can neither give users buckets of their own nor stop
  a refused request from spending everyone's.
- **The 429 loses its headers.** The generated exception handler builds a new
  response from the `HTTPException` and drops its headers, so the client gets a
  429 without `X-RateLimit-*` and with no hint of when to retry.

## Decision

1. **The key is a port**, in `app.gatekeeper.ratelimit`:

   ```python
   @dataclass(frozen=True)
   class RateLimitSubject:
       tenant_id: str             # the verified tenant: the session's, the key's, the bypass's
       auth_method: str           # "jwt", "api_key" or "test_bypass"
       claims: Mapping[str, Any]  # the verified payload (jwt), or the check's synthetic one; a read-only deep copy
       host: str                  # the forwarded host
       default_limit: int         # the host's rate_limit

   @dataclass(frozen=True)
   class RateLimitKey:
       key: str                   # the bucket: ratelimit:<key>:<window>
       limit: int | None = None   # None: the tenant's quota, as before; else a positive integer
       name: str = "tenant"       # the metric label and the RateLimit-Policy item: low cardinality

   class RateLimitIdentityError(Exception): ...   # the identity cannot be keyed: 403

   RateLimitKeyFunction = Callable[[RateLimitSubject], RateLimitKey | Awaitable[RateLimitKey]]

   def tenant_key(subject: RateLimitSubject) -> RateLimitKey: ...   # the default
   def set_rate_limit_key(function: RateLimitKeyFunction | None) -> None: ...   # None: the default
   def get_rate_limit_key() -> RateLimitKeyFunction: ...
   ```

   - Each of `/auth`'s four call sites (a session, the refresh path, an API key,
     the test bypass) builds the subject from what it has verified. The refresh
     path uses the new token's payload. Every site passes the host `/auth`
     resolved its configuration from.
   - The subject's claims are a read-only deep copy. The call sites mint the
     internal token from the same payload after the key function returns, so
     nothing a key function does to the claims can change that token.
   - The default, `tenant_key`, is `RateLimitKey(subject.tenant_id)`: the same
     Redis key, commands, quota and decision as before.
2. **A project registers its function from its composition root**, at import
   time, like `set_redis` and `set_http_client` (ADR-004). It is a supported
   extension: no generated file is edited or patched.
3. **Failures fail closed.**
   - `RateLimitIdentityError` answers 403 `{"code": "rate_limit_identity"}`.
     It is counted, and charges no bucket. Its optional `name` labels the
     count.
   - Any other exception from the key function, or a result that is not a
     valid `RateLimitKey`, is a 500 (`RateLimitKeyError`), never an admission.
   - A `RateLimitKey` with a zero or negative limit is refused when it is
     built.
   - The counter store is unchanged: the generated `ResilientRedis`, whose
     outage falls back to per-process memory. The fallback is now counted:
     `gatekeeper_redis_fallback_total`, defined but never incremented before,
     counts each switch to memory, the limiter's included, and
     `gatekeeper_redis_reconnections_total` each recovery.
4. **The answer says when to retry.**
   - Every answer carries `RateLimit-Policy: "<name>";q=<limit>;w=60` and
     `RateLimit: "<name>";r=<remaining>;t=<seconds to reset>`
     (draft-ietf-httpapi-ratelimit-headers), beside `X-RateLimit-*`.
   - A 429 adds `Retry-After`, the seconds to the window's end.
   - The generated HTTP exception handler passes an exception's headers to its
     response.
5. **One low-cardinality counter.** `gatekeeper_rate_limit_decisions_total`
   has the labels `key` (the key's name) and `decision` (`admitted`, `refused`
   or `identity_refused`). It has no tenant or user label.

## Alternatives considered

- **A limiter in the project, after the check.** The check has already charged
  the shared bucket, refused requests included. It adds a second limit; it
  cannot isolate one user from another.
- **A limiter in the project, before the check.** It would read the session
  and verify the identity a second time outside the generated code, and the
  tenant's bucket would still be one ceiling for everybody.
- **A configurable claim as the key** (such as `RATE_LIMIT_KEY_CLAIM=sub`). It
  covers one case. It cannot hash an identity, keep the tenant's bucket for API
  keys, choose a limit per key or refuse a malformed identity. One function
  covers all of these with a smaller surface.
- **A larger tenant quota.** It raises the ceiling. The bucket is still shared,
  and one client can still spend it for all.
- **Another algorithm (a sliding window, a token bucket).** Out of scope: the
  default must stay byte-identical. The fixed window's behaviour is documented
  instead: around a window's boundary a client can be admitted up to twice its
  quota within 60 seconds.

## Consequences

- A project that registers nothing keeps today's limiter: the same Redis key,
  commands, quota, decision, `X-RateLimit-*` headers, 429 body and log lines.
  It gains the two structured headers, `Retry-After` on a 429, and the counter.
- `enforce_rate_limit(key, limit, *, name="tenant")` replaces
  `enforce_rate_limit(tenant_id, limit_per_minute)`; positional calls behave as
  before. The private `_check_rate_limit` takes a `RateLimitSubject`.
- The API-key path builds its synthetic payload before the limit check, so the
  key function sees it.
- Any `HTTPException` the gatekeeper raises now reaches the client with its
  headers, such as a 405's `Allow`.
- `/auth`'s auth counter gains the status `rate_limit_identity`.
- Not addressed: the generated Redis pool and its in-memory fallback, which can
  make pool exhaustion or an outage look like an expired session.
- The pull request that carries this work is gated on a regeneration of
  kartra-ai's recipe: only these generated gatekeeper files and their records
  change.

## References

- [kartra-ai decision 0071](https://github.com/kartrainc/kartra-ai/blob/develop/docs/decisions/0071-deliver-live-updates-to-the-console-as-invalidation-hints-over-sse.md),
  its rate-budget correction of 2026-12-07
- [draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)
- `tests/test_gatekeeper_rate_limit_key.py`, `tests/runtime/gatekeeper_contract.py`
