import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const cliLogin = sqliteTable("cli_login", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  state: text("state").notNull(),
  /** Null until the person has chosen a space and allowed access. */
  spaceId: text("space_id"),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
});
