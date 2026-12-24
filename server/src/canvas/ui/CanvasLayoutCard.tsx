import {
  type CanvasConnection,
  type CanvasEditChipView,
  type CanvasLayoutPanel,
  type CanvasSizing,
  type CanvasView,
  canvasIconMarkup,
} from "@vektorapp/canvas";
import {
  createMemo,
  createSignal,
  For,
  Index,
  type JSX,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { Portal } from "solid-js/web";
import { Icon } from "#components/Icon.tsx";
import { SwitchToggle } from "#components/SwitchToggle.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";
import { PaletteMenu, ShadowPanel, swatchFill } from "./CanvasElementEditor.tsx";
import { CanvasNumberInput } from "./CanvasNumberInput.tsx";
import { type CanvasChrome, swallowPointer } from "./chrome.ts";

type Element = NonNullable<CanvasLayoutPanel["element"]>;
type Layout = NonNullable<NonNullable<Element["container"]>["layout"]>;
type Change = (command: (layout: CanvasView["layout"]) => void) => void;

type Anchor = NonNullable<ReturnType<CanvasView["layoutPanelAnchor"]>>;

const CARD_WIDTH = 264;
const MENU_WIDTH = 242;
const AXES = [0, 1] as const;
const SIZING_LABELS: Record<CanvasSizing, string> = {
  fixed: "Fixed",
  fit: "Fit",
  fill: "Fill",
};

/** Shows how the selection is sized and arranged, next to it. */
export function CanvasLayoutCard(props: { chrome: CanvasChrome }) {
  const t = useTranslation();
  const { view, frame, run } = props.chrome; // solid-reactivity-ok: stable object

  const panel = createMemo(() => view()?.layoutPanel() ?? null, undefined, {
    equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
  });
  const style = createMemo(() => view()?.styleChips() ?? [], undefined, {
    equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
  });
  const anchor = frame(() => (panel() && view()?.layoutPanelAnchor()) ?? null);
  const screen = frame(() => view()?.state.screen ?? { width: 0, height: 0 });
  const hasLayers = frame(() => Boolean(view()?.layerPanel()));
  // Kept here, so that the card stays open from one selection to the next.
  const [open, setOpen] = createSignal(false);
  const [showsExtras, setShowsExtras] = createSignal(false);
  const [cardHeight, setCardHeight] = createSignal(0);
  let layer!: HTMLDivElement;

  const change: Change = (command) => run((canvas) => command(canvas.layout));
  const sizeLabel = (current: CanvasLayoutPanel) =>
    current.size
      .map((size, axis) => {
        const sizing = current.element?.sizing[axis].current ?? "fixed";
        return sizing === "fixed" ? `${size}` : `${size} ${t(SIZING_LABELS[sizing])}`;
      })
      .join(" × ");

  const isBarBelow = (at: Anchor) => at.y + at.height + 120 < screen().height;
  const barPlace = (at: Anchor) => ({
    left: `${at.x + at.width / 2}px`,
    top: `${isBarBelow(at) ? at.y + at.height + 10 : at.y - 10}px`,
  });
  const cardAt = (at: Anchor) => {
    const lowest = hasLayers() ? 264 : 12;
    const right = at.x + at.width + 20;
    const left = at.x - CARD_WIDTH - 20;
    const highest = screen().width - CARD_WIDTH - 12;
    const x = right <= highest ? right : left >= lowest ? left : highest;
    const y = Math.min(at.y, screen().height - cardHeight() - 88);
    return { x, y: Math.max(12, y) };
  };
  const cardPlace = (at: Anchor) => {
    const { x, y } = cardAt(at);
    return { left: `${x}px`, top: `${y}px` };
  };
  /** Beside the card, level with `top` in it as far as the screen allows. */
  const menuPlace = (at: Anchor, top: number, height: number) => {
    const card = cardAt(at);
    const right = card.x + CARD_WIDTH + 8;
    const x =
      right + MENU_WIDTH + 12 <= screen().width ? right : card.x - MENU_WIDTH - 8;
    const y = Math.min(card.y + top, screen().height - height - 12);
    return { left: `${Math.max(12, x)}px`, top: `${Math.max(12, y)}px` };
  };

  return (
    <Show when={panel()}>
      {(current) => (
        <Show when={anchor()}>
          {(at) => (
            <div class="canvas-edit-layer" ref={layer}>
              <div
                class="canvas-edit-chips"
                classList={{ "is-above": !isBarBelow(at()) }}
                style={barPlace(at())}
                onPointerDown={swallowPointer}
              >
                <div class="canvas-edit-chip-row" role="toolbar" aria-label={t("Layout")}>
                  <span class="canvas-layout-size">{sizeLabel(current())}</span>
                  <button
                    type="button"
                    class="canvas-edit-chip"
                    classList={{ active: open() }}
                    aria-expanded={open()}
                    onClick={() => setOpen(!open())}
                  >
                    {t(current().element ? "Design" : "Connect")}
                  </button>
                </div>
              </div>
              <Show when={open()}>
                <section
                  class="canvas-edit-menu canvas-layout-card"
                  style={cardPlace(at())}
                  aria-label={t("Layout")}
                  data-canvas-wheel-scroll
                  ref={(card) => measureHeight(card, setCardHeight)}
                  onPointerDown={swallowPointer}
                >
                  <Show
                    when={current().element}
                    fallback={
                      <>
                        <LayoutField
                          current={null}
                          onChange={(kind) => change((layout) => layout.wrap(kind))}
                        />
                        <ConnectCard
                          onConnect={(kind) => change((layout) => layout.connect(kind))}
                        />
                      </>
                    }
                  >
                    {(element) => (
                      <>
                        <DesignFields
                          element={element()}
                          size={current().size}
                          change={change}
                        />
                        <Show when={style().length > 0}>
                          <span class="canvas-edit-menu-title">{t("Style")}</span>
                          {/* Keyed, so that no menu stays open for the next element. */}
                          <Show when={element().id} keyed>
                            <StyleFields
                              chips={style()}
                              run={run}
                              layer={() => layer}
                              menuPlace={(top, height) => menuPlace(at(), top, height)}
                            />
                          </Show>
                        </Show>
                        <button
                          type="button"
                          class="canvas-layout-expander"
                          aria-expanded={showsExtras()}
                          onClick={() => setShowsExtras(!showsExtras())}
                        >
                          {t("Extras")}
                          <Icon class="canvas-layers-chevron" name="chevron-down" />
                        </button>
                        <Show when={showsExtras()}>
                          <ExtrasFields element={element()} change={change} />
                        </Show>
                      </>
                    )}
                  </Show>
                </section>
              </Show>
            </div>
          )}
        </Show>
      )}
    </Show>
  );
}

function DesignFields(props: {
  element: Element;
  size: CanvasLayoutPanel["size"];
  change: Change;
}) {
  const t = useTranslation();
  const container = () => props.element.container;

  return (
    <>
      <Index each={props.element.sizing}>
        {(sizing, axis) => (
          <Row label={t(axis === 0 ? "Width" : "Height")}>
            <Show when={sizing().options.length > 0}>
              <Segments
                label={t(axis === 0 ? "Width" : "Height")}
                value={sizing().current}
                options={(["fixed", "fit", "fill"] as const).map((value) => ({
                  value,
                  label: t(SIZING_LABELS[value]),
                  hint: sizing().options.includes(value)
                    ? undefined
                    : t(
                        value === "fill"
                          ? "Needs a layout around it"
                          : "Has no content to fit",
                      ),
                }))}
                onChange={(value) =>
                  props.change((layout) => layout.setSizing(AXES[axis], value))
                }
              />
            </Show>
            <NumberField
              label={t(axis === 0 ? "Width" : "Height")}
              value={props.size[axis]}
              onChange={(value) => {
                if (!Number.isFinite(value) || sizing().options.length === 0)
                  return props.size[axis];
                const size = Math.max(1, Math.round(value));
                props.change((layout) => layout.setSize(AXES[axis], size));
                return size;
              }}
            />
          </Row>
        )}
      </Index>

      <Show when={props.element.hold}>
        {(hold) => (
          <>
            <span class="canvas-edit-menu-title">{t("Position")}</span>
            <Index each={hold()}>
              {(to, axis) => (
                <Row label={t(axis === 0 ? "Horizontal" : "Vertical")}>
                <Segments
                  label={t(axis === 0 ? "Horizontal position" : "Vertical position")}
                  isVertical={axis === 1}
                  value={to()}
                  options={(["start", "center", "end", "stretch"] as const).map(
                    (value, at) => ({
                      value,
                      icon: canvasIconMarkup(`align-${value}`),
                      label: t(
                        [
                          ["Left", "Center", "Right", "Stretch"],
                          ["Top", "Center", "Bottom", "Stretch"],
                        ][axis][at],
                      ),
                    }),
                  )}
                  onChange={(value) =>
                    props.change((layout) =>
                      layout.setHold(AXES[axis], value === to() ? "position" : value),
                    )
                  }
                />
                </Row>
              )}
            </Index>
          </>
        )}
      </Show>

      <Show
        when={container()}
        fallback={
          <LayoutField
            current={null}
            onChange={(kind) => props.change((layout) => layout.wrap(kind))}
          />
        }
      >
        {(section) => (
          <>
            <div class="canvas-edit-shadow-header">
              <span class="canvas-edit-menu-title">{t("Children")}</span>
              <SwitchToggle
                label={t("Clip")}
                value={section().clips}
                ariaLabel={t("Clip contents")}
                onInput={(clips) => props.change((layout) => layout.setClip(clips))}
              />
            </div>
            <LayoutField
              current={section().layout?.kind ?? null}
              onChange={(kind) =>
                props.change((layout) =>
                  kind === section().layout?.kind
                    ? layout.removeLayout()
                    : layout.setLayoutKind(kind),
                )
              }
            />
            <Show when={section().layout}>
              {(layout) => (
                <ContainerFields
                  layout={layout()}
                  isStretched={section().isStretched}
                  padding={section().padding}
                  change={props.change}
                />
              )}
            </Show>
          </>
        )}
      </Show>
    </>
  );
}

const LAYOUTS = [
  { value: "free", icon: "layout-free", label: "Free" },
  { value: "row", icon: "layout-row", label: "Row" },
  { value: "column", icon: "layout-column", label: "Column" },
  { value: "wrap", icon: "layout-wrap", label: "Wrap" },
  { value: "grid", icon: "layout-grid", label: "Grid" },
] as const;

/** Without a current layout, choosing one puts the selection into a section that has it. */
function LayoutField(props: {
  current: Layout["kind"] | null;
  onChange: (kind: Layout["kind"]) => void;
}) {
  const t = useTranslation();
  return (
    <Row label={t("Layout")}>
      <Segments
        label={t("Layout")}
        value={props.current}
        options={LAYOUTS.map((layout) => ({
          ...layout,
          icon: canvasIconMarkup(layout.icon),
          label: t(layout.label),
        }))}
        onChange={props.onChange}
      />
    </Row>
  );
}

function ContainerFields(props: {
  layout: Layout;
  isStretched: boolean;
  padding: readonly number[];
  change: Change;
}) {
  const t = useTranslation();
  const isLine = () => props.layout.kind === "row" || props.layout.kind === "column";
  const isEven = () => props.padding.every((side) => side === props.padding[0]);
  const [showsSides, setShowsSides] = createSignal(false);
  const isSplit = () => showsSides() || !isEven();
  const amount = (value: number, before: number) =>
    Number.isFinite(value) ? Math.max(0, Math.round(value)) : before;

  function setPadding(sides: readonly number[], value: number) {
    const padding = amount(value, props.padding[sides[0]]);
    props.change((layout) => layout.setPadding(sides, padding));
    return padding;
  }

  return (
    <>
      <Show when={isLine()}>
        <Row label={t("Align")}>
          <AlignPad
            layout={props.layout}
            isStretched={props.isStretched}
            change={props.change}
          />
        </Row>
      </Show>
      <Show when={props.layout.kind === "grid"}>
        <Row label={t("Columns")}>
          <NumberField
            label={t("Columns")}
            value={props.layout.columns}
            onChange={(value) => {
              const columns = Math.min(
                24,
                Math.max(1, amount(value, props.layout.columns)),
              );
              props.change((layout) => layout.setLayout({ columns }));
              return columns;
            }}
          />
        </Row>
      </Show>
      <Show when={props.layout.kind !== "free"}>
        <Row label={t("Gap")}>
          <NumberField
            label={t("Gap")}
            value={props.layout.gap}
            onChange={(value) => {
              const gap = amount(value, props.layout.gap);
              props.change((layout) => layout.setLayout({ gap }));
              return gap;
            }}
          />
        </Row>
      </Show>
      <Row label={t("Padding")}>
        <Show
          when={isSplit()}
          fallback={
            <NumberField
              label={t("Padding")}
              value={props.padding[0]}
              onChange={(value) => setPadding([0, 1, 2, 3], value)}
            />
          }
        >
          <div class="canvas-layout-sides">
            <For
              each={
                [
                  { side: 0, short: "←", label: "Left padding" },
                  { side: 2, short: "→", label: "Right padding" },
                  { side: 1, short: "↑", label: "Top padding" },
                  { side: 3, short: "↓", label: "Bottom padding" },
                ] as const
              }
            >
              {({ side, short, label }) => (
                <NumberField
                  label={t(label)}
                  short={short}
                  value={props.padding[side]}
                  onChange={(value) => setPadding([side], value)}
                />
              )}
            </For>
          </div>
        </Show>
        <button
          type="button"
          class="canvas-edit-chip is-icon"
          classList={{ active: isSplit() }}
          aria-pressed={isSplit()}
          aria-label={t("Padding of each side")}
          data-tooltip={t("Padding of each side")}
          onClick={() => {
            if (isSplit() && !isEven()) setPadding([0, 1, 2, 3], props.padding[0]);
            setShowsSides(!isSplit());
          }}
        >
          <Icon class="canvas-edit-chip-icon" svg={canvasIconMarkup("padding-sides")} />
        </button>
      </Row>
    </>
  );
}

const PLACES = ["start", "center", "end"] as const;

/** Nine places to put the children of a row or column, drawn as they lie on the canvas. */
function AlignPad(props: { layout: Layout; isStretched: boolean; change: Change }) {
  const t = useTranslation();
  const isRow = () => props.layout.kind === "row";
  const isSpread = () => props.layout.justify === "space-between";
  const placeAt = (x: number, y: number) =>
    isRow()
      ? { justify: PLACES[x], align: PLACES[y] }
      : { justify: PLACES[y], align: PLACES[x] };
  const isActive = (x: number, y: number) => {
    const { justify, align } = placeAt(x, y);
    return align === props.layout.align && (isSpread() || justify === props.layout.justify);
  };

  return (
    <div class="canvas-layout-align">
      <div class="canvas-layout-pad" role="group" aria-label={t("Alignment")}>
        <For each={PLACES}>
          {(_, y) => (
            <For each={PLACES}>
              {(_, x) => (
                <button
                  type="button"
                  aria-label={`${t(["Top", "Center", "Bottom"][y()])}, ${t(["Left", "Center", "Right"][x()])}`}
                  aria-pressed={isActive(x(), y())}
                  onClick={() => {
                    const { justify, align } = placeAt(x(), y());
                    props.change((layout) =>
                      layout.setLayout(isSpread() ? { align } : { justify, align }),
                    );
                  }}
                />
              )}
            </For>
          )}
        </For>
        <div
          class="canvas-layout-preview"
          classList={{ "is-row": isRow(), "is-stretched": props.isStretched }}
          style={{
            "justify-content": props.layout.justify,
            "align-items": props.isStretched ? "stretch" : props.layout.align,
          }}
          aria-hidden="true"
        >
          <span />
          <span />
          <span />
        </div>
      </div>
      <div class="canvas-layout-align-options">
        <ToggleButton
          label={t("Spread")}
          value={isSpread()}
          onChange={(on) =>
            props.change((layout) =>
              layout.setLayout({ justify: on ? "space-between" : "start" }),
            )
          }
        />
        <ToggleButton
          label={t("Stretch")}
          value={props.isStretched}
          onChange={(on) => props.change((layout) => layout.setStretched(on))}
        />
      </div>
    </div>
  );
}

function ToggleButton(props: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      class="canvas-edit-option"
      classList={{ active: props.value }}
      aria-pressed={props.value}
      onClick={() => props.onChange(!props.value)}
    >
      {props.label}
    </button>
  );
}

