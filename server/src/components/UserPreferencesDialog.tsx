import { For } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { cn } from "#utils/cn.ts";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";
import {
  type PreferenceSectionItem,
  type PreferencesSection,
  UserPreferencesPanel,
} from "./UserPreferencesPanel.tsx";

interface Props {
  show: boolean;
  sections: PreferenceSectionItem[];
  section: PreferencesSection;
  onSectionChange: (section: PreferencesSection) => void;
  onUpdateShow: (show: boolean) => void;
}

export function UserPreferencesDialog(props: Props) {
  const t = useTranslation();

  return (
    <Dialog
      show={props.show}
      title={t("Preferences")}
      maxWidth="md:max-w-[44rem]"
      bodyClass="min-h-0 flex-1 overflow-y-auto p-0"
      onUpdateShow={props.onUpdateShow}
    >
      <div
        role="tablist"
        aria-label={t("Preferences")}
        class="sticky top-0 z-10 flex gap-6 overflow-x-auto overflow-y-hidden border-line border-b bg-surface px-5"
      >
        <For each={props.sections}>
          {(section) => {
            const active = () => props.section === section.id;
            return (
              <button
                type="button"
                role="tab"
                aria-selected={active()}
                onClick={() => props.onSectionChange(section.id)}
                class={cn(
                  "relative inline-flex h-10 flex-none items-center gap-1.5 whitespace-nowrap px-0.5 font-medium text-ui transition-colors",
                  "after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full after:bg-transparent after:content-['']",
                  active()
                    ? "text-ink after:bg-accent"
                    : "text-ink-subtle hover:text-ink",
                )}
              >
                <Icon class="h-[15px] w-[15px]" name={section.icon} />
                {t(section.label)}
              </button>
            );
          }}
        </For>
      </div>
      <div class="px-5 py-4">
        <UserPreferencesPanel section={props.section} />
      </div>
    </Dialog>
  );
}
