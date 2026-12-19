import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const SECRET_KEY = Buffer.alloc(32, 1).toString("base64");
const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db", SECRET_KEY };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    expect(loadConfig(base)).toMatchObject({ PORT: 3000, GITHUB_API_URL: "https://api.github.com", BACKFILL_DAYS: 60, CORS_ORIGINS: [] });
  });
  it("treats empty strings as unset", () => {
    expect(loadConfig({ ...base, SENTRY_DSN: "", GITHUB_API_URL: "" })).toMatchObject({ GITHUB_API_URL: "https://api.github.com" });
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: base.DATABASE_URL })).toThrow(/SECRET_KEY/);
    expect(() => loadConfig({ ...base, SECRET_KEY: "c2hvcnQ=" })).toThrow(/at least 32 bytes/);
    expect(() => loadConfig({ ...base, WORKER_CONCURRENCY: "0" })).toThrow(/WORKER_CONCURRENCY/);
  });
});
