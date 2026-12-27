import { PALETTE_ACTION_ID } from "#composeables/useQuickSearch.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Actions } from "#utils/actions.ts";
import { Icon } from "./Icon.tsx";
import { UserProfile } from "./UserProfile.tsx";

export function MobileDock() {
  const t = useTranslation();

  return (
    <div class="mobile-dock pointer-events-none fixed inset-x-0 bottom-0 z-[1001] md:hidden">
      <div class="pointer-events-none absolute inset-x-0 bottom-0 h-[var(--mobile-dock-space)] bg-gradient-to-t from-(--mobile-dock-fade) via-(--mobile-dock-fade)/80 to-transparent" />
      <div class="relative flex items-center justify-between px-4 pb-[calc(var(--safe-area-bottom)+0.5rem)]">
        <div class="pointer-events-auto flex items-center rounded-full border border-line-strong bg-surface-sunken/95 p-1 shadow-e3 backdrop-blur-md">
          <UserProfile variant="dock" />
        </div>
        <div class="pointer-events-auto flex items-center rounded-full border border-line-strong bg-surface-sunken/95 p-1 shadow-e3 backdrop-blur-md">
          <button
            type="button"
            class="flex h-11 w-11 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink active:bg-surface-active"
            title={t("Quick Search")}
            aria-label={t("Quick Search")}
            onClick={() => Actions.run(PALETTE_ACTION_ID)}
          >
            <Icon class="h-5 w-5" name="command-palette" />
          </button>
        </div>
      </div>
    </div>
  );
}
