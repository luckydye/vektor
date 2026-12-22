import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import type { AppBundle } from "#extensions/app/bundle.ts";
import type { MountedApp } from "#extensions/app/frame.ts";
import { ViewSkeleton } from "./ViewSkeleton.tsx";

interface Props {
  spaceId: string;
  bundle: AppBundle;
  /** The title already shown around the preview. */
  title: string;
  routePath: string;
  documentId: string | null;
}

/** Runs a draft with real data that it can read but not change. */
export function AppPreviewFrame(props: Props) {
  let container: HTMLDivElement | undefined;
  const [mounted, setMounted] = createSignal<MountedApp | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(
    on(
      () => [props.spaceId, props.bundle, props.routePath] as const,
      ([spaceId, bundle, routePath]) => {
        let disposed = false;
        onCleanup(() => {
          disposed = true;
          mounted()?.unmount();
          setMounted(null);
        });
        setError(null);

        void (async () => {
          try {
            const { mountAppFrame } = await import("#extensions/app/frame.ts");
            if (disposed || !container) return;
            const app = await mountAppFrame(container, {
              spaceId,
              bundle,
              routePath,
              documentId: props.documentId,
              title: props.title,
              fill: true,
              readOnly: true,
            });
            if (disposed) app.unmount();
            else setMounted(app);
          } catch (mountError) {
            if (!disposed) {
              setError(
                mountError instanceof Error ? mountError.message : "Preview failed",
              );
            }
          }
        })();
      },
    ),
  );

  createEffect(() => mounted()?.showDocument(props.documentId));

  return (
    <>
      <Show when={error()}>
        <p class="m-4 form-error">{error()}</p>
      </Show>
      <Show when={!mounted() && !error()}>
        <ViewSkeleton />
      </Show>
      <div ref={container} class="min-h-0 flex-1" classList={{ hidden: !mounted() }} />
    </>
  );
}
