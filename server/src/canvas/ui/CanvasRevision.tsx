import {
  type CanvasHostElement,
  type CanvasPlugins,
  type CanvasSnapshotItems,
  localCanvasTransport,
} from "@vektorapp/canvas";
import { createEffect, createMemo, onCleanup } from "solid-js";
import { useDocuments } from "#composeables/useDocuments.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import "#canvasPlatform";
import "./canvas-theme.css";

interface Props {
  spaceId: string;
  documentId: string;
  snapshot: CanvasSnapshotItems;
  plugins: CanvasPlugins;
}

/** A canvas as it once was, to look around in but not to change. */
export function CanvasRevision(props: Props) {
  let host: CanvasHostElement | undefined;

  const toast = useToast();
  const { spaces } = useSpace();
  const { documents } = useDocuments();
  const transport = createMemo(() => localCanvasTransport(props.snapshot));

  createEffect(() => {
    if (!host) throw new Error("The revision canvas is not mounted");

    host.spaceid = props.spaceId;
    host.documentid = props.documentId;
    host.plugins = props.plugins;
    host.transport = transport();
    host.documents = () => documents();
    host.spaces = () => spaces();
    host.error = (message) => toast.error(message);
    host.changed();
  });

  onCleanup(() => host?.destroy());

  return (
    <div class="canvas-root">
      <vektor-canvas ref={host as never} />
    </div>
  );
}
