export function fromUnixSec(seconds: number): Date {
  return new Date(seconds * 1000);
}

export function optUnixSec(seconds: number | null | undefined): Date | null {
  return seconds == null ? null : new Date(seconds * 1000);
}

export function fromUnixMs(ms: number): Date {
  return new Date(ms);
}

export function optUnixMs(ms: number | null | undefined): Date | null {
  return ms == null ? null : new Date(ms);
}

export type WithCoreTimestamps<T> = Omit<T, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

export function mapTimestamps<T extends { createdAt: number; updatedAt: number }>(
  row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: Date; updatedAt: Date } {
  return {
    ...row,
    createdAt: fromUnixSec(row.createdAt),
    updatedAt: fromUnixSec(row.updatedAt),
  };
}
