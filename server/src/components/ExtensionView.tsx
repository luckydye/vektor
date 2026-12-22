import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  type ExtensionViewElement,
  extensions,
  type MountedView,
} from "#extensions/manager.ts";

interface Props {
  extensionId: string;
  routePath: string;
  spaceId: string;
  documentId: string | null;
  data?: unknown;
  /** The title already shown around the view. */
  title?: string;
  fill?: boolean;
}

interface RenderTarget {
  extensionId: string;
  routePath: string;
  spaceId: string;
  documentId: string | null;
  data: unknown;
  reload: number;
}

export function ExtensionView(props: Props) {
  let containerRef: ExtensionViewElement | undefined;
  const [error, setError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  let mounted: MountedView | null = null;
  let renderVersion = 0;
  let renderedUpdate: string | Date | undefined;
  const [reload, setReload] = createSignal(0);

  const renderTarget = createMemo<RenderTarget, undefined>(
    () => ({
      extensionId: props.extensionId,
      routePath: props.routePath,
      spaceId: props.spaceId,
      documentId: props.documentId,
      data: props.data,
      reload: reload(),
    }),
    undefined,
    {
      equals: (previous, next) =>
        previous.extensionId === next.extensionId &&
        previous.routePath === next.routePath &&
        previous.spaceId === next.spaceId &&
        previous.documentId === next.documentId &&
        previous.data === next.data &&
        previous.reload === next.reload,
    },
  );

  function cleanupView() {
    if (mounted) {
      try {
        mounted.unmount();
      } catch (err) {
        console.error("Error cleaning up extension view:", err);
      }
      mounted = null;
    }
    containerRef?.root?.replaceChildren();
  }

  async function renderView(target: RenderTarget) {
    if (!containerRef) return;

    const version = ++renderVersion;
    cleanupView();
    setLoading(true);
    setError(null);

    try {
      await extensions.init(target.spaceId);
      if (version !== renderVersion) return;
      renderedUpdate = extensions.loaded.get(target.extensionId)?.info.updatedAt;

      extensions.setActiveDocumentId(target.documentId);

      const root = containerRef?.root;
      if (!root) throw new Error("Extension view element is missing root");

      const mount = document.createElement("div");
      mount.style.height = "100%";
      mount.style.width = "100%";
      root.replaceChildren(mount);

      const painted = new MutationObserver(() => {
        if (version === renderVersion) setLoading(false);
      });
      painted.observe(mount, { childList: true, characterData: true, subtree: true });

      try {
        const view = await extensions.renderInlineView(
          target.extensionId,
          target.routePath,
          mount,
          target.data,
          { fill: props.fill, title: props.title },
        );

        if (version !== renderVersion) {
          view?.unmount();
          mount.remove();
          return;
        }

        mounted = view;
        if (!view) {
          setError(`Failed to render view for route "${target.routePath}"`);
        }
      } finally {
        painted.disconnect();
      }
    } catch (err) {
      console.error("Error rendering extension view:", err);
      if (version === renderVersion) {
        setError(`Failed to render view for route "${target.routePath}"`);
      }
    } finally {
      if (version === renderVersion) setLoading(false);
    }
  }

  createEffect<RenderTarget | undefined>((previous) => {
    const target = renderTarget();
    const onlyDocumentChanged =
      previous !== undefined &&
      previous.extensionId === target.extensionId &&
      previous.routePath === target.routePath &&
      previous.spaceId === target.spaceId &&
      previous.data === target.data &&
      previous.reload === target.reload;
    if (onlyDocumentChanged && mounted?.showDocument) {
      mounted.showDocument(target.documentId);
    } else {
      void renderView(target);
    }
    return target;
  });

  /** Shows a new version of the extension as soon as it is installed. */
  function renderUpdate() {
    const updatedAt = extensions.loaded.get(props.extensionId)?.info.updatedAt;
    if (!renderedUpdate || !updatedAt || updatedAt === renderedUpdate) return;
    renderedUpdate = updatedAt;
    setReload((count) => count + 1);
  }
  onMount(() => {
    window.addEventListener("extensions:loaded", renderUpdate);
    onCleanup(() => window.removeEventListener("extensions:loaded", renderUpdate));
  });

  onCleanup(() => {
    renderVersion++;
    cleanupView();
  });

  return (
    <div class="w-full" classList={{ "relative h-full min-h-0 flex-1": props.fill }}>
      <Show when={loading()}>
        <div class="flex flex-col gap-3 p-6">
          <div class="h-4 w-1/3 animate-pulse rounded bg-skeleton" />
          <div class="h-3 w-4/5 animate-pulse rounded bg-skeleton" />
          <div class="h-3 w-2/3 animate-pulse rounded bg-skeleton" />
        </div>
      </Show>

      <Show when={!loading() && error()}>
        <div class="m-12 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
          <p class="font-medium">Extension Error</p>
          <p class="mt-1 text-size-medium">{error()}</p>
        </div>
      </Show>

      <extension-view
        ref={containerRef}
        class="w-full"
        classList={{ "absolute inset-0 h-full": props.fill }}
        attr:hidden={loading() ? "" : undefined}
      />
    </div>
  );
}
