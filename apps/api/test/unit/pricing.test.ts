import { describe, expect, it } from "vitest";
import type { Job } from "../../src/modules/github/client.js";
import { jobRows } from "../../src/modules/github/sync.js";
import { ARM_SAVING, jobGroup, LIST_PRICES, priceJob, runnerOf } from "../../src/modules/pricing/pricing.js";

const T0 = new Date("2026-12-01T10:00:00Z");
const price = (labels: string[], seconds: number, where = { privateRepo: true, workflowPath: ".github/workflows/ci.yml" }) =>
  priceJob({ startedAt: T0, completedAt: new Date(+T0 + seconds * 1000) }, runnerOf(labels), where);

describe("runnerOf", () => {
  it.each([
    ["ubuntu-latest", "actions_linux"],
    ["ubuntu-24.04", "actions_linux"],
    ["ubuntu-slim", "actions_linux_slim"],
    ["ubuntu-24.04-arm", "actions_linux_arm"],
    ["windows-latest", "actions_windows"],
    ["windows-2025", "actions_windows"],
    ["windows-11-arm", "actions_windows_arm"],
    ["macos-15", "actions_macos"],
    ["macos-15-intel", "actions_macos"],
    ["macos-latest-large", "macos_l"],
    ["macos-15-xlarge", "macos_xl"],
    ["ubuntu-latest-16-cores", "linux_16_core"],
    ["ubuntu-22.04-4core", "linux_4_core"],
    ["ubuntu-24.04-arm-8-cores", "linux_8_core_arm"],
    ["windows-latest-8-cores", "windows_8_core"],
  ])("knows %s", (label, sku) => {
    expect(runnerOf([label]).sku).toBe(sku);
    expect(LIST_PRICES[sku]).toBeGreaterThan(0);
  });
  it("does not guess the price of a runner it does not know", () => {
    expect(runnerOf(["nscloud-ubuntu-22.04-amd64-4x16"])).toMatchObject({ kind: "unknown", sku: null });
    expect(runnerOf(["ubuntu-latest-7-cores"])).toMatchObject({ kind: "unknown", sku: null });
    expect(runnerOf(["ubuntu-latest", "gpu"])).toMatchObject({ kind: "unknown", name: "ubuntu-latest, gpu" });
    expect(runnerOf([])).toMatchObject({ kind: "unknown", name: "unnamed runner" });
  });
  it("knows a self-hosted runner whatever else it is called", () => {
    expect(runnerOf(["self-hosted", "ubuntu-latest"]).kind).toBe("self-hosted");
  });
});

describe("priceJob", () => {
  it("bills every job to the next whole minute", () => {
    expect(price(["ubuntu-latest"], 1)).toEqual({ seconds: 1, minutes: 1, listRate: 6_000 });
    expect(price(["ubuntu-latest"], 60).minutes).toBe(1);
    expect(price(["ubuntu-latest"], 61).minutes).toBe(2);
    expect(price(["ubuntu-latest"], -5).minutes).toBe(0); // clocks that disagree
  });
  it("is free on standard runners for public code, Dependabot and Pages, but not on larger ones", () => {
    const publicRepo = { privateRepo: false, workflowPath: "x" };
    expect(price(["ubuntu-latest"], 90, publicRepo).listRate).toBe(0);
    expect(price(["ubuntu-latest-4-cores"], 90, publicRepo).listRate).toBe(12_000);
    for (const workflowPath of ["dynamic/dependabot/dependabot-updates", "dynamic/pages/pages-build-deployment"])
      expect(price(["ubuntu-latest"], 90, { privateRepo: true, workflowPath }).listRate).toBe(0);
  });
  it("is free on self-hosted runners and unknown on others", () => {
    expect(price(["self-hosted"], 90).listRate).toBe(0);
    expect(price(["my-runner"], 90).listRate).toBeNull();
  });
});

describe("jobRows", () => {
  const job = (o: Partial<Job>): Job => ({
    id: 1,
    name: "unit",
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    started_at: T0,
    completed_at: new Date(+T0 + 90_000),
    labels: ["ubuntu-latest"],
    runner_id: 5,
    ...o,
  });
  const where = { privateRepo: true, workflowPath: "x" };
  it("leaves out jobs that never had a runner", () => {
    expect(
      jobRows([job({ conclusion: "skipped" }), job({ runner_id: 0 }), job({ runner_id: null }), job({ started_at: null })], where),
    ).toEqual([]);
  });
  it("counts a passed job once when only the failed ones are run again", () => {
    const later = { started_at: new Date(+T0 + 600_000), completed_at: new Date(+T0 + 700_000) };
    const rows = jobRows(
      [
        job({ id: 3, run_attempt: 2 }),
        job({ id: 1 }),
        job({ id: 2, name: "e2e", conclusion: "failure" }),
        job({ id: 4, name: "e2e", run_attempt: 2, ...later }),
      ],
      where,
    );
    expect(rows.map((r) => [r.id, r.attempt])).toEqual([
      [1, 1],
      [2, 1],
      [4, 2],
    ]);
  });
});

it("groups the jobs of a matrix", () => {
  expect(jobGroup("test (18, ubuntu)")).toBe("test");
  expect(jobGroup("deploy / build (api)")).toBe("deploy / build");
  expect(jobGroup("(odd)")).toBe("(odd)");
});

it("compares Linux x64 with arm64 only where arm64 is cheaper for the same cores", () => {
  expect(ARM_SAVING.get("linux_4_core")).toBeCloseTo(1 / 3);
  expect(ARM_SAVING.get("actions_linux")).toBeCloseTo(1 / 6);
  expect([...ARM_SAVING.keys()].some((k) => /windows|macos|arm|gpu/.test(k))).toBe(false);
});
