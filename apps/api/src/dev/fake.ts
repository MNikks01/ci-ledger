import express, { type Express } from "express";
import { z } from "zod";

// Dev, CI and tests only: the parts of GitHub's REST API that this product reads, over data held in memory.

export interface FakeJob {
  id: number;
  name: string;
  attempt?: number;
  conclusion: string;
  startedAt: Date;
  seconds: number;
  labels: string[];
  /** False: cancelled or skipped before a runner took it. */
  ran?: boolean;
}
export interface FakeRun {
  id: number;
  number: number;
  workflow: { id: number; name: string; path: string };
  event: string;
  branch: string;
  headRepo?: number;
  conclusion: string;
  createdAt: Date;
  /** The last change. Until then the run is in progress. */
  updatedAt: Date;
  jobs: FakeJob[];
}
export interface FakeRepo {
  id: number;
  name: string;
  private: boolean;
  archived?: boolean;
  defaultBranch?: string;
  runs: FakeRun[];
}

const Page = z.object({ page: z.coerce.number().default(1), per_page: z.coerce.number().max(100).default(30) });

export class FakeGitHub {
  /** Token to the organisation it can read. */
  readonly tokens = new Map<string, string>();
  readonly orgs = new Map<string, FakeRepo[]>();
  /** Paths asked for, oldest first. */
  readonly calls: string[] = [];
  /** Answer paths that contain this text with this status until removed. */
  readonly failing = new Map<string, number>();
  /** Requests left this hour. */
  remaining = 5_000;
  /** The most runs one search returns. */
  maxRuns = 1_000;

  app(): Express {
    const app = express();
    app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
    app.use((req, res, next) => {
      this.calls.push(req.originalUrl);
      const org = this.tokens.get(req.get("authorization")?.replace("Bearer ", "") ?? "");
      if (!org) return void res.status(401).json({ message: "Bad credentials" });
      res.set({ "x-ratelimit-remaining": String(this.remaining), "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600) });
      if (this.remaining <= 0) return void res.status(403).json({ message: "API rate limit exceeded" });
      this.remaining--;
      const status = [...this.failing].find(([part]) => req.originalUrl.includes(part))?.[1];
      if (status) return void res.status(status).json({ message: "no" });
      if (!/^\/(orgs|repos)\//.test(req.path) || req.path.split("/")[2]?.toLowerCase() !== org.toLowerCase())
        return void res.status(404).json({ message: "Not Found" });
      res.locals.org = org;
      next();
    });
    const repos = (org: unknown) => this.orgs.get(String(org)) ?? [];
    const page = <T>(all: T[], query: unknown) => {
      const { page, per_page } = Page.parse(query);
      return all.slice((page - 1) * per_page, page * per_page);
    };
    app.get("/orgs/:org", (_req, res) => void res.json({ login: String(res.locals.org) }));
    app.get("/orgs/:org/repos", (req, res) => {
      const all = repos(res.locals.org).map((r) => ({
        id: r.id,
        name: r.name,
        private: r.private,
        archived: r.archived ?? false,
        default_branch: r.defaultBranch ?? "main",
      }));
      res.json(page(all, req.query));
    });
    app.get("/repos/:org/:repo/actions/runs", (req, res) => {
      const repo = repos(res.locals.org).find((r) => r.name === req.params.repo);
      if (!repo) return void res.status(404).json({ message: "Not Found" });
      const [from, to] = z
        .string()
        .parse(req.query.created)
        .split("..")
        .map((s) => +new Date(s));
      const now = Date.now();
      const at = (r: FakeRun) => Math.floor(+r.createdAt / 1000) * 1000;
      const found = repo.runs
        .filter((r) => at(r) >= from! && at(r) <= to! && +r.createdAt <= now)
        .sort((a, b) => +b.createdAt - +a.createdAt);
      res.json({
        total_count: found.length,
        workflow_runs: page(found.slice(0, this.maxRuns), req.query).map((r) => {
          const done = +r.updatedAt <= now;
          return {
            id: r.id,
            name: r.workflow.name,
            path: r.workflow.path,
            workflow_id: r.workflow.id,
            run_number: r.number,
            event: r.event,
            status: done ? "completed" : "in_progress",
            conclusion: done ? r.conclusion : null,
            head_branch: r.branch,
            head_repository: { id: r.headRepo ?? repo.id },
            created_at: r.createdAt.toISOString(),
            updated_at: (done ? r.updatedAt : r.createdAt).toISOString(),
          };
        }),
      });
    });
    app.get("/repos/:org/:repo/actions/runs/:id/jobs", (req, res) => {
      const run = repos(res.locals.org)
        .find((r) => r.name === req.params.repo)
        ?.runs.find((r) => r.id === Number(req.params.id));
      if (!run) return void res.status(404).json({ message: "Not Found" });
      res.json({
        total_count: run.jobs.length,
        jobs: page(run.jobs, req.query).map((j) => ({
          id: j.id,
          run_id: run.id,
          run_attempt: j.attempt ?? 1,
          name: j.name,
          status: "completed",
          conclusion: j.conclusion,
          started_at: j.startedAt.toISOString(),
          completed_at: new Date(+j.startedAt + j.seconds * 1000).toISOString(),
          labels: j.labels,
          runner_id: j.ran === false ? 0 : 1,
        })),
      });
    });
    return app;
  }
}
