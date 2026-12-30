CREATE TABLE IF NOT EXISTS user_avatar (
  "user_id" TEXT PRIMARY KEY NOT NULL,
  "content_type" TEXT NOT NULL,
  "data" TEXT NOT NULL,
  "hash" TEXT NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);
