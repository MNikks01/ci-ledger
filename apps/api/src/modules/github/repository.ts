import type pg from "pg";
import type { SecretBox } from "../../lib/secrets.js";
import type { Repo, Run } from "./client.js";

export interface Connection {
  org: string;
  status: "ok" | "retrying" | "reconnect";
  error: string | null;
  pausedUntil: string | null;
}
export interface RepoStatus {
  name: string;
  private: boolean;
  /** False while its history is still being read. */
  caughtUp: boolean;
  readTo: string;
  syncedAt: string | null;
  error: string | null;
}
export interface ListJob {
  id: number;
  owner: number;
  org: string;
  token: string;
  attempts: number;
}
export interface RepoJob {
  id: number;
  connectionId: number;
  owner: number;
  org: string;
  token: string;
  name: string;
  private: boolean;
  readTo: Date;
  attempts: number;
}
export interface JobRow {
  id: number;
  attempt: number;
  name: string;
  job_group: string;
  conclusion: string | null;
  started_at: Date;
  completed_at: Date;
  seconds: number;
  minutes: number;
  runner: string;
  sku: string | null;
  list_rate: number | null;
}
const context = (owner: number, org: string) => `${owner}:github:${org}`;

export class GitHubRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly box: SecretBox,
  ) {}

  /** Saves the team's organisation and token, and lists its repositories straight away. False: another organisation is connected. */
  async save(owner: number, org: string, token: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO connections (api_key_id, org, secret) VALUES ($1, $2, $3)
       ON CONFLICT (api_key_id) DO UPDATE
         SET secret = EXCLUDED.secret, status = 'ok', error = NULL, attempts = 0, list_after = now(), paused_until = NULL
         WHERE connections.org = EXCLUDED.org`,
      [owner, org, this.box.encrypt(token, context(owner, org))],
    );
    return rowCount === 1;
  }

  async find(owner: number): Promise<(Connection & { repos: RepoStatus[] }) | undefined> {
    const [conn, repos] = await Promise.all([
      this.pool.query<{ org: string; status: Connection["status"]; error: string | null; paused_until: Date | null }>(
        `SELECT org, status, error, CASE WHEN paused_until > now() THEN paused_until END AS paused_until
         FROM connections WHERE api_key_id = $1`,
        [owner],
      ),
      this.pool.query<{
        name: string;
        private: boolean;
        caught_up_at: Date | null;
        read_to: Date;
        synced_at: Date | null;
        error: string | null;
      }>(
        `SELECT name, private, caught_up_at, read_to, synced_at, error FROM repos
         WHERE api_key_id = $1 AND NOT gone ORDER BY name LIMIT 500`,
        [owner],
      ),
    ]);
    const c = conn.rows[0];
    return (
      c && {
        org: c.org,
        status: c.status,
        error: c.error,
        pausedUntil: c.paused_until?.toISOString() ?? null,
        repos: repos.rows.map((r) => ({
          name: r.name,
          private: r.private,
          caughtUp: r.caught_up_at !== null,
          readTo: r.read_to.toISOString(),
          syncedAt: r.synced_at?.toISOString() ?? null,
          error: r.error,
        })),
      }
    );
  }

  /** Removes the connection and everything read through it. */
  async remove(owner: number): Promise<boolean> {
    return (await this.pool.query("DELETE FROM connections WHERE api_key_id = $1", [owner])).rowCount === 1;
  }

  async syncNow(owner: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `WITH c AS (
         UPDATE connections SET list_after = LEAST(list_after, now()) WHERE api_key_id = $1 AND status <> 'reconnect' RETURNING id
       ), r AS (
         UPDATE repos SET sync_after = LEAST(sync_after, now()) FROM c WHERE connection_id = c.id AND NOT gone
       )
       SELECT 1 FROM c`,
      [owner],
    );
    return rowCount === 1;
  }

  /** Claims organisations whose repositories should be listed. Until done, list_after is when another worker may take over. */
  async claimLists(limit: number, leaseMs: number): Promise<ListJob[]> {
    const { rows } = await this.pool.query<{ id: string; api_key_id: string; org: string; secret: string; attempts: number }>(
      `WITH due AS (
         SELECT id FROM connections
         WHERE status <> 'reconnect' AND list_after <= now() AND (paused_until IS NULL OR paused_until <= now())
         ORDER BY list_after LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE connections c SET list_after = now() + make_interval(secs => $2::float8 / 1000), attempts = c.attempts + 1
       FROM due WHERE c.id = due.id RETURNING c.id, c.api_key_id, c.org, c.secret, c.attempts`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      owner: Number(r.api_key_id),
      org: r.org,
      token: this.box.decrypt(r.secret, context(Number(r.api_key_id), r.org)),
      attempts: r.attempts,
    }));
  }

  /** Records the organisation's repositories. New ones are read from `since`; missing and archived ones are read no more. */
  async listed(job: ListJob, repos: Repo[], since: Date, nextInMs: number): Promise<void> {
    const live = repos.filter((r) => !r.archived && !r.disabled);
    await this.pool.query(
      `WITH seen AS (
         INSERT INTO repos (api_key_id, connection_id, github_id, name, private, default_branch, read_to)
         SELECT $2, $1, r.id, r.name, r.private, r.default_branch, $4
         FROM jsonb_to_recordset($3::jsonb) AS r(id bigint, name text, private boolean, default_branch text)
         WHERE EXISTS (SELECT 1 FROM connections WHERE id = $1)
         ON CONFLICT (connection_id, github_id) DO UPDATE
           SET name = EXCLUDED.name, private = EXCLUDED.private, default_branch = EXCLUDED.default_branch, gone = false
         RETURNING github_id
       ), gone AS (
         UPDATE repos SET gone = true
         WHERE connection_id = $1 AND NOT gone AND github_id <> ALL (SELECT (r->>'id')::bigint FROM jsonb_array_elements($3::jsonb) r)
       )
       UPDATE connections SET status = 'ok', error = NULL, attempts = 0, list_after = now() + make_interval(secs => $5::float8 / 1000)
       WHERE id = $1`,
      [job.id, job.owner, JSON.stringify(live), since, nextInMs],
    );
  }

  /** retryInMs null: the token was refused, so wait for a new one. */
  async connectionFailed(id: number, error: string, retryInMs: number | null): Promise<void> {
    await this.pool.query(
      `UPDATE connections SET status = CASE WHEN $3::float8 IS NULL THEN 'reconnect' ELSE 'retrying' END, error = $2,
              list_after = now() + make_interval(secs => COALESCE($3::float8, 0) / 1000) WHERE id = $1`,
      [id, error, retryInMs],
    );
  }

  /** Out of requests: everything read with this token waits. */
  async pause(connectionId: number, until: Date): Promise<void> {
    await this.pool.query("UPDATE connections SET paused_until = $2 WHERE id = $1", [connectionId, until]);
  }

  async releaseList(id: number): Promise<void> {
    await this.pool.query("UPDATE connections SET list_after = now(), attempts = attempts - 1 WHERE id = $1", [id]);
  }

  async claimRepos(limit: number, leaseMs: number): Promise<RepoJob[]> {
    const { rows } = await this.pool.query<{
      id: string;
      connection_id: string;
      api_key_id: string;
      org: string;
      secret: string;
      name: string;
      private: boolean;
      read_to: Date;
      attempts: number;
    }>(
      `WITH due AS (
         SELECT r.id, c.org, c.secret FROM repos r JOIN connections c ON c.id = r.connection_id
         WHERE NOT r.gone AND r.sync_after <= now() AND c.status <> 'reconnect' AND (c.paused_until IS NULL OR c.paused_until <= now())
         ORDER BY r.sync_after LIMIT $1 FOR UPDATE OF r SKIP LOCKED
       )
       UPDATE repos r SET sync_after = now() + make_interval(secs => $2::float8 / 1000), attempts = r.attempts + 1
       FROM due WHERE r.id = due.id
       RETURNING r.id, r.connection_id, r.api_key_id, due.org, due.secret, r.name, r.private, r.read_to, r.attempts`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      connectionId: Number(r.connection_id),
      owner: Number(r.api_key_id),
      org: r.org,
      token: this.box.decrypt(r.secret, context(Number(r.api_key_id), r.org)),
      name: r.name,
      private: r.private,
      readTo: r.read_to,
      attempts: r.attempts,
    }));
  }

  /** Of these runs, the ones that are new or have changed since they were stored. A re-run changes a finished run. */
  async changed(repoId: number, runs: Run[]): Promise<Run[]> {
    const { rows } = await this.pool.query<{ id: string; updated_at: Date; conclusion: string | null }>(
      "SELECT id, updated_at, conclusion FROM runs WHERE repo_id = $1 AND id = ANY($2::bigint[])",
      [repoId, runs.map((r) => r.id)],
    );
    const known = new Map(rows.map((r) => [Number(r.id), r]));
    return runs.filter((r) => {
      const k = known.get(r.id);
      return !k || +k.updated_at !== +r.updated_at || (k.conclusion === null && r.status === "completed");
    });
  }

  /** Stores a run and its jobs together. Jobs are passed once the run has finished. */
  async store(repo: { id: number; owner: number }, run: Run, jobs: JobRow[]): Promise<void> {
    const open = run.status !== "completed";
    await this.pool.query(
      `WITH team AS (SELECT id FROM api_keys WHERE id = $2 FOR SHARE), w AS (
         INSERT INTO workflows (repo_id, github_id, name, path) SELECT $1, $3, $4, $5 FROM team WHERE EXISTS (SELECT 1 FROM repos WHERE id = $1)
         ON CONFLICT (repo_id, github_id) DO UPDATE SET name = EXCLUDED.name, path = EXCLUDED.path RETURNING id
       ), r AS (
         INSERT INTO runs (repo_id, id, workflow_id, number, event, branch, head_repo, conclusion, created_at, updated_at)
         SELECT $1, $6, w.id, $7, $8, $9, $10, $11, $12, $13 FROM w
         ON CONFLICT (repo_id, id) DO UPDATE SET conclusion = EXCLUDED.conclusion, updated_at = EXCLUDED.updated_at
         RETURNING workflow_id
       )
       INSERT INTO jobs (repo_id, id, run_id, api_key_id, workflow_id, attempt, name, job_group, conclusion, started_at, completed_at,
                         seconds, minutes, runner, sku, list_rate, rate, cost)
       SELECT $1, j.id, $6, $2, r.workflow_id, j.attempt, j.name, j.job_group, j.conclusion, j.started_at, j.completed_at,
              j.seconds, j.minutes, j.runner, j.sku, j.list_rate, COALESCE(t.rate, j.list_rate), j.minutes::bigint * COALESCE(t.rate, j.list_rate, 0)
       FROM r, jsonb_to_recordset($14::jsonb) AS j(id bigint, attempt int, name text, job_group text, conclusion text, started_at timestamptz,
              completed_at timestamptz, seconds int, minutes int, runner text, sku text, list_rate int)
       LEFT JOIN rates t ON t.api_key_id = $2 AND t.runner = j.runner
       ON CONFLICT (repo_id, id) DO NOTHING`,
      [
        repo.id,
        repo.owner,
        run.workflow_id,
        run.name || run.path,
        run.path,
        run.id,
        run.run_number,
        run.event,
        run.head_branch,
        run.head_repository?.id ?? null,
        open ? null : (run.conclusion ?? "unknown"),
        run.created_at,
        run.updated_at,
        JSON.stringify(jobs),
      ],
    );
  }

  /** The first read moved forward; go on at once, or after a pause. */
  async progress(repoId: number, readTo: Date): Promise<void> {
    await this.pool.query("UPDATE repos SET read_to = $2, sync_after = now(), attempts = 0, error = NULL WHERE id = $1", [repoId, readTo]);
  }

  /**
   * Up to date. Next time, read again from `overlapFrom`, or from the oldest run still going if that is earlier. GitHub
   * ends a run after 35 days, so an older one was deleted there.
   */
  async caughtUp(repoId: number, overlapFrom: Date, nextInMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE repos SET read_to = LEAST($2::timestamptz, (SELECT min(created_at) FROM runs WHERE repo_id = $1 AND conclusion IS NULL AND created_at > now() - interval '35 days')),
              caught_up_at = COALESCE(caught_up_at, now()), synced_at = now(), attempts = 0, error = NULL,
              sync_after = now() + make_interval(secs => $3::float8 / 1000) WHERE id = $1`,
      [repoId, overlapFrom, nextInMs],
    );
  }

  async repoFailed(repoId: number, error: string, retryInMs: number): Promise<void> {
    await this.pool.query("UPDATE repos SET error = $2, sync_after = now() + make_interval(secs => $3::float8 / 1000) WHERE id = $1", [
      repoId,
      error,
      retryInMs,
    ]);
  }

  /** Not this repository's fault (shutdown, or the token's limit): it is due again as soon as the token may be used. */
  async releaseRepo(repoId: number): Promise<void> {
    await this.pool.query("UPDATE repos SET sync_after = now(), attempts = attempts - 1 WHERE id = $1", [repoId]);
  }

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM repos r JOIN connections c ON c.id = r.connection_id
       WHERE NOT r.gone AND r.sync_after <= now() AND c.status <> 'reconnect' AND (c.paused_until IS NULL OR c.paused_until <= now())`,
    );
    return rows[0]!.n;
  }
}