function measureHeight(element: HTMLElement, onChange: (height: number) => void) {
  const observer = new ResizeObserver(() => onChange(element.offsetHeight));
  observer.observe(element);
  onCleanup(() => observer.disconnect());
}

/** The look of the element, with what its type lets the user change. */
function StyleFields(props: {
  chips: readonly CanvasEditChipView[];
  run: CanvasChrome["run"];
  layer: () => HTMLElement;
  menuPlace: (top: number, height: number) => { left: string; top: string };
}) {
  const [menu, setMenu] = createSignal<{ id: string; trigger: HTMLElement } | null>(null);
  const set = (id: string, value: unknown) =>
    props.run((canvas) => canvas.setStyle(id, value));
  const rows = createMemo(() => [
    ...Map.groupBy(props.chips, (chip) => chip.row ?? chip.label),
  ]);
  const openChip = () => props.chips.find((chip) => chip.id === menu()?.id);
  const topOf = (trigger: HTMLElement) => {
    const card = trigger.closest(".canvas-layout-card");
    if (!card) throw new Error("Style menus open from the design card");
    return trigger.getBoundingClientRect().top - card.getBoundingClientRect().top;
  };

  return (
    <>
      <Index each={rows()}>
        {(row) => {
          const chips = () => row()[1];
          return (
            <Show
              when={chips()[0].kind !== "toggle"}
              fallback={
                <SwitchRow
                  label={chips()[0].label}
                  value={chips()[0].checked === true}
                  onChange={(value) => set(chips()[0].id, value)}
                />
              }
            >
              <Row label={row()[0]}>
                <div class="canvas-layout-controls">
                  <Index each={chips()}>
                    {(chip) => (
                      <StyleField
                        chip={chip()}
                        isAlone={chips().length === 1}
                        isOpen={menu()?.id === chip().id}
                        onOpen={(trigger) => {
                          const { id } = chip();
                          setMenu(menu()?.id === id ? null : { id, trigger });
                        }}
                        onChange={(value) => set(chip().id, value)}
                        onNumber={(value) =>
                          props.run((canvas) =>
                            canvas.setEditChipNumber(chip().id, value),
                          ) ?? null
                        }
                      />
                    )}
                  </Index>
                </div>
              </Row>
            </Show>
          );
        }}
      </Index>
      <Show when={menu()} keyed>
        {({ trigger }) => (
          <StyleMenu
            layer={props.layer()}
            trigger={trigger}
            place={(height) => props.menuPlace(topOf(trigger), height)}
            onClose={() => setMenu(null)}
          >
            <Show when={openChip()}>
              {(chip) => (
                <Show
                  when={chip().kind === "shadow"}
                  fallback={
                    <PaletteMenu
                      chip={chip()}
                      onChoose={(color) => set(chip().id, color)}
                      onChange={(color) => set(chip().id, color)}
                      onGradient={(change) =>
                        props.run((canvas) => canvas.setEditGradient(change))
                      }
                    />
                  }
                >
                  <ShadowPanel
                    label={chip().label}
                    shadow={chip().shadow ?? null}
                    onChange={(change) =>
                      props.run((canvas) => canvas.setEditShadow(change))
                    }
                  />
                </Show>
              )}
            </Show>
          </StyleMenu>
        )}
      </Show>
    </>
  );
}

