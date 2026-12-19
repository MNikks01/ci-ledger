CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- One API key is one team, with one GitHub organisation. The token is stored encrypted.
CREATE TABLE connections (
  id             bigserial PRIMARY KEY,
  api_key_id     bigint NOT NULL UNIQUE REFERENCES api_keys(id),
  org            text NOT NULL,
  secret         text NOT NULL,
  -- reconnect: GitHub refused the token, so reading has stopped until a new one is saved.
  status         text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'retrying', 'reconnect')),
  error          text,
  attempts       int NOT NULL DEFAULT 0,
  -- When to list the organisation's repositories again.
  list_after     timestamptz NOT NULL DEFAULT now(),
  -- Set when the token's hourly request allowance runs low; nothing is read until then.
  paused_until   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX connections_due_idx ON connections (list_after) WHERE status <> 'reconnect';

CREATE TABLE repos (
  id              bigserial PRIMARY KEY,
  api_key_id      bigint NOT NULL REFERENCES api_keys(id),
  connection_id   bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  github_id       bigint NOT NULL,
  name            text NOT NULL,
  private         boolean NOT NULL,
  default_branch  text NOT NULL,
  -- Archived, deleted, or no longer visible to the token. Its history stays.
  gone            boolean NOT NULL DEFAULT false,
  -- Runs created before this have been read.
  read_to         timestamptz NOT NULL,
  -- Set once the first read has caught up with the present.
  caught_up_at    timestamptz,
  synced_at       timestamptz,
  sync_after      timestamptz NOT NULL DEFAULT now(),
  attempts        int NOT NULL DEFAULT 0,
  error           text,
  UNIQUE (connection_id, github_id)
);
CREATE INDEX repos_due_idx ON repos (sync_after) WHERE NOT gone;
CREATE INDEX repos_key_idx ON repos (api_key_id, name);

CREATE TABLE workflows (
  id          bigserial PRIMARY KEY,
  repo_id     bigint NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  github_id   bigint NOT NULL,
  name        text NOT NULL,
  path        text NOT NULL,
  UNIQUE (repo_id, github_id)
);

CREATE TABLE runs (
  repo_id        bigint NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id             bigint NOT NULL,
  workflow_id    bigint NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  number         int NOT NULL,
  event          text NOT NULL,
  branch         text,
  -- A fork can have a branch of the same name.
  head_repo      bigint,
  -- Null until the run has finished; its jobs are read then.
  conclusion     text,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  PRIMARY KEY (repo_id, id)
);
CREATE INDEX runs_workflow_idx ON runs (workflow_id, created_at);
CREATE INDEX runs_repo_idx ON runs (repo_id, created_at);
CREATE INDEX runs_open_idx ON runs (repo_id, created_at) WHERE conclusion IS NULL;

CREATE TABLE jobs (
  repo_id       bigint NOT NULL,
  id            bigint NOT NULL,
  run_id        bigint NOT NULL,
  api_key_id    bigint NOT NULL,
  workflow_id   bigint NOT NULL,
  attempt       int NOT NULL,
  name          text NOT NULL,
  -- The name without its matrix values, so "test (18)" and "test (20)" add up.
  job_group     text NOT NULL,
  conclusion    text,
  started_at    timestamptz NOT NULL,
  completed_at  timestamptz NOT NULL,
  seconds       int NOT NULL,
  minutes       int NOT NULL,
  -- The runner's labels, and GitHub's name for that runner on the bill when we know it.
  runner        text NOT NULL,
  sku           text,
  -- Millionths of a dollar. list_rate is GitHub's price; rate is the team's own price if it set one. Null: not known.
  list_rate     int,
  rate          int,
  cost          bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, id),
  FOREIGN KEY (repo_id, run_id) REFERENCES runs(repo_id, id) ON DELETE CASCADE
);
CREATE INDEX jobs_key_idx ON jobs (api_key_id, started_at) INCLUDE (workflow_id, repo_id, cost, minutes);
CREATE INDEX jobs_workflow_idx ON jobs (workflow_id, started_at);
CREATE INDEX jobs_run_idx ON jobs (repo_id, run_id);
CREATE INDEX jobs_runner_idx ON jobs (api_key_id, runner);

-- A team's own price per minute for a runner GitHub's price list does not cover.
CREATE TABLE rates (
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  runner      text NOT NULL,
  rate        int NOT NULL CHECK (rate >= 0),
  PRIMARY KEY (api_key_id, runner)
);
