import { user } from "@vektorapp/identity/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Permission, PUBLIC_GROUP, ResourceType } from "#acl/permissions.ts";
import { writeRolePermission } from "#acl/roleWrites.ts";
import { listPublicSpaces, listUserSpaces } from "#acl/spaceAccess.ts";
import { listSpaceRoles } from "#acl/spaceRoles.ts";
import { invoke } from "#core/client.ts";
import { spaceRole } from "#db/schema/spaceAccess.ts";
import { adoptSpace, createSpace, deleteSpace, updateSpace } from "#spaces/spaces.ts";
import { services } from "./helpers/services.ts";

const createdSpaceIds: string[] = [];
let spaceId: string;
let owner: string;
let guest: string;

/** Signed-in people have an account; without one, nobody belongs to `public` or any group. */
async function addUser(name: string): Promise<string> {
  const id = `${name}-${crypto.randomUUID()}`;
  const now = new Date();
  await services.authDb.insert(user).values({
    id,
    name,
    email: `${id}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

function write(
  grantee: { userId?: string; groupId?: string },
  role: Permission | undefined,
  resource: { type: ResourceType; id: string } = {
    type: ResourceType.SPACE,
    id: spaceId,
  },
) {
  return writeRolePermission(services, {
    spaceId,
    resourceType: resource.type,
    resourceId: resource.id,
    grantee,
    role,
    actorUserId: owner,
    actorIsOwner: true,
  });
}

async function listed(userId: string) {
  const spaces = await listUserSpaces(services, userId);
  return spaces.find((space) => space.id === spaceId);
}

beforeEach(async () => {
  owner = await addUser("owner");
  guest = await addUser("guest");
  const slug = `roles-${crypto.randomUUID()}`;
  spaceId = (await createSpace(services, owner, "Roles", slug)).id;
  createdSpaceIds.push(spaceId);
});

afterAll(async () => {
  for (const id of createdSpaceIds) await deleteSpace(services, id, { purge: true });
});

describe("roles on a space", () => {
  it("lists a space with its role, preferences and members until the role is revoked", async () => {
    await updateSpace(services, spaceId, "Renamed", `renamed-${crypto.randomUUID()}`, {
      description: "Everything",
    });
    expect(await listed(guest)).toBeUndefined();

    await write({ userId: guest }, Permission.EDITOR);
    expect(await listed(guest)).toMatchObject({
      name: "Renamed",
      userRole: "editor",
      memberCount: 2,
      preferences: { description: "Everything" },
    });

    await write({ userId: guest }, undefined);
    expect(await listed(guest)).toBeUndefined();
  });

  it("lists a public space for everyone", async () => {
    await write({ groupId: PUBLIC_GROUP }, Permission.VIEWER);
    expect((await listPublicSpaces(services)).map(({ id }) => id)).toContain(spaceId);
    expect((await listed(guest))?.userRole).toBe("viewer");
  });

  it("lists a space for someone who may open one document, until the grant is revoked", async () => {
    const document = await invoke(
      spaceId,
      "documents.create",
      { slug: "shared", content: "<p>shared</p>" },
      { userId: owner },
    );
    const resource = { type: ResourceType.DOCUMENT, id: document.id };
    await write({ userId: guest }, Permission.VIEWER, resource);
    const space = await listed(guest);
    expect(space).toBeDefined();
    expect(space?.userRole).toBeUndefined();

    await write({ userId: guest }, undefined, resource);
    expect(await listed(guest)).toBeUndefined();
  });

  it("keeps one of two owners who remove each other at once", async () => {
    await write({ userId: guest }, Permission.OWNER);
    const outcomes = await Promise.all([
      write({ userId: owner }, undefined),
      write({ userId: guest }, Permission.VIEWER),
    ]);
    expect(outcomes.filter(({ outcome }) => outcome === "last-owner")).toHaveLength(1);
    const roles = await listSpaceRoles(services.authDb, spaceId);
    expect(roles.filter((role) => role.permission === Permission.OWNER)).toHaveLength(1);
  });

  it("logs a role in the space", async () => {
    await write({ userId: guest }, Permission.VIEWER);
    await write({ userId: guest }, Permission.EDITOR);
    const { logs } = await invoke(spaceId, "audit.list", {});
    expect(JSON.stringify(logs)).toContain(
      "Granted editor permission on the space to user guest",
    );
  });

  it("moves the roles that an older database still holds", async () => {
    await services.authDb.delete(spaceRole).where(eq(spaceRole.spaceId, spaceId));
    for (const [userId, permission] of [
      [owner, Permission.OWNER],
      [guest, Permission.VIEWER],
    ]) {
      await invoke(spaceId, "acl.grant", {
        resourceType: ResourceType.SPACE,
        resourceId: spaceId,
        userId,
        permission,
      });
    }

    await adoptSpace(services, spaceId);
    expect((await listed(owner))?.userRole).toBe("owner");
    expect((await listed(guest))?.userRole).toBe("viewer");

    await write({ userId: guest }, undefined);
    await adoptSpace(services, spaceId);
    expect(await listed(guest)).toBeUndefined();
  });
});
