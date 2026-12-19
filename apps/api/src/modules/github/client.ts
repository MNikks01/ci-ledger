import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/** auth: the token was refused. forbidden: it may not read this one thing. gone: 404. limited: out of requests until `retryAt`. retry: 5xx, timeouts. */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "forbidden" | "gone" | "limited" | "retry" | "bad_request",
    readonly retryAt?: Date,
  ) {
    super(message);
  }
}

const time = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const Repo = z.object({
  id: z.number(),
  name: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
  disabled: z.boolean().optional(),
  default_branch: z.string(),
});
export type Repo = z.infer<typeof Repo>;
const Run = z.object({
  id: z.number(),
  name: z.string().nullish(),
  path: z.string(),
  workflow_id: z.number(),
  run_number: z.number(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  head_branch: z.string().nullable(),
  head_repository: z.object({ id: z.number() }).nullish(),
  created_at: time,
  updated_at: time,
});
export type Run = z.infer<typeof Run>;
const Job = z.object({
  id: z.number(),
  name: z.string(),
  run_attempt: z.number().default(1),
  status: z.string(),
  conclusion: z.string().nullable(),
  started_at: time.nullable(),
  completed_at: time.nullable(),
  labels: z.array(z.string()),
  runner_id: z.number().nullable(),
});
export type Job = z.infer<typeof Job>;
const Runs = z.object({ total_count: z.number(), workflow_runs: z.array(Run) });
const Jobs = z.object({ total_count: z.number(), jobs: z.array(Job) });

export interface GitHubOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Requests to leave unused each hour, for whatever else the token is for. */
  reserve: number;
  /** Wait between tries; tests pass 0. */
  retryDelayMs?: number;
  /** Aborted at shutdown, so a long read stops between or during requests. */
  signal?: AbortSignal;
  /** Times each request. One that fails here means GitHub is unwell, not that a token is bad. */
  track?: <T>(dependency: string, fn: () => Promise<T>) => Promise<T>;
}

const TRIES = 3;
const PAGE = 100;
/** GitHub returns at most this many runs for one date range. */
export const MAX_RUNS = 1_000;

/** Read-only GitHub client: every request is timed out, tried up to 3 times, and checked against a schema. */
export class GitHub {
  constructor(
    private readonly token: string,
    private readonly o: GitHubOptions,
  ) {}

  /** The organisation's name as GitHub spells it. */
  async org(name: string): Promise<string> {
    return (await this.get(`/orgs/${encodeURIComponent(name)}`, z.object({ login: z.string() }))).login;
  }

  async repos(org: string): Promise<Repo[]> {
    const all: Repo[] = [];
    for (let page = 1; ; page++) {
      const got = await this.get(`/orgs/${encodeURIComponent(org)}/repos?per_page=${PAGE}&page=${page}`, z.array(Repo));
      all.push(...got);
      if (got.length < PAGE) return all;
    }
  }

  /** Runs created in a date range. `total` above MAX_RUNS means the range must be split: `runs` is then empty. */
  async runs(org: string, repo: string, from: Date, to: Date): Promise<{ total: number; runs: Run[] }> {
    const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");
    const base = `${this.path(org, repo)}/actions/runs?per_page=${PAGE}&created=${encodeURIComponent(`${iso(from)}..${iso(to)}`)}`;
    const first = await this.get(`${base}&page=1`, Runs);
    if (first.total_count > MAX_RUNS) return { total: first.total_count, runs: [] };
    const runs = [...first.workflow_runs];
    for (let page = 2; (page - 1) * PAGE < first.total_count; page++)
      runs.push(...(await this.get(`${base}&page=${page}`, Runs)).workflow_runs);
    return { total: first.total_count, runs };
  }

  /** Every attempt's jobs. */
  async jobs(org: string, repo: string, run: number): Promise<Job[]> {
    const base = `${this.path(org, repo)}/actions/runs/${run}/jobs?filter=all&per_page=${PAGE}`;
    const jobs: Job[] = [];
    for (let page = 1; ; page++) {
      const got = await this.get(`${base}&page=${page}`, Jobs);
      jobs.push(...got.jobs);
      if (got.jobs.length < PAGE) return jobs;
    }
  }

  private path(org: string, repo: string) {
    return `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
  }

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once(path, schema);
      } catch (err) {
        if (!(err instanceof GitHubError) || err.kind !== "retry" || attempt === TRIES || this.o.signal?.aborted) throw err;
        await sleep((this.o.retryDelayMs ?? 1_000) * attempt, undefined, this.o.signal ? { signal: this.o.signal } : {}).catch(
          () => undefined,
        );
      }
    }
  }

  private async request(path: string): Promise<{ res: Response; body: unknown }> {
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(`${this.o.baseUrl}${path}`, {
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(this.o.timeoutMs), ...(this.o.signal ? [this.o.signal] : [])]),
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10",
          "user-agent": "ci-ledger",
        },
      });
      body = await res.json().catch(() => null);
    } catch {
      throw new GitHubError("GitHub did not answer", "retry");
    }
    if (res.status >= 500) throw new GitHubError(`GitHub returned ${res.status}`, "retry");
    return { res, body };
  }

  private blockedUntil: Date | undefined;

  private async once<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    if (this.blockedUntil) throw new GitHubError("GitHub's hourly request limit is nearly used up", "limited", this.blockedUntil);
    const { track = (_, fn) => fn() } = this.o;
    const { res, body } = await track("github", () => this.request(path));
    const left = res.headers.get("x-ratelimit-remaining");
    const reset = new Date(Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000);
    if (!res.ok) {
      const wait = res.headers.get("retry-after");
      // A refused token is also a 403, but only a rate limit says when to come back.
      if (res.status === 429 || (res.status === 403 && (wait !== null || left === "0")))
        throw new GitHubError("GitHub's request limit is used up", "limited", wait ? new Date(Date.now() + Number(wait) * 1000) : reset);
      throw new GitHubError(`GitHub returned ${res.status}`, kindOf(res.status));
    }
    // This answer is good; the next request waits.
    if (left !== null && Number(left) <= this.o.reserve && +reset > Date.now()) this.blockedUntil = reset;
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new GitHubError("GitHub sent an answer we do not recognise", "bad_request");
    return parsed.data;
  }
}

function kindOf(status: number): GitHubError["kind"] {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  return status === 404 ? "gone" : "bad_request";
}
