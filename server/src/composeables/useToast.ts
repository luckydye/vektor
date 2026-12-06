import { play } from "cuelume";
import type { Accessor } from "solid-js";
import { createStore } from "solid-js/store";

export interface Toast {
  id: number;
  message: string;
  type: "error" | "info" | "success";
  progress?: number;
  action?: ToastAction;
  cancel?: () => void;
  count?: number;
  exiting?: boolean;
}

export interface ToastAction {
  label: string;
  completedLabel?: string;
  run: () => void | Promise<void>;
}

const [state, setState] = createStore<{ list: Toast[] }>({ list: [] });

const toasts: Accessor<Toast[]> = () => state.list;
let nextId = 0;

const timers = new Map<number, ReturnType<typeof setTimeout>>();

function dismiss(id: number) {
  clearTimer(id);
  setState("list", (toast) => toast.id === id, "exiting", true);
}

function drop(id: number) {
  clearTimer(id);
  setState("list", (list) => list.filter((toast) => toast.id !== id));
}

function clearTimer(id: number) {
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
}

function scheduleDismiss(id: number, duration: number) {
  clearTimer(id);
  if (duration > 0)
    timers.set(
      id,
      setTimeout(() => dismiss(id), duration),
    );
}

function mergeTarget(message: string, type: Toast["type"]): Toast | undefined {
  return state.list.find(
    (toast) =>
      !toast.exiting &&
      toast.message === message &&
      toast.type === type &&
      !toast.action &&
      !toast.cancel &&
      toast.progress === undefined,
  );
}

export function useToast(): {
  toasts: Accessor<Toast[]>;
  show: (
    message: string,
    type?: Toast["type"],
    duration?: number,
    options?: { progress?: number; action?: ToastAction; cancel?: () => void },
  ) => number;
  update: (
    id: number,
    patch: Partial<Omit<Toast, "id">>,
    options?: { duration?: number },
  ) => void;
  dismiss: (id: number) => void;
  drop: (id: number) => void;
  remove: (id: number) => void;
  error: (message: string) => void;
  success: (message: string) => void;
} {
  function show(
    message: string,
    type: Toast["type"] = "info",
    duration = 4000,
    options?: { progress?: number; action?: ToastAction; cancel?: () => void },
  ) {
    if (!options?.action && !options?.cancel && options?.progress === undefined) {
      const existing = mergeTarget(message, type);
      if (existing) {
        setState(
          "list",
          (toast) => toast.id === existing.id,
          "count",
          (count) => (count ?? 1) + 1,
        );
        scheduleDismiss(existing.id, duration);
        return existing.id;
      }
    }

    const id = ++nextId;
    setState("list", state.list.length, {
      id,
      message,
      type,
      progress: options?.progress,
      action: options?.action,
      cancel: options?.cancel,
    });
    scheduleDismiss(id, duration);

    switch (type) {
      case "success":
        play("release");
        break;
      case "error":
        play("bloom");
        break;
    }

    return id;
  }

  function update(
    id: number,
    patch: Partial<Omit<Toast, "id">>,
    options?: { duration?: number },
  ) {
    if (!toasts().some((toast) => toast.id === id)) return;

    setState("list", (toast) => toast.id === id, patch);
    if (options?.duration && options.duration > 0) {
      scheduleDismiss(id, options.duration);
    }
  }

  return {
    toasts,
    show,
    update,
    dismiss,
    drop,
    remove: drop,
    error: (message: string) => {
      show(message, "error");
    },
    success: (message: string) => {
      show(message, "success");
    },
  };
}
