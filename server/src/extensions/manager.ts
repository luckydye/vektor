import type { Editor } from "@tiptap/core";
import {
  type CanvasImageProcessor,
  type CanvasInspector,
  createCanvasPlugins,
} from "@vektorapp/canvas";
import type * as Y from "yjs";
import { api, type ExtensionInfo, type ExtensionRoute } from "#api/client.ts";
import {
  closeExtensionDocument,
  openExtensionDocument,
} from "#components/DocumentPanel.tsx";
import { useCanvasCursorColor } from "#composeables/useCanvasCursorColor.ts";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { extensionPresenceRoom, type PresenceMessage } from "#realtime/protocol.ts";
import { type ActionOptions, Actions } from "#utils/actions.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import { type BlockType, createBlockTypes } from "./blocks.ts";
import {
  registerSuggestionProvider,
  type SuggestionItem,
  type SuggestionProvider,
  unregisterSuggestionProvider,
} from "./suggestions.ts";

export type { ExtensionInfo, SuggestionItem, SuggestionProvider };

export function hasExtensionRoutePlacement(
  route: ExtensionRoute,
  placement: NonNullable<ExtensionRoute["placements"]>[number],
): boolean {
  const placements = route.placements ?? ["standalone"];
  return (
    placements.includes(placement) ||
    (placement === "standalone" && placements.includes("page"))
  );
}

export interface MountedView {
  unmount(): void;
  /** Present when the view can follow the open document without being mounted again. */
  showDocument?(documentId: string | null): void;
}

export function extensionPanelId(extensionId: string, path: string): string {
  return `extension:${extensionId}:${path}`;
}

export type ViewRenderFn = (
  container: HTMLElement,
  data?: unknown,
) => void | (() => void) | Promise<undefined | (() => void)>;

export type VektorGlobal = Omit<ExtensionContext, "extensionId"> & {
  extensions: Extensions;
};

export type ExtensionContext = {
  extensionId: string;
  spaceId: string;
  route: string | null;
  documentId: string | null;
  api: typeof api;
  actions: {
    register: (id: string, options: ActionOptions) => string;
    unregister: (id: string) => void;
  };
  views: {
    register: (path: string, render: ViewRenderFn) => void;
    unregister: (path: string) => void;
  };
  panels: {
    open: (path: string) => void;
    close: (path: string) => void;
    toggle: (path: string) => void;
    openDocument: (documentId: string) => void;
    closeDocument: () => void;
  };
  suggestions: {
    register: (id: string, provider: SuggestionProvider) => void;
    unregister: (id: string) => void;
  };
  canvas: {
    inspectors: {
      register: (id: string, inspector: Omit<CanvasInspector, "id" | "owner">) => void;
      unregister: (id: string) => void;
    };
    processors: {
      register: (
        id: string,
        processor: Omit<CanvasImageProcessor, "id" | "owner">,
      ) => void;
      unregister: (id: string) => void;
    };
  };
  blocks: {
    register: (name: string, type: BlockType) => void;
    unregister: (name: string) => void;
  };
  getActiveEditor: () => Editor | null;
  collaboration: { ydoc: Y.Doc; clientId: number } | null;
  presence: {
    connect: <TState>(
      room: string,
      options: { state: TState },
    ) => Promise<{
      clientId: string;
      user: { id: string; name: string; image?: string | null; color: string };
      update: (state: TState) => void;
      leave: () => void;
      subscribe: (listener: (event: PresenceMessage<TState>) => void) => () => void;
    }>;
  };
};

type LoadedExtension = {
  info: ExtensionInfo;
  module: ExtensionModule | null;
  viewModule: ExtensionModule | null;
  registeredActions: Set<string>;
  registeredViews: Map<string, ViewRenderFn>;
  registeredSuggestions: Set<string>;
  registeredInspectors: Set<string>;
  registeredProcessors: Set<string>;
  registeredBlocks: Set<string>;
  frontendLoad: Promise<void>;
  viewCleanup: (() => void) | null;
};

function getExtensionAssetUrl(
  spaceId: string,
  extensionId: string,
  assetPath: string,
  version: string | Date,
): string {
  return `/api/v1/spaces/${spaceId}/extensions/${extensionId}/assets/${assetPath}?v=${encodeURIComponent(String(version))}`;
}

