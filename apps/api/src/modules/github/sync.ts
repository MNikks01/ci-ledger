import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { jobGroup, priceJob, runnerOf } from "../pricing/pricing.js";
import { GitHubError, MAX_RUNS, type GitHub, type Job } from "./client.js";
import type { GitHubRepository, JobRow, ListJob, RepoJob } from "./repository.js";

export interface SyncDeps {
  repo: GitHubRepository;
  open: (token: string) => GitHub;
  metrics: Metrics;
  log: { warn(obj: object, msg: string): void };
  /** How often each repository is read once it is up to date. */
  intervalMs: number;
  backfillDays: number;
  now?: () => Date;
  signal?: AbortSignal;
}

const DAY = 86_400_000;
const LIST_EVERY_MS = 3_600_000;
/** A finished run can be started again. Runs this recent are looked at again on every read. */
const OVERLAP_MS = 3 * DAY;
/** Runs read per claim, so that one busy repository does not hold a worker for an hour. */
const RUNS_PER_CLAIM = 200;

/** Lists an organisation's repositories. */
export async function listRepos(job: ListJob, d: SyncDeps): Promise<void> {
  await handled(job.id, job.attempts, d, {
    work: async () => {
      const repos = await d.open(job.token).repos(job.org);
      const since = new Date(+(d.now?.() ?? new Date()) - d.backfillDays * DAY);
      await d.repo.listed(job, repos, since, LIST_EVERY_MS);
    },
    release: () => d.repo.releaseList(job.id),
    failed: (message, retryInMs) => d.repo.connectionFailed(job.id, message, retryInMs),
    forbidden: () => d.repo.connectionFailed(job.id, "This token may not list the organisation's repositories", null),
  });
}

/** Reads a repository's runs forward in time, from where the last read stopped. Safe to repeat: stored runs are skipped. */
export async function syncRepo(job: RepoJob, d: SyncDeps): Promise<void> {
  await handled(job.connectionId, job.attempts, d, {
    work: () => readRuns(job, d),
    release: () => d.repo.releaseRepo(job.id),
    failed: (message, retryInMs) => d.repo.repoFailed(job.id, message, retryInMs),
    forbidden: () => d.repo.repoFailed(job.id, "This token may not read this repository's Actions", LIST_EVERY_MS),
  });
}

async function readRuns(job: RepoJob, d: SyncDeps): Promise<void> {
  const github = d.open(job.token);
  const end = d.now?.() ?? new Date();
  let from = job.readTo;
  let span = +end - +from;
  let left = RUNS_PER_CLAIM;
  while (+from < +end) {
    const to = new Date(Math.min(+end, +from + span));
    const { total, runs } = await github.runs(job.org, job.name, from, to);
    if (total > MAX_RUNS && span > 60_000) {
      span = Math.ceil(span / 2);
      continue;
    }
    if (total > MAX_RUNS) d.log.warn({ repoId: job.id, total }, "more runs in one minute than GitHub lists; they are skipped");
    // Oldest first, so an interrupted read leaves no gap behind it.
    for (const run of (await d.repo.changed(job.id, runs)).sort((a, b) => +a.created_at - +b.created_at)) {
      if (left-- === 0) return d.repo.progress(job.id, from);
      const done = run.status === "completed";
      const jobs = done ? await github.jobs(job.org, job.name, run.id) : [];
      await d.repo.store(job, run, jobRows(jobs, { privateRepo: job.private, workflowPath: run.path }));
      if (done) d.metrics.runs.inc();
    }
    from = to;
    span *= 2;
  }
  await d.repo.caughtUp(job.id, new Date(+end - OVERLAP_MS), d.intervalMs);
}

/** Jobs as they are billed. Skipped jobs, and jobs cancelled before a runner took them, cost nothing and are left out. */
export function jobRows(jobs: readonly Job[], where: { privateRepo: boolean; workflowPath: string }): JobRow[] {
  const rows: JobRow[] = [];
  const seen = new Set<string>();
  for (const j of [...jobs].sort((a, b) => a.run_attempt - b.run_attempt)) {
    if (j.conclusion === "skipped" || !j.started_at || !j.completed_at || !j.runner_id) continue;
    // "Re-run failed jobs" lists the jobs that had passed again, with the same times. They ran, and are billed, once.
    const key = `${j.name}|${+j.started_at}|${+j.completed_at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const runner = runnerOf(j.labels);
    const { seconds, minutes, listRate } = priceJob({ startedAt: j.started_at, completedAt: j.completed_at }, runner, where);
    rows.push({
      id: j.id,
      attempt: j.run_attempt,
      name: j.name,
      job_group: jobGroup(j.name),
      conclusion: j.conclusion,
      started_at: j.started_at,
      completed_at: j.completed_at,
      seconds,
      minutes,
      runner: runner.name,
      sku: runner.sku,
      list_rate: listRate,
    });
  }
  return rows;
}

interface Unit {
  work: () => Promise<void>;
  release: () => Promise<void>;
  failed: (message: string, retryInMs: number) => Promise<void>;
  forbidden: () => Promise<void>;
}

/** Runs one unit of reading and records how it ended. */
async function handled(connectionId: number, attempts: number, d: SyncDeps, unit: Unit): Promise<void> {
  try {
    await unit.work();
    d.metrics.syncs.inc({ status: "ok" });
  } catch (err) {
    if (d.signal?.aborted) return unit.release();
    if (!(err instanceof GitHubError)) {
      d.log.warn({ err, connectionId }, "reading GitHub failed");
      d.metrics.syncs.inc({ status: "failed" });
      return unit.failed("Something went wrong on our side", backoffMs(attempts) + 5_000);
    }
    d.metrics.syncs.inc({ status: err.kind === "limited" ? "limited" : err.kind === "auth" ? "refused" : "failed" });
    if (err.kind === "limited") {
      // Never sooner than a minute: the two clocks may differ.
      await d.repo.pause(connectionId, new Date(Math.max(+(err.retryAt ?? 0), Date.now() + 60_000)));
      return unit.release();
    }
    if (err.kind === "auth") return d.repo.connectionFailed(connectionId, "GitHub refused the token", null);
    if (err.kind === "forbidden") return unit.forbidden();
    // Deleted or hidden since the repositories were listed: the next listing settles it.
    await unit.failed(err.message, err.kind === "gone" ? LIST_EVERY_MS : backoffMs(attempts) + 5_000);
  }
}
