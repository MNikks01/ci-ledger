import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig, type Config } from "../../src/config.js";
import { FakeGitHub, type FakeJob, type FakeRun } from "../../src/dev/fake.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { SecretBox } from "../../src/lib/secrets.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { GitHub } from "../../src/modules/github/client.js";
import { GitHubRepository } from "../../src/modules/github/repository.js";
import { listRepos, syncRepo } from "../../src/modules/github/sync.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `ciledger_test_${process.pid}_${Date.now()}`;
const DAY = 86_400_000;
const MINUTE = 60_000;
/** Midday, so that a run and its jobs fall on one UTC day. */
const ago = (days: number) => new Date(Math.floor(Date.now() / DAY) * DAY - days * DAY + DAY / 2);
const TOKEN = "github_pat_test_1";

interface Finding {
  kind: string;
  savingUsd: number;
  evidence: string;
}
interface Workflow {
  id: number;
  name: string;
  repo: string;
  costUsd: number;
  previousCostUsd: number | null;
  minutes: number;
  runs: number;
  failedCostUsd: number;
}
interface Report {
  costUsd: number;
  previousCostUsd: number | null;
  minutes: number;
  jobs: number;
  unpricedMinutes: number;
  reposStillReading: number;
  perDay: { day: string; costUsd: number }[];
  runners: { runner: string; costUsd: number | null; minutes: number }[];
  findings: Finding[];
}
interface Detail extends Workflow {
  jobs: { name: string; runner: string; costUsd: number; jobs: number; medianSeconds: number }[];
  costliestRuns: { id: number; url: string; costUsd: number }[];
  findings: Finding[];
}
interface Connection {
  org: string;
  status: string;
  error: string | null;
  pausedUntil: string | null;
  repos: { name: string; caughtUp: boolean; error: string | null }[];
}

