import { createEffect, on, onCleanup, onMount } from "solid-js";
import { createTerrain, type TerrainSettings } from "#utils/terrain.ts";

/** How far a new space is: filled in, being created, coming out of the land, being opened. */
export type SpaceBirth = "form" | "gathering" | "released" | "opening";

/** A slowly drifting map drawn behind a page, out of which a new space comes. */
export function TerrainBackground(props: {
  color: string;
  settings: TerrainSettings;
  birth: SpaceBirth;
  /** What the space comes out of. */
  heart: HTMLElement | undefined;
}) {
  let canvas: HTMLCanvasElement | undefined;

  onMount(() => {
    const gl = canvas?.getContext("webgl2", {
      antialias: false,
      powerPreference: "low-power",
    });
    // Decoration only, so a browser without WebGL goes without it.
    if (!canvas || !gl) return;
    const surface = canvas;
    const terrain = createTerrain(surface, gl, props.color, props.settings);

    function middleOf(element: HTMLElement): [number, number] {
      const box = element.getBoundingClientRect();
      const origin = surface.getBoundingClientRect();
      return [box.x + box.width / 2 - origin.x, box.y + box.height / 2 - origin.y];
    }

    createEffect(on(() => props.color, terrain.setColor, { defer: true }));
    createEffect(on(() => props.settings, terrain.setSettings, { defer: true }));
    createEffect(
      on(
        () => props.birth,
        (birth) => {
          if (birth === "form") terrain.gather(null);
          if (birth === "gathering" && props.heart) terrain.gather(middleOf(props.heart));
          if (birth === "released") terrain.release();
        },
        { defer: true },
      ),
    );
    onCleanup(terrain.destroy);
  });

  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      class="pointer-events-none absolute inset-0 -z-10 h-full w-full"
      // The browser takes a drawing like this over into a transition as a white area.
      classList={{ invisible: props.birth === "opening" }}
    />
  );
}
