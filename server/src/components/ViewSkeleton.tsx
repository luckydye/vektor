/** Stands in for a view that is still loading. The frame of an app goes on with the same bars. */
export function ViewSkeleton() {
  return (
    <div class="flex flex-col gap-3 p-6">
      <div class="h-4 w-1/3 animate-pulse rounded bg-skeleton" />
      <div class="h-3 w-4/5 animate-pulse rounded bg-skeleton" />
      <div class="h-3 w-2/3 animate-pulse rounded bg-skeleton" />
    </div>
  );
}
