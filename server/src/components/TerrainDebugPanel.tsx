import { For } from "solid-js";
import {
  TERRAIN_DEFAULTS,
  TERRAIN_PATTERNS,
  type TerrainSettings,
} from "#utils/terrain.ts";

const SLIDERS = [
  { key: "zoom", label: "Zoom", min: 0.4, max: 2.5 },
  { key: "speed", label: "Speed", min: 0, max: 6 },
  { key: "strength", label: "Strength", min: 0.1, max: 2 },
  { key: "clearing", label: "Clearing", min: 0, max: 2 },
  { key: "hill", label: "Cursor", min: 0, max: 3 },
] as const;

/** For trying out the patterns behind the form for a new space. */
export function TerrainDebugPanel(props: {
  settings: TerrainSettings;
  onChange: (settings: TerrainSettings) => void;
}) {
  return (
    <details
      open
      class="absolute right-4 bottom-4 z-20 w-56 rounded-card border border-line bg-surface/90 p-3 text-ink-muted text-ui-sm shadow-e3 backdrop-blur-md"
    >
      <summary class="cursor-pointer font-medium text-ink">Pattern (debug)</summary>
      <div class="mt-2 grid grid-cols-2 gap-1">
        <For each={TERRAIN_PATTERNS}>
          {(pattern) => (
            <button
              type="button"
              class="menu-item"
              classList={{ "menu-item-selected": props.settings.pattern === pattern }}
              onClick={() => props.onChange({ ...props.settings, pattern })}
            >
              {pattern}
            </button>
          )}
        </For>
      </div>
      <For each={SLIDERS}>
        {(slider) => (
          <label class="mt-2 grid grid-cols-[4rem_1fr_2rem] items-center gap-2">
            {slider.label}
            <input
              type="range"
              class="w-full accent-accent"
              min={slider.min}
              max={slider.max}
              step="0.05"
              value={props.settings[slider.key]}
              onInput={(event) =>
                props.onChange({
                  ...props.settings,
                  [slider.key]: event.currentTarget.valueAsNumber,
                })
              }
            />
            <span class="text-right tabular-nums">
              {props.settings[slider.key].toFixed(2)}
            </span>
          </label>
        )}
      </For>
      <div class="mt-3 flex gap-1.5">
        <button
          type="button"
          class="button-neutral button-small flex-1 justify-center"
          onClick={() =>
            props.onChange({ ...TERRAIN_DEFAULTS, pattern: props.settings.pattern })
          }
        >
          Reset
        </button>
        <button
          type="button"
          class="button-neutral button-small flex-1 justify-center"
          onClick={() =>
            void navigator.clipboard.writeText(JSON.stringify(props.settings))
          }
        >
          Copy
        </button>
      </div>
    </details>
  );
}
