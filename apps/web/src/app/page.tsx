import Link from "next/link";
import { apiGet, configured, ConnectionSchema, ReportSchema, WorkflowListSchema } from "@/lib/api";
import { usd } from "@/lib/format";
import { AutoRefresh } from "./forms";
import { Empty, Findings, NeedsKey, PerDay, pickDays, Range, Spent, Table, Td } from "./ui";

export const dynamic = "force-dynamic";
const PAGE = 20;
const count = (n: number) => n.toLocaleString("en-US");

export default async function Costs({ searchParams }: { searchParams: Promise<{ days?: string; page?: string }> }) {
  if (!configured()) return <NeedsKey />;
  const q = await searchParams;
  const days = pickDays(q.days);
  const page = Math.max(1, Math.min(1000, Number.parseInt(q.page ?? "1", 10) || 1));
  const [report, list, github] = await Promise.all([
    apiGet(`/v1/report?days=${days}`, ReportSchema),
    apiGet(`/v1/workflows?days=${days}&limit=${PAGE}&offset=${(page - 1) * PAGE}`, WorkflowListSchema),
    apiGet("/v1/github", ConnectionSchema),
  ]);
  if (!report || !list || !github) throw new Error("The API has no report");
  if (!github.connection)
    return (
      <div className="space-y-4 py-16 text-center">
        <h1 className="text-xl font-semibold">What does each workflow cost?</h1>
        <p className="text-zinc-600 dark:text-zinc-400">
          <Link href="/settings" className="underline">
            Connect a GitHub organisation
          </Link>{" "}
          to read its last 60 days of Actions runs.
        </p>
      </div>
    );
  const { status, pausedUntil, repos } = github.connection;
  const reading = report.reposStillReading > 0 || repos.length === 0;
  return (
    <div className="space-y-10">
      <AutoRefresh seconds={reading ? 3 : 60} />
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-sm font-medium">GitHub Actions cost for {github.connection.org}</h1>
          <Range path="/" days={days} />
        </div>
        <Spent cost={report.costUsd} previous={report.previousCostUsd} days={days}>
          , for {count(report.minutes)} billed minutes in {count(report.jobs)} jobs. List price, before included minutes.
        </Spent>
        {report.reposStillReading > 0 ? (
          <p role="status" className="text-sm">
            Still reading {report.reposStillReading} {report.reposStillReading === 1 ? "repository" : "repositories"}, so the figures will
            grow.
          </p>
        ) : null}
        {status !== "ok" || pausedUntil ? (
          <p role="status" className="text-sm text-red-700 dark:text-red-400">
            Reading GitHub has stopped for now.{" "}
            <Link href="/settings" className="underline">
              See why
            </Link>
          </p>
        ) : null}
        {report.unpricedMinutes > 0 ? (
          <p className="text-sm">
            {count(report.unpricedMinutes)} minutes ran on runners with no known price and are not counted.{" "}
            <Link href="/settings" className="underline">
              Set a price
            </Link>
          </p>
        ) : null}
      </div>
      <PerDay days={report.perDay} />
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Cost per workflow</h2>
        <Table
          head={["Workflow", "Cost", "Before", "Minutes", "Runs", "Per run", "Spent on failed jobs"]}
          {...(list.workflows.length ? {} : { empty: <Empty cols={7}>No finished runs in this period.</Empty> })}
        >
          {list.workflows.map((w) => (
            <tr key={w.id}>
              <Td className="min-w-52">
                <Link href={`/workflows/${w.id}?days=${days}`} className="font-medium underline-offset-2 hover:underline">
                  {w.name}
                </Link>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">{w.repo}</p>
              </Td>
              <Td className="font-medium tabular-nums">{usd(w.costUsd)}</Td>
              <Td className="tabular-nums">{w.previousCostUsd === null ? "—" : usd(w.previousCostUsd)}</Td>
              <Td className="tabular-nums">{count(w.minutes)}</Td>
              <Td className="tabular-nums">{count(w.runs)}</Td>
              <Td className="tabular-nums">{usd(w.costUsd / w.runs)}</Td>
              <Td className="tabular-nums">{usd(w.failedCostUsd)}</Td>
            </tr>
          ))}
        </Table>
        <nav aria-label="Pages" className="flex gap-4 text-sm">
          {page > 1 ? <Link href={`/?days=${days}&page=${page - 1}`}>Previous</Link> : null}
          {page * PAGE < list.total ? <Link href={`/?days=${days}&page=${page + 1}`}>Next</Link> : null}
        </nav>
      </section>
      <Findings findings={report.findings.slice(0, 8)} />
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Cost per runner</h2>
        <Table head={["Runner", "Cost", "Minutes"]} {...(report.runners.length ? {} : { empty: <Empty cols={3}>No runners yet.</Empty> })}>
          {report.runners.map((r) => (
            <tr key={r.runner}>
              <Td>{r.runner}</Td>
              <Td className="tabular-nums">{r.costUsd === null ? "No price" : usd(r.costUsd)}</Td>
              <Td className="tabular-nums">{count(r.minutes)}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
