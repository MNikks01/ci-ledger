import { z } from "zod";
import { FakeGitHub, type FakeJob, type FakeRun } from "./fake.js";

// Dev and CI only: stands in for GitHub with a made-up organisation and two months of workflow runs up to today. Every
// day is worked out from its own date, so a restart gives the same runs with the same ids.
const { PORT } = z.object({ PORT: z.coerce.number().default(4100) }).parse(process.env);
const DAY = 86_400_000;
const DAYS = 62;

interface JobPlan {
  name: string;
  minutes: number;
  on: string;
  /** Share of runs in which it fails, then passes when run again. */
  flaky?: number;
  /** Share of runs in which it hangs. */
  hangs?: number;
}
interface Plan {
  repo: string;
  workflow: string;
  file: string;
  event: "pull_request" | "push" | "schedule";
  perDay: number;
  jobs: JobPlan[];
  /** Pushes that follow one another on the same branch before the run is done. */
  bursts?: number;
}
const matrix = (name: string, values: (string | number)[], minutes: number, on: string, more: Partial<JobPlan> = {}): JobPlan[] =>
  values.map((v) => ({ name: `${name} (${v})`, minutes, on, ...more }));

const REPOS = [
  { id: 501, name: "storefront", private: true },
  { id: 502, name: "orders-api", private: true },
  { id: 503, name: "mobile", private: true },
  { id: 504, name: "infra", private: true },
  { id: 505, name: "design-tokens", private: false },
];
const PLANS: Plan[] = [
  {
    repo: "storefront",
    workflow: "CI",
    file: "ci.yml",
    event: "pull_request",
    perDay: 13,
    bursts: 0.45,
    jobs: [
      { name: "lint", minutes: 0.6, on: "ubuntu-latest" },
      { name: "typecheck", minutes: 1.4, on: "ubuntu-latest" },
      ...matrix("unit", [1, 2, 3, 4], 5.2, "ubuntu-latest"),
      ...matrix("e2e", ["chromium", "firefox", "webkit"], 13, "ubuntu-latest-8-cores", { flaky: 0.07 }),
    ],
  },
  {
    repo: "storefront",
    workflow: "Deploy",
    file: "deploy.yml",
    event: "push",
    perDay: 5,
    jobs: [
      { name: "build", minutes: 7, on: "ubuntu-latest-4-cores" },
      { name: "release", minutes: 2.2, on: "ubuntu-latest" },
    ],
  },
  {
    repo: "orders-api",
    workflow: "Tests",
    file: "tests.yml",
    event: "pull_request",
    perDay: 9,
    bursts: 0.25,
    jobs: [
      { name: "unit", minutes: 4, on: "ubuntu-latest" },
      { name: "integration", minutes: 11, on: "ubuntu-latest-4-cores", hangs: 0.03 },
    ],
  },
  {
    repo: "orders-api",
    workflow: "Nightly load test",
    file: "nightly.yml",
    event: "schedule",
    perDay: 1,
    jobs: [{ name: "load", minutes: 48, on: "ubuntu-latest-16-cores" }],
  },
  {
    repo: "mobile",
    workflow: "iOS build",
    file: "ios.yml",
    event: "pull_request",
    perDay: 3,
    bursts: 0.2,
    jobs: [{ name: "build and test", minutes: 19, on: "macos-15" }],
  },
  {
    repo: "mobile",
    workflow: "Android build",
    file: "android.yml",
    event: "pull_request",
    perDay: 3,
    jobs: [{ name: "build and test", minutes: 12, on: "ubuntu-latest-4-cores" }],
  },
  {
    repo: "infra",
    workflow: "Checks",
    file: "checks.yml",
    event: "pull_request",
    perDay: 8,
    jobs: ["fmt", "tflint", "yamllint", "actionlint", "shellcheck", "secrets scan"].map((name) => ({
      name,
      minutes: 0.3,
      on: "ubuntu-latest",
    })),
  },
  {
    repo: "infra",
    workflow: "Build images",
    file: "images.yml",
    event: "push",
    perDay: 4,
    jobs: matrix("image", ["api", "worker"], 8, "nscloud-ubuntu-22.04-amd64-4x16"),
  },
  {
    repo: "design-tokens",
    workflow: "CI",
    file: "ci.yml",
    event: "pull_request",
    perDay: 2,
    jobs: [{ name: "test", minutes: 2, on: "ubuntu-latest" }],
  },
];

/** Small seeded generator (mulberry32). */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function runsOf(plan: Plan, index: number, day: number): FakeRun[] {
  const next = random(day * 100 + index);
  const weekend = [0, 6].includes(new Date(day * DAY).getUTCDay());
  const runs: FakeRun[] = [];
  const add = (at: number, branch: string) => {
    const n = runs.length;
    // Day, workflow, then run: never the same twice, and far below the largest safe integer.
    const id = (day * 100 + index) * 1_000 + n;
    const jobs: FakeJob[] = [];
    let end = at;
    let failed = false;
    for (const j of plan.jobs) {
      const job = (attempt: number, start: number, conclusion: string, minutes: number) => {
        const seconds = Math.round(minutes * 60 * (0.85 + next() * 0.3));
        jobs.push({ id: id * 100 + jobs.length, name: j.name, attempt, conclusion, startedAt: new Date(start), seconds, labels: [j.on] });
        end = Math.max(end, start + seconds * 1000);
      };
      const start = at + 8_000 + Math.round(next() * 20_000);
      if (next() < (j.flaky ?? 0)) {
        job(1, start, "failure", j.minutes);
        job(2, start + j.minutes * 60_000 * 1.6, "success", j.minutes);
      } else if (next() < (j.hangs ?? 0)) {
        job(1, start, "cancelled", 180);
        failed = true;
      } else {
        const bad = next() < 0.04;
        failed ||= bad;
        job(1, start, bad ? "failure" : "success", j.minutes);
      }
    }
    runs.push({
      id,
      number: (day % 1_000) * 20 + n,
      workflow: { id: 7_000 + index, name: plan.workflow, path: `.github/workflows/${plan.file}` },
      event: plan.event,
      branch,
      conclusion: failed ? "failure" : "success",
      createdAt: new Date(at),
      updatedAt: new Date(end),
      jobs,
    });
  };
  const count = plan.event === "schedule" ? 1 : Math.round(plan.perDay * (weekend ? 0.15 : 0.8 + next() * 0.4));
  while (runs.length < count) {
    const at = day * DAY + (plan.event === "schedule" ? 2 : 7 + next() * 11) * 3_600_000;
    const branch = plan.event === "pull_request" ? `change-${day % 1_000}-${runs.length}` : "main";
    add(at, branch);
    if (next() < (plan.bursts ?? 0)) add(at + (2 + next() * 7) * 60_000, branch);
  }
  return runs;
}

const fake = new FakeGitHub();
const today = Math.floor(Date.now() / DAY);
fake.tokens.set("demo-github-token", "northpeak");
fake.orgs.set(
  "northpeak",
  REPOS.map((r) => ({
    ...r,
    runs: PLANS.flatMap((p, i) =>
      p.repo === r.name ? Array.from({ length: DAYS + 2 }, (_, d) => runsOf(p, i, today - DAYS + d)).flat() : [],
    ),
  })),
);
// The stand-in has no hourly limit of its own.
setInterval(() => (fake.remaining = 5_000), 1_000).unref();
process.once("SIGTERM", () => process.exit(0));
fake.app().listen(PORT, () => console.log(`stand-in GitHub on :${PORT}`));
