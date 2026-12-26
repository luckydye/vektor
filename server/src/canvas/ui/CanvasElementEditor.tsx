import {
  type CanvasEditChipView,
  type CanvasEditMode,
  type CanvasInspectorHandle,
  createInspectorHandle,
  type ShapeGradient,
  type ShapeShadow,
  slotDisabled,
} from "@vektorapp/canvas";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { ColorPickerPanel } from "#components/ColorPickerPanel.tsx";
import { Icon } from "#components/Icon.tsx";
import { SwitchToggle } from "#components/SwitchToggle.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { CanvasChrome } from "./chrome.ts";

const CHIP_ROW_HEIGHT = 30;
const COLOR_MENU_HEIGHT = 395;
const SHADOW_MENU_HEIGHT = 390;

export function CanvasElementEditor(props: { chrome: CanvasChrome }) {
  const t = useTranslation();
  const { view, frame, run } = props.chrome; // solid-reactivity-ok: stable object

  const editing = frame(() => view()?.state.propertyEdit ?? null);
  const editingShapeId = () => {
    const current = editing();
    return current?.kind === "shape" ? current.shapeId : "";
  };
  const box = frame(() => view()?.elementEditFrame() ?? null);
  const anchor = frame(() => view()?.elementEditAnchor() ?? null);
  const handles = frame(() => view()?.elementEditHandles() ?? []);
  const chips = createMemo(() => view()?.elementEditChips() ?? [], undefined, {
    equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
  });
  const menu = frame(() => view()?.state.editMenu ?? null);
  const input = frame(() => view()?.state.editInput ?? null);
  const screen = frame(() => view()?.state.screen ?? { width: 0, height: 0 });
  const screenHeight = () => screen().height;

  const menuChip = () => {
    const id = menu()?.chipId;
    return id ? (chips().find((chip) => chip.id === id) ?? null) : null;
  };
  const inputHandle = () => {
    const id = input()?.handleId;
    return id ? (handles().find((handle) => handle.id === id) ?? null) : null;
  };
  const chipsBelow = () => {
    const current = anchor();
    if (!current) return true;
    return current.y + current.height + 120 < screenHeight();
  };
  // Tall menus open away from the element when they fit, so the change stays visible.
  const popoverBelow = () => {
    const current = anchor();
    const kind = menuChip()?.kind;
    if (!current || (kind !== "palette" && kind !== "shadow")) return !chipsBelow();
    const roomAbove = chipsBelow()
      ? current.y + current.height + 10
      : current.y - 10 - CHIP_ROW_HEIGHT;
    const roomBelow = screenHeight() - roomAbove - CHIP_ROW_HEIGHT;
    const roomAway = chipsBelow() ? roomBelow : roomAbove;
    const height = kind === "shadow" ? SHADOW_MENU_HEIGHT : COLOR_MENU_HEIGHT;
    return roomAway >= height ? chipsBelow() : roomBelow > roomAbove;
  };
  const close = () => run((canvas) => canvas.exitElementEdit());

  return (
    <Show when={editing()}>
      <div class="canvas-edit-layer">
        <Show when={box()}>
          {(frameBox) => (
            <div
              class="canvas-edit-frame"
              style={{
                left: `${frameBox().x}px`,
                top: `${frameBox().y}px`,
                width: `${frameBox().width}px`,
                height: `${frameBox().height}px`,
                transform: `rotate(${frameBox().rotation}deg)`,
              }}
            />
          )}
        </Show>

        <Index each={handles()}>
          {(handle) => (
            <Show when={handle()}>
              {(current) => (
                <button
                  type="button"
                  class="canvas-edit-handle"
                  style={{
                    left: `${current().x}px`,
                    top: `${current().y}px`,
                    cursor: current().cursor,
                  }}
                  aria-label={`${current().label}: ${current().text}`}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    run((canvas) => canvas.beginEditHandleDrag(current().id, event));
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    run((canvas) => canvas.openEditInput(current().id));
                  }}
                >
                  <Show when={input()?.handleId !== current().id}>
                    <span class="canvas-edit-handle-value">{current().text}</span>
                  </Show>
                </button>
              )}
            </Show>
          )}
        </Index>

        <Show when={anchor()}>
          {(current) => (
            <div
              class="canvas-edit-chips"
              classList={{ "is-above": !chipsBelow() }}
              style={{
                left: `${current().x + current().width / 2}px`,
                top: `${
                  chipsBelow() ? current().y + current().height + 10 : current().y - 10
                }px`,
              }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <div class="canvas-edit-chip-row" role="toolbar" aria-label={t("Element")}>
                <Index each={chips()}>
                  {(chip) => (
                    <Show when={chip()}>
                      {(current) => (
                        <Show
                          when={current().kind === "number"}
                          fallback={
                            <EditChip
                              chip={current()}
                              active={menu()?.chipId === current().id}
                              onOpen={(x) =>
                                run((canvas) => canvas.openEditChip(current().id, x))
                              }
                            />
                          }
                        >
                          <NumberChip
                            chip={current()}
                            onFocus={() => run((canvas) => canvas.closeEditMenu())}
                            onChange={(value) =>
                              run((canvas) =>
                                canvas.setEditChipNumber(current().id, value),
                              )
                            }
                          />
                        </Show>
                      )}
                    </Show>
                  )}
                </Index>
                <Show when={chips().length > 0}>
                  <span class="canvas-edit-chip-divider" aria-hidden="true" />
                </Show>
                <button
                  type="button"
                  class="canvas-edit-chip is-icon"
                  aria-label={t("Done")}
                  data-tooltip={t("Done")}
                  onClick={close}
                >
                  <Icon class="canvas-edit-chip-icon" name="confirmation" />
                </button>
              </div>

              <Show when={menuChip()}>
                {(chip) => (
                  <div
                    class="canvas-edit-popover"
                    classList={{ "is-below": popoverBelow() }}
                    style={{ left: `${menu()?.x ?? 0}px` }}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <Show
                      when={
                        chip().kind === "palette" || chip().kind === "select"
                          ? chip()
                          : null
                      }
                    >
                      {(currentChip) => (
                        <div class="canvas-edit-menu" role="menu">
                          <span class="canvas-edit-menu-title">
                            {currentChip().label}
                          </span>
                          <Switch>
                            <Match when={currentChip().kind === "palette"}>
                              <PaletteMenu
                                chip={currentChip()}
                                onChoose={(color) =>
                                  run((canvas) => canvas.chooseEditOption(color))
                                }
                                onChange={(color) =>
                                  run((canvas) => canvas.applyEditOption(color))
                                }
                                onGradient={(change) =>
                                  run((canvas) => canvas.setEditGradient(change))
                                }
                              />
                            </Match>
                            <Match when={currentChip().kind === "select"}>
                              <div class="canvas-edit-options">
                                <For each={currentChip().options ?? []}>
                                  {(option) => (
                                    <button
                                      type="button"
                                      classList={{
                                        "canvas-edit-option": true,
                                        active: currentChip().current === option.value,
                                      }}
                                      aria-pressed={
                                        currentChip().current === option.value
                                      }
                                      onClick={() =>
                                        run((canvas) =>
                                          canvas.chooseEditOption(option.value),
                                        )
                                      }
                                    >
                                      <Show when={option.icon}>
                                        {(icon) => (
                                          <Icon
                                            class="canvas-edit-chip-icon"
                                            svg={icon()}
                                          />
                                        )}
                                      </Show>
                                      {option.label}
                                    </button>
                                  )}
                                </For>
                              </div>
                            </Match>
                          </Switch>
                        </div>
                      )}
                    </Show>

                    <Show when={chip().kind === "shadow"}>
                      <ShadowPanel
                        label={chip().label}
                        shadow={chip().shadow ?? null}
                        onChange={(change) =>
                          run((canvas) => canvas.setEditShadow(change))
                        }
                      />
                    </Show>

                    <Show when={chip().kind === "inspector" && chip().inspectorId}>
                      {(inspectorId) => (
                        <InspectorPanel
                          chrome={props.chrome}
                          inspectorId={inspectorId()}
                          shapeId={editingShapeId()}
                          onClose={() => run((canvas) => canvas.closeEditMenu())}
                        />
                      )}
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>

        <Show when={input()}>
          {(current) => (
            <Show when={inputHandle()}>
              {(handle) => (
                <input
                  class="canvas-edit-input"
                  style={{
                    left: `${handle().x + 14}px`,
                    top: `${handle().y}px`,
                  }}
                  aria-label={handle().label}
                  value={current().value}
                  inputMode="decimal"
                  ref={(element) => {
                    queueMicrotask(() => {
                      element.focus({ preventScroll: true });
                      element.select();
                    });
                  }}
                  onInput={(event) =>
                    run((canvas) => canvas.setEditInputValue(event.currentTarget.value))
                  }
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Enter") {
                      event.preventDefault();
                      run((canvas) => canvas.commitEditInput());
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      run((canvas) => canvas.cancelEditInput());
                    }
                  }}
                  onBlur={() => run((canvas) => canvas.commitEditInput())}
                />
              )}
            </Show>
          )}
        </Show>
      </div>
    </Show>
  );
}

