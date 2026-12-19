import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { apiGet, configured, Id, WorkflowDetailSchema } from "@/lib/api";
import { day, duration, usd } from "@/lib/format";
import { Findings, NeedsKey, PerDay, pickDays, Range, Spent, Table, Td } from "../../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Workflow" };
const count = (n: number) => n.toLocaleString("en-US");

export default async function Workflow(p: { params: Promise<{ id: string }>; searchParams: Promise<{ days?: string }> }) {
  if (!configured()) return <NeedsKey />;
  const id = Id.safeParse((await p.params).id);
  if (!id.success) notFound();
  const days = pickDays((await p.searchParams).days);
  const w = await apiGet(`/v1/workflows/${id.data}?days=${days}`, WorkflowDetailSchema);
  if (!w) notFound();
  return (
    <div className="space-y-10">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">{w.name}</h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              {w.repo} / {w.path}
            </p>
          </div>
          <Range path={`/workflows/${w.id}`} days={days} />
        </div>
        <Spent cost={w.costUsd} previous={w.previousCostUsd} days={days}>
          , for {count(w.runs)} runs{w.runs ? ` at ${usd(w.costUsd / w.runs)} each` : ""}.
        </Spent>
      </div>
      <PerDay days={w.perDay} />
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Cost per job</h2>
        <Table head={["Job", "Runner", "Cost", "Minutes", "Times run", "Failed", "Usual length", "Slowest 5%"]}>
          {w.jobs.map((j) => (
            <tr key={`${j.name}|${j.runner}`}>
              <Td className="font-medium">{j.name}</Td>
              <Td>{j.runner}</Td>
              <Td className="font-medium tabular-nums">{usd(j.costUsd)}</Td>
              <Td className="tabular-nums">{count(j.minutes)}</Td>
              <Td className="tabular-nums">{count(j.jobs)}</Td>
              <Td className="tabular-nums">{count(j.failed)}</Td>
              <Td className="tabular-nums">{duration(j.medianSeconds)}</Td>
              <Td className="whitespace-nowrap tabular-nums">over {duration(j.p95Seconds)}</Td>
            </tr>
          ))}
        </Table>
      </section>
      <Findings findings={w.findings} named={false} />
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Most expensive runs</h2>
        <Table head={["Run", "Branch", "Date", "Result", "Cost", "Minutes"]}>
          {w.costliestRuns.map((r) => (
            <tr key={r.id}>
              <Td>
                <a href={r.url} rel="noreferrer" className="underline underline-offset-2">
                  #{r.number}
                </a>
              </Td>
              <Td className="break-all">{r.branch ?? "—"}</Td>
              <Td className="whitespace-nowrap">{day(r.createdAt)}</Td>
              <Td>{r.conclusion ?? "running again"}</Td>
              <Td className="font-medium tabular-nums">{usd(r.costUsd)}</Td>
              <Td className="tabular-nums">{count(r.minutes)}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
