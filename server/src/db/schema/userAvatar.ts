import { user } from "@vektorapp/identity/schema";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const userAvatar = sqliteTable("user_avatar", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  contentType: text("content_type").notNull(),
  data: text("data").notNull(),
  hash: text("hash").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});