function NumberChip(props: {
  chip: CanvasEditChipView;
  onFocus: () => void;
  /** Returns the value now in effect, which can differ from the one entered. */
  onChange: (value: number) => number | undefined;
}) {
  return (
    <label class="canvas-edit-chip is-number" data-tooltip={props.chip.label}>
      <Icon class="canvas-edit-chip-icon" svg={props.chip.icon ?? ""} />
      <NumberInput
        label={props.chip.label}
        value={props.chip.current as number}
        onFocus={props.onFocus}
        onChange={props.onChange}
      />
      <span class="canvas-edit-chip-unit">{props.chip.unit}</span>
    </label>
  );
}

function NumberInput(props: {
  label: string;
  value: number;
  onFocus?: () => void;
  /** Returns the value now in effect, which can differ from the one entered. */
  onChange: (value: number) => number | undefined;
}) {
  return (
    <input
      class="canvas-edit-chip-number"
      type="number"
      aria-label={props.label}
      value={props.value}
      onFocus={(event) => {
        event.currentTarget.select();
        props.onFocus?.();
      }}
      onChange={(event) => {
        const input = event.currentTarget;
        input.value = String(props.onChange(input.valueAsNumber) ?? "");
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        const input = event.currentTarget;
        if (event.key === "Escape") input.value = String(props.value);
        input.blur();
      }}
    />
  );
}

