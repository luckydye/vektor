import { createEffect, createSignal, on } from "solid-js";

export function useSelection(ids: () => string[]) {
  const [selectedIds, setSelectedIds] = createSignal(new Set<string>());
  let lastClickedId: string | null = null;

  function toggleSelect(id: string, event: { shiftKey: boolean }) {
    const next = new Set(selectedIds());

    if (event.shiftKey && lastClickedId && lastClickedId !== id) {
      const all = ids();
      const from = all.indexOf(lastClickedId);
      const to = all.indexOf(id);
      if (from !== -1 && to !== -1) {
        const [start, end] = from < to ? [from, to] : [to, from];
        for (let i = start; i <= end; i++) next.add(all[i]);
        setSelectedIds(next);
        return;
      }
    }

    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
    lastClickedId = id;
  }

  function selectAll() {
    setSelectedIds(new Set(ids()));
  }

  function deselectAll() {
    setSelectedIds(new Set<string>());
  }

  createEffect(
    on(
      ids,
      (current) => {
        const available = new Set(current);
        const next = new Set([...selectedIds()].filter((id) => available.has(id)));
        if (next.size !== selectedIds().size) setSelectedIds(next);
      },
      { defer: true },
    ),
  );

  return { selectedIds, toggleSelect, selectAll, deselectAll };
}
