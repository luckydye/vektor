import { type Accessor, createSignal } from "solid-js";
import {
  readStored,
  removeStored,
  subscribeStored,
  writeStored,
} from "#utils/clientStorage.ts";
import { isHexColor } from "#utils/color.ts";

const STORAGE_KEY = "user-canvas-cursor-color";
const DEFAULT_CURSOR_COLOR = "#3b82f6";

const CURSOR_COLOR_CODEC = {
  parse: (raw: string) => (isHexColor(raw) ? raw : null),
  serialize: (color: string) => color,
};

function readOverride(): string | null {
  return readStored(STORAGE_KEY, CURSOR_COLOR_CODEC);
}

const [cursorColorOverride, setCursorColorOverride] = createSignal<string | null>(
  readOverride(),
);

subscribeStored(STORAGE_KEY, () => setCursorColorOverride(readOverride()));

export function useCanvasCursorColor(): {
  cursorColorOverride: Accessor<string | null>;
  setCursorColor: (color: string) => void;
  clearCursorColor: () => void;
} {
  return {
    cursorColorOverride: cursorColorOverride,

    setCursorColor(color: string) {
      const nextColor = isHexColor(color) ? color : DEFAULT_CURSOR_COLOR;
      writeStored(STORAGE_KEY, nextColor, CURSOR_COLOR_CODEC);
      setCursorColorOverride(nextColor);
    },

    clearCursorColor() {
      removeStored(STORAGE_KEY);
      setCursorColorOverride(null);
    },
  };
}