type ExtensionModule = {
  activate?: (ctx: ExtensionContext) => void | Promise<void>;
  deactivate?: (ctx: ExtensionContext) => void | Promise<void>;
};

export class Extensions {
  loaded = new Map<string, LoadedExtension>();
  spaceId: string | null = null;
  currentRoute: string | null = null;
  activeYdoc: Y.Doc | null = null;
  activeDocumentId: string | null = null;
  activeEditor: Editor | null = null;
  readonly canvasPlugins = createCanvasPlugins();
  readonly blockTypes = createBlockTypes();

  private readonly globalLoaded: LoadedExtension = {
    info: { id: "vektor" } as ExtensionInfo,
    module: null,
    viewModule: null,
    registeredActions: new Set(),
    registeredViews: new Map(),
    registeredSuggestions: new Set(),
    registeredInspectors: new Set(),
    registeredProcessors: new Set(),
    registeredBlocks: new Set(),
    frontendLoad: Promise.resolve(),
    viewCleanup: null,
  };

  setActiveCollaboration(ydoc: Y.Doc | null) {
    this.activeYdoc = ydoc;
  }

  setActiveDocumentId(documentId: string | null) {
    this.activeDocumentId = documentId;
  }

  setActiveEditor(editor: Editor | null) {
    this.activeEditor = editor;
  }

  getActiveEditor(): Editor | null {
    return this.activeEditor && !this.activeEditor.isDestroyed ? this.activeEditor : null;
  }

  private initPromise: Promise<void> | null = null;

  private frontendLoads: Promise<void> = Promise.resolve();

  async init(spaceId: string): Promise<void> {
    if (this.spaceId === spaceId && this.initPromise) {
      return this.initPromise;
    }

    if (this.spaceId !== spaceId) {
      await this.unloadAll();
    }

    this.spaceId = spaceId;

    if (typeof window !== "undefined") {
      const ctx = this.createContext("vektor", this.globalLoaded);
      const { extensionId: _, ...descriptors } = Object.getOwnPropertyDescriptors(ctx);
      // @ts-expect-error
      globalThis.vektor = Object.defineProperties({ extensions: this }, descriptors);
    }

    const initialising = (async () => {
      const remote = this.fetchExtensions(spaceId);
      const cached = await api.extensions.getCached(spaceId);
      if (cached) {
        await this.loadExtensions(cached.extensions, { awaitFrontends: false });
      }

      const remoteExtensions = await remote;
      await this.loadExtensions(remoteExtensions, {
        reconcile: true,
        awaitFrontends: false,
      });
    })();
    this.initPromise = initialising;
    initialising.catch(() => {
      if (this.initPromise === initialising) this.initPromise = null;
    });

    return initialising;
  }

  async fetchExtensions(spaceId: string): Promise<ExtensionInfo[]> {
    let result: {
      extensions: ExtensionInfo[];
      errors: import("#api/ApiClient.ts").ExtensionManifestError[];
    };
    try {
      result = await api.extensions.get(spaceId);
    } catch (err) {
      if (err instanceof Error && err.message.includes("403")) return [];
      throw err;
    }

    for (const err of result.errors) {
      console.warn(
        `Extension '${err.id}' could not be loaded from manifest: ${err.error}`,
      );
    }

    return result.extensions;
  }

  async refresh(spaceId: string): Promise<void> {
    if (this.spaceId !== spaceId) return;

    await this.initPromise;
    await this.frontendLoads;
    if (this.spaceId !== spaceId) return;

    const extensionInfos = await this.fetchExtensions(spaceId);
    await this.loadExtensions(extensionInfos, { reconcile: true, reloadUpdated: true });
  }