describe.skipIf(!adminUrl)("CI costs (Postgres, stand-in GitHub)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let server: Server;
  let fake: FakeGitHub;
  let config: Config;
  let app: ReturnType<typeof buildApp>;
  let key: string;
  let otherKey: string;
  let nextId = 1;
  let runs: FakeRun[];

  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const send = (method: "POST" | "PUT" | "DELETE", url: string, payload: object = {}, k = key) =>
    inject(app, { method, url, headers: auth(k), payload });
  const get = async <T>(url: string, k = key) => (await inject(app, { url, headers: auth(k) })).json() as T;
  const report = () => get<Report>("/v1/report");
  const workflows = async () => (await get<{ workflows: Workflow[] }>("/v1/workflows")).workflows;
  const connection = async () => (await get<{ connection: Connection | null }>("/v1/github")).connection;

  const repo = () => new GitHubRepository(pool, new SecretBox(config.SECRET_KEY));
  /** What the worker does, until nothing is due. */
  const sync = async (o: { reserve?: number; signal?: AbortSignal; rounds?: number } = {}) => {
    const deps = {
      repo: repo(),
      open: (token: string) =>
        new GitHub(token, {
          baseUrl: config.GITHUB_API_URL,
          timeoutMs: 2_000,
          retryDelayMs: 0,
          reserve: o.reserve ?? 0,
          ...(o.signal ? { signal: o.signal } : {}),
        }),
      metrics: createMetrics(),
      log: { warn() {} },
      intervalMs: 3_600_000,
      backfillDays: 61,
      ...(o.signal ? { signal: o.signal } : {}),
    };
    for (let i = 0; i < (o.rounds ?? 20); i++) {
      const lists = await deps.repo.claimLists(10, MINUTE);
      for (const l of lists) await listRepos(l, deps);
      const repos = await deps.repo.claimRepos(10, MINUTE);
      for (const r of repos) await syncRepo(r, deps);
      if (lists.length + repos.length === 0) return;
    }
  };
  const connect = async () => expect((await send("PUT", "/v1/github", { org: "Northpeak", token: TOKEN })).statusCode).toBe(200);
  const again = () => send("POST", "/v1/github/sync").then((r) => expect(r.statusCode).toBe(202));

  const job = (minutes: number, o: Partial<FakeJob> = {}): FakeJob => ({
    id: nextId++,
    name: "unit",
    conclusion: "success",
    startedAt: ago(1),
    seconds: Math.round(minutes * 60),
    labels: ["ubuntu-latest"],
    ...o,
  });
  const addRun = (o: Partial<FakeRun> & { jobs: FakeJob[] }, into = runs) => {
    const createdAt = o.createdAt ?? ago(1);
    const jobs = o.jobs.map((j) => ({ ...j, startedAt: o.createdAt && +j.startedAt === +ago(1) ? createdAt : j.startedAt }));
    const run: FakeRun = {
      id: nextId++,
      number: nextId,
      workflow: { id: 70, name: "CI", path: ".github/workflows/ci.yml" },
      event: "pull_request",
      branch: `b${nextId}`,
      conclusion: "success",
      createdAt,
      updatedAt: new Date(Math.max(+createdAt, ...jobs.map((j) => +j.startedAt + j.seconds * 1000))),
      ...o,
      jobs,
    };
    into.push(run);
    return run;
  };

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    await Promise.all([migrate(pool), migrate(pool)]); // concurrent starts must not clash
    fake = new FakeGitHub();
    server = await new Promise<Server>((resolve) => {
      const s = fake.app().listen(0, "127.0.0.1", () => resolve(s));
    });
    config = loadConfig({
      DATABASE_URL: url.toString(),
      SECRET_KEY: Buffer.alloc(32, 3).toString("base64"),
      LOG_LEVEL: "silent",
      RATE_LIMIT_PER_MINUTE: "10000",
      CONNECT_RATE_LIMIT_PER_MINUTE: "1000",
      GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
    app = buildApp({ config, pool });
    fake.tokens.set(TOKEN, "northpeak");
  });
  // Every test is a new team with its own data at GitHub.
  beforeEach(async () => {
    const keys = new ApiKeyRepository(pool);
    await pool.query("UPDATE connections SET status = 'reconnect'"); // earlier teams' connections are no longer due
    key = await keys.create("team");
    otherKey = await keys.create("other");
    runs = [];
    fake.orgs.set("northpeak", [{ id: 1, name: "web", private: true, runs }]);
    fake.calls.length = 0;
    fake.failing.clear();
    fake.remaining = 5_000;
    fake.maxRuns = 1_000;
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });

  it("goes from a token to what each workflow and job cost", async () => {
    const pub: FakeRun[] = [];
    fake.orgs
      .get("northpeak")!
      .push({ id: 2, name: "docs", private: false, runs: pub }, { id: 3, name: "old", private: true, archived: true, runs: [] });
    addRun({
      jobs: [job(4.2), job(0.5, { name: "lint" }), job(10, { name: "e2e (1)", labels: ["ubuntu-latest-8-cores"], conclusion: "failure" })],
    });
    addRun({ jobs: [job(10, { name: "e2e (2)", labels: ["ubuntu-latest-8-cores"] })], createdAt: ago(3) });
    addRun({ jobs: [job(20, { labels: ["macos-15"] })], workflow: { id: 71, name: "iOS", path: "ios.yml" }, createdAt: ago(40) });
    addRun({ jobs: [job(3)], workflow: { id: 72, name: "Docs", path: "docs.yml" } }, pub);
    await connect();
    await sync();

    // 5 and 1 standard minutes at $0.006, and 20 on 8 cores at $0.022.
    const cost = 6 * 0.006 + 20 * 0.022;
    const r = await report();
    expect(r).toMatchObject({ minutes: 29, jobs: 5, unpricedMinutes: 0, reposStillReading: 0 });
    expect(r.costUsd).toBeCloseTo(cost);
    expect(r.perDay).toHaveLength(30);
    expect(r.perDay.reduce((a, d) => a + d.costUsd, 0)).toBeCloseTo(cost);
    expect(r.perDay.at(-4)!.costUsd).toBeCloseTo(0.22);
    expect(r.runners[0]).toMatchObject({ runner: "ubuntu-latest-8-cores", minutes: 20 });

    const [ci, docs] = await workflows();
    expect(ci).toMatchObject({ name: "CI", repo: "web", minutes: 26, runs: 2 });
    expect(ci!.failedCostUsd).toBeCloseTo(0.22);
    expect(docs).toMatchObject({ name: "Docs", costUsd: 0, minutes: 3 });

    const d = await get<Detail>(`/v1/workflows/${ci!.id}`);
    expect(d.jobs.map((j) => [j.name, j.jobs])).toEqual([
      ["e2e", 2],
      ["unit", 1],
      ["lint", 1],
    ]);
    expect(d.costliestRuns[0]!.url).toBe(`https://github.com/northpeak/web/actions/runs/${d.costliestRuns[0]!.id}`);
    expect((await connection())!.repos.map((x) => [x.name, x.caughtUp])).toEqual([
      ["docs", true],
      ["web", true],
    ]);
  });

  it("compares with the period before only when its history is stored", async () => {
    addRun({ jobs: [job(10)] });
    addRun({ jobs: [job(5)], createdAt: ago(40) });
    await connect();
    await sync();
    expect((await report()).previousCostUsd).toBeNull();
    addRun({ jobs: [job(1)], createdAt: ago(59) });
    await pool.query("UPDATE repos SET read_to = now() - interval '61 days'");
    await again();
    await sync();
    expect((await report()).previousCostUsd).toBeCloseTo(0.036);
    expect((await workflows())[0]!.previousCostUsd).toBeCloseTo(0.036);
  });

  it("splits a busy period so that GitHub's cap on a search loses nothing", async () => {
    fake.maxRuns = 1_000;
    for (let i = 0; i < 1_050; i++) addRun({ jobs: [job(1)], createdAt: new Date(+ago(2) + i * 1000) });
    await connect();
    await sync();
    expect((await report()).jobs).toBe(1_050);
  });

  it("asks for a run's jobs once, and again when it finishes or is run again", async () => {
    addRun({ jobs: [job(2)] });
    const open = addRun({ jobs: [job(3)], createdAt: new Date(Date.now() - 1_000), updatedAt: new Date(Date.now() + 3_600_000) });
    await connect();
    await sync();
    const jobCalls = () => fake.calls.filter((c) => c.includes("/jobs")).length;
    expect(jobCalls()).toBe(1);
    expect((await report()).jobs).toBe(1);

    open.updatedAt = new Date();
    await again();
    await sync();
    expect(jobCalls()).toBe(2);
    await again();
    await sync();
    expect(jobCalls()).toBe(2);

    const first = runs[0]!;
    first.jobs.push(job(2, { attempt: 2, startedAt: new Date(+ago(1) + 10 * MINUTE) }));
    first.updatedAt = new Date(+first.updatedAt + 12 * MINUTE);
    await again();
    await sync();
    expect((await report()).jobs).toBe(3);
  });

  it("finds each kind of waste and what it cost", async () => {
    const at = +ago(2);
    const minutes = (n: number) => new Date(at + n * MINUTE);
    // Pushed again after 4 of 10 minutes. The same branch name in a fork, and the default branch, are left alone.
    addRun({ branch: "x", createdAt: minutes(0), jobs: [job(10, { labels: ["ubuntu-latest-4-cores"] })] });
    addRun({ branch: "x", createdAt: minutes(4), jobs: [job(10, { labels: ["ubuntu-latest-4-cores"] })] });
    addRun({ branch: "x", createdAt: minutes(5), headRepo: 99, jobs: [job(10, { labels: ["ubuntu-latest-4-cores"] })] });
    const main = { branch: "main", event: "push", workflow: { id: 80, name: "Main", path: "main.yml" } };
    for (const m of [0, 2]) addRun({ ...main, createdAt: minutes(m), jobs: [job(10, { labels: ["ubuntu-latest-4-cores"] })] });
    // Failed, then passed with no change.
    addRun({
      workflow: { id: 81, name: "Flaky", path: "flaky.yml" },
      jobs: [
        job(10, { name: "e2e", conclusion: "failure", labels: ["macos-15"] }),
        job(10, { name: "e2e", attempt: 2, startedAt: new Date(+ago(1) + 20 * MINUTE), labels: ["macos-15"] }),
      ],
    });
    // Usually 10 minutes, once 100.
    for (let i = 0; i < 12; i++)
      addRun({ workflow: { id: 82, name: "Hangs", path: "hangs.yml" }, jobs: [job(i === 0 ? 100 : 10, { labels: ["macos-15"] })] });
    addRun({
      workflow: { id: 83, name: "Lint", path: "lint.yml" },
      jobs: Array.from({ length: 20 }, (_, i) => job(0.5, { name: `lint ${i}`, labels: ["windows-latest"] })),
    });
    await connect();
    await sync();
    const found = async (name: string) => {
      const w = (await workflows()).find((x) => x.name === name)!;
      return new Map((await get<Detail>(`/v1/workflows/${w.id}`)).findings.map((f) => [f.kind, f]));
    };
    const ci = await found("CI");
    expect(ci.get("superseded")!.savingUsd).toBeCloseTo(6 * 0.012);
    expect(ci.get("superseded")!.evidence).toMatch(/^1 run of 3 /);
    expect(ci.get("arm")!.savingUsd).toBeCloseTo(30 * 0.004);
    expect((await found("Main")).has("superseded")).toBe(false);
    expect((await found("Flaky")).get("reruns")).toMatchObject({ savingUsd: 0.62 });
    expect((await found("Flaky")).get("reruns")!.evidence).toContain("and it passed with no code change");
    expect((await found("Hangs")).get("runaway")!.savingUsd).toBeCloseTo(70 * 0.062);
    expect((await found("Lint")).get("short_jobs")!.savingUsd).toBeCloseTo(0.1);
    expect((await report()).findings[0]).toMatchObject({ kind: "runaway", workflow: { name: "Hangs" } });
  });

  it("shows minutes without a price, and prices old and new jobs once the team sets one", async () => {
    const runner = "nscloud-ubuntu-22.04-amd64-4x16";
    addRun({ jobs: [job(10, { labels: [runner] })] });
    await connect();
    await sync();
    expect(await report()).toMatchObject({ costUsd: 0, unpricedMinutes: 10, runners: [{ runner, costUsd: null }] });
    expect((await send("PUT", "/v1/rates", { runner, usdPerMinute: 0.01 })).statusCode).toBe(204);
    addRun({ jobs: [job(5, { labels: [runner] })] });
    await again();
    await sync();
    const r = await report();
    expect(r.costUsd).toBeCloseTo(0.15);
    expect(r.unpricedMinutes).toBe(0);
    expect(await get("/v1/rates")).toEqual({ rates: [{ runner, fixed: false, minutes: 15, listUsdPerMinute: null, usdPerMinute: 0.01 }] });
    expect((await get<{ rates: unknown[] }>("/v1/rates", otherKey)).rates).toEqual([]);
    await send("PUT", "/v1/rates", { runner, usdPerMinute: null });
    expect((await report()).unpricedMinutes).toBe(15);
    expect((await send("PUT", "/v1/rates", { runner: "ubuntu-latest", usdPerMinute: 1 })).statusCode).toBe(400);
    expect((await send("PUT", "/v1/rates", { runner, usdPerMinute: -1 })).statusCode).toBe(400);
  });

  it("reads a long history in steps, and loses nothing when it is stopped half way", async () => {
    for (let i = 0; i < 450; i++) addRun({ jobs: [job(1)], createdAt: new Date(+ago(20) + i * MINUTE) });
    await connect();
    await sync({ rounds: 1 });
    expect(await report()).toMatchObject({ jobs: 200, reposStillReading: 1, previousCostUsd: null });
    const stop = new AbortController();
    stop.abort();
    await sync({ signal: stop.signal, rounds: 1 });
    expect((await connection())!.repos[0]).toMatchObject({ error: null, caughtUp: false });
    await sync();
    expect(await report()).toMatchObject({ jobs: 450, reposStillReading: 0 });
  });

  it("pauses when the token's requests run low, keeps what it has read, and goes on afterwards", async () => {
    for (let i = 0; i < 10; i++) addRun({ jobs: [job(1)] });
    fake.remaining = 108;
    await connect();
    await sync({ reserve: 100 });
    expect((await connection())!.pausedUntil).not.toBeNull();
    const before = (await report()).jobs;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(10);
    expect(fake.remaining).toBeGreaterThanOrEqual(99);
    fake.remaining = 5_000;
    await pool.query("UPDATE connections SET paused_until = now()");
    await sync({ reserve: 100 });
    expect((await report()).jobs).toBe(10);
  });

  it("stops and says so when GitHub refuses the token, and starts again with a new one", async () => {
    addRun({ jobs: [job(1)] });
    await connect();
    fake.tokens.delete(TOKEN);
    await sync();
    expect(await connection()).toMatchObject({ status: "reconnect", error: "GitHub refused the token" });
    expect((await send("POST", "/v1/github/sync")).statusCode).toBe(404);
    fake.tokens.set(TOKEN, "northpeak");
    await connect();
    await sync();
    expect(await connection()).toMatchObject({ status: "ok", error: null });
    expect((await report()).jobs).toBe(1);
  });

  it("keeps other repositories going when one fails, and retries it", async () => {
    const other: FakeRun[] = [];
    fake.orgs.get("northpeak")!.push({ id: 2, name: "api", private: true, runs: other });
    addRun({ jobs: [job(1)] });
    addRun({ jobs: [job(1)] }, other);
    fake.failing.set("/northpeak/web/actions/runs?", 500);
    await connect();
    await sync();
    const states = Object.fromEntries((await connection())!.repos.map((r) => [r.name, r.error]));
    expect(states).toEqual({ api: null, web: "GitHub returned 500" });
    fake.failing.clear();
    fake.failing.set("/northpeak/web/actions/runs?", 403);
    await again();
    await sync();
    expect((await connection())!.repos.find((r) => r.name === "web")!.error).toMatch(/may not read this repository/);
    fake.failing.clear();
    await again();
    await sync();
    expect((await report()).jobs).toBe(2);
  });

  it("keeps the history of a repository that has gone, and stops reading it", async () => {
    addRun({ jobs: [job(1)] });
    await connect();
    await sync();
    fake.orgs.set("northpeak", []);
    await again();
    await sync();
    expect((await connection())!.repos).toEqual([]);
    expect((await report()).jobs).toBe(1);
  });

  it("checks the token when connecting, and never shows or stores it in the clear", async () => {
    const put = (org: string, token: string) => send("PUT", "/v1/github", { org, token });
    expect((await put("northpeak", "wrong-token-1")).json()).toEqual({ error: "GitHub refused this token" });
    expect((await put("elsewhere", TOKEN)).statusCode).toBe(400);
    expect((await put("../northpeak", TOKEN)).statusCode).toBe(400);
    fake.failing.set("/orgs/northpeak", 503);
    expect((await put("northpeak", TOKEN)).statusCode).toBe(502);
    fake.failing.clear();
    expect(await connection()).toBeNull();
    await connect();
    expect(JSON.stringify(await connection())).not.toContain(TOKEN);
    expect(JSON.stringify((await pool.query("SELECT * FROM connections")).rows)).not.toContain(TOKEN);
    fake.tokens.set("second-token-1", "southpeak");
    expect((await put("southpeak", "second-token-1")).statusCode).toBe(409);
  });

  it("removes everything that was read when GitHub is disconnected", async () => {
    addRun({ jobs: [job(1)] });
    await connect();
    await sync();
    expect((await send("DELETE", "/v1/github")).statusCode).toBe(204);
    expect((await send("DELETE", "/v1/github")).statusCode).toBe(404);
    expect(await connection()).toBeNull();
    expect(await report()).toMatchObject({ jobs: 0, costUsd: 0 });
  });

  it("gives two workers different repositories", async () => {
    fake.orgs.set(
      "northpeak",
      [1, 2, 3, 4].map((id) => ({ id, name: `r${id}`, private: true, runs: [] })),
    );
    await connect();
    const deps = { repo: repo(), open: (t: string) => new GitHub(t, { baseUrl: config.GITHUB_API_URL, timeoutMs: 2_000, reserve: 0 }) };
    const [l] = await deps.repo.claimLists(1, MINUTE);
    await listRepos(l!, { ...deps, metrics: createMetrics(), log: { warn() {} }, intervalMs: 1, backfillDays: 1 });
    expect(await repo().backlog()).toBe(4);
    const claimed = (await Promise.all([repo().claimRepos(2, MINUTE), repo().claimRepos(2, MINUTE)])).flat();
    expect(new Set(claimed.map((c) => c.id)).size).toBe(4);
    expect(await repo().claimRepos(4, MINUTE)).toEqual([]);
  });

  it("refuses requests without a valid key and hides one team's data from another", async () => {
    addRun({ jobs: [job(1)] });
    await connect();
    await sync();
    const id = (await workflows())[0]!.id;
    for (const url of ["/v1/github", "/v1/report", "/v1/workflows", `/v1/workflows/${id}`, "/v1/rates"]) {
      expect((await inject(app, url)).statusCode).toBe(401);
      expect((await inject(app, { url, headers: auth("cil_wrong") })).statusCode).toBe(401);
    }
    expect((await inject(app, { url: `/v1/workflows/${id}`, headers: auth(otherKey) })).statusCode).toBe(404);
    expect(await get<Report>("/v1/report", otherKey)).toMatchObject({ jobs: 0, findings: [] });
    expect((await send("DELETE", "/v1/github", {}, otherKey)).statusCode).toBe(404);
    expect((await report()).jobs).toBe(1);
  });

  it("validates input and pages the list", async () => {
    for (const n of [1, 2, 3]) addRun({ jobs: [job(n)], workflow: { id: n, name: `W${n}`, path: `w${n}.yml` } });
    await connect();
    await sync();
    const status = async (url: string) => (await inject(app, { url, headers: auth(key) })).statusCode;
    for (const bad of [
      "/v1/report?days=0",
      "/v1/report?days=91",
      "/v1/workflows?limit=101",
      "/v1/workflows?offset=-1",
      "/v1/workflows/abc",
    ])
      expect(await status(bad)).toBe(400);
    expect(await status("/v1/workflows/999999999")).toBe(404);
    const p = await get<{ workflows: Workflow[]; total: number }>("/v1/workflows?limit=1&offset=1");
    expect(p).toMatchObject({ total: 3, workflows: [{ name: "W2" }] });
    expect(
      (await inject(app, { method: "PUT", url: "/v1/github", headers: { ...auth(key), "content-type": "application/json" }, payload: "{" }))
        .statusCode,
    ).toBe(400);
    expect((await send("PUT", "/v1/rates", { runner: "x".repeat(20_000), usdPerMinute: 1 })).statusCode).toBe(413);
  });

  it("limits requests per address and connection attempts per key", async () => {
    const strict = buildApp({ config: { ...config, RATE_LIMIT_PER_MINUTE: 3, CONNECT_RATE_LIMIT_PER_MINUTE: 1 }, pool });
    const put = () => inject(strict, { method: "PUT", url: "/v1/github", headers: auth(key), payload: { org: "x", token: "y" } });
    expect((await put()).statusCode).toBe(400);
    expect((await put()).statusCode).toBe(429);
    await inject(strict, "/v1/report");
    expect((await inject(strict, "/v1/report")).statusCode).toBe(429);
  });

  it("reports health, readiness and metrics, and hides the details of a failure", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).statusCode).toBe(200);
    const metrics = await inject(app, "/metrics");
    expect(metrics.body).toContain("http_request_duration_seconds");
    const broken = buildApp({ config, pool: new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x" }) });
    expect((await inject(broken, "/readyz")).statusCode).toBe(503);
    const res = await inject(broken, { url: "/v1/report", headers: { ...auth(key), "x-request-id": "req-12345678" } });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("ECONNREFUSED");
    expect(res.headers["x-request-id"]).toBe("req-12345678");
  });

  it("allows no other origin unless it is listed", async () => {
    const headers = { origin: "https://app.example" };
    expect((await inject(app, { url: "/healthz", headers })).headers["access-control-allow-origin"]).toBeUndefined();
    const open = buildApp({ config: { ...config, CORS_ORIGINS: ["https://app.example"] }, pool });
    expect((await inject(open, { url: "/healthz", headers })).headers["access-control-allow-origin"]).toBe("https://app.example");
  });
});
