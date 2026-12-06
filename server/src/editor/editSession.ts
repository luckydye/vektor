let cancelHandler: (() => boolean) | null = null;

export function setEditSessionCancelHandler(handler: (() => boolean) | null): void {
  cancelHandler = handler;
}

export function cancelEditSession(): boolean {
  return cancelHandler?.() ?? false;
}
