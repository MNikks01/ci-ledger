import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_PORT: z.coerce.number().int().positive().default(9091),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  TRUST_PROXY: z.stringbool().default(false),
  /** Per API key: connecting calls GitHub. */
  CONNECT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /** 32 random bytes, base64. GitHub tokens are encrypted with a key derived from it. */
  SECRET_KEY: z.string().refine((s) => Buffer.from(s, "base64").length >= 32, "must be at least 32 bytes, base64 encoded"),
  /** Changed in dev and CI only, for the bundled stand-in. */
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  GITHUB_TIMEOUT_MS: z.coerce.number().int().min(500).default(15_000),
  /** Of the token's hourly requests (usually 5,000), how many to leave for its other uses. */
  GITHUB_REQUEST_RESERVE: z.coerce.number().int().min(0).default(500),
  /** How often each repository is read once its history is in. */
  SYNC_INTERVAL_MS: z.coerce.number().int().min(1_000).default(600_000),
  /** How much history to read at first. Twice the report's 30 days, so there is something to compare with. */
  BACKFILL_DAYS: z.coerce.number().int().min(1).max(365).default(60),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Hard deadline for graceful shutdown before the process exits non-zero. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Compose passes unset optional variables as "", which must mean "not configured".
  const parsed = ConfigSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
