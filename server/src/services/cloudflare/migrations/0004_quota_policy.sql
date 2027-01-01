CREATE TABLE IF NOT EXISTS quota_policy (
  "id" TEXT PRIMARY KEY NOT NULL,
  "scope" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "quota_key" TEXT NOT NULL,
  "limit" INTEGER,
  "updated_at" INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS quota_policy_subject ON quota_policy (scope, subject_id, quota_key);
