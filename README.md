# CI Ledger

What every GitHub Actions workflow and job costs, and which of those minutes were wasted. It reads an organisation's runs through the GitHub API, prices each job by GitHub's billing rules, and shows the result per day, workflow, job and runner.

![ci-ledger demo](docs/demo.gif)

## Features

- **Ingest:** every repository of one GitHub organisation, 60 days back at first, then every ten minutes. Finished runs are read again for three days, so re-runs are counted.
- **Prices:** GitHub's list price for each standard and larger runner, rounded up to a whole minute per job. Standard runners are free for public repositories, Dependabot and Pages. Self-hosted runners are free.
- **Your own prices:** a runner with no known price is never guessed. Its minutes are shown as not counted until you set a price, and then stored jobs are priced again.
- **Comparison:** each period against the one before it, shown only when that history has been read.
- **Where to save,** per workflow, with the count, the cost and the setting to change:
  - runs that kept going after a newer push on the same branch
  - jobs run again, and how many of them passed with no code change
  - jobs that ran over three times their usual length
  - jobs under a minute, each billed a whole one
  - Linux x64 jobs that have a cheaper arm64 runner with the same cores

| Endpoint                              | Auth    | Purpose                                                          |
| ------------------------------------- | ------- | ---------------------------------------------------------------- |
| `PUT /v1/github`                      | API key | Connect an organisation, or replace its token                    |
| `GET /v1/github`                      | API key | Status of the connection and each repository, never the token    |
| `POST /v1/github/sync`                | API key | Read GitHub now                                                  |
| `DELETE /v1/github`                   | API key | Disconnect, and delete what was read                             |
| `GET /v1/report?days`                 | API key | Total, cost per day and runner, and where to save (1 to 90 days) |
| `GET /v1/workflows?days&limit&offset` | API key | Workflows, most expensive first                                  |
| `GET /v1/workflows/:id?days`          | API key | One workflow: its jobs, its most expensive runs, where to save   |
| `GET /v1/rates`                       | API key | Runners in use, GitHub's price and yours                         |
| `PUT /v1/rates`                       | API key | Set or clear your price for a runner                             |
| `GET /healthz`, `/readyz`, `/metrics` | no      | Liveness, readiness (Postgres; fails while draining), Prometheus |

Each API key is one team and sees only its own data. Another team's records return 404. Every write can be repeated safely, so no `Idempotency-Key` is needed.

**Frontend:** built, because the dashboard is the product. `/` is the bill, `/workflows/:id` is one workflow job by job, and `/settings` holds the connection and the prices. The Next.js app calls the API server-side with one API key, which never reaches the browser. It has no login of its own: deploy it behind SSO or a VPN.

## Run

```bash
cp .env.example .env                          # set POSTGRES_PASSWORD, and SECRET_KEY (openssl rand -base64 32)
docker compose up -d --build --wait           # postgres, api on :3000, worker, web on :3001
docker compose exec api node dist/keys.js web # prints an API key once: put it in .env as WEB_API_KEY
docker compose up -d --wait web
```

**With your organisation:** make a fine-grained token owned by the organisation, with read-only access to Actions and Metadata, and paste it on `/settings`.

