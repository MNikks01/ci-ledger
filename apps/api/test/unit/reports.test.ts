import { describe as group, expect, it } from "vitest";
import { describe, type RawFinding } from "../../src/modules/reports/findings.js";
import { period } from "../../src/modules/reports/routes.js";

const raw = (o: Partial<RawFinding>): RawFinding => ({
  kind: "short_jobs",
  workflowId: 1,
  workflow: "CI",
  path: "ci.yml",
  repo: "web",
  saving: 2_000_000,
  count: 1_200,
  of: 3_000,
  job: null,
  extra: null,
  ...o,
});

group("findings", () => {
  it("puts the largest first, what-ifs last, and drops what is worth only cents", () => {
    const found = describe([
      raw({}),
      raw({ kind: "arm", saving: 9_000_000 }),
      raw({ kind: "reruns", saving: 40_000 }),
      raw({ kind: "runaway", saving: 3_000_000, extra: 60 }),
    ]);
    expect(found.map((f) => [f.kind, f.savingUsd])).toEqual([
      ["runaway", 3],
      ["short_jobs", 2],
      ["arm", 9],
    ]);
    expect(found[1]!.evidence).toBe("1,200 jobs of 3,000 took under a minute, and each was billed a whole one.");
  });
  it("says which job is flaky, and how long a job usually takes", () => {
    const [rerun, hang] = describe([
      raw({ kind: "reruns", count: 1, job: "e2e", extra: 1, saving: 3e6 }),
      raw({ kind: "runaway", count: 2, job: "integration", extra: 660, saving: 2e6 }),
    ]);
    expect(rerun!.evidence).toBe("1 job ran in a second or later attempt, and it passed with no code change. Most often: e2e.");
    expect(hang!.evidence).toBe("2 jobs took over 3 times the usual 11 minutes. Longest: integration.");
  });
});

it("counts whole UTC days, today included", () => {
  const p = period(30, new Date("2026-12-19T01:30:00Z"));
  expect(p.from.toISOString()).toBe("2026-11-20T00:00:00.000Z");
  expect(p.previousFrom.toISOString()).toBe("2026-10-21T00:00:00.000Z");
});
