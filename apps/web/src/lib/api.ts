import { z } from "zod";

const Env = z.object({
  API_URL: z.string().url().default("http://localhost:3000"),
  /** The team's API key. Read only on the server: pages and server actions call the API, the browser never does. */
  WEB_API_KEY: z.string().min(1).optional(),
});
const env = () => Env.parse({ API_URL: process.env.API_URL || undefined, WEB_API_KEY: process.env.WEB_API_KEY || undefined });

export const Id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const DaySchema = z.object({ day: z.string(), costUsd: z.number(), minutes: z.number() });
export type Day = z.infer<typeof DaySchema>;
const FindingSchema = z.object({
  kind: z.string(),
  workflow: z.object({ id: z.number(), name: z.string(), path: z.string(), repo: z.string() }),
  savingUsd: z.number(),
  title: z.string(),
  evidence: z.string(),
  fix: z.string(),
});
export type Finding = z.infer<typeof FindingSchema>;
export const ReportSchema = z.object({
  days: z.number(),
  reposStillReading: z.number(),
  costUsd: z.number(),
  previousCostUsd: z.number().nullable(),
  minutes: z.number(),
  jobs: z.number(),
  unpricedMinutes: z.number(),
  perDay: z.array(DaySchema),
  runners: z.array(z.object({ runner: z.string(), costUsd: z.number().nullable(), minutes: z.number() })),
  findings: z.array(FindingSchema),
});
const WorkflowSchema = z.object({
  id: z.number(),
  name: z.string(),
  path: z.string(),
  repo: z.string(),
  costUsd: z.number(),
  previousCostUsd: z.number().nullable(),
  minutes: z.number(),
  runs: z.number(),
  failedCostUsd: z.number(),
});
export const WorkflowListSchema = z.object({ workflows: z.array(WorkflowSchema), total: z.number() });
export const WorkflowDetailSchema = WorkflowSchema.extend({
  perDay: z.array(DaySchema),
  jobs: z.array(
    z.object({
      name: z.string(),
      runner: z.string(),
      costUsd: z.number(),
      minutes: z.number(),
      jobs: z.number(),
      failed: z.number(),
      medianSeconds: z.number(),
      p95Seconds: z.number(),
    }),
  ),
  costliestRuns: z.array(
    z.object({
      id: z.number(),
      number: z.number(),
      branch: z.string().nullable(),
      event: z.string(),
      conclusion: z.string().nullable(),
      createdAt: z.string(),
      costUsd: z.number(),
      minutes: z.number(),
      // It becomes a link, so nothing but GitHub may be in it.
      url: z.url().startsWith("https://github.com/"),
    }),
  ),
  findings: z.array(FindingSchema),
});
export const ConnectionSchema = z.object({
  connection: z
    .object({
      org: z.string(),
      status: z.enum(["ok", "retrying", "reconnect"]),
      error: z.string().nullable(),
      pausedUntil: z.string().nullable(),
      repos: z.array(
        z.object({
          name: z.string(),
          private: z.boolean(),
          caughtUp: z.boolean(),
          readTo: z.string(),
          syncedAt: z.string().nullable(),
          error: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
});
export const RatesSchema = z.object({
  rates: z.array(
    z.object({
      runner: z.string(),
      fixed: z.boolean(),
      minutes: z.number(),
      listUsdPerMinute: z.number().nullable(),
      usdPerMinute: z.number().nullable(),
    }),
  ),
});

const ErrorBody = z.object({
  error: z.string(),
  issues: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }).optional(),
});

export class NotConfigured extends Error {}
export const configured = () => Boolean(env().WEB_API_KEY);

async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const { API_URL, WEB_API_KEY } = env();
  if (!WEB_API_KEY) throw new NotConfigured("WEB_API_KEY is not set");
  return fetchImpl(new URL(path, API_URL), {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${WEB_API_KEY}`, "content-type": "application/json", ...init.headers },
  });
}

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await call(path, {}, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}

export async function apiPost(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return send("POST", path, body, fetchImpl);
}

export function apiPut(path: string, body: unknown, fetchImpl: typeof fetch = fetch) {
  return send("PUT", path, body, fetchImpl);
}

export function apiDelete(path: string, fetchImpl: typeof fetch = fetch) {
  return send("DELETE", path, undefined, fetchImpl);
}

/** A write for server actions. A 4xx comes back as its message so the form can show it; 5xx throws. */
async function send(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const res = await call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, fetchImpl);
  if (res.ok) return { ok: true, data: res.status === 204 ? null : await res.json() };
  if (res.status >= 500) throw new Error(`API ${res.status} for ${path}`);
  const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { ok: false, error: `Request failed (${res.status})` };
  // A validation 400 names the fields at fault, e.g. "mobile: Invalid".
  const { error, issues } = parsed.data;
  const details = [...(issues?.formErrors ?? []), ...Object.entries(issues?.fieldErrors ?? {}).map(([f, ms]) => `${f}: ${ms.join(", ")}`)];
  return { ok: false, error: details.length ? details.join("; ") : error };
}
