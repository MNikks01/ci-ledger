export type FindingKind = "superseded" | "reruns" | "runaway" | "short_jobs" | "arm";

/** What the database found for one workflow. `saving` is in millionths of a dollar. */
export interface RawFinding {
  kind: FindingKind;
  workflowId: number;
  workflow: string;
  path: string;
  repo: string;
  saving: number;
  count: number;
  /** Runs or jobs looked at, of which `count` had the problem. */
  of: number;
  /** The job most to blame, where there is one. */
  job: string | null;
  /** For reruns, how many were flaky. For runaway jobs, the usual length in seconds. */
  extra: number | null;
}
export interface Finding {
  kind: FindingKind;
  workflow: { id: number; name: string; path: string; repo: string };
  savingUsd: number;
  title: string;
  evidence: string;
  fix: string;
}

const n = (count: number, what: string) => `${count.toLocaleString("en-US")} ${what}${count === 1 ? "" : "s"}`;
const length = (s: number) => (s < 90 ? n(Math.round(s), "second") : n(Math.round(s / 60), "minute"));

const flaky = ({ extra, count }: RawFinding) =>
  extra ? `, and ${extra < count ? extra : count > 1 ? "all of them" : "it"} passed with no code change` : "";

const TEXT: Record<FindingKind, (f: RawFinding) => Pick<Finding, "title" | "evidence" | "fix">> = {
  superseded: (f) => ({
    title: "Runs kept going after a newer push",
    evidence: `${n(f.count, "run")} of ${f.of.toLocaleString("en-US")} had a newer run on the same branch before they finished.`,
    fix: "Add a concurrency group per branch with cancel-in-progress: true.",
  }),
  reruns: (f) => ({
    title: "Jobs run again",
    evidence: `${n(f.count, "job")} ran in a second or later attempt${flaky(f)}.${f.job ? ` Most often: ${f.job}.` : ""}`,
    fix: "A job that passes on a retry is flaky. Fix or quarantine its tests, and re-run only the failed jobs.",
  }),
  runaway: (f) => ({
    title: "Jobs that ran far longer than usual",
    evidence: `${n(f.count, "job")} took over 3 times the usual ${length(f.extra ?? 0)}.${f.job ? ` Longest: ${f.job}.` : ""}`,
    fix: "Set timeout-minutes on the job to about twice its usual length. GitHub's default is 6 hours.",
  }),
  short_jobs: (f) => ({
    title: "Jobs shorter than the minute they are billed for",
    evidence: `${n(f.count, "job")} of ${f.of.toLocaleString("en-US")} took under a minute, and each was billed a whole one.`,
    fix: "Run short checks as steps of one job instead of a job each.",
  }),
  arm: (f) => ({
    title: "Linux x64 jobs that may run cheaper on arm64",
    evidence: `${n(f.count, "job")} ran on x64 runners that have a cheaper arm64 runner with the same cores.`,
    fix: "Try the arm64 runner. This needs arm64 builds of your tools, and assumes the job takes as long there.",
  }),
};

/** Below this, in dollars, it is not worth anyone's time. */
const WORTH_IT = 0.05;

/** Findings in words, largest first, with the what-if about arm64 after the waste. They overlap (a short job can also be a re-run), so their savings do not add up. */
export function describe(raw: readonly RawFinding[]): Finding[] {
  return raw
    .filter((f) => f.saving / 1e6 >= WORTH_IT)
    .sort((a, b) => Number(a.kind === "arm") - Number(b.kind === "arm") || b.saving - a.saving)
    .map((f) => ({
      kind: f.kind,
      workflow: { id: f.workflowId, name: f.workflow, path: f.path, repo: f.repo },
      savingUsd: f.saving / 1e6,
      ...TEXT[f.kind](f),
    }));
}