const FILL_KINDS = [
  { type: null, label: "Solid fill" },
  { type: "linear", label: "Linear" },
  { type: "radial", label: "Radial" },
] as const;

function PaletteMenu(props: {
  chip: CanvasEditChipView;
  /** Picks a preset and closes the menu. */
  onChoose: (color: string) => void;
  onChange: (color: string) => void;
  /** Null removes the gradient. Returns the gradient now in effect. */
  onGradient: (change: Partial<ShapeGradient> | null) => ShapeGradient | null | undefined;
}) {
  const t = useTranslation();
  const [stop, setStop] = createSignal<"start" | "end">("start");
  const [presetsPicked, setPresetsPicked] = createSignal(0);

  const end = () => (stop() === "end" ? props.chip.gradient : null);
  const color = () => end()?.color ?? (props.chip.color as string);

  function change(next: string) {
    if (end()) props.onGradient({ color: next });
    else props.onChange(next);
  }

  function pickPreset(preset: string) {
    if (!props.chip.gradient) return props.onChoose(preset);
    change(preset);
    setPresetsPicked(presetsPicked() + 1);
  }

  return (
    <>
      <Show when={props.chip.gradient !== undefined}>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own box and layout. */}
        <div class="canvas-edit-segments" role="group" aria-label={props.chip.label}>
          <For each={FILL_KINDS}>
            {(kind) => {
              const active = () => (props.chip.gradient?.type ?? null) === kind.type;
              return (
                <button
                  type="button"
                  class="canvas-edit-segment"
                  classList={{ active: active() }}
                  aria-pressed={active()}
                  onClick={() => props.onGradient(kind.type && { type: kind.type })}
                >
                  {t(kind.label)}
                </button>
              );
            }}
          </For>
        </div>
      </Show>
      <Show when={props.chip.gradient}>
        {(gradient) => (
          <div class="canvas-edit-gradient">
            <For
              each={[
                { id: "start", label: "Start color" } as const,
                { id: "end", label: "End color" } as const,
              ]}
            >
              {(entry) => (
                <button
                  type="button"
                  class="canvas-edit-gradient-stop"
                  classList={{ active: stop() === entry.id }}
                  style={{
                    "--stop-color":
                      entry.id === "end" ? gradient().color : props.chip.color,
                  }}
                  aria-label={t(entry.label)}
                  aria-pressed={stop() === entry.id}
                  data-tooltip={t(entry.label)}
                  onClick={() => setStop(entry.id)}
                />
              )}
            </For>
            <Show when={gradient().type === "linear"}>
              <label class="canvas-edit-shadow-field" data-tooltip={t("Angle")}>
                <NumberInput
                  label={t("Angle")}
                  value={gradient().angle}
                  onChange={(angle) => props.onGradient({ angle })?.angle}
                />
                <span>°</span>
              </label>
            </Show>
          </div>
        )}
      </Show>
      <div class="canvas-edit-swatches">
        <For each={props.chip.palette ?? []}>
          {(preset) => (
            <button
              type="button"
              classList={{
                "canvas-color-swatch": true,
                "canvas-color-swatch-none": preset === "transparent",
                active: color() === preset,
              }}
              style={{ background: preset }}
              aria-label={`${props.chip.label} ${preset}`}
              aria-pressed={color() === preset}
              onClick={() => pickPreset(preset)}
            />
          )}
        </For>
      </div>
      {/* Keyed because the picker only reads its value on mount. */}
      <Show when={`${props.chip.id}|${end() ? "end" : "start"}|${presetsPicked()}`} keyed>
        <MenuColorPicker
          value={color()}
          alpha={props.chip.id === "fill"}
          onChange={change}
        />
      </Show>
    </>
  );
}

