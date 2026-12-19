import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { runnerOf } from "./pricing.js";
import type { RateRepository } from "./repository.js";

const usd = (micros: number | null) => (micros === null ? null : micros / 1e6);
const RateIn = z.object({
  runner: z.string().trim().min(1).max(500),
  /** Null goes back to GitHub's price, or to no price. */
  usdPerMinute: z.number().min(0).max(100).nullable(),
});

export function rateRoutes({ repo, authenticate }: { repo: RateRepository; authenticate: RequestHandler }): Router {
  const router = Router();
  router.get("/v1/rates", authenticate, async (_req, res) => {
    const rates = await repo.list(res.locals.apiKeyId!);
    res.json({
      rates: rates.map((r) => ({
        runner: r.runner,
        fixed: runnerOf(r.runner.split(", ")).kind === "standard",
        minutes: r.minutes,
        listUsdPerMinute: usd(r.listRate),
        usdPerMinute: usd(r.rate),
      })),
    });
  });
  router.put("/v1/rates", authenticate, async (req, res) => {
    const { runner, usdPerMinute } = RateIn.parse(req.body);
    if (runnerOf(runner.split(", ")).kind === "standard")
      return void res.status(400).json({ error: "This is a standard GitHub runner: its price is fixed" });
    await repo.set(res.locals.apiKeyId!, runner, usdPerMinute === null ? null : Math.round(usdPerMinute * 1e6));
    res.status(204).end();
  });
  return router;
}