/** Lies over the canvas beside the card, until something else is pressed. */
function StyleMenu(props: {
  layer: HTMLElement;
  trigger: HTMLElement;
  place: (height: number) => { left: string; top: string };
  onClose: () => void;
  children: JSX.Element;
}) {
  const [height, setHeight] = createSignal(0);
  let menu!: HTMLDivElement;

  // While capturing, since neither the canvas nor its panels let these events through.
  function handlePress(event: PointerEvent) {
    const path = event.composedPath();
    if (!path.includes(menu) && !path.includes(props.trigger)) props.onClose();
  }
  function handleKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    props.onClose();
  }
  window.addEventListener("pointerdown", handlePress, true);
  window.addEventListener("keydown", handleKey, true);
  onCleanup(() => {
    window.removeEventListener("pointerdown", handlePress, true);
    window.removeEventListener("keydown", handleKey, true);
  });

  return (
    <Portal mount={props.layer}>
      <div
        class="canvas-edit-menu canvas-layout-menu"
        style={props.place(height())}
        data-canvas-wheel-scroll
        ref={(element) => {
          menu = element;
          measureHeight(element, setHeight);
        }}
        onPointerDown={swallowPointer}
      >
        {props.children}
      </div>
    </Portal>
  );
}

/** One control of a row. Next to others, an icon or tooltip says what it is. */
function StyleField(props: {
  chip: CanvasEditChipView;
  isAlone: boolean;
  isOpen: boolean;
  onOpen: (trigger: HTMLElement) => void;
  onChange: (value: unknown) => void;
  onNumber: (value: number) => number | null;
}) {
  const t = useTranslation();
  const color = () => props.chip.color ?? props.chip.shadow?.color ?? "transparent";

  return (
    <Switch>
      <Match when={props.chip.kind === "palette" || props.chip.kind === "shadow"}>
        <button
          type="button"
          class="canvas-layout-color"
          classList={{ "is-bare": !props.isAlone }}
          aria-expanded={props.isOpen}
          aria-label={props.chip.label}
          data-tooltip={props.isAlone ? undefined : props.chip.label}
          onClick={(event) => props.onOpen(event.currentTarget)}
        >
          <span
            class="canvas-edit-chip-swatch"
            classList={{
              "canvas-color-swatch-none":
                color() === "transparent" && !props.chip.gradient,
            }}
            style={{ "--swatch-color": swatchFill({ ...props.chip, color: color() }) }}
          />
          <Show when={props.isAlone}>
            {color() === "transparent" ? t("None") : color()}
          </Show>
        </button>
      </Match>
      <Match when={props.chip.kind === "select"}>
        <Segments
          label={props.chip.label}
          value={String(props.chip.current)}
          options={(props.chip.options ?? []).map((option) => ({
            ...option,
            value: String(option.value),
          }))}
          onChange={(value) =>
            props.onChange(
              props.chip.options?.find((option) => String(option.value) === value)?.value,
            )
          }
        />
      </Match>
      <Match when={props.chip.kind === "number"}>
        <NumberField
          label={props.chip.label}
          icon={props.isAlone ? undefined : props.chip.icon}
          value={props.chip.current as number}
          onChange={props.onNumber}
        />
      </Match>
    </Switch>
  );
}