  private notifyExtensionsLoaded(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("extensions:loaded"));
    }
  }

  private async loadExtensions(
    extensionInfos: ExtensionInfo[],
    options?: {
      reconcile?: boolean;
      reloadUpdated?: boolean;
      awaitFrontends?: boolean;
    },
  ): Promise<void> {
    if (options?.reconcile) {
      const currentIds = new Set(extensionInfos.map((extension) => extension.id));
      for (const extensionId of [...this.loaded.keys()]) {
        if (!currentIds.has(extensionId)) {
          await this.unloadExtension(extensionId);
        }
      }
    }

    if (options?.reloadUpdated) {
      for (const info of extensionInfos) {
        const loaded = this.loaded.get(info.id);
        if (loaded && loaded.info.updatedAt !== info.updatedAt) {
          await this.unloadExtension(info.id);
        }
      }
    }

    const loading = Promise.all(
      extensionInfos.map((extension) => this.loadExtension(extension)),
    ).then(() => this.notifyExtensionsLoaded());
    this.frontendLoads = this.frontendLoads.then(() => loading);
    this.notifyExtensionsLoaded();
    if (options?.awaitFrontends !== false) await loading;
  }

  async loadExtension(info: ExtensionInfo): Promise<void> {
    const existing = this.loaded.get(info.id);
    if (existing) {
      if (!info.enabled) {
        await this.unloadExtension(info.id);
        return;
      }
      existing.info = info;
      return;
    }

    if (!info.enabled) {
      return;
    }

    const loaded: LoadedExtension = {
      info,
      module: null,
      viewModule: null,
      registeredActions: new Set(),
      registeredViews: new Map(),
      registeredSuggestions: new Set(),
      registeredInspectors: new Set(),
      registeredProcessors: new Set(),
      registeredBlocks: new Set(),
      frontendLoad: Promise.resolve(),
      viewCleanup: null,
    };

    this.loaded.set(info.id, loaded);

    const spaceId = this.spaceId;
    const frontendEntry = info.entries.frontend;
    if (!frontendEntry || !spaceId) {
      return;
    }

    loaded.frontendLoad = this.activateFrontend(
      info.id,
      getExtensionAssetUrl(spaceId, info.id, frontendEntry, info.updatedAt),
      loaded,
    );
    await loaded.frontendLoad;
  }

  private async activateFrontend(
    extensionId: string,
    assetUrl: string,
    loaded: LoadedExtension,
  ): Promise<void> {
    try {
      const module = (await import(/* @vite-ignore */ assetUrl)) as ExtensionModule;
      if (this.loaded.get(extensionId) !== loaded) return;
      loaded.module = module;

      const ctx = this.createContext(extensionId, loaded);

      if (module.activate) {
        await module.activate(ctx);
        if (this.loaded.get(extensionId) !== loaded) this.releaseRegistrations(loaded);
      }
    } catch (err) {
      console.error(`Failed to load extension '${extensionId}':`, err);
      if (this.loaded.get(extensionId) === loaded) this.releaseRegistrations(loaded);
    }
  }

  async unloadExtension(extensionId: string): Promise<void> {
    const loaded = this.loaded.get(extensionId);
    if (!loaded) {
      return;
    }

    const ctx = this.createContext(extensionId, loaded);

    if (loaded.module?.deactivate) {
      try {
        await loaded.module.deactivate(ctx);
      } catch (err) {
        console.error(`Error deactivating extension '${extensionId}':`, err);
      }
    }

    if (loaded.viewModule?.deactivate) {
      try {
        await loaded.viewModule.deactivate(ctx);
      } catch (err) {
        console.error(
          `Error deactivating view module of extension '${extensionId}':`,
          err,
        );
      }
    }

    if (loaded.viewCleanup) {
      try {
        loaded.viewCleanup();
      } catch (err) {
        console.error(`Error cleaning up view for '${extensionId}':`, err);
      }
      loaded.viewCleanup = null;
    }

    this.releaseRegistrations(loaded);

    this.loaded.delete(extensionId);
  }

  private releaseRegistrations(loaded: LoadedExtension): void {
    for (const actionId of loaded.registeredActions) {
      Actions.unregister(actionId);
    }

    for (const suggestionId of loaded.registeredSuggestions) {
      unregisterSuggestionProvider(suggestionId);
    }

    for (const id of loaded.registeredInspectors)
      this.canvasPlugins.unregisterInspector(id);
    for (const id of loaded.registeredProcessors)
      this.canvasPlugins.unregisterProcessor(id);
    for (const id of loaded.registeredBlocks) this.blockTypes.unregister(id);
    loaded.registeredViews.clear();
    loaded.registeredActions.clear();
    loaded.registeredSuggestions.clear();
    loaded.registeredInspectors.clear();
    loaded.registeredProcessors.clear();
    loaded.registeredBlocks.clear();
  }

  async unloadAll(): Promise<void> {
    const extensionIds = Array.from(this.loaded.keys());

    for (const id of extensionIds) {
      await this.unloadExtension(id);
    }

    this.spaceId = null;
  }

  async reloadExtension(extensionId: string): Promise<void> {
    const loaded = this.loaded.get(extensionId);
    if (!loaded || !this.spaceId) {
      return;
    }

    await this.unloadExtension(extensionId);

    const extensions = await this.fetchExtensions(this.spaceId);
    const updated = extensions.find((e) => e.id === extensionId);

    if (updated) {
      await this.loadExtension(updated);
    }
  }

  createContext(extensionId: string, loaded: LoadedExtension): ExtensionContext {
    if (!this.spaceId) {
      throw new Error("Cannot create context without spaceId");
    }

    const instance = this;
    const panelWindowId = (path: string) => {
      const route = loaded.info.routes?.find((r) => r.path === path);
      if (!route || !hasExtensionRoutePlacement(route, "panel")) {
        throw new Error(`Extension '${extensionId}' has no "panel" route '${path}'`);
      }
      return extensionPanelId(extensionId, path);
    };
    const scoped = (id: string) =>
      id.startsWith(`${extensionId}.`) ? id : `${extensionId}.${id}`;
    const plugins = this.canvasPlugins;
    const blockTypes = this.blockTypes;
    return {
      extensionId,
      spaceId: this.spaceId,
      get route() {
        return instance.currentRoute;
      },
      get documentId() {
        return instance.activeDocumentId;
      },
      api,
      actions: {
        register: (id: string, options: ActionOptions) => {
          const fullId = id.startsWith(`${extensionId}.`) ? id : `${extensionId}.${id}`;
          loaded.registeredActions.add(fullId);
          return Actions.register(fullId, {
            ...options,
            extension: { id: extensionId, name: loaded.info.name },
          });
        },
        unregister: (id: string) => {
          const fullId = id.startsWith(`${extensionId}.`) ? id : `${extensionId}.${id}`;
          loaded.registeredActions.delete(fullId);
          Actions.unregister(fullId);
        },
      },
      views: {
        register: (path: string, render: ViewRenderFn) => {
          loaded.registeredViews.set(path, render);
        },
        unregister: (path: string) => {
          loaded.registeredViews.delete(path);
        },
      },
      panels: {
        open: (path) => useDockedWindows().open(panelWindowId(path)),
        close: (path) => useDockedWindows().close(panelWindowId(path)),
        toggle: (path) => useDockedWindows().toggle(panelWindowId(path)),
        openDocument: (documentId) => openExtensionDocument(documentId),
        closeDocument: () => closeExtensionDocument(),
      },
      suggestions: {
        register: (id: string, provider: SuggestionProvider) => {
          const fullId = id.startsWith(`${extensionId}.`) ? id : `${extensionId}.${id}`;
          loaded.registeredSuggestions.add(fullId);
          registerSuggestionProvider(fullId, provider);
        },
        unregister: (id: string) => {
          const fullId = id.startsWith(`${extensionId}.`) ? id : `${extensionId}.${id}`;
          loaded.registeredSuggestions.delete(fullId);
          unregisterSuggestionProvider(fullId);
        },
      },
      canvas: {
        inspectors: {
          register: (id, inspector) => {
            const fullId = scoped(id);
            plugins.registerInspector({ ...inspector, id: fullId, owner: extensionId });
            loaded.registeredInspectors.add(fullId);
          },
          unregister: (id) => {
            const fullId = scoped(id);
            loaded.registeredInspectors.delete(fullId);
            plugins.unregisterInspector(fullId);
          },
        },
        processors: {
          register: (id, processor) => {
            const fullId = scoped(id);
            plugins.registerProcessor({ ...processor, id: fullId, owner: extensionId });
            loaded.registeredProcessors.add(fullId);
          },
          unregister: (id) => {
            const fullId = scoped(id);
            loaded.registeredProcessors.delete(fullId);
            plugins.unregisterProcessor(fullId);
          },
        },
      },
      blocks: {
        register: (name, type) => {
          const id = scoped(name);
          blockTypes.register(id, type);
          loaded.registeredBlocks.add(id);
        },
        unregister: (name) => {
          const id = scoped(name);
          loaded.registeredBlocks.delete(id);
          blockTypes.unregister(id);
        },
      },
      getActiveEditor: () => instance.getActiveEditor(),
      get collaboration() {
        const ydoc = instance.activeYdoc;
        return ydoc ? { ydoc, clientId: ydoc.clientID } : null;
      },
      presence: {
        async connect<TState>(room: string, options: { state: TState }) {
          const user = await api.users.me();
          const { cursorColorOverride } = useCanvasCursorColor();
          const presenceUser = {
            id: user.id,
            name: user.name,
            image: user.image,
            color: cursorColorOverride() ?? getAvatarColor(user.id),
          };
          const clientId = crypto.randomUUID();
          const listeners = new Set<(event: PresenceMessage<TState>) => void>();
          const connection = api.joinPresenceRoom(
            instance.spaceId as string,
            extensionPresenceRoom(extensionId, room),
            clientId,
            presenceUser,
            (event) => {
              for (const listener of listeners) listener(event);
            },
            options.state,
          );
          return {
            clientId,
            user: presenceUser,
            ...connection,
            subscribe(listener: (event: PresenceMessage<TState>) => void) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          };
        },
      },
    };
  }

  getLoaded(): ExtensionInfo[] {
    return Array.from(this.loaded.values()).map((l) => l.info);
  }

  findExtensionForRoute(
    routePath: string,
  ): { extension: ExtensionInfo; route: ExtensionRoute } | null {
    for (const loaded of this.loaded.values()) {
      if (!loaded.info.routes) continue;
      for (const route of loaded.info.routes) {
        if (route.path === routePath && hasExtensionRoutePlacement(route, "standalone")) {
          return { extension: loaded.info, route };
        }
      }
    }
    return null;
  }

  async renderView(
    extensionId: string,
    routePath: string,
    container: HTMLElement,
  ): Promise<boolean> {
    const loaded = this.loaded.get(extensionId);
    if (!loaded) {
      console.error(`Extension '${extensionId}' not loaded`);
      return false;
    }

    if (loaded.viewCleanup) {
      loaded.viewCleanup();
      loaded.viewCleanup = null;
    }

    if (!loaded.viewModule && loaded.info.entries.view && this.spaceId) {
      const assetUrl = getExtensionAssetUrl(
        this.spaceId,
        extensionId,
        loaded.info.entries.view,
        loaded.info.updatedAt,
      );
      try {
        const module = (await import(/* @vite-ignore */ assetUrl)) as ExtensionModule;
        loaded.viewModule = module;
        const ctx = this.createContext(extensionId, loaded);
        if (module.activate) {
          await module.activate(ctx);
        }
      } catch (err) {
        console.error(`Failed to load view module for '${extensionId}':`, err);
        return false;
      }
    }

    let render = loaded.registeredViews.get(routePath);
    if (!render) {
      await loaded.frontendLoad;
      render = loaded.registeredViews.get(routePath);
    }
    if (!render) {
      console.error(
        `Extension '${extensionId}' has no view registered for route '${routePath}'`,
      );
      return false;
    }

    try {
      this.currentRoute = routePath;
      const cleanup = await render(container);
      if (typeof cleanup === "function") {
        loaded.viewCleanup = cleanup;
      }
      return true;
    } catch (err) {
      console.error(
        `Error rendering view for '${extensionId}' route '${routePath}':`,
        err,
      );
      return false;
    }
  }

  async renderInlineView(
    extensionId: string,
    routePath: string,
    container: HTMLElement,
    data?: unknown,
    options: { fill?: boolean; title?: string } = {},
  ): Promise<MountedView | null> {
    const loaded = this.loaded.get(extensionId);
    if (!loaded) {
      console.error(`Extension '${extensionId}' not loaded`);
      return null;
    }

    if (loaded.info.entries.app) {
      const spaceId = this.spaceId;
      if (!spaceId) throw new Error("Cannot show an app without a space");
      const [{ mountAppFrame }, bundle] = await Promise.all([
        import("#extensions/app/frame.ts"),
        api.extensions.app(spaceId, extensionId),
      ]);
      return await mountAppFrame(container, {
        spaceId,
        bundle,
        routePath,
        documentId: this.activeDocumentId,
        data,
        title: options.title,
        fill: options.fill ?? false,
        readOnly: false,
      });
    }

    if (!loaded.viewModule && loaded.info.entries.view && this.spaceId) {
      const assetUrl = getExtensionAssetUrl(
        this.spaceId,
        extensionId,
        loaded.info.entries.view,
        loaded.info.updatedAt,
      );
      try {
        const module = (await import(/* @vite-ignore */ assetUrl)) as ExtensionModule;
        loaded.viewModule = module;
        const ctx = this.createContext(extensionId, loaded);
        if (module.activate) {
          await module.activate(ctx);
        }
      } catch (err) {
        console.error(`Failed to load view module for '${extensionId}':`, err);
        return null;
      }
    }

    let renderFn = loaded.registeredViews.get(routePath);
    if (!renderFn) {
      await loaded.frontendLoad;
      renderFn = loaded.registeredViews.get(routePath);
    }
    if (!renderFn) {
      console.error(
        `Extension '${extensionId}' has no view registered for route '${routePath}'`,
      );
      return null;
    }

    try {
      this.currentRoute = routePath;
      const cleanup = await renderFn(container, data);
      return { unmount: typeof cleanup === "function" ? cleanup : () => {} };
    } catch (err) {
      console.error(
        `Error rendering inline view for '${extensionId}' route '${routePath}':`,
        err,
      );
      return null;
    }
  }

  getRoutesWithPlacement(
    placement: NonNullable<ExtensionRoute["placements"]>[number],
  ): Array<{ extensionId: string; route: ExtensionRoute }> {
    const routes: Array<{ extensionId: string; route: ExtensionRoute }> = [];
    for (const loaded of this.loaded.values()) {
      if (!loaded.info.routes) continue;
      for (const route of loaded.info.routes) {
        if (hasExtensionRoutePlacement(route, placement)) {
          routes.push({
            extensionId: loaded.info.id,
            route,
          });
        }
      }
    }
    return routes;
  }

  getUiComponents(): Array<{
    extensionId: string;
    component: NonNullable<ExtensionInfo["uiComponents"]>[number];
  }> {
    const components: Array<{
      extensionId: string;
      component: NonNullable<ExtensionInfo["uiComponents"]>[number];
    }> = [];
    for (const loaded of this.loaded.values()) {
      if (!loaded.info.uiComponents) continue;
      for (const component of loaded.info.uiComponents) {
        components.push({
          extensionId: loaded.info.id,
          component,
        });
      }
    }
    return components;
  }
}

