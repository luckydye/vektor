import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { cn } from "#utils/cn.ts";
import { Button } from "./Button.tsx";
import { SelectMenu, type SelectMenuItem, useSelectMenuKeys } from "./SelectMenu.tsx";
import { SheetPage } from "./SheetPage.tsx";
import "@atrium-ui/elements/blur";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { Property, SpaceProperty } from "#documents/properties.ts";

interface Props {
  property?: Property | null;
  propertyTypes?: SelectMenuItem[];
  propertyValues?: SelectMenuItem[];
  spaceProperties?: SpaceProperty[];
  isOpen?: boolean;
  sheet?: boolean;
  onUpdateIsOpen?: (value: boolean) => void;
  onCreate?: (property: {
    name: string;
    type: string;
    value?: string | string[];
  }) => void;
  onUpdate?: (property: Property) => void;
  onDelete?: (propertyId: string) => void;
  onClose?: () => void;
}

type Mode = "select" | "create";

export function PropertyPopover(props: Props) {
  const t = useTranslation();

  const [mode, setMode] = createSignal<Mode>("select");
  let inputElement: HTMLInputElement | undefined;
  let searchElement: HTMLInputElement | undefined;
  let sheetElement: HTMLDivElement | undefined;
  let popoverElement: HTMLElement | undefined;
  const [pos, setPos] = createSignal<{ top: number; left: number }>({ top: 0, left: 0 });
  const [search, setSearch] = createSignal("");
  const [propertyName, setPropertyName] = createSignal("");
  const [selectedType, setSelectedType] = createSignal("");
  const [selectedPropertyName, setSelectedPropertyName] = createSignal("");

  const spacePropertyItems = createMemo<SelectMenuItem[]>(() => [
    ...(props.spaceProperties ?? [])
      .filter(
        (p) =>
          p.name !== "title" &&
          p.name.toLowerCase().includes(search().trim().toLowerCase()),
      )
      .map((sp) => ({
        id: sp.name,
        label: sp.name,
      })),
    { id: "__new__", label: t("New Property"), icon: "add" },
  ]);

  const handleSpacePropertySelect = (item: SelectMenuItem) => {
    if (item.id === "__new__") {
      setMode("create");
      setPropertyName(search().trim());
      setSelectedType("");
      return;
    }
    setSelectedPropertyName(item.id);
    const spaceProperty = (props.spaceProperties ?? []).find((sp) => sp.name === item.id);
    if (spaceProperty) {
      props.onCreate?.({
        name: spaceProperty.name,
        type: spaceProperty.type || "text",
      });
    }
  };

  const searchKeys = useSelectMenuKeys(spacePropertyItems, handleSpacePropertySelect);

  const handleCreate = () => {
    if (!propertyName().trim() || !selectedType()) return;

    props.onCreate?.({
      name: propertyName().trim(),
      type: selectedType(),
    });

    setPropertyName("");
    setSelectedType("");
    setMode("select");
  };

  const handleBack = () => {
    setMode("select");
    setPropertyName("");
    setSelectedType("");
  };

  createEffect(() => {
    if (props.isOpen === true) {
      setMode("select");
      setSearch("");
      setPropertyName("");
      setSelectedType("");
      setSelectedPropertyName("");
    }
  });

  function updatePopoverPosition() {
    if (!popoverElement || props.sheet) return;
    const anchor = popoverElement.parentElement?.getBoundingClientRect();
    if (!anchor) return;
    const width = popoverElement.offsetWidth || 220;
    const height = popoverElement.offsetHeight || 260;
    const left = Math.max(8, Math.min(anchor.left - 4, window.innerWidth - width - 12));
    const top = Math.max(8, Math.min(anchor.top - 4, window.innerHeight - height - 12));
    setPos({ top, left });
  }

  createEffect(() => {
    if (props.isOpen === true && !props.sheet) {
      mode();
      requestAnimationFrame(updatePopoverPosition);
    }
  });

  createEffect(() => {
    if (props.isOpen === true && !(props.sheet && mode() === "select")) {
      const target = mode() === "create" ? inputElement : searchElement;
      const handle = setTimeout(() => target?.focus({ preventScroll: true }), 25);
      onCleanup(() => clearTimeout(handle));
    }
  });

  const handleExit = () => {
    props.onUpdateIsOpen?.(false);
  };

  onMount(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (props.isOpen !== true) return;
      if (props.sheet ? sheetElement?.contains(target) : target?.closest("a-blur"))
        return;
      handleExit();
    };
    window.addEventListener("pointerdown", onPointerDown);
    onCleanup(() => window.removeEventListener("pointerdown", onPointerDown));
  });

  const fieldClass = () =>
    props.sheet
      ? "h-10 w-full flex-none rounded-lg border border-neutral-100 bg-neutral-50 px-3 text-interactive outline-none"
      : "w-full border-none bg-transparent text-interactive outline-none";

  const content = () => (
    <Switch>
      <Match when={mode() === "select"}>
        <input
          ref={searchElement}
          value={search()}
          onInput={(e) => setSearch(e.currentTarget.value)}
          onKeyDown={searchKeys.onKeyDown}
          class={cn(fieldClass(), !props.sheet && "mt-4xs px-4xs")}
          placeholder={t("Search properties")}
        />
        <SelectMenu
          uncapped={props.sheet}
          items={spacePropertyItems()}
          value={selectedPropertyName()}
          activeIndex={searchKeys.activeIndex()}
          onSelect={handleSpacePropertySelect}
        />
      </Match>

      <Match when={mode() === "create"}>
        {}
        <Show when={!props.sheet}>
          <div class="mt-4xs flex items-center justify-between px-4xs">
            <div class="font-medium text-neutral-600 text-size-small">
              {t("New Property")}
            </div>
            <button
              type="button"
              onClick={handleBack}
              class="button-link button-link-muted text-ui-sm"
            >
              {t("Back")}
            </button>
          </div>
        </Show>

        <input
          value={propertyName()}
          onInput={(e) => setPropertyName(e.currentTarget.value)}
          ref={inputElement}
          class={cn(fieldClass(), !props.sheet && "mt-4xs px-3xs")}
          placeholder={t("Property name")}
        />

        <SelectMenu
          uncapped={props.sheet}
          items={props.propertyTypes ?? []}
          value={selectedType()}
          onSelect={(item) => setSelectedType(item.id)}
        />

        <Button
          text={t("Create")}
          class="justify-center"
          disabled={!propertyName().trim() || !selectedType()}
          onClick={handleCreate}
        />
      </Match>
    </Switch>
  );

  return (
    <Show when={props.isOpen}>
      <Show
        when={props.sheet}
        fallback={
          <a-blur
            ref={(el: HTMLElement) => {
              popoverElement = el;
              updatePopoverPosition();
            }}
            enabled
            on:exit={handleExit}
            style={{ top: `${pos().top}px`, left: `${pos().left}px` }}
            class="popover-enter fixed z-50 flex min-w-[200px] flex-col gap-4xs rounded-lg border border-line bg-surface p-5xs shadow-large"
          >
            {content()}
          </a-blur>
        }
      >
        <SheetPage
          ref={(element) => {
            sheetElement = element;
          }}
          title={t("New property")}
          onBack={() => (mode() === "create" ? handleBack() : handleExit())}
        >
          {content()}
        </SheetPage>
      </Show>
    </Show>
  );
}