const RULE_LABELS = {
  align: "Aligned with",
  distance: "Fixed distance to",
  width: "As wide as",
  height: "As tall as",
  separate: "Kept apart from",
} as const;

function ExtrasFields(props: { element: Element; change: Change }) {
  const t = useTranslation();

  return (
    <>
      <span class="canvas-edit-menu-title">{t("Size limits")}</span>
      <Index each={props.element.limits}>
        {(limits, axis) => (
          <Row label={t(axis === 0 ? "Width" : "Height")}>
            <For each={["Minimum", "Maximum"]}>
              {(label, end) => (
                <NumberField
                  label={`${t(axis === 0 ? "Width" : "Height")}: ${t(label)}`}
                  short={end() === 0 ? "≥" : "≤"}
                  placeholder="–"
                  value={end() === 0 ? limits()[0] || null : limits()[1]}
                  onChange={(value) => {
                    const limit = Number.isFinite(value) ? Math.max(0, value) : null;
                    props.change((layout) =>
                      layout.setLimit(AXES[axis], end() === 0 ? 0 : 1, limit),
                    );
                    return limit || null;
                  }}
                />
              )}
            </For>
          </Row>
        )}
      </Index>

      <span class="canvas-edit-menu-title">{t("Behavior")}</span>
      <Show when={props.element.keepsRatio !== null}>
        <SwitchRow
          label={t("Lock aspect ratio")}
          value={props.element.keepsRatio === true}
          onChange={(isKept) => props.change((layout) => layout.setRatioKept(isKept))}
        />
      </Show>
      <SwitchRow
        label={t("Pin in place")}
        value={props.element.isPinned}
        onChange={(isPinned) => props.change((layout) => layout.setPinned(isPinned))}
      />
      <div class="canvas-layout-row">
        <NumberField
          label={t("Inertia")}
          short={t("Inertia")}
          value={Math.round(props.element.motion.mass * 10_000) / 10}
          onChange={(value) => {
            const mass = Number.isFinite(value)
              ? Math.min(50, Math.max(0.1, value)) / 1000
              : props.element.motion.mass;
            props.change((layout) => layout.setMotion({ mass }));
            return Math.round(mass * 10_000) / 10;
          }}
        />
        <NumberField
          label={t("Damping")}
          short={t("Damping")}
          value={props.element.motion.damping}
          onChange={(value) => {
            const damping = Number.isFinite(value)
              ? Math.min(60, Math.max(0, value))
              : props.element.motion.damping;
            props.change((layout) => layout.setMotion({ damping }));
            return damping;
          }}
        />
      </div>

      <span class="canvas-edit-menu-title">{t("Connections")}</span>
      <Show
        when={props.element.rules.length > 0}
        fallback={
          <p class="canvas-layout-hint">{t("Select several elements to connect them")}</p>
        }
      >
        <ul class="canvas-layout-rules">
          <Index each={props.element.rules}>
            {(rule) => (
              <li classList={{ "is-violated": rule().isViolated }}>
                <span
                  data-tooltip={
                    rule().isViolated ? t("Something else prevents this") : undefined
                  }
                >
                  {t(RULE_LABELS[rule().kind])} <strong>{rule().other}</strong>
                </span>
                <button
                  type="button"
                  class="canvas-edit-inspector-action"
                  aria-label={t("Remove")}
                  data-tooltip={t("Remove")}
                  onClick={() =>
                    props.change((layout) => layout.removeRule(rule().owner, rule().index))
                  }
                >
                  <Icon name="cancel" />
                </button>
              </li>
            )}
          </Index>
        </ul>
      </Show>
    </>
  );
}

