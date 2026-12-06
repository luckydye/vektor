interface OpStats {
  count: number;
  totalMs: number;
}

const opStats = new Map<string, OpStats>();

function recordOp(label: string, ms: number): void {
  const existing = opStats.get(label);
  if (existing) {
    existing.count += 1;
    existing.totalMs += ms;
  } else {
    opStats.set(label, { count: 1, totalMs: ms });
  }
}

export function getOpStats(): Array<{ label: string; count: number; totalMs: number }> {
  return Array.from(opStats.entries(), ([label, stats]) => ({ label, ...stats }));
}

export async function traced<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    recordOp(label, performance.now() - start);
  }
}

export function tracedSync<T>(label: string, fn: () => T): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    recordOp(label, performance.now() - start);
  }
}
