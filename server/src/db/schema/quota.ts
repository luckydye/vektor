import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** A limit set for a group or user, above the instance defaults. */
export const quotaPolicy = sqliteTable("quota_policy", {
  id: text("id").primaryKey(),
  scope: text("scope", { enum: ["group", "user"] }).notNull(),
  subjectId: text("subject_id").notNull(),
  quotaKey: text("quota_key").notNull(),
  limit: integer("limit"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});