const ALIGNMENTS = [
  { axis: 0, at: 0, icon: "align-start", label: "Align left edges" },
  { axis: 0, at: 0.5, icon: "align-center", label: "Align horizontal centers" },
  { axis: 0, at: 1, icon: "align-end", label: "Align right edges" },
  { axis: 1, at: 0, icon: "align-start", label: "Align top edges" },
  { axis: 1, at: 0.5, icon: "align-center", label: "Align vertical centers" },
  { axis: 1, at: 1, icon: "align-end", label: "Align bottom edges" },
] as const;
const RELATIONS: readonly { label: string; connection: CanvasConnection }[] = [
  { label: "Same width", connection: { kind: "match", axis: 0 } },
  { label: "Same height", connection: { kind: "match", axis: 1 } },
  { label: "Keep distance", connection: { kind: "distance" } },
  { label: "Keep apart", connection: { kind: "separate" } },
];

function ConnectCard(props: { onConnect: (connection: CanvasConnection) => void }) {
  const t = useTranslation();

  return (
    <>
      <span class="canvas-edit-menu-title">{t("Connect")}</span>
      <div class="canvas-layout-connect">
        <For each={ALIGNMENTS}>
          {({ axis, at, icon, label }) => (
            <button
              type="button"
              class="canvas-edit-chip is-icon"
              aria-label={t(label)}
              data-tooltip={t(label)}
              onClick={() => props.onConnect({ kind: "align", axis, at })}
            >
              <Icon
                class={`canvas-edit-chip-icon ${axis === 1 ? "is-vertical" : ""}`}
                svg={canvasIconMarkup(icon)}
              />
            </button>
          )}
        </For>
      </div>
      <div class="canvas-layout-relations">
        <For each={RELATIONS}>
          {({ label, connection }) => (
            <button
              type="button"
              class="canvas-edit-option"
              onClick={() => props.onConnect(connection)}
            >
              {t(label)}
            </button>
          )}
        </For>
      </div>
      <p class="canvas-layout-hint">{t("The others follow the one selected first")}</p>
    </>
  );
}

