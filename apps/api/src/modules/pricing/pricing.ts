/**
 * GitHub's price per minute in millionths of a dollar, by billing SKU.
 * From https://docs.github.com/en/billing/reference/actions-runner-pricing, read on 19 December 2026.
 */
export const LIST_PRICES: Readonly<Record<string, number>> = {
  actions_linux_slim: 2_000,
  actions_linux: 6_000,
  actions_linux_arm: 5_000,
  actions_windows: 10_000,
  actions_windows_arm: 10_000,
  actions_macos: 62_000,
  linux_2_core_advanced: 6_000,
  linux_4_core: 12_000,
  linux_8_core: 22_000,
  linux_16_core: 42_000,
  linux_32_core: 82_000,
  linux_64_core: 162_000,
  linux_96_core: 252_000,
  windows_4_core: 22_000,
  windows_8_core: 42_000,
  windows_16_core: 82_000,
  windows_32_core: 162_000,
  windows_64_core: 322_000,
  windows_96_core: 552_000,
  macos_l: 77_000,
  linux_2_core_arm: 5_000,
  linux_4_core_arm: 8_000,
  linux_8_core_arm: 14_000,
  linux_16_core_arm: 26_000,
  linux_32_core_arm: 50_000,
  linux_64_core_arm: 98_000,
  windows_2_core_arm: 8_000,
  windows_4_core_arm: 14_000,
  windows_8_core_arm: 26_000,
  windows_16_core_arm: 50_000,
  windows_32_core_arm: 98_000,
  windows_64_core_arm: 194_000,
  macos_xl: 102_000,
  linux_4_core_gpu: 52_000,
  windows_4_core_gpu: 102_000,
};

const STANDARD: [RegExp, string][] = [
  [/^ubuntu-slim$/, "actions_linux_slim"],
  [/^ubuntu-(latest|\d\d\.\d\d)$/, "actions_linux"],
  [/^ubuntu-\d\d\.\d\d-arm$/, "actions_linux_arm"],
  [/^windows-(latest|\d{4}(-vs\d{4})?)$/, "actions_windows"],
  [/^windows-\d\d-arm$/, "actions_windows_arm"],
  [/^macos-(latest|\d\d)(-intel)?$/, "actions_macos"],
];
const MAC: [RegExp, string][] = [
  [/^macos-(latest|\d\d)-large$/, "macos_l"],
  [/^macos-(latest|\d\d)-xlarge$/, "macos_xl"],
];

export type RunnerKind = "standard" | "larger" | "self-hosted" | "unknown";
export interface Runner {
  /** What the job asked for, as one string. Rates set by the team are kept against it. */
  name: string;
  kind: RunnerKind;
  sku: string | null;
}

/**
 * Which runner a job ran on. Larger runners carry whatever name the organisation chose, so they are recognised only when
 * the name says the system and the cores, as GitHub's suggested names do ("ubuntu-latest-16-cores").
 */
export function runnerOf(labels: readonly string[]): Runner {
  const name = labels.join(", ") || "unnamed runner";
  if (labels.some((l) => l.toLowerCase() === "self-hosted")) return { name, kind: "self-hosted", sku: null };
  if (labels.length === 1) {
    const label = labels[0]!.toLowerCase();
    const standard = STANDARD.find(([re]) => re.test(label));
    if (standard) return { name, kind: "standard", sku: standard[1] };
    const mac = MAC.find(([re]) => re.test(label));
    if (mac) return { name, kind: "larger", sku: mac[1] };
    const named = /^(ubuntu|linux|windows)-(?:[a-z0-9.]+-)*?(\d{1,2})-?cores?(?:-(arm64|arm|x64))?$/.exec(label);
    if (named) {
      const arm = named[3]?.startsWith("arm") || /-arm(64)?-/.test(label);
      const sku = `${named[1] === "windows" ? "windows" : "linux"}_${named[2]}_core${arm ? "_arm" : ""}`;
      if (sku in LIST_PRICES) return { name, kind: "larger", sku };
    }
  }
  return { name, kind: "unknown", sku: null };
}

export interface PricedJob {
  seconds: number;
  minutes: number;
  /** Null when there is no known price. */
  listRate: number | null;
}

/** Runs GitHub starts itself and does not bill on standard runners. */
const FREE_WORKFLOW = /^dynamic\/(dependabot|pages)\//;

/** What GitHub charges before any included usage: whole minutes per job, nothing on standard runners for public code. */
export function priceJob(
  job: { startedAt: Date; completedAt: Date },
  runner: Runner,
  where: { privateRepo: boolean; workflowPath: string },
): PricedJob {
  const seconds = Math.max(0, Math.round((+job.completedAt - +job.startedAt) / 1000));
  const free =
    runner.kind === "self-hosted" || (runner.kind === "standard" && (!where.privateRepo || FREE_WORKFLOW.test(where.workflowPath)));
  return { seconds, minutes: Math.ceil(seconds / 60), listRate: free ? 0 : runner.sku ? LIST_PRICES[runner.sku]! : null };
}

/** The same job on the arm64 runner with the same cores: what share of its cost would go. */
export const ARM_SAVING: ReadonlyMap<string, number> = new Map(
  Object.entries(LIST_PRICES).flatMap(([sku, price]) => {
    const arm = LIST_PRICES[`${sku}_arm`];
    return sku.includes("linux") && arm && arm < price ? [[sku, 1 - arm / price] as const] : [];
  }),
);

/** "test (18, ubuntu)" and "test (20, ubuntu)" are one job with a matrix. */
export const jobGroup = (name: string) => name.replace(/ \([^()]*\)$/, "") || name;
