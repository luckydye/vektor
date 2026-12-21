import type { CanvasView } from "@vektorapp/canvas";
import type { Accessor } from "solid-js";

export interface CanvasChrome {
  view: Accessor<CanvasView | null>;
  frame<T>(read: () => T): Accessor<T>;
  run<T>(command: (view: CanvasView) => T): T | undefined;
  onFrame(): void;
}

export const swallowPointer = (event: PointerEvent) => event.stopPropagation();