function Row(props: { label: string; children: JSX.Element }) {
  return (
    <div class="canvas-layout-row">
      <span class="canvas-layout-label">{props.label}</span>
      {props.children}
    </div>
  );
}

function NumberField(props: {
  label: string;
  short?: string;
  icon?: string;
  value: number | null;
  placeholder?: string;
  onChange: (value: number) => number | null;
}) {
  return (
    <label class="canvas-edit-shadow-field" data-tooltip={props.label}>
      <Show when={props.short}>
        {(short) => <span>{short()}</span>}
      </Show>
      <Show when={props.icon}>
        {(icon) => <Icon class="canvas-edit-chip-icon" svg={icon()} />}
      </Show>
      <CanvasNumberInput
        label={props.label}
        value={props.value}
        placeholder={props.placeholder}
        onChange={props.onChange}
      />
    </label>
  );
}

function SwitchRow(props: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div class="canvas-edit-shadow-header canvas-layout-switch">
      <span>{props.label}</span>
      <SwitchToggle
        value={props.value}
        ariaLabel={props.label}
        onInput={props.onChange}
      />
    </div>
  );
}

function Segments<T extends string>(props: {
  label: string;
  value: T | string | null;
  options: readonly {
    value: T;
    label: string;
    /** Markup that stands in for the label. */
    icon?: string;
    /** Why it cannot be chosen here. */
    hint?: string;
  }[];
  isVertical?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div class="canvas-edit-segments" role="group" aria-label={props.label}>
      <Index each={props.options}>
        {(option) => (
          <button
            type="button"
            class="canvas-edit-segment"
            classList={{ active: props.value === option().value }}
            aria-label={option().label}
            aria-pressed={props.value === option().value}
            aria-disabled={option().hint !== undefined}
            data-tooltip={option().hint ?? (option().icon ? option().label : undefined)}
            onClick={() => {
              if (option().hint === undefined) props.onChange(option().value);
            }}
          >
            <Show when={option().icon} fallback={option().label}>
              {(icon) => (
                <Icon
                  class={`canvas-edit-chip-icon ${props.isVertical ? "is-vertical" : ""}`}
                  svg={icon()}
                />
              )}
            </Show>
          </button>
        )}
      </Index>
    </div>
  );
}
