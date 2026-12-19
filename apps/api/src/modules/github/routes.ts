import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { GitHubError } from "./client.js";
import type { GitHubRepository } from "./repository.js";

const ConnectIn = z.object({
  org: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, "must be an organisation's GitHub name"),
  token: z.string().trim().min(10).max(500).regex(/^\S+$/),
});

export interface GitHubRouteDeps {
  repo: GitHubRepository;
  /** Tries a token against an organisation and returns its name as GitHub spells it. */
  check: (org: string, token: string) => Promise<string>;
  authenticate: RequestHandler;
  /** Connecting calls GitHub, so it has its own per-key limit. */
  limit: RequestHandler;
}

export function githubRoutes({ repo, check, authenticate, limit }: GitHubRouteDeps): Router {
  const router = Router();
  const owner = (res: { locals: { apiKeyId?: number } }) => res.locals.apiKeyId!;

  router.get("/v1/github", authenticate, async (_req, res) => {
    res.json({ connection: (await repo.find(owner(res))) ?? null });
  });
  router.put("/v1/github", authenticate, limit, async (req, res) => {
    const { org, token } = ConnectIn.parse(req.body);
    let name: string;
    try {
      name = await check(org, token);
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      if (err.kind === "retry" || err.kind === "limited") return void res.status(502).json({ error: `${err.message}, try again later` });
      if (err.kind === "gone") return void res.status(400).json({ error: "This token cannot see an organisation with that name" });
      return void res.status(400).json({ error: "GitHub refused this token" });
    }
    if (!(await repo.save(owner(res), name, token)))
      return void res.status(409).json({ error: "Another organisation is connected. Disconnect it first" });
    res.json({ org: name });
  });
  router.post("/v1/github/sync", authenticate, limit, async (_req, res) => {
    if (!(await repo.syncNow(owner(res)))) return void res.status(404).json({ error: "Nothing is connected, or it needs a new token" });
    res.status(202).json({ status: "queued" });
  });
  router.delete("/v1/github", authenticate, async (_req, res) => {
    if (!(await repo.remove(owner(res)))) return void res.status(404).json({ error: "Nothing is connected" });
    res.status(204).end();
  });
  return router;
}
