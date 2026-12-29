import "@atrium-ui/elements/popover";
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { getTextColor, isHexColor } from "#utils/color.ts";
import { spaceSlugRejection } from "#utils/reservedNames.ts";
import { slugify } from "#utils/slug.ts";
import { compassLogo, lineColor } from "#utils/spaceLogo.ts";
import { easterEggFor, TERRAIN_DEFAULTS, TERRAIN_WAVE_MS } from "#utils/terrain.ts";
import { Button } from "./Button.tsx";
import { ColorPickerPanel } from "./ColorPickerPanel.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { SpaceIconPicker } from "./SpaceIconPicker.tsx";
import { type SpaceBirth, TerrainBackground } from "./TerrainBackground.tsx";
import { TerrainDebugPanel } from "./TerrainDebugPanel.tsx";

const SPACE_COLORS = [
  { value: "#f59e0b", label: "Amber" },
  { value: "#1e3a8a", label: "Navy" },
  { value: "#6b9b76", label: "Sage" },
  { value: "#c97b8e", label: "Rose" },
  { value: "#0a0a0a", label: "Black" },
];

export interface NewSpace {
  name: string;
  slug: string;
  brandColor: string;
  logoSvg: string;
}

interface Props {
  /** The domain spaces are subdomains of; null where they are paths of the site. */
  domain: string | null;
  initialColor: string;
  /** The sidebar beside the form. */
  rail?: JSX.Element;
  /** Why a new space cannot have a slug; null if it can. */
  checkSlug: (slug: string) => Promise<string | null>;
  /** Resolves, once the space exists, to what opens it. */
  onCreate: (space: NewSpace) => Promise<() => void>;
  /** Absent while there is nothing to go back to. */
  onClose?: () => void;
}

