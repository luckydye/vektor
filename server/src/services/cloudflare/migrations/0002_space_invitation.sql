CREATE TABLE IF NOT EXISTS space_invitation (
  "id" TEXT NOT NULL,
  "space_id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "user_id" TEXT,
  "permission" TEXT NOT NULL,
  "invited_by" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  PRIMARY KEY (space_id, email)
);
