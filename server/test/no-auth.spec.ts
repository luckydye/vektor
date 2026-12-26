import { afterAll, describe, expect, it } from "vitest";
import { resolveIdentity } from "#acl/identity.ts";
import { Feature, ResourceType } from "#acl/permissions.ts";
import { hasFeature, listAccessibleResources } from "#acl/store.ts";
import { LOCAL_USER_ID } from "#config";
import { createSpace, deleteSpace } from "#spaces/spaces.ts";
import { services } from "./helpers/services.ts";

const createdSpaceIds: string[] = [];

afterAll(async () => {
  delete process.env.VEKTOR_NO_AUTH;

  for (const spaceId of createdSpaceIds) {
    await deleteSpace(services, spaceId);
  }
});

describe("No auth mode", () => {
  it("grants feature access to the local user", async () => {
    process.env.VEKTOR_NO_AUTH = "1";

    const timestamp = Date.now();
    const space = await createSpace(
      services,
      "owner-for-test",
      `No Auth ${timestamp}`,
      `no-auth-${timestamp}`,
    );
    createdSpaceIds.push(space.id);

    const local = await resolveIdentity(services.identity, LOCAL_USER_ID);
    expect(await hasFeature(services.identity, space.id, Feature.VIEW_AUDIT, local)).toBe(
      true,
    );
    expect(
      await hasFeature(services.identity, space.id, Feature.VIEW_HISTORY, local),
    ).toBe(true);
    expect(await hasFeature(services.identity, space.id, Feature.COMMENT, local)).toBe(
      true,
    );
  });

  it("reads every resource of a space the local user did not create as accessible", async () => {
    process.env.VEKTOR_NO_AUTH = "1";

    const timestamp = Date.now();
    const space = await createSpace(
      services,
      "owner-for-test",
      `No Auth Scope ${timestamp}`,
      `no-auth-scope-${timestamp}`,
    );
    createdSpaceIds.push(space.id);

    expect(
      await listAccessibleResources(
        services.identity,
        space.id,
        await resolveIdentity(services.identity, LOCAL_USER_ID),
        ResourceType.DOCUMENT,
      ),
    ).toBeNull();
  });
});