**Without one:** uncomment the demo lines in `.env.example`, run `docker compose --profile demo up -d --wait`, and connect the organisation `northpeak` with the token `demo-github-token`. A bundled stand-in plays GitHub with two months of made-up runs.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test  # integration tests skip without it
scripts/smoke.sh http://localhost:3000 cil_... demo                          # against the demo stack
cd apps/web && pnpm e2e                                                      # Playwright, against the demo stack
```

## Tech

```
apps/api/   Express 5: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry
  src/modules/github/       API client, sync (what to read next, retries, limits), connection
  src/modules/pricing/      pricing.ts (price list and billing rules), the team's own prices
  src/modules/reports/      cost queries, findings
  src/modules/auth/, health/
  src/worker.ts             lists repositories and reads runs
  src/dev/                  the GitHub stand-in for tests, demos and CI
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4), server-rendered; writes via server actions
ops/prometheus/  scrape config, p95/p99 recording rules, alerts
scripts/    smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
load/       seed.sql, k6.js
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`, and typescript-eslint's type-checked rules. Every SQL query has a typed row. zod validates env, requests, GitHub's answers, and every API response the web app reads.

**Operations:**

- **Queue:** repositories are Postgres rows claimed with `SKIP LOCKED` and a lease, so workers can be added and a dead worker's repository is picked up again. A claim reads at most 200 runs, so one busy repository does not block the rest.
- **Reading:** runs are read oldest first and stored with their jobs in one statement, so a stopped read leaves no gap and a repeated one adds nothing. GitHub lists at most 1,000 runs per search, so busy periods are split.
- **GitHub's limits:** 500 of a token's hourly requests are left for its other uses. When only those remain, reading pauses until GitHub's reset time.
- **Failures:** requests time out after 15 s and are tried 3 times, then retried later with backoff. One failing repository does not stop the others. A refused token stops reading until a new one is saved. SQL statements time out after 10 s.
- **Database pool:** `DB_POOL_MAX` is 10 per process. Keep (API + worker replicas) × 10 below Postgres `max_connections` (100 by default, so up to 9 processes).
- **Shutdown:** SIGTERM fails readiness, drains requests, hands unfinished repositories back to the queue, then closes the pool under `SHUTDOWN_TIMEOUT_MS`. `docker compose stop` exits 0 for every service.
- **What to watch:** `ops/prometheus/alerts.yml` covers the API or worker down, 5xx rate, p99 latency, readiness, GitHub failing, a stalled worker, queue backlog, failing reads and refused tokens. `docker compose --profile monitoring up` starts Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.
- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations only add (expand, then contract in a later release), so the previous image still runs.
- **Backups:** `backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts. Keep `SECRET_KEY` somewhere else: without it, a restored database cannot use its tokens.

**Security:** GitHub tokens are encrypted with AES-256-GCM and tied to their team and organisation, so a value copied to another row does not decrypt. API keys are random, stored as SHA-256 hashes and shown once. Rate limits apply per IP, and per key for connecting. Who started a run is not stored. CORS allows only `CORS_ORIGINS` (none by default). Credential headers are redacted from logs, and clients never see 5xx details. Containers run as non-root, read-only, with all capabilities dropped. `.trivyignore` lists two busybox findings that had no published fix, with an expiry date.

**Measured** (API on the host, Postgres in Docker, MacBook, k6 for 40 s, one team with 200 workflows, 100,000 runs and 400,000 jobs over 90 days): 803 requests at 20 per second with 0 failures. p95 was 261 ms for the report, 243 ms for the workflow list and 88 ms for one workflow. Costs are added up from the jobs on every request. A team many times this size would need a daily totals table.

## Tradeoffs

- **Not run live:** there was no GitHub organisation to test with. The sync was tested against the stand-in, which follows GitHub's documented API.
- **List prices, not the invoice:** included minutes, discounts and storage are not subtracted or added. GitHub's billing API has the invoiced figures but needs an organisation admin's token.
- **Prices are in the code,** read from GitHub's price page on 19 December 2026. A change at GitHub needs a change in `pricing.ts`.
- **Larger runners are recognised by name:** GitHub reports only the label. Names like `ubuntu-latest-16-cores` are known, and any other name needs a price set once.
- **Savings are estimates** and overlap, so they do not add up. The arm64 figure assumes a job takes as long there.
- **Cost is counted on the day a job starts,** in UTC. A repository that changes between private and public keeps the prices its old jobs had.
- **Polling, not webhooks:** a finished run shows up within about ten minutes. A run started again more than three days later is missed.
- **One organisation per API key,** and no personal accounts or GitHub Enterprise Server.
- **No AI:** every figure is arithmetic, so it can be checked.