/** Keeps the picker's keys and clipboard from reaching the canvas. */
function MenuColorPicker(props: {
  value: string;
  alpha: boolean;
  onChange: (color: string) => void;
}) {
  return (
    <div
      on:keydown={(event) => {
        if (event.defaultPrevented) event.stopPropagation();
      }}
      on:copy={(event) => event.stopPropagation()}
      on:cut={(event) => event.stopPropagation()}
      on:paste={(event) => event.stopPropagation()}
    >
      <ColorPickerPanel
        value={props.value}
        presets={[]}
        alpha={props.alpha}
        onUpdateValue={props.onChange}
      />
    </div>
  );
}

function ShadowPanel(props: {
  label: string;
  shadow: ShapeShadow | null;
  /** Null removes the shadow. Returns the shadow now in effect. */
  onChange: (change: Partial<ShapeShadow> | null) => ShapeShadow | null | undefined;
}) {
  const t = useTranslation();
  const fields = [
    { key: "x", short: "X", label: "Horizontal offset" },
    { key: "y", short: "Y", label: "Vertical offset" },
    { key: "blur", short: "Blur", label: "Blur" },
  ] as const;

  return (
    <div class="canvas-edit-menu">
      <div class="canvas-edit-shadow-header">
        <span class="canvas-edit-menu-title">{props.label}</span>
        <SwitchToggle
          value={props.shadow !== null}
          ariaLabel={props.label}
          onInput={(on) => props.onChange(on ? {} : null)}
        />
      </div>
      <Show when={props.shadow}>
        {(shadow) => (
          <>
            <div class="canvas-edit-shadow-fields">
              <For each={fields}>
                {(field) => (
                  <label class="canvas-edit-shadow-field" data-tooltip={t(field.label)}>
                    <span>{t(field.short)}</span>
                    <NumberInput
                      label={t(field.label)}
                      value={shadow()[field.key]}
                      onChange={(value) =>
                        props.onChange({ [field.key]: value })?.[field.key]
                      }
                    />
                  </label>
                )}
              </For>
            </div>
            <MenuColorPicker
              value={shadow().color}
              alpha
              onChange={(color) => props.onChange({ color })}
            />
          </>
        )}
      </Show>
    </div>
  );
}

function swatchFill({ color, gradient }: CanvasEditChipView) {
  if (!gradient) return color;
  return gradient.type === "linear"
    ? `linear-gradient(${gradient.angle}deg in oklab, ${color}, ${gradient.color})`
    : `radial-gradient(closest-side in oklab, ${color}, ${gradient.color})`;
}

