import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { SecretBox } from "./lib/secrets.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { GitHub } from "./modules/github/client.js";
import { GitHubRepository } from "./modules/github/repository.js";
import { githubRoutes } from "./modules/github/routes.js";
import { healthRoutes } from "./modules/health/routes.js";
import { RateRepository } from "./modules/pricing/repository.js";
import { rateRoutes } from "./modules/pricing/routes.js";
import { ReportRepository } from "./modules/reports/repository.js";
import { reportRoutes } from "./modules/reports/routes.js";

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in the domain files, SQL in repositories. */
export function buildApp({ config, pool, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const perKey = (limit: number) => perMinute(limit, (_req, res) => `key:${res.locals.apiKeyId}`);
  const options = { baseUrl: config.GITHUB_API_URL, timeoutMs: config.GITHUB_TIMEOUT_MS, reserve: 0, track: metrics.track };

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: "16kb" }));
  app.use(
    githubRoutes({
      repo: new GitHubRepository(pool, new SecretBox(config.SECRET_KEY)),
      check: (org, token) => new GitHub(token, options).org(org),
      authenticate,
      limit: perKey(config.CONNECT_RATE_LIMIT_PER_MINUTE),
    }),
  );
  app.use(rateRoutes({ repo: new RateRepository(pool), authenticate }));
  app.use(reportRoutes({ repo: new ReportRepository(pool), authenticate }));
  return finish(app);
}
