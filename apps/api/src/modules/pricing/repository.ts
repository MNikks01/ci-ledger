import type pg from "pg";

export interface RunnerUse {
  runner: string;
  /** Millionths of a dollar a minute. Null: not known. */
  listRate: number | null;
  rate: number | null;
  minutes: number;
}

export class RateRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Runners used in the last 90 days, and any others with a price, busiest first. */
  async list(owner: number): Promise<RunnerUse[]> {
    const { rows } = await this.pool.query<{ runner: string; list_rate: number | null; rate: number | null; minutes: string }>(
      `SELECT COALESCE(u.runner, t.runner) AS runner, u.list_rate, t.rate, COALESCE(u.minutes, 0) AS minutes
       FROM (SELECT runner, max(list_rate) AS list_rate, sum(minutes) AS minutes FROM jobs
             WHERE api_key_id = $1 AND started_at >= now() - interval '90 days' GROUP BY runner) u
       FULL JOIN (SELECT runner, rate FROM rates WHERE api_key_id = $1) t ON t.runner = u.runner
       ORDER BY minutes DESC, runner LIMIT 200`,
      [owner],
    );
    return rows.map((r) => ({ runner: r.runner, listRate: r.list_rate, rate: r.rate, minutes: Number(r.minutes) }));
  }

  /** Sets or clears (null) the team's price for a runner, and prices the jobs already stored again. */
  async set(owner: number, runner: string, rate: number | null): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // The job writer takes this row too, so no job is stored with the old price while it is being changed.
      await client.query("SELECT 1 FROM api_keys WHERE id = $1 FOR UPDATE", [owner]);
      if (rate === null) await client.query("DELETE FROM rates WHERE api_key_id = $1 AND runner = $2", [owner, runner]);
      else
        await client.query(
          `INSERT INTO rates (api_key_id, runner, rate) VALUES ($1, $2, $3)
           ON CONFLICT (api_key_id, runner) DO UPDATE SET rate = EXCLUDED.rate`,
          [owner, runner, rate],
        );
      await client.query(
        `UPDATE jobs SET rate = COALESCE($3::int, list_rate), cost = minutes::bigint * COALESCE($3::int, list_rate, 0)
         WHERE api_key_id = $1 AND runner = $2 AND rate IS DISTINCT FROM COALESCE($3::int, list_rate)`,
        [owner, runner, rate],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
