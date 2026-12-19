import type pg from "pg";
import { ARM_SAVING } from "../pricing/pricing.js";
import type { FindingKind, RawFinding } from "./findings.js";

/** A period and the one just before it, in whole UTC days: GitHub bills by the UTC day. */
export interface Period {
  from: Date;
  previousFrom: Date;
}
export interface Totals {
  cost: number;
  previousCost: number;
  minutes: number;
  jobs: number;
  /** Minutes on runners with no known price, so missing from the cost. */
  unpricedMinutes: number;
}
export interface WorkflowRow {
  id: number;
  name: string;
  path: string;
  repo: string;
  cost: number;
  previousCost: number;
  minutes: number;
  runs: number;
  failedCost: number;
}
export interface JobGroupRow {
  name: string;
  runner: string;
  cost: number;
  minutes: number;
  jobs: number;
  failed: number;
  median: number;
  p95: number;
}
export interface RunRow {
  id: number;
  number: number;
  branch: string | null;
  event: string;
  conclusion: string | null;
  createdAt: string;
  cost: number;
  minutes: number;
}

const num = (v: string | number | null) => Number(v ?? 0);

/** Sums are in millionths of a dollar. In every query `$1` is the team and `$2` the start of the period. */
export class ReportRepository {
  constructor(private readonly pool: pg.Pool) {}

  async totals(owner: number, p: Period): Promise<Totals> {
    const { rows } = await this.pool.query<Record<"cost" | "previous" | "minutes" | "jobs" | "unpriced", string | null>>(
      `SELECT sum(cost) FILTER (WHERE started_at >= $2) AS cost, sum(cost) FILTER (WHERE started_at < $2) AS previous,
              sum(minutes) FILTER (WHERE started_at >= $2) AS minutes, count(*) FILTER (WHERE started_at >= $2) AS jobs,
              sum(minutes) FILTER (WHERE started_at >= $2 AND rate IS NULL) AS unpriced
       FROM jobs WHERE api_key_id = $1 AND started_at >= $3`,
      [owner, p.from, p.previousFrom],
    );
    const r = rows[0]!;
    return {
      cost: num(r.cost),
      previousCost: num(r.previous),
      minutes: num(r.minutes),
      jobs: num(r.jobs),
      unpricedMinutes: num(r.unpriced),
    };
  }

  /** The first run stored, and how many repositories are still having their history read. */
  async history(owner: number): Promise<{ from: Date | null; reading: number }> {
    const { rows } = await this.pool.query<{ since: Date | null; reading: number }>(
      `SELECT min((SELECT min(created_at) FROM runs WHERE repo_id = repos.id)) AS since,
              count(*) FILTER (WHERE caught_up_at IS NULL AND NOT gone)::int AS reading FROM repos WHERE api_key_id = $1`,
      [owner],
    );
    return { from: rows[0]!.since, reading: rows[0]!.reading };
  }

  async days(owner: number, from: Date, workflowId?: number): Promise<{ day: string; cost: number; minutes: number }[]> {
    const { rows } = await this.pool.query<{ day: string; cost: string; minutes: string }>(
      `SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(j.cost, 0) AS cost, COALESCE(j.minutes, 0) AS minutes
       FROM generate_series($2::timestamptz AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', interval '1 day') d
       LEFT JOIN (SELECT date_trunc('day', started_at AT TIME ZONE 'UTC') AS day, sum(cost) AS cost, sum(minutes) AS minutes
                  FROM jobs WHERE api_key_id = $1 AND started_at >= $2 ${workflowId ? "AND workflow_id = $3" : ""} GROUP BY 1) j ON j.day = d
       ORDER BY d`,
      workflowId ? [owner, from, workflowId] : [owner, from],
    );
    return rows.map((r) => ({ day: r.day, cost: num(r.cost), minutes: num(r.minutes) }));
  }

  async runners(owner: number, from: Date): Promise<{ runner: string; cost: number; minutes: number; priced: boolean }[]> {
    const { rows } = await this.pool.query<{ runner: string; cost: string; minutes: string; priced: boolean }>(
      `SELECT runner, sum(cost) AS cost, sum(minutes) AS minutes, bool_and(rate IS NOT NULL) AS priced
       FROM jobs WHERE api_key_id = $1 AND started_at >= $2 GROUP BY runner ORDER BY sum(cost) DESC, sum(minutes) DESC LIMIT 20`,
      [owner, from],
    );
    return rows.map((r) => ({ runner: r.runner, cost: num(r.cost), minutes: num(r.minutes), priced: r.priced }));
  }

