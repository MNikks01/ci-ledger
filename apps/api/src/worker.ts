import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { GitHub } from "./modules/github/client.js";
import { GitHubRepository } from "./modules/github/repository.js";
import { listRepos, syncRepo } from "./modules/github/sync.js";
import { SecretBox } from "./lib/secrets.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "ci-ledger-worker");
await migrate(pool);
const metrics = createMetrics();
const stop = new AbortController();
const repo = new GitHubRepository(pool, new SecretBox(config.SECRET_KEY));
const deps = {
  repo,
  open: (token: string) =>
    new GitHub(token, {
      baseUrl: config.GITHUB_API_URL,
      timeoutMs: config.GITHUB_TIMEOUT_MS,
      reserve: config.GITHUB_REQUEST_RESERVE,
      signal: stop.signal,
      track: metrics.track,
    }),
  metrics,
  log,
  intervalMs: config.SYNC_INTERVAL_MS,
  backfillDays: config.BACKFILL_DAYS,
  signal: stop.signal,
};
// Longer than 200 runs usually take. Reading is safe to repeat, so a job whose worker died is simply done again.
const leaseMs = 30 * 60_000;

let lastLoop = Date.now();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming and interrupt in-flight jobs; each puts itself back in the queue. Then release resources.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

function start(p: Promise<void>, what: object) {
  const tracked = p
    .catch((err: unknown) => log.error({ err, ...what }, "job failed to record; it will be retried after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake(); // a slot is free: claim the next job now rather than at the next poll
    });
  inFlight.add(tracked);
}

let wake = () => {};
let lastBacklog = 0;

async function tick() {
  const free = () => config.WORKER_CONCURRENCY - inFlight.size;
  const lists = free() > 0 ? await repo.claimLists(free(), leaseMs) : [];
  for (const l of lists) start(listRepos(l, deps), { connectionId: l.id });
  const repos = free() > 0 ? await repo.claimRepos(free(), leaseMs) : [];
  for (const r of repos) start(syncRepo(r, deps), { repoId: r.id });
  // The queue is counted once per poll interval, not once per claim.
  if (Date.now() - lastBacklog >= config.POLL_INTERVAL_MS) {
    lastBacklog = Date.now();
    metrics.queueBacklog.set(await repo.backlog());
  }
  return lists.length + repos.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    // Poll again straight away while there is work and spare capacity.
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    // Sleep until the poll interval passes, a job finishes, or shutdown starts.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
