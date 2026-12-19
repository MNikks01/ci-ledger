import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams, PageQuery } from "../../lib/params.js";
import { describe } from "./findings.js";
import type { Period, ReportRepository, WorkflowRow } from "./repository.js";

const DAY = 86_400_000;
const Days = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });
const usd = (micros: number) => micros / 1e6;

/** The last `days` whole UTC days including today, and as many before them. */
export function period(days: number, now: Date): Period {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(today - (days - 1) * DAY);
  return { from, previousFrom: new Date(+from - days * DAY) };
}

const view = (w: WorkflowRow, comparable: boolean) => ({
  id: w.id,
  name: w.name,
  path: w.path,
  repo: w.repo,
  costUsd: usd(w.cost),
  previousCostUsd: comparable ? usd(w.previousCost) : null,
  minutes: w.minutes,
  runs: w.runs,
  failedCostUsd: usd(w.failedCost),
});

export function reportRoutes({ repo, authenticate }: { repo: ReportRepository; authenticate: RequestHandler }): Router {
  const router = Router();
  /** The time before is shown only if the stored history reaches back that far. */
  const history = async (owner: number, p: Period) => {
    const { from, reading } = await repo.history(owner);
    return { reading, comparable: reading === 0 && from !== null && +from <= +p.previousFrom + 2 * DAY };
  };

  router.get("/v1/report", authenticate, async (req, res) => {
    const owner = res.locals.apiKeyId!;
    const { days } = Days.parse(req.query);
    const p = period(days, new Date());
    const [past, totals, perDay, runners, findings] = await Promise.all([
      history(owner, p),
      repo.totals(owner, p),
      repo.days(owner, p.from),
      repo.runners(owner, p.from),
      repo.findings(owner, p.from),
    ]);
    res.json({
      days,
      reposStillReading: past.reading,
      costUsd: usd(totals.cost),
      previousCostUsd: past.comparable ? usd(totals.previousCost) : null,
      minutes: totals.minutes,
      jobs: totals.jobs,
      unpricedMinutes: totals.unpricedMinutes,
      perDay: perDay.map((d) => ({ day: d.day, costUsd: usd(d.cost), minutes: d.minutes })),
      runners: runners.map((r) => ({ runner: r.runner, costUsd: r.priced ? usd(r.cost) : null, minutes: r.minutes })),
      findings: describe(findings).slice(0, 20),
    });
  });

  router.get("/v1/workflows", authenticate, async (req, res) => {
    const owner = res.locals.apiKeyId!;
    const p = period(Days.parse(req.query).days, new Date());
    const page = PageQuery.parse(req.query);
    const [past, { workflows, total }] = await Promise.all([history(owner, p), repo.workflows(owner, p, page)]);
    res.json({ workflows: workflows.map((w) => view(w, past.comparable)), total });
  });

  router.get("/v1/workflows/:id", authenticate, async (req, res) => {
    const owner = res.locals.apiKeyId!;
    const { id } = IdParams.parse(req.params);
    const { days } = Days.parse(req.query);
    const p = period(days, new Date());
    const workflow = await repo.workflow(owner, id);
    if (!workflow) return void res.status(404).json({ error: "Not found" });
    const [past, summary, perDay, jobs, runs, findings] = await Promise.all([
      history(owner, p),
      repo.workflows(owner, p, { limit: 1, offset: 0 }, id),
      repo.days(owner, p.from, id),
      repo.jobs(id, p.from),
      repo.costliestRuns(id, p.from),
      repo.findings(owner, p.from, id),
    ]);
    const { org, ...names } = workflow;
    const none = { ...names, cost: 0, previousCost: 0, minutes: 0, runs: 0, failedCost: 0 };
    res.json({
      days,
      ...view(summary.workflows[0] ?? none, past.comparable),
      perDay: perDay.map((d) => ({ day: d.day, costUsd: usd(d.cost), minutes: d.minutes })),
      jobs: jobs.map(({ cost, median, p95, ...j }) => ({ ...j, costUsd: usd(cost), medianSeconds: median, p95Seconds: p95 })),
      costliestRuns: runs.map(({ cost, ...r }) => ({
        ...r,
        costUsd: usd(cost),
        url: `https://github.com/${encodeURIComponent(org)}/${encodeURIComponent(names.repo)}/actions/runs/${r.id}`,
      })),
      findings: describe(findings),
    });
  });
  return router;
}
