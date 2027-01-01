import { createMemo, For, type JSX, Show } from "solid-js";
import type { ExtensionUiComponent } from "#api/ApiClient.ts";
import { useExtensions } from "#composeables/useExtensions.ts";
import { useSpace } from "#composeables/useSpace.ts";
import {
  isSafeUiUrl,
  parseUiMarkup,
  type UiElementNode,
  type UiNode,
  type UiPropValue,
} from "#utils/uiMarkup.ts";
import { ExtensionView } from "./ExtensionView.tsx";

interface RegisteredExtensionComponent {
  extensionId: string;
  component: ExtensionUiComponent;
}

export interface UiLightboxImage {
  url: string;
  alt: string;
}

interface ChatUiBlockProps {
  source: string;
  onOpenLightbox?: (
    items: UiLightboxImage[],
    index: number,
    trigger: HTMLElement,
  ) => void;
}

function str(value: UiPropValue | undefined, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function num(value: UiPropValue | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function bool(value: UiPropValue | undefined): boolean {
  return value === true || value === "true";
}

function numArray(value: UiPropValue | undefined): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const item of value) {
    const n = num(item, Number.NaN);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

let sparklineId = 0;

function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0]![0].toFixed(1)},${pts[0]![1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

function renderSparkline(points: number[], tone: string): JSX.Element {
  if (points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const w = 480;
  const h = 72;
  const padX = 6;
  const padTop = 10;
  const padBottom = 8;
  const pts: Array<[number, number]> = points.map((v, i) => [
    padX + (i / (points.length - 1)) * (w - padX * 2),
    h - padBottom - ((v - min) / range) * (h - padTop - padBottom),
  ]);
  const line = smoothPath(pts);
  const last = pts[pts.length - 1]!;
  const area = `${line} L ${last[0].toFixed(1)},${h} L ${padX},${h} Z`;
  const gradId = `spark-grad-${++sparklineId}`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      class="chat-ui-sparkline"
      data-tone={tone || "info"}
      role="img"
      aria-label="Sparkline chart"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="currentColor" stop-opacity="0.28" />
          <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradId})`} />
      <path d={line} class="chat-ui-sparkline-line" vector-effect="non-scaling-stroke" />
    </svg>
  );
}

function renderNode(
  node: UiNode,
  onOpenLightbox?: (
    items: UiLightboxImage[],
    index: number,
    trigger: HTMLElement,
  ) => void,
  extMap?: ReadonlyMap<string, RegisteredExtensionComponent>,
  spaceId?: string,
): JSX.Element {
  if (node.type === "text") {
    return <span>{node.value}</span>;
  }

  const p = node.props;
  const renderChildren = () => (
    <For each={node.children}>
      {(child) => renderNode(child, onOpenLightbox, extMap, spaceId)}
    </For>
  );

  switch (node.tag) {
    case "Card": {
      const title = str(p.title);
      const subtitle = str(p.subtitle);
      return (
        <div class="chat-ui-card">
          <Show when={title || subtitle}>
            <div class="chat-ui-card-header">
              <Show when={title}>
                <div class="chat-ui-card-title">{title}</div>
              </Show>
              <Show when={subtitle}>
                <div class="chat-ui-card-subtitle">{subtitle}</div>
              </Show>
            </div>
          </Show>
          <Show when={node.children.length > 0}>
            <div class="chat-ui-card-body">{renderChildren()}</div>
          </Show>
        </div>
      );
    }

    case "Stack": {
      const gap = Math.max(2, Math.min(32, num(p.gap, 10)));
      return (
        <div class="chat-ui-stack" style={{ gap: `${gap}px` }}>
          {renderChildren()}
        </div>
      );
    }

    case "Row": {
      const gap = Math.max(2, Math.min(32, num(p.gap, 10)));
      const justify = str(p.justify);
      return (
        <div
          class="chat-ui-row"
          style={{
            gap: `${gap}px`,
            ...(justify ? { "justify-content": justify } : {}),
          }}
        >
          {renderChildren()}
        </div>
      );
    }

    case "Grid": {
      const cols = Math.max(1, Math.min(4, Math.round(num(p.cols, 2))));
      const gap = Math.max(4, Math.min(24, num(p.gap, 8)));
      return (
        <div
          class="chat-ui-grid"
          style={{
            "grid-template-columns":
              cols === 1
                ? "minmax(0, 1fr)"
                : `repeat(auto-fit, minmax(max(10.5rem, calc((100% - ${(cols - 1) * gap}px) / ${cols})), 1fr))`,
            gap: `${gap}px`,
          }}
        >
          {renderChildren()}
        </div>
      );
    }

    case "Divider":
      return <hr class="chat-ui-divider" />;

    case "Stat": {
      const label = str(p.label);
      const value = str(p.value);
      const note = str(p.note);
      const tone = str(p.tone);
      return (
        <div class="chat-ui-stat" data-tone={tone || undefined}>
          <Show when={label}>
            <div class="chat-ui-stat-label">{label}</div>
          </Show>
          <div class="chat-ui-stat-value">{value}</div>
          <Show when={note}>
            <div class="chat-ui-stat-note">{note}</div>
          </Show>
        </div>
      );
    }

    case "Text": {
      const muted = bool(p.muted);
      const bold = bool(p.bold);
      const size = str(p.size);
      return (
        <div
          class="chat-ui-text"
          data-muted={muted ? "true" : undefined}
          data-bold={bold ? "true" : undefined}
          data-size={size || undefined}
        >
          {renderChildren()}
        </div>
      );
    }

    case "Badge": {
      const tone = str(p.tone, "neutral");
      const label = str(p.label);
      return (
        <span class="chat-ui-badge" data-tone={tone}>
          {label || renderChildren()}
        </span>
      );
    }

    case "Progress": {
      const max = Math.max(1, num(p.max, 100));
      const val = Math.max(0, Math.min(max, num(p.value, 0)));
      const pct = Math.round((val / max) * 100);
      const label = str(p.label);
      const tone = str(p.tone, "info");
      return (
        <div class="chat-ui-progress">
          <Show when={label}>
            <div class="chat-ui-progress-header">
              <span>{label}</span>
              <span>{pct}%</span>
            </div>
          </Show>
          <div class="chat-ui-progress-track">
            <div
              class="chat-ui-progress-bar"
              data-tone={tone}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      );
    }

    case "Sparkline":
      return renderSparkline(numArray(p.data), str(p.tone, "info"));

    case "Image": {
      const src = p.src;
      if (!isSafeUiUrl(src)) return null;
      const alt = str(p.alt);
      const item: UiLightboxImage = { url: src, alt };
      return (
        <button
          type="button"
          class="chat-ui-image-btn"
          onClick={(event) => onOpenLightbox?.([item], 0, event.currentTarget)}
        >
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            class="chat-ui-image"
          />
        </button>
      );
    }

    case "Gallery": {
      const imgNodes = node.children.filter(
        (child): child is UiElementNode =>
          child.type === "element" &&
          child.tag === "Image" &&
          isSafeUiUrl(child.props.src),
      );
      if (imgNodes.length === 0) return null;
      const items: UiLightboxImage[] = imgNodes.map((n) => ({
        url: str(n.props.src),
        alt: str(n.props.alt),
      }));
      const visible = items.slice(0, 4);
      const overflow = items.length - visible.length;
      return (
        <div class="markdown-image-gallery" data-count={String(visible.length)}>
          <For each={visible}>
            {(item, index) => (
              <button
                type="button"
                class="markdown-image-gallery-tile"
                title={item.alt || undefined}
                onClick={(event) => onOpenLightbox?.(items, index(), event.currentTarget)}
              >
                <img src={item.url} alt={item.alt} loading="lazy" decoding="async" />
                <Show when={index() === visible.length - 1 && overflow > 0}>
                  <div class="markdown-image-gallery-more">+{overflow}</div>
                </Show>
              </button>
            )}
          </For>
        </div>
      );
    }

    case "List":
      return <div class="chat-ui-list">{renderChildren()}</div>;

    case "Item": {
      const title = str(p.title);
      const subtitle = str(p.subtitle);
      const trailing = str(p.trailing);
      return (
        <div class="chat-ui-item">
          <div class="chat-ui-item-main">
            <Show when={title}>
              <div class="chat-ui-item-title">{title}</div>
            </Show>
            <Show when={subtitle}>
              <div class="chat-ui-item-subtitle">{subtitle}</div>
            </Show>
            <Show when={node.children.length > 0}>
              <div class="chat-ui-item-extra">{renderChildren()}</div>
            </Show>
          </div>
          <Show when={trailing}>
            <div class="chat-ui-item-trailing">{trailing}</div>
          </Show>
        </div>
      );
    }

    default: {
      const registered = extMap?.get(node.tag);
      if (registered && spaceId) {
        return (
          <div class="chat-ui-extension">
            <ExtensionView
              extensionId={registered.extensionId}
              routePath={registered.component.view}
              spaceId={spaceId}
              documentId={null}
              data={node.props}
            />
          </div>
        );
      }
      return null;
    }
  }
}

function safeSpaceId(): string | undefined {
  try {
    return useSpace().currentSpaceId() ?? undefined;
  } catch {
    return undefined;
  }
}

function safeExtensionComponents(): ReadonlyMap<string, RegisteredExtensionComponent> {
  const map = new Map<string, RegisteredExtensionComponent>();
  try {
    const { extensions: list } = useExtensions();
    for (const ext of list()) {
      if (!ext.enabled || !ext.agent?.uiComponents) continue;
      for (const component of ext.agent.uiComponents) {
        if (!map.has(component.tag)) {
          map.set(component.tag, { extensionId: ext.id, component });
        }
      }
    }
  } catch {
    // Outside SpaceProvider / QueryClientProvider — built-in components still work.
  }
  return map;
}

export function ChatUiBlock(props: ChatUiBlockProps) {
  const spaceId = createMemo(() => safeSpaceId());
  const extMap = createMemo(() => safeExtensionComponents());
  const nodes = createMemo(() => {
    const extraTags = new Set(extMap().keys());
    return parseUiMarkup(props.source, extraTags);
  });
  return (
    <Show when={nodes().length > 0}>
      <div class="chat-ui-block">
        <For each={nodes()}>
          {(node) => renderNode(node, props.onOpenLightbox, extMap(), spaceId())}
        </For>
      </div>
    </Show>
  );
}
