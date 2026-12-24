import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const spaceIndex = sqliteTable("space_index", {
  id: text("id").primaryKey(),
  location: text("location").notNull().unique(),
  status: text("status", {
    enum: ["available", "claimed", "active", "disabled", "deleted"],
  })
    .notNull()
    .default("available"),
  spaceId: text("space_id").unique(),
  name: text("name"),
  slug: text("slug"),
  createdBy: text("created_by"),
  /** A copy of the space's own, so that listing spaces opens none of them. */
  preferences: text("preferences", { mode: "json" }).$type<Record<string, string>>(),
  authTokenCiphertext: text("auth_token_ciphertext"),
  authTokenIv: text("auth_token_iv"),
  authTokenAuthTag: text("auth_token_auth_tag"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
});
