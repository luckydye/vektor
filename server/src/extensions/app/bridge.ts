import { api } from "#api/client.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useToast } from "#composeables/useToast.ts";
import type { AppPermission } from "#extensions/app/permissions.ts";
import { spacePath } from "#utils/spaceAddress.ts";

export interface AppBridgeOptions {
  spaceId: string;
  extensionId: string;
  permissions: readonly AppPermission[];
  /** A previewed draft reads real data but changes nothing. */
  readOnly: boolean;
}

interface BridgeMethod {
  permission: AppPermission | null;
  changesData?: boolean;
  run(app: AppBridgeOptions, args: unknown[]): Promise<unknown>;
}

/** An id that stays one path segment, so an app cannot steer a request to another route. */
function segment(value: unknown): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value === "." ||
    value === ".." ||
    encodeURIComponent(value) !== value
  ) {
    throw new Error(`Invalid id: ${JSON.stringify(value)}`);
  }
  return value;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

type PropertyValue = string | string[] | null;

/** Properties are stored as text; `null` clears one. */
function properties(value: unknown): Record<string, PropertyValue> {
  return Object.fromEntries(
    Object.entries(record(value, "properties")).map(([key, entry]) => [
      key,
      entry === null || Array.isArray(entry) ? entry : String(entry),
    ]),
  );
}

function definedProperties(value: unknown): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(properties(value)).filter(
      (entry): entry is [string, string | string[]] => entry[1] !== null,
    ),
  );
}

/** Follows a link of this space through the router, which listens for clicks on anchors. */
async function followSpaceLink(spaceId: string, path: string): Promise<void> {
  const { slug } = await api.space.get(spaceId);
  const link = document.createElement("a");
  link.href = spacePath(slug, path);
  document.body.append(link);
  link.click();
  link.remove();
}

const BRIDGE_METHODS: Record<string, BridgeMethod> = {
  "documents.list": {
    permission: "documents:read",
    run: ({ spaceId }, [query]) =>
      api.documents.get(
        spaceId,
        record(query, "query") as Record<string, string | number | boolean>,
      ),
  },
  "documents.get": {
    permission: "documents:read",
    run: ({ spaceId }, [id]) => api.document.get(spaceId, segment(id)),
  },
  "documents.search": {
    permission: "documents:read",
    run: ({ spaceId }, [query]) => api.search.get(spaceId, record(query, "query")),
  },
  "documents.create": {
    permission: "documents:write",
    changesData: true,
    run: ({ spaceId }, [input]) => {
      const { type, content, parentId, properties: values } = record(input, "document");
      return api.documents.post(spaceId, {
        type: type === undefined ? undefined : String(type),
        content: content === undefined ? "<p></p>" : String(content),
        parentId: parentId === undefined ? undefined : segment(parentId),
        properties: definedProperties(values),
      });
    },
  },
  "documents.update": {
    permission: "documents:write",
    changesData: true,
    run: ({ spaceId }, [id, values]) =>
      api.document.patch(spaceId, segment(id), { properties: properties(values) }),
  },
  "documents.archive": {
    permission: "documents:write",
    changesData: true,
    run: ({ spaceId }, [id]) => api.document.archive(spaceId, segment(id)),
  },
  "files.read": {
    permission: "documents:read",
    run: async ({ spaceId }, [url]) => {
      const target = new URL(String(url), location.origin);
      const uploads = `/api/v1/spaces/${spaceId}/uploads/`;
      if (target.origin !== location.origin || !target.pathname.startsWith(uploads)) {
        throw new Error("Only files uploaded to this space can be read");
      }
      const response = await fetch(target);
      if (!response.ok) throw new Error(`Reading the file failed: ${response.status}`);
      return await response.blob();
    },
  },
  "jobs.run": {
    permission: "jobs:run",
    changesData: true,
    run: async ({ spaceId, extensionId }, [jobId, inputs]) =>
      (
        await api.jobs.run(
          spaceId,
          String(jobId),
          record(inputs, "inputs"),
          undefined,
          extensionId,
        )
      ).outputs,
  },
  "open.document": {
    permission: null,
    run: ({ spaceId }, [id]) => followSpaceLink(spaceId, `/doc/${segment(id)}`),
  },
  "open.app": {
    permission: null,
    run: ({ spaceId }, [path]) =>
      followSpaceLink(spaceId, `/x/${String(path).split("/").map(segment).join("/")}`),
  },
  "open.url": {
    permission: null,
    run: async (_app, [url]) => {
      const target = new URL(String(url));
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        throw new Error(`Cannot open ${target.protocol} links`);
      }
      const confirmed = await confirmDialog(`This app wants to open ${target.href}`, {
        title: "Open link",
        confirmLabel: "Open",
      });
      if (confirmed) window.open(target, "_blank", "noopener,noreferrer");
    },
  },
  toast: {
    permission: null,
    run: async (_app, [message, type]) => {
      if (type !== "info" && type !== "success" && type !== "error") {
        throw new Error(`Unknown toast type: ${JSON.stringify(type)}`);
      }
      useToast().show(String(message), type);
    },
  },
};

/** Expected while trying a draft, so it is told to the user as a hint and not as a failure. */
export class PreviewRefusal extends Error {}

/** The only way out of an app's frame: one call, checked against what the app was granted. */
export async function callAppBridge(
  app: AppBridgeOptions,
  name: unknown,
  args: unknown,
): Promise<unknown> {
  if (typeof name !== "string" || !Object.hasOwn(BRIDGE_METHODS, name)) {
    throw new Error(`Unknown method: ${JSON.stringify(name)}`);
  }
  if (!Array.isArray(args)) throw new Error("Arguments must be an array");

  const method = BRIDGE_METHODS[name]!;
  if (method.permission && !app.permissions.includes(method.permission)) {
    throw new Error(
      `${name} needs the "${method.permission}" permission in manifest.json`,
    );
  }
  if (method.changesData && app.readOnly) {
    throw new PreviewRefusal(
      "This is a preview, so nothing was changed. It works once the app is added to the space.",
    );
  }
  return await method.run(app, args);
}
