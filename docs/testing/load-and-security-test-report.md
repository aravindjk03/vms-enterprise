# Load and security test report

Date: 2026-12-07. Branch `claude/practical-tesla-e2io1q`. These results show how this build behaved under the
tests below on one machine; they are not a capacity guarantee for other hardware, and the security checks are not a
penetration test or a certification.

## How to repeat

```bash
# Functional suites (CI runs these on every pull request)
npm test
INTEGRATION_DATABASE_URL=postgresql://… npm run test:integration

# Load: against a running server (set RATE_LIMIT_API_MAX high on it to measure capacity, not the limiter)
LOAD_BASE_URL=https://vms.example.com LOAD_USER=… LOAD_PASSWORD=… LOAD_APPROVER_USER=… \
  npx tsx tests/load/load-test.ts

# Security probe: against a running server, with an ordinary account
PROBE_BASE_URL=https://vms.example.com PROBE_USER=… PROBE_PASSWORD=… npx tsx tests/security/probe.ts
```

Both scripts print each result, can write a JSON report (`LOAD_REPORT`, `PROBE_REPORT`) and exit 1 on failure.
Use test accounts: the load test registers visitors, and the probe spends its account's request budget for a minute.

## Functional suites: three rounds

| Round | Unit tests | Integration tests (real PostgreSQL 16) | Typecheck | `npm audit` |
|---|---|---|---|---|
| 1 (before fixes) | 344 / 344 | 95 / 95 | 0 errors | 2 moderate (glob/minimatch via `@fastify/static`) |
| 2 (after fixes) | 344 / 344 | 100 / 100 | 0 errors | 0 |
| 3 (committed) | 344 / 344 | 100 / 100 | 0 errors | 0 |

New integration tests: a route sweep over all ~200 API routes (anonymous callers refused unless on a reviewed
public list; hostile input never yields a server error or leaks internals) and a gate-event burst test.

