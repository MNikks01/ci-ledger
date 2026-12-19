import Link from "next/link";
import type { ReactNode } from "react";
import type { Day, Finding } from "@/lib/api";
import { change, day, usd } from "@/lib/format";

/** Shared table pieces, so every page's tables look the same. */
export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
      <table className="w-full text-left text-sm">
        <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
          <tr>
            {head.map((h, i) => (
              <th key={i} className="px-4 py-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{empty ?? children}</tbody>
      </table>
    </div>
  );
}

export const Td = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <td className={`px-4 py-3 align-top ${className}`}>{children}</td>
);

export function Empty({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="px-4 py-8 text-center text-zinc-600 dark:text-zinc-400">
        {children}
      </td>
    </tr>
  );
}

const tones = {
  good: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  bad: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  neutral: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300",
};
export const Badge = ({ tone, children }: { tone: keyof typeof tones; children: ReactNode }) => (
  <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>
);

export const NeedsKey = () => (
  <p className="text-zinc-600">Set WEB_API_KEY to the team&apos;s API key (node dist/keys.js web) and restart the web app.</p>
);

/** What was spent, and how that compares with the same number of days before. */
export function Spent({ cost, previous, days, children }: { cost: number; previous: number | null; days: number; children?: ReactNode }) {
  return (
    <div>
      <p className="text-5xl font-semibold tracking-tight">{usd(cost)}</p>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        in the last {days} days{previous === null ? "" : `, ${change(cost, previous)}`}
        {children}
      </p>
    </div>
  );
}

export const RANGES = [7, 30, 90];
export const pickDays = (v: string | undefined) => RANGES.find((r) => String(r) === v) ?? 30;
export function Range({ path, days }: { path: string; days: number }) {
  return (
    <nav aria-label="Period" className="flex gap-1 text-sm">
      {RANGES.map((r) => (
        <Link
          key={r}
          href={`${path}?days=${r}`}
          aria-current={r === days ? "page" : undefined}
          className="rounded-md px-3 py-1.5 text-zinc-600 hover:bg-zinc-100 aria-[current]:bg-zinc-900 aria-[current]:text-white dark:text-zinc-400 dark:hover:bg-zinc-800 dark:aria-[current]:bg-zinc-100 dark:aria-[current]:text-zinc-900"
        >
          {r} days
        </Link>
      ))}
    </nav>
  );
}

/** One column per day. Hover or focus shows the day's figures; the table below holds them all. */
export function PerDay({ days }: { days: Day[] }) {
  const max = Math.max(...days.map((d) => d.costUsd));
  if (max === 0) return null;
  const every = Math.ceil(days.length / 6);
  return (
    <figure>
      <figcaption className="mb-6 text-sm font-medium">Cost per day (UTC)</figcaption>
      <div className="relative">
        <p className="absolute -top-5 right-0 text-xs text-zinc-600 dark:text-zinc-400">{usd(max)}</p>
        <ul className="flex h-40 items-end border-t border-b border-zinc-200 dark:border-zinc-800">
          {days.map((d, i) => (
            <li
              key={d.day}
              tabIndex={0}
              aria-label={`${day(d.day)}: ${usd(d.costUsd)}, ${d.minutes.toLocaleString("en-US")} minutes`}
              className="group relative flex h-full flex-1 items-end justify-center px-px outline-none"
            >
              <span
                className="w-full max-w-6 rounded-t-[4px] bg-[var(--series)] group-hover:opacity-75 group-focus:opacity-75"
                style={{ height: `${(d.costUsd / max) * 100}%` }}
              />
              <span
                aria-hidden
                className={`pointer-events-none absolute bottom-full z-10 mb-1 hidden whitespace-nowrap rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs shadow-sm group-hover:block group-focus:block dark:border-zinc-700 dark:bg-zinc-900 ${i < days.length / 2 ? "left-0" : "right-0"}`}
              >
                <strong>{usd(d.costUsd)}</strong> {day(d.day)}, {d.minutes.toLocaleString("en-US")} min
              </span>
            </li>
          ))}
        </ul>
        <ol aria-hidden className="mt-1 flex text-xs text-zinc-600 dark:text-zinc-400">
          {days.map((d, i) => (
            <li key={d.day} className="w-0 flex-1 whitespace-nowrap">
              {i % every === 0 && i < days.length - every / 2 ? day(d.day) : ""}
            </li>
          ))}
        </ol>
      </div>
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">Show as a table</summary>
        <div className="mt-2 max-h-64 max-w-sm overflow-y-auto">
          <Table head={["Day", "Cost", "Minutes"]}>
            {days.map((d) => (
              <tr key={d.day}>
                <Td>{day(d.day)}</Td>
                <Td className="tabular-nums">{usd(d.costUsd)}</Td>
                <Td className="tabular-nums">{d.minutes.toLocaleString("en-US")}</Td>
              </tr>
            ))}
          </Table>
        </div>
      </details>
    </figure>
  );
}

export function Findings({ findings, named = true }: { findings: Finding[]; named?: boolean }) {
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Where to save</h2>
      {findings.length === 0 ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">Nothing worth more than a few cents.</p>
      ) : (
        <>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">Estimates for this period. They overlap, so do not add them up.</p>
          <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {findings.map((f) => (
              <li key={`${f.kind}${f.workflow.id}`} className="flex gap-4 p-4">
                <p className="w-20 shrink-0 text-right font-semibold tabular-nums">{usd(f.savingUsd)}</p>
                <div className="space-y-1 text-sm">
                  <p className="font-medium">
                    {f.title}
                    {named ? (
                      <>
                        {" in "}
                        <Link href={`/workflows/${f.workflow.id}`} className="underline underline-offset-2">
                          {f.workflow.repo} / {f.workflow.name}
                        </Link>
                      </>
                    ) : null}
                  </p>
                  <p>{f.evidence}</p>
                  <p className="text-zinc-600 dark:text-zinc-400">{f.fix}</p>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
