type ViewTransition = {
  ready?: Promise<unknown>;
  finished?: Promise<unknown>;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (updateCallback: () => void | Promise<void>) => ViewTransition;
};

export async function withViewTransition(
  update: () => void | Promise<void>,
): Promise<void> {
  const doc = document as ViewTransitionDocument;
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (!doc.startViewTransition || reducedMotion) {
    await update();
    return;
  }

  const transition = doc.startViewTransition(update);

  transition?.ready?.catch(() => {});
  await transition?.finished?.catch(() => {});
}

/**
 * Lets a page take part in the transition from the form for a new space into that space.
 * The page left and the page opened both need it, and are styled in `enterSpace.css`.
 */
export const ENTER_SPACE_TRANSITION =
  "@media (prefers-reduced-motion: no-preference) { @view-transition { navigation: auto; types: enter-space; } }";

export function viewTransitionName(prefix: string, id: string | number): string {
  const safe = String(id).replace(
    /[^a-zA-Z0-9-]/g,
    (char) => `_${char.codePointAt(0)?.toString(16) ?? "x"}_`,
  );
  return `${prefix}-${safe}`;
}