export const extensions = new Extensions();

const HTMLElement = globalThis.HTMLElement || class {};

export class ExtensionViewElement extends HTMLElement {
  root: HTMLElement | undefined = undefined;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open", delegatesFocus: true });
    shadow.innerHTML = `
      <style>
        :host {
          display: block;
        }
        /* A light-DOM display:none loses to this rule, so hiding the element
           has to be handled inside the shadow root too. */
        :host([hidden]) {
          display: none;
        }
      </style>
    `;

    const root = document.createElement("div");
    root.style.height = "100%";
    root.style.width = "100%";
    shadow.appendChild(root);
    this.root = root;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("extension-view")) {
  customElements.define("extension-view", ExtensionViewElement);
}

class ExtensionViewBlockElement extends HTMLElement {
  private mounted: MountedView | null = null;
  private rendering = false;

  connectedCallback() {
    this.tryRender();
    window.addEventListener("extensions:loaded", this.tryRender);
  }

  disconnectedCallback() {
    window.removeEventListener("extensions:loaded", this.tryRender);
    this.mounted?.unmount();
    this.mounted = null;
  }

  private tryRender = () => {
    if (this.mounted || this.rendering) return;
    const extensionId = this.getAttribute("data-extension-id");
    const routePath = this.getAttribute("data-route-path");
    if (!extensionId || !routePath) return;

    this.rendering = true;
    extensions
      .renderInlineView(extensionId, routePath, this)
      .then((mounted) => {
        if (!this.isConnected) {
          mounted?.unmount();
          return;
        }
        if (mounted) {
          window.removeEventListener("extensions:loaded", this.tryRender);
          this.mounted = mounted;
        }
      })
      .finally(() => {
        this.rendering = false;
      });
  };
}

if (
  typeof customElements !== "undefined" &&
  !customElements.get("extension-view-block")
) {
  customElements.define("extension-view-block", ExtensionViewBlockElement);
}