  async workflows(
    owner: number,
    p: Period,
    page: { limit: number; offset: number },
    id?: number,
  ): Promise<{ workflows: WorkflowRow[]; total: number }> {
    const { rows } = await this.pool.query<
      Record<"id" | "cost" | "previous" | "minutes" | "runs" | "failed" | "total", string | null> & Record<"name" | "path" | "repo", string>
    >(
      `SELECT w.id, w.name, w.path, r.name AS repo, j.*, count(*) OVER () AS total FROM (
         SELECT workflow_id, sum(cost) FILTER (WHERE started_at >= $2) AS cost, sum(cost) FILTER (WHERE started_at < $2) AS previous,
                sum(minutes) FILTER (WHERE started_at >= $2) AS minutes, count(DISTINCT run_id) FILTER (WHERE started_at >= $2) AS runs,
                sum(cost) FILTER (WHERE started_at >= $2 AND conclusion = 'failure') AS failed
         FROM jobs WHERE api_key_id = $1 AND started_at >= $3 ${id ? "AND workflow_id = $6" : ""} GROUP BY workflow_id
       ) j JOIN workflows w ON w.id = j.workflow_id JOIN repos r ON r.id = w.repo_id
       WHERE j.minutes IS NOT NULL ORDER BY j.cost DESC, j.minutes DESC, w.id LIMIT $4 OFFSET $5`,
      [owner, p.from, p.previousFrom, page.limit, page.offset, ...(id ? [id] : [])],
    );
    return {
      total: num(rows[0]?.total ?? 0),
      workflows: rows.map((r) => ({
        id: num(r.id),
        name: r.name,
        path: r.path,
        repo: r.repo,
        cost: num(r.cost),
        previousCost: num(r.previous),
        minutes: num(r.minutes),
        runs: num(r.runs),
        failedCost: num(r.failed),
      })),
    };
  }

  /** The workflow's names, if it is this team's. */
  async workflow(owner: number, id: number): Promise<{ id: number; name: string; path: string; repo: string; org: string } | undefined> {
    const { rows } = await this.pool.query<{ name: string; path: string; repo: string; org: string }>(
      `SELECT w.name, w.path, r.name AS repo, c.org
       FROM workflows w JOIN repos r ON r.id = w.repo_id JOIN connections c ON c.id = r.connection_id
       WHERE w.id = $2 AND r.api_key_id = $1`,
      [owner, id],
    );
    return rows[0] && { id, ...rows[0] };
  }

  async jobs(workflowId: number, from: Date): Promise<JobGroupRow[]> {
    const { rows } = await this.pool.query<
      Record<"cost" | "minutes" | "jobs" | "failed", string> & { name: string; runner: string; median: number; p95: number }
    >(
      `SELECT job_group AS name, runner, sum(cost) AS cost, sum(minutes) AS minutes, count(*) AS jobs,
              count(*) FILTER (WHERE conclusion = 'failure') AS failed,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median, percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds) AS p95
       FROM jobs WHERE workflow_id = $1 AND started_at >= $2
       GROUP BY job_group, runner ORDER BY sum(cost) DESC, sum(minutes) DESC LIMIT 50`,
      [workflowId, from],
    );
    return rows.map((r) => ({
      name: r.name,
      runner: r.runner,
      cost: num(r.cost),
      minutes: num(r.minutes),
      jobs: num(r.jobs),
      failed: num(r.failed),
      median: Math.round(r.median),
      p95: Math.round(r.p95),
    }));
  }

  async costliestRuns(workflowId: number, from: Date): Promise<RunRow[]> {
    const { rows } = await this.pool.query<
      Record<"id" | "cost" | "minutes", string> & {
        number: number;
        branch: string | null;
        event: string;
        conclusion: string | null;
        created_at: Date;
      }
    >(
      `SELECT r.id, r.number, r.branch, r.event, r.conclusion, r.created_at, j.cost, j.minutes
       FROM (SELECT repo_id, run_id, sum(cost) AS cost, sum(minutes) AS minutes FROM jobs WHERE workflow_id = $1 AND started_at >= $2
             GROUP BY repo_id, run_id ORDER BY sum(cost) DESC, sum(minutes) DESC LIMIT 10) j
       JOIN runs r ON r.repo_id = j.repo_id AND r.id = j.run_id ORDER BY j.cost DESC, j.minutes DESC`,
      [workflowId, from],
    );
    return rows.map((r) => ({
      id: num(r.id),
      number: r.number,
      branch: r.branch,
      event: r.event,
      conclusion: r.conclusion,
      createdAt: r.created_at.toISOString(),
      cost: num(r.cost),
      minutes: num(r.minutes),
    }));
  }

