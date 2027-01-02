import { type Accessor, createMemo, createSignal } from "solid-js";
import { readStored, writeStored } from "#utils/clientStorage.ts";

export const MIN_DOCKED_PANEL_WIDTH = 320;
export const MIN_CONTENT_PANE_WIDTH = 360;
const DOCK_GUTTER = 8;

export interface DockedWindowState {
  mode: "docked" | "floating";
  side: "left" | "right";
  width: number;
  open: boolean;
  order?: number;
  x?: number;
  y?: number;
  height?: number;
}

let orderCounter = 0;

function nextOrder(): number {
  orderCounter += 1;
  return orderCounter;
}

export function resolveDockedWidths(
  left: readonly (DockedWindowState & { id: string })[],
  right: readonly (DockedWindowState & { id: string })[],
  viewportWidth: number,
  sidebarWidth: number,
): Map<string, number> {
  const result = new Map<string, number>();
  if (viewportWidth <= 0) return result;

  const all = [...left, ...right];
  if (all.length === 0) return result;

  const byPriority = [...all].sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  const selected = new Set<string>();
  let selectedLeft = 0;
  let selectedRight = 0;

  for (const w of byPriority) {
    const nextLeft = selectedLeft + (w.side === "left" ? 1 : 0);
    const nextRight = selectedRight + (w.side === "right" ? 1 : 0);
    const gutters =
      (nextLeft > 0 ? DOCK_GUTTER : 0) + (nextRight > 0 ? DOCK_GUTTER : 0);
    const minNeeded =
      sidebarWidth +
      MIN_CONTENT_PANE_WIDTH +
      gutters +
      (nextLeft + nextRight) * MIN_DOCKED_PANEL_WIDTH;
    if (minNeeded <= viewportWidth) {
      selected.add(w.id);
      selectedLeft = nextLeft;
      selectedRight = nextRight;
    }
  }

  if (selected.size === 0) return result;

  const active = all.filter((w) => selected.has(w.id));
  const gutters =
    (selectedLeft > 0 ? DOCK_GUTTER : 0) + (selectedRight > 0 ? DOCK_GUTTER : 0);
  const budget = Math.max(
    0,
    viewportWidth - sidebarWidth - MIN_CONTENT_PANE_WIDTH - gutters,
  );

  const desired = active.map((w) => ({
    id: w.id,
    width: Math.max(MIN_DOCKED_PANEL_WIDTH, w.width),
  }));
  const totalDesired = desired.reduce((sum, w) => sum + w.width, 0);

  if (totalDesired <= budget) {
    for (const w of desired) result.set(w.id, w.width);
    return result;
  }

  const minTotal = desired.length * MIN_DOCKED_PANEL_WIDTH;
  const shrinkable = totalDesired - minTotal;
  const availableAboveMin = Math.max(0, budget - minTotal);
  const ratio = shrinkable > 0 ? availableAboveMin / shrinkable : 0;

  for (const w of desired) {
    const extra = w.width - MIN_DOCKED_PANEL_WIDTH;
    result.set(w.id, Math.round(MIN_DOCKED_PANEL_WIDTH + extra * ratio));
  }
  return result;
}

function storageKey(id: string) {
  return `docked-window:${id}`;
}

const [windows, setWindows] = createSignal(new Map<string, DockedWindowState>());

function writeWindows(mutate: (next: Map<string, DockedWindowState>) => void) {
  const next = new Map(windows());
  mutate(next);
  setWindows(next);
}

export const leftWindows = createMemo(() =>
  [...windows().entries()]
    .filter(([, w]) => w.open && w.mode === "docked" && w.side === "left")
    .map(([id, w]) => ({ id, ...w })),
);

export const rightWindows = createMemo(() =>
  [...windows().entries()]
    .filter(([, w]) => w.open && w.mode === "docked" && w.side === "right")
    .map(([id, w]) => ({ id, ...w })),
);

function getWindow(id: string): DockedWindowState | undefined {
  return windows().get(id);
}

function update(id: string, patch: Partial<DockedWindowState>) {
  const current = windows().get(id);
  if (!current) throw new Error(`Window "${id}" not registered`);
  const next = { ...current, ...patch };
  writeWindows((map) => map.set(id, next));
  writeStored(storageKey(id), next);
}

function register(
  id: string,
  opts?: Partial<Pick<DockedWindowState, "mode" | "side" | "width">>,
  restoreOpen = true,
) {
  if (windows().has(id)) return;
  const state: DockedWindowState = {
    mode: opts?.mode ?? "docked",
    side: opts?.side ?? "right",
    width: opts?.width ?? 380,
    open: false,
  };
  writeWindows((map) => map.set(id, state));

  const persisted = readStored<DockedWindowState>(storageKey(id));
  if (persisted) {
    if (!restoreOpen) {
      writeWindows((map) => map.set(id, { ...persisted, open: false }));
      return;
    }
    queueMicrotask(() => {
      if (windows().get(id) !== state) return;
      writeWindows((map) =>
        map.set(id, {
          ...persisted,
          open: persisted.open,
        }),
      );
    });
  }
}

function deregister(id: string) {
  writeWindows((map) => map.delete(id));
}

function open(
  id: string,
  opts?: Partial<Pick<DockedWindowState, "mode" | "side" | "width">>,
) {
  register(id, opts, false);
  update(id, { open: true, order: nextOrder() });
}

function close(id: string) {
  update(id, { open: false });
}

function toggle(
  id: string,
  opts?: Partial<Pick<DockedWindowState, "mode" | "side" | "width">>,
) {
  const w = windows().get(id);
  if (!w?.open) {
    open(id, opts);
  } else {
    close(id);
  }
}

function dock(id: string, side: "left" | "right") {
  update(id, { mode: "docked", side, order: nextOrder() });
}

function undock(id: string) {
  update(id, { mode: "floating" });
}

function setWidth(id: string, width: number) {
  update(id, { width });
}

function setPosition(id: string, x: number, y: number, w: number, h: number) {
  update(id, { x, y, width: w, height: h });
}

export function useDockedWindows() {
  return {
    windows: windows as Accessor<Map<string, DockedWindowState>>,
    register,
    deregister,
    open,
    close,
    toggle,
    dock,
    undock,
    setWidth,
    setPosition,
    getWindow,
    leftWindows,
    rightWindows,
  };
}
