import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

const grantee = {
  spaceId: text("space_id").notNull(),
  granteeType: text("grantee_type", { enum: ["user", "group"] }).notNull(),
  granteeId: text("grantee_id").notNull(),
};

/** The role a user or group holds on a whole space; finer grants are in the space's own database. */
export const spaceRole = sqliteTable(
  "space_role",
  {
    ...grantee,
    permission: text("permission").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.granteeType, table.granteeId] }),
  ],
);

/** Who holds a grant on something inside a space. It only lists the space for them, and opens nothing. */
export const spaceGuest = sqliteTable("space_guest", grantee, (table) => [
  primaryKey({ columns: [table.spaceId, table.granteeType, table.granteeId] }),
]);

/** A role offered to an address, which gives no access until it is accepted. */
export const spaceInvitation = sqliteTable(
  "space_invitation",
  {
    id: text("id").notNull(),
    spaceId: text("space_id").notNull(),
    email: text("email").notNull(),
    /** Whoever had the address when they were invited. */
    userId: text("user_id"),
    permission: text("permission").notNull(),
    invitedBy: text("invited_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.spaceId, table.email] })],
);