function EditChip(props: {
  chip: CanvasEditChipView;
  active: boolean;
  onOpen: (x: number) => void;
}) {
  const description = () =>
    props.chip.kind === "select"
      ? `${props.chip.label}: ${props.chip.value}`
      : props.chip.label;

  return (
    <button
      type="button"
      classList={{
        "canvas-edit-chip": true,
        "is-icon":
          props.chip.kind === "palette" ||
          props.chip.kind === "inspector" ||
          props.chip.kind === "shadow" ||
          (props.chip.icon !== undefined &&
            !props.chip.showLabel &&
            !props.chip.showValue),
        active: props.active,
      }}
      aria-label={description()}
      aria-pressed={
        props.chip.kind === "toggle" ? props.chip.checked === true : undefined
      }
      aria-expanded={props.active}
      data-tooltip={description()}
      onClick={(event) => {
        const chip = event.currentTarget;
        const container = chip.closest<HTMLElement>(".canvas-edit-chips");
        const rect = chip.getBoundingClientRect();
        const base = container?.getBoundingClientRect();
        props.onOpen(rect.left + rect.width / 2 - (base?.left ?? 0));
      }}
    >
      <Show when={props.chip.kind === "palette"}>
        <span
          classList={{
            "canvas-edit-chip-swatch": true,
            "is-ring": props.chip.ring === true && props.chip.color !== "transparent",
            "canvas-color-swatch-none":
              props.chip.color === "transparent" && !props.chip.gradient,
          }}
          style={{ "--swatch-color": swatchFill(props.chip) }}
        />
      </Show>
      <Show when={props.chip.kind === "inspector"}>
        <Icon class="canvas-edit-chip-icon" name="settings" />
      </Show>
      <Show when={props.chip.kind === "action" || props.chip.kind === "shadow"}>
        <Icon class="canvas-edit-chip-icon" svg={props.chip.icon ?? ""} />
      </Show>
      <Show when={props.chip.kind === "select"}>
        <Show when={props.chip.showLabel}>
          <span class="canvas-edit-chip-label">{props.chip.label}</span>
        </Show>
        {/* Pen-edited shapes hold a value outside the options, which has no icon. */}
        <Show when={props.chip.icon}>
          {(icon) => <Icon class="canvas-edit-chip-icon" svg={icon()} />}
        </Show>
        <Show when={props.chip.showValue || !props.chip.icon}>
          <span class="canvas-edit-chip-value">{props.chip.value}</span>
        </Show>
      </Show>
      <Show when={props.chip.kind === "toggle"}>
        <span class="canvas-edit-chip-label">{props.chip.label}</span>
        <span
          classList={{
            "canvas-edit-chip-check": true,
            checked: props.chip.checked === true,
          }}
          aria-hidden="true"
        />
      </Show>
    </button>
  );
}

function InspectorPanel(props: {
  chrome: CanvasChrome;
  inspectorId: string;
  shapeId: string;
  onClose: () => void;
}) {
  const t = useTranslation();
  const { view, frame, run } = props.chrome; // solid-reactivity-ok: stable object
  const inspector = frame(
    () =>
      view()
        ?.selectedInspectors()
        .find((entry) => entry.id === props.inspectorId) ?? null,
  );
  const updatedAt = frame(() => view()?.shapeById(props.shapeId)?.updatedAt);
  const disabled = frame(() => {
    const shape = view()?.shapeById(props.shapeId);
    return shape ? slotDisabled(shape, inspector()?.owner ?? "") : false;
  });
  let host!: HTMLDivElement;
  let handle: (CanvasInspectorHandle & { notify: () => void }) | null = null;
  let editMode: CanvasEditMode | null = null;

  createEffect(
    on(inspector, (current) => {
      if (!current) return;
      const container = document.createElement("div");
      const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
      shadow.replaceChildren(container);
      handle = createInspectorHandle({
        owner: current.owner,
        shape: () => {
          const shape = view()?.shapeById(props.shapeId);
          if (!shape) throw new Error(`Inspected shape ${props.shapeId} is gone`);
          return shape;
        },
        write: (patch) => run((canvas) => canvas.updateShapeData(props.shapeId, patch)),
        beginEdit: (mode) => {
          editMode = mode;
          return run((canvas) => canvas.beginEditMode(props.shapeId, mode)) ?? null;
        },
        setSize: (size) => run((canvas) => canvas.resizeShape(props.shapeId, size)),
      });
      const mounted = handle;
      const cleanup = current.render(container, mounted);
      onCleanup(() => {
        cleanup();
        const mode = editMode;
        editMode = null;
        if (mode) run((canvas) => canvas.endEditMode(mode));
      });
    }),
  );

  createEffect(on(updatedAt, () => handle?.notify(), { defer: true }));

  return (
    <section class="canvas-edit-inspector" aria-label={inspector()?.title}>
      <header class="canvas-edit-inspector-head">
        <h2 class="canvas-edit-inspector-title">{inspector()?.title ?? t("Element")}</h2>
        <button
          type="button"
          class="canvas-edit-inspector-action"
          aria-pressed={!disabled()}
          aria-label={disabled() ? t("Show edits") : t("Hide edits")}
          data-tooltip={disabled() ? t("Show edits") : t("Hide edits")}
          onClick={() => handle?.update({ disabled: !disabled() })}
        >
          <Icon name={disabled() ? "eye-off" : "eye"} />
        </button>
        <button
          type="button"
          class="canvas-edit-inspector-action"
          aria-label={t("Close")}
          data-tooltip={t("Close")}
          onClick={props.onClose}
        >
          <Icon name="cancel" />
        </button>
      </header>
      <div class="canvas-edit-inspector-body" ref={host} />
    </section>
  );
}