The CI pipeline (`npm ci`, audit, typecheck, unit, integration, web build, demo build, Docker image) was run step by
step twice outside GitHub, because GitHub refuses to start Actions jobs on this account ("account is locked due to a
billing issue"). The Docker image was built and started with `docker compose`: 19 migrations applied, the runtime role
enforces row-level security, the API is healthy, runs as `node` with all Linux capabilities dropped, and passed the
security probe (33/33).

## Load test

Production mode (`NODE_ENV=production`), one API process, PostgreSQL 16 on the same 4-core machine, 50 concurrent
connections. Data before the run: 300,000 audit entries and 200,000 gate events (a year of history), plus the
visits each round adds (2,000 registered, approved and checked in through the API, then about 13,000 more from
the write phase).

Read mix: dashboard, visit list and search, gate desk lookup, gate activity, task inbox, vehicles, material register,
contractor workers, dropdown lookups, audit log, the signed-in user. Write phase: visitor registration.

| Run | Visits in DB | Reads/s | Read p50 / p90 / p99 | Registrations/s | Write p99 | Errors |
|---|---|---|---|---|---|---|
| Before fixes | ~2,000 | 71 | 389 / 1,877 / 3,700 ms | 1,061 | 35 ms | 0 (sign-in failed under a gate-event burst, see F1) |
| Round 1 | ~16,000 | 295 | 131 / 328 / 739 ms | 916 | 36 ms | 0 |
| Round 2 | ~31,000 | 241 | 154 / 472 / 667 ms | 869 | 42 ms | 0 |
| Round 3 | ~46,000 | 181 | 175 / 631 / 890 ms | 783 | 43 ms | 0 |
| Confirmation (fresh DB, all fixes) | ~16,000 | 304 | 128 / 314 / 660 ms | 827 | 38 ms | 0 |

Memory levelled off at about 760 MB resident (including the TypeScript loader) and did not grow between rounds.
No request failed and the server logged no errors in any round. Reads slow down as the visit table grows because the
test puts every visit in the same week at one gate (about 9,000 a day), so the gate desk search reads thousands of
upcoming visits; a real site has a few hundred a day.

## Security probe: three rounds plus the container

33 checks: cookie flags; security headers on the console and the API; token tampering (no token, garbage, `alg: none`,
changed payload, guessed secret, expired); SQL/NoSQL injection strings in search; script payloads stored and read
back; creating records at another site or tenant; unknown ids; oversized bodies (413); malformed JSON;
prototype-pollution payloads; path traversal; method-override headers; CORS from a foreign origin; account
enumeration through sign-in and password reset; the sign-in limiter; the per-user API limiter.

| Run | Result |
|---|---|
| Round 1 (local, production mode, default limits) | 33/33 (one check found to be too weak, then tightened) |
| Round 2 | 33/33 |
| Round 3 | 33/33 |
| Docker container (compose) | 33/33 after a fix to the probe itself (it compared error bodies that differ only in request id) |

## Findings and fixes

| # | Severity | Finding | Fix |
|---|---|---|---|
| F1 | High | A burst of granted gate events (a bulk import, a crowd at shift change) made the barrier relay start one database query per event at once. 200,000 events exhausted the connection pool and sign-in failed with HTTP 500. | Bounded queue: at most 4 at a time, backlog 500 (older events are past the 15-second command lifetime anyway). Regression test: 3,000 events at once keep fewer than 20 requests waiting (5,975 before). |
| F2 | Medium | A busy connection pool answered 500. | Answers 503 with `Retry-After: 2`. |
| F3 | High (performance) | Row-level security on tables with a NOT NULL `tenant_id` also allowed `tenant_id IS NULL`, which stopped PostgreSQL from using tenant indexes: the audit log, gate events and visit lists read and sorted every row (audit page 48.7 ms → 0.09 ms after the fix). | Migration 019 drops that policy where no row can match it (it stays where shared rows exist); isolation is unchanged and covered by the tenant-isolation tests. Adds newest-first and status indexes. |
| F4 | Medium (performance) | Lists counted all matching rows on every page (`count(*) OVER()`), 240 ms for the audit log. | The audit log, gate activity and visit list count up to 10,000 and show "10,000+" beyond that. |
| F5 | Low (performance) | Dashboard and schedule "today" counts cast the timestamp (`::date = current_date`), so no index could be used. | Rewritten as date ranges with the same meaning. |
| F6 | Low | The assistant and barrier-open endpoints validated the request before checking the caller, so anonymous callers got 400 instead of 401. | Authentication first. The route sweep now checks every route. |
| F7 | Medium (configuration) | `.example.env` listed about 22 settings the server ignores (some suggesting security features, e.g. `MFA_ENFORCED_FOR_ADMINS`, `ENABLE_HSTS`, `STORAGE_MAX_FILE_SIZE_BYTES`) and left out about 30 it reads (mail, SMS, passkeys, gate relay, assistant, storage). `RATE_LIMIT_API_DEFAULT_MAX` was documented as 100 but ignored (600 in code). | Rewritten from the code; `RATE_LIMIT_API_MAX` and `RATE_LIMIT_PASSWORD_RESET_MAX` are now honoured; console-managed settings are listed. |
| F8 | Moderate (dependency) | `glob` / `minimatch` advisories (GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g, GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) via `@fastify/static` 10. Only reachable at start-up over the server's own folder. | `@fastify/static` 11. The load-test tool was taken at version 9 to avoid a `uuid` advisory in older releases. |
| F9 | Low (hardening) | The API container kept Docker's default Linux capabilities. | `cap_drop: [ALL]`, `no-new-privileges`. |

## Not covered

- Several API instances behind a load balancer: rate limits are kept per instance in memory.
- Long soak tests (hours), failover, backup and restore.
- Browsers other than Chromium, and an accessibility audit.
- A penetration test by an independent party.
