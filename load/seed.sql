-- Load-test data for one team: 40 repositories, 200 workflows, 90 days, about 100,000 runs and 400,000 jobs.
-- Usage: psql "$DATABASE_URL" -v key="cil_..." -f load/seed.sql (the key from: node dist/keys.js load)
\set ON_ERROR_STOP on
SELECT id AS owner FROM api_keys WHERE key_hash = encode(sha256(convert_to(:'key', 'UTF8')), 'hex') \gset
INSERT INTO connections (api_key_id, org, secret, status, error) VALUES (:owner, 'load-test', 'none', 'reconnect', 'load test') RETURNING id AS conn \gset
INSERT INTO repos (api_key_id, connection_id, github_id, name, private, default_branch, read_to, caught_up_at, synced_at)
  SELECT :owner, :conn, i, 'repo-' || i, true, 'main', now(), now(), now() FROM generate_series(1, 40) i;
INSERT INTO workflows (repo_id, github_id, name, path)
  SELECT r.id, w, 'workflow ' || w, '.github/workflows/w' || w || '.yml' FROM repos r, generate_series(1, 5) w WHERE r.api_key_id = :owner;
INSERT INTO runs (repo_id, id, workflow_id, number, event, branch, head_repo, conclusion, created_at, updated_at)
  SELECT w.repo_id, w.id * 1000 + n, w.id, n, CASE WHEN n % 5 = 0 THEN 'push' ELSE 'pull_request' END,
         CASE WHEN n % 5 = 0 THEN 'main' ELSE 'change-' || n / 3 END, 1, 'success', t, t + interval '15 minutes'
  FROM workflows w JOIN repos r ON r.id = w.repo_id AND r.api_key_id = :owner, generate_series(1, 500) n,
       LATERAL (SELECT now() - n * interval '259 minutes' - (w.id % 60) * interval '1 minute' AS t) x;
INSERT INTO jobs (repo_id, id, run_id, api_key_id, workflow_id, attempt, name, job_group, conclusion, started_at, completed_at,
                  seconds, minutes, runner, sku, list_rate, rate, cost)
  SELECT r.repo_id, r.id * 10 + j, r.id, :owner, r.workflow_id, CASE WHEN j = 4 AND r.number % 25 = 0 THEN 2 ELSE 1 END,
         'job (' || j || ')', 'job ' || j / 2, CASE WHEN r.number % 20 = 0 THEN 'failure' ELSE 'success' END, r.created_at,
         r.created_at + s * interval '1 second', s, ceil(s / 60.0), CASE WHEN j = 1 THEN 'ubuntu-latest' ELSE 'ubuntu-latest-4-cores' END,
         CASE WHEN j = 1 THEN 'actions_linux' ELSE 'linux_4_core' END, CASE WHEN j = 1 THEN 6000 ELSE 12000 END,
         CASE WHEN j = 1 THEN 6000 ELSE 12000 END, ceil(s / 60.0) * CASE WHEN j = 1 THEN 6000 ELSE 12000 END
  FROM runs r JOIN repos p ON p.id = r.repo_id AND p.api_key_id = :owner, generate_series(1, 4) j,
       LATERAL (SELECT CASE WHEN r.number % 97 = 0 THEN 3600 ELSE 20 + (r.id * 7 + j * 131) % 600 END AS s) x;
ANALYZE;
SELECT count(*) AS jobs FROM jobs WHERE api_key_id = :owner;