  /** The five kinds of waste, per workflow. `workflowId` narrows them to one. */
  async findings(owner: number, from: Date, workflowId?: number): Promise<RawFinding[]> {
    const only = (column: string) => (workflowId ? `AND ${column} = $3` : "");
    const params = workflowId ? [owner, from, workflowId] : [owner, from];
    const arm = `$${params.length + 1}::text[], $${params.length + 2}::float8[]`;
    const found = await Promise.all([
      this.find(
        "superseded",
        // The part of each job that ran after a newer run had started on the same branch.
        `SELECT w.workflow_id, count(DISTINCT w.id) FILTER (WHERE j.completed_at > w.next_at) AS count, count(DISTINCT w.id) AS of,
                NULL AS job, NULL::float8 AS extra,
                sum(j.cost * extract(epoch FROM j.completed_at - GREATEST(j.started_at, w.next_at)) / GREATEST(j.seconds, 1))
                  FILTER (WHERE j.completed_at > w.next_at) AS saving
         FROM (SELECT r.repo_id, r.id, r.workflow_id,
                      lead(r.created_at) OVER (PARTITION BY r.workflow_id, r.event, r.head_repo, r.branch ORDER BY r.created_at, r.id) AS next_at
               FROM runs r JOIN repos ON repos.id = r.repo_id
               WHERE repos.api_key_id = $1 AND r.created_at >= $2 ${only("r.workflow_id")}
                 AND r.event IN ('pull_request', 'pull_request_target', 'push')
                 AND r.branch IS NOT NULL AND NOT (r.event = 'push' AND r.branch = repos.default_branch)) w
         JOIN jobs j ON j.repo_id = w.repo_id AND j.run_id = w.id AND j.attempt = 1
         GROUP BY w.workflow_id`,
        params,
      ),
      this.find(
        "reruns",
        `SELECT j.workflow_id, count(*) AS count, 0 AS of, mode() WITHIN GROUP (ORDER BY j.job_group) AS job,
                count(*) FILTER (WHERE j.conclusion = 'success' AND EXISTS (
                  SELECT 1 FROM jobs p WHERE p.repo_id = j.repo_id AND p.run_id = j.run_id AND p.name = j.name AND p.attempt < j.attempt
                    AND p.conclusion = 'failure'))::float8 AS extra, sum(j.cost) AS saving
         FROM jobs j WHERE j.api_key_id = $1 AND j.started_at >= $2 ${only("j.workflow_id")} AND j.attempt > 1 GROUP BY j.workflow_id`,
        params,
      ),
      this.find(
        "runaway",
        `SELECT j.workflow_id, count(*) AS count, 0 AS of, (array_agg(j.job_group ORDER BY j.seconds DESC))[1] AS job,
                (array_agg(m.median ORDER BY j.seconds DESC))[1] AS extra, sum(j.cost * (1 - 3 * m.median / j.seconds)) AS saving
         FROM jobs j
         JOIN (SELECT workflow_id, job_group, runner, percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median FROM jobs
               WHERE api_key_id = $1 AND started_at >= $2 ${only("workflow_id")} GROUP BY 1, 2, 3 HAVING count(*) >= 10) m
           USING (workflow_id, job_group, runner)
         WHERE j.api_key_id = $1 AND j.started_at >= $2 AND j.seconds > GREATEST(900, 3 * m.median) GROUP BY j.workflow_id`,
        params,
      ),
      this.find(
        "short_jobs",
        `SELECT workflow_id, count(*) FILTER (WHERE seconds < 60) AS count, count(*) AS of, NULL AS job, NULL::float8 AS extra,
                sum(cost * (1 - seconds / 60.0)) FILTER (WHERE seconds < 60) AS saving
         FROM jobs WHERE api_key_id = $1 AND started_at >= $2 ${only("workflow_id")} GROUP BY workflow_id`,
        params,
      ),
      this.find(
        "arm",
        `SELECT j.workflow_id, count(*) AS count, 0 AS of, NULL AS job, NULL::float8 AS extra, sum(j.cost * a.share) AS saving
         FROM jobs j JOIN unnest(${arm}) AS a(sku, share) ON a.sku = j.sku
         WHERE j.api_key_id = $1 AND j.started_at >= $2 ${only("j.workflow_id")} AND j.rate = j.list_rate GROUP BY j.workflow_id`,
        [...params, [...ARM_SAVING.keys()], [...ARM_SAVING.values()]],
      ),
    ]);
    return found.flat();
  }

  private async find(kind: FindingKind, sql: string, params: unknown[]): Promise<RawFinding[]> {
    const { rows } = await this.pool.query<
      Record<"workflow_id" | "count" | "of" | "saving", string> &
        Record<"name" | "path" | "repo", string> & { job: string | null; extra: number | null }
    >(
      `SELECT f.*, w.name, w.path, r.name AS repo FROM (${sql}) f JOIN workflows w ON w.id = f.workflow_id JOIN repos r ON r.id = w.repo_id
       WHERE f.saving > 0 ORDER BY f.saving DESC LIMIT 50`,
      params,
    );
    return rows.map((r) => ({
      kind,
      workflowId: num(r.workflow_id),
      workflow: r.name,
      path: r.path,
      repo: r.repo,
      saving: num(r.saving),
      count: num(r.count),
      of: num(r.of),
      job: r.job,
      extra: r.extra,
    }));
  }
}
