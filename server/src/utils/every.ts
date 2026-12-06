export function every(intervalMs: number, task: () => void): () => void {
  const timer = setInterval(task, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