export function CreateSpace(props: Props) {
  const t = useTranslation();
  const id = `create-space-${createUniqueId()}`;
  const [name, setName] = createSignal("");
  const [settledName, setSettledName] = createSignal("");
  const [customSlug, setCustomSlug] = createSignal("");
  const [brandColor, setBrandColor] = createSignal(props.initialColor);
  const [uploadedLogo, setUploadedLogo] = createSignal("");
  /** What came of checking the slug; undefined until it is known. */
  const [slugCheck, setSlugCheck] = createSignal<{ problem: string | null }>();
  const [terrain, setTerrain] = createSignal(TERRAIN_DEFAULTS);
  const [debugging, setDebugging] = createSignal(false);
  const [formError, setFormError] = createSignal("");
  const [birth, setBirth] = createSignal<SpaceBirth>("form");
  const [icon, setIcon] = createSignal<HTMLElement>();
  /** Creating takes longer than the animation covers. */
  const [slow, setSlow] = createSignal(false);
  let nameInput: HTMLInputElement | undefined;
  let slugInput: HTMLInputElement | undefined;
  let settling: ReturnType<typeof setTimeout> | undefined;

  const creating = () => birth() !== "form";
  const slug = () => customSlug() || slugify(settledName());
  const isCustomColor = () => !SPACE_COLORS.some(({ value }) => value === brandColor());
  const logo = () => uploadedLogo() || compassLogo(brandColor());

  /** Lets the slug catch up with the name, which it does not follow letter by letter. */
  function settleName() {
    clearTimeout(settling);
    setSettledName(name());
  }

  function handleNameInput(value: string) {
    setName(value);
    clearTimeout(settling);
    settling = setTimeout(settleName, 600);
  }

  onCleanup(() => clearTimeout(settling));

  createEffect(
    on(slug, (value) => {
      setSlugCheck(undefined);
      if (!value) return;

      let outdated = false;
      const waiting = setTimeout(async () => {
        try {
          const problem = spaceSlugRejection(value) ?? (await props.checkSlug(value));
          if (!outdated) setSlugCheck({ problem });
        } catch (error) {
          if (!outdated) {
            setFormError(
              error instanceof Error ? error.message : t("Failed to check the slug"),
            );
          }
        }
      }, 300);
      onCleanup(() => {
        outdated = true;
        clearTimeout(waiting);
      });
    }),
  );

  async function handleSubmit(event: Event) {
    event.preventDefault();
    if (creating()) return;
    settleName();

    if (!name().trim()) return setFormError(t("Please enter a space name"));
    const slugProblem = spaceSlugRejection(slug()) ?? slugCheck()?.problem;
    if (slugProblem) {
      setSlugCheck({ problem: slugProblem });
      slugInput?.focus();
      return;
    }
    if (!isHexColor(brandColor())) {
      return setFormError(t("Please enter a valid hex color (e.g., #42516d)"));
    }

    setFormError("");
    const animated = window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
    const wait = (time: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, animated ? time : 0));

    setBirth("gathering");
    const slowly = setTimeout(() => setSlow(true), 1200);
    try {
      const [open] = await Promise.all([
        props.onCreate({
          name: name().trim(),
          slug: slug().trim(),
          brandColor: brandColor(),
          logoSvg: logo(),
        }),
        wait(520),
      ]);
      clearTimeout(slowly);
      setSlow(false);
      setBirth("released");
      await wait(TERRAIN_WAVE_MS);
      setBirth("opening");
      open();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("Failed to create space"));
      setBirth("form");
      clearTimeout(slowly);
      setSlow(false);
    }
  }

  onMount(() => {
    nameInput?.focus();
    setDebugging(new URLSearchParams(window.location.search).has("debug"));

    // Captured, to see a popover or dialog still open that the same key is about to close.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (document.querySelector("a-popover-trigger[opened], .dialog-layer[enabled]"))
        return;
      props.onClose?.();
    };
    window.addEventListener("keydown", closeOnEscape, true);
    onCleanup(() => window.removeEventListener("keydown", closeOnEscape, true));
  });

  return (
    <div class="flex min-h-dvh bg-app" style={{ "--inset-left": "0px" }}>
      <div class="flex-none max-md:hidden">{props.rail}</div>

      <main
        class="relative isolate flex min-h-dvh min-w-0 flex-1 flex-col overflow-clip content-pane"
        style={{
          "--color-accent": brandColor(),
          "--color-accent-hover": `color-mix(in oklab, ${brandColor()} 88%, white)`,
          "--color-ink-on-accent": getTextColor(brandColor()),
        }}
      >
        <TerrainBackground
          color={lineColor(brandColor())}
          settings={{
            ...terrain(),
            pattern: easterEggFor(settledName()) ?? terrain().pattern,
          }}
          birth={birth()}
          heart={icon()}
        />
        <Show when={debugging()}>
          <TerrainDebugPanel settings={terrain()} onChange={setTerrain} />
        </Show>

        <header
          inert={creating()}
          class="border-line border-b pt-(--safe-area-top) transition-opacity duration-300"
          classList={{ "opacity-0": creating() }}
        >
          <div class="flex h-(--document-toolbar-height) items-center justify-between pr-3 pl-5">
            <h1 class="font-medium text-ink text-ui-lg">{t("New space")}</h1>
            <Show when={props.onClose}>
              {(onClose) => (
                <div class="flex items-center gap-2">
                  <kbd class="pointer-coarse:hidden rounded-md border border-line bg-surface-sunken px-1.5 py-0.5 font-sans text-ink-subtle text-ui-xs">
                    Esc
                  </kbd>
                  <IconButton
                    icon="cancel"
                    size="medium"
                    label={t("Close")}
                    onClick={() => onClose()()}
                  />
                </div>
              )}
            </Show>
          </div>
        </header>

        <form
          id={id}
          onSubmit={handleSubmit}
          inert={creating()}
          class="flex flex-1 flex-col items-center justify-center px-5 py-10"
        >
          <div ref={setIcon} data-space-birth={birth()}>
            <SpaceIconPicker
              defaultImage={compassLogo(brandColor())}
              image={uploadedLogo()}
              onUpdateImage={setUploadedLogo}
              locked={creating()}
            />
          </div>

          <input
            ref={nameInput}
            id={`${id}-name`}
            type="text"
            required
            autocomplete="off"
            value={name()}
            aria-label={t("Space name")}
            placeholder={t("Space name")}
            class="mt-6 w-full max-w-[56rem] bg-transparent text-center font-semibold text-[clamp(2rem,7vw,2.75rem)]! text-ink leading-tight tracking-tight outline-none placeholder:text-ink-disabled"
            onInput={(event) => handleNameInput(event.currentTarget.value)}
            onBlur={settleName}
          />

          <div class="relative w-full">
            <p
              role="status"
              class="absolute inset-x-0 top-4 text-center text-ink-muted text-ui transition-opacity duration-500"
              classList={{ "opacity-0": !slow() }}
            >
              {slow() && t("Creating…")}
            </p>
            <div
              class="flex origin-top flex-col items-center transition-[opacity,translate,scale] duration-400 ease-in-out"
              classList={{ "-translate-y-16 scale-75 opacity-0": creating() }}
            >
              <label class="mt-3 flex max-w-full cursor-text items-center rounded-control border border-line bg-surface-sunken px-3 py-2 font-mono text-ink-subtle text-ui transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/20 hover:border-line-strong has-aria-invalid:border-danger">
                <Show when={!props.domain}>
                  <span>
                    spaces<span class="px-0.5">/</span>
                  </span>
                </Show>
                <input
                  ref={slugInput}
                  id={`${id}-slug`}
                  aria-invalid={!!slugCheck()?.problem}
                  aria-describedby={`${id}-slug-check`}
                  type="text"
                  autocomplete="off"
                  autocapitalize="none"
                  spellcheck={false}
                  value={slug()}
                  aria-label={t("Slug")}
                  placeholder="my-space"
                  class="min-w-0 bg-transparent text-ink outline-none placeholder:text-ink-disabled"
                  style={{ width: `${slug().length || "my-space".length}ch` }}
                  onInput={(event) => setCustomSlug(event.currentTarget.value)}
                />
                <Show when={props.domain}>{(domain) => <span>.{domain()}</span>}</Show>
                <Icon name="pen-tool" class="ml-2 h-4 w-4 flex-none" />
              </label>
              <p
                id={`${id}-slug-check`}
                aria-live="polite"
                class="mt-2 min-h-[1.0625rem] text-center text-ui-sm"
                classList={{
                  "text-danger-text": !!slugCheck()?.problem,
                  "text-success-text": slugCheck()?.problem === null,
                }}
              >
                {slugCheck() && (slugCheck()?.problem ?? t("Available"))}
              </p>

              <fieldset class="mt-4 flex items-center gap-3 rounded-card border border-line bg-surface px-4 py-3 shadow-e1">
                <legend class="sr-only">{t("Color")}</legend>
                <For each={SPACE_COLORS}>
                  {(color) => (
                    <label
                      title={t(color.label)}
                      class="h-[1.375rem] w-[1.375rem] cursor-pointer rounded-full ring-1 ring-line-emphasis ring-offset-surface transition-shadow has-focus-visible:outline-2 has-focus-visible:outline-ink has-focus-visible:outline-offset-4 has-checked:ring-2 has-checked:ring-ink-muted has-checked:ring-offset-2"
                      style={{ "background-color": color.value }}
                    >
                      <input
                        type="radio"
                        name={`${id}-color`}
                        class="sr-only"
                        aria-label={t(color.label)}
                        checked={brandColor() === color.value}
                        onChange={() => setBrandColor(color.value)}
                      />
                    </label>
                  )}
                </For>
                <a-popover-trigger showdelay="0" hidedelay="100" class="flex flex-none">
                  <button
                    slot="trigger"
                    type="button"
                    data-tooltip={t("Custom color")}
                    aria-label={t("Custom color")}
                    aria-pressed={isCustomColor()}
                    class="h-[1.375rem] w-[1.375rem] cursor-pointer rounded-full ring-offset-surface transition-shadow focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-4"
                    classList={{
                      "ring-2 ring-ink-muted ring-offset-2": isCustomColor(),
                      "ring-1 ring-line-emphasis": !isCustomColor(),
                    }}
                    style={{
                      background: isCustomColor()
                        ? brandColor()
                        : "conic-gradient(#e8746c, #e8a34c, #6bbf59, #4ecdc4, #5b8def, #9b7ede, #e87ba8, #e8746c)",
                    }}
                  />
                  <a-popover class="group" placements="bottom,top">
                    <div class="w-max py-2 opacity-0 transition-opacity duration-100 group-[&[enabled]]:opacity-100">
                      <div class="rounded-lg border border-(--menu-surface-border) bg-background p-2 shadow-large">
                        <ColorPickerPanel
                          value={brandColor()}
                          onUpdateValue={setBrandColor}
                        />
                      </div>
                    </div>
                  </a-popover>
                </a-popover-trigger>
              </fieldset>

              <Button type="submit" class="mt-8 min-h-10 px-4">
                <span>{t("Enter space")}</span>
                <Icon name="arrow-left" class="ml-1.5 rotate-180" />
              </Button>
              <p class="mt-2.5 pointer-coarse:hidden text-ink-subtle text-ui-sm">
                {t("Press Enter")}
              </p>
            </div>
          </div>

          <div aria-live="polite" class="mt-4 min-h-[2.25rem]">
            <Show when={formError()}>
              <p class="form-error">{formError()}</p>
            </Show>
          </div>
        </form>
      </main>
    </div>
  );
}
