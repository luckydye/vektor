import { describe, expect, it } from "vitest";
import {
  layoutOrderOf,
  sizingOf,
} from "../../packages/canvas/src/document/shapeLayout.ts";
import {
  type AutoLayout,
  createAutoLayout,
} from "../../packages/canvas/src/runtime/autoLayout.ts";
import type { CanvasShape } from "../../packages/canvas/src/runtime/extensionApi.ts";
import { createCanvasExtensionManager } from "../../packages/canvas/src/runtime/registry.ts";

const extensions = createCanvasExtensionManager({
  elements: undefined,
  tools: undefined,
});

type Frame = [x: number, y: number, width: number, height: number];

function section(id: string, frame: Frame, data: Record<string, unknown>): CanvasShape {
  const [x, y, width, height] = frame;
  return {
    id,
    type: "section",
    frame: { x, y, width, height, rotation: 0 },
    style: { color: "transparent" },
    data,
    updatedAt: 0,
  };
}

/** A canvas that writes what its layout says, as an editing client does. */
function createCanvas(shapes: readonly CanvasShape[]) {
  const all = new Map(shapes.map((shape) => [shape.id, shape]));
  const layout: AutoLayout = createAutoLayout({
    extension: (shape) => extensions.get(shape.type),
    bounds: (shape) => shape.frame,
    isPartial: () => false,
  });

  function arrange(leaders: readonly string[] = [], isWarm = false) {
    layout.update({
      shapes: all,
      leaders: new Set(leaders),
      isWarm,
      shown: (id) => (all.get(id) as CanvasShape).frame,
    });
    const corrections = layout.takeCorrections();
    for (const { shape, frame } of corrections) {
      all.set(shape.id, { ...shape, frame: { ...shape.frame, ...frame } });
    }
    return corrections.length;
  }

  function edit(
    id: string,
    change: { frame?: Partial<CanvasShape["frame"]>; data?: Record<string, unknown> },
    isWarm = false,
  ) {
    const shape = all.get(id);
    if (!shape) throw new Error(`Unknown shape ${id}`);
    all.set(id, {
      ...shape,
      frame: { ...shape.frame, ...change.frame },
      data: { ...shape.data, ...change.data },
    });
    return arrange(change.frame ? [id] : [], isWarm);
  }

  const frame = (id: string): Frame => {
    const { x, y, width, height } = (all.get(id) as CanvasShape).frame;
    return [x, y, width, height];
  };
  arrange();
  return { all, layout, arrange, edit, frame };
}

const row = { kind: "row", gap: 10, justify: "start", align: "start", columns: 2 };

function card(id: string, order: number, size: [number, number], data = {}) {
  return section(id, [0, 0, ...size], { layoutParent: "board", layoutOrder: order, ...data });
}

/** The same numbers for the same seed, so that a failure can be repeated. */
function randomFrom(seed: number) {
  let state = seed;
  return (low: number, high: number) => {
    state = (state * 48271) % 2147483647;
    return low + (state % (high - low + 1));
  };
}

describe("canvas layout", () => {
  it("fits a row around its children", () => {
    const { frame } = createCanvas([
      section("board", [100, 50, 999, 999], { layout: row, layoutSize: ["fit", "fit"] }),
      card("a", 0, [100, 60]),
      card("b", 1, [80, 90]),
    ]);
    expect(frame("a")).toEqual([116, 66, 100, 60]);
    expect(frame("b")).toEqual([226, 66, 80, 90]);
    expect(frame("board")).toEqual([100, 50, 222, 122]);
  });

  it("shares free space among those that fill it", () => {
    const { frame } = createCanvas([
      section("board", [0, 0, 442, 132], { layout: row }),
      card("a", 0, [100, 60]),
      card("b", 1, [50, 50], { layoutSize: [1, 1] }),
      card("c", 2, [50, 50], { layoutSize: [2, "fixed"] }),
    ]);
    const [b, c] = [frame("b"), frame("c")];
    expect([b[0], b[1], b[3]]).toEqual([126, 16, 100]);
    expect(c[0]).toBeCloseTo(b[0] + b[2] + 10, 1);
    expect(c[0] + c[2]).toBeCloseTo(426, 1);
    expect(c[2]).toBeGreaterThan(b[2]);
  });

  it("keeps the distance to the side an element holds on to", () => {
    const { edit, frame } = createCanvas([
      section("board", [0, 0, 400, 300], { layout: { ...row, kind: "free" } }),
      card("a", 0, [100, 50], {
        layoutHold: [
          { to: "end", distance: 4 },
          { to: "stretch", start: 0, end: 0 },
        ],
        layoutSize: ["fixed", 1],
      }),
    ]);
    expect(frame("a")).toEqual([280, 16, 100, 268]);
    edit("board", { frame: { width: 500, height: 200 } });
    expect(frame("a")).toEqual([380, 16, 100, 168]);
    edit("board", { data: { layoutPadding: [16, 16, 40, 16] } });
    expect(frame("a")).toEqual([356, 16, 100, 168]);
  });

  it("puts a dropped element where the pointer is", () => {
    const { all, layout, arrange, frame } = createCanvas([
      section("board", [0, 0, 1, 1], { layout: row, layoutSize: ["fit", "fit"] }),
      card("a", 0, [100, 60]),
      card("b", 1, [100, 60]),
      card("c", 2, [100, 60]),
    ]);
    const moved = all.get("c") as CanvasShape;
    const landing = layout.landing(new Set(["c"]), moved, { x: 130, y: 40 }, false);
    expect(landing).toMatchObject({ parent: "board", before: "b" });
    for (const [id, layoutOrder] of layout.orders("board", landing.before, ["c"])) {
      const shape = all.get(id) as CanvasShape;
      all.set(id, { ...shape, data: { ...shape.data, layoutOrder } });
    }
    arrange();
    expect([frame("a")[0], frame("c")[0], frame("b")[0]]).toEqual([16, 126, 236]);
  });

  it("shows elements on their way from where they were", () => {
    const { all, layout, edit, frame } = createCanvas([
      section("board", [0, 0, 1, 1], { layout: row, layoutSize: ["fit", "fit"] }),
      card("a", 0, [100, 60]),
      card("b", 1, [100, 60]),
    ]);
    layout.engine.arrive();
    edit("a", { frame: { width: 200 } });
    layout.engine.advance(0, new Set(["a"]));
    expect(layout.shownFrame("a").width).toBe(200);
    expect(layout.shownFrame("b").x).toBeCloseTo(126);
    let frames = 0;
    while (layout.engine.advance(1 / 60, new Set())) {
      frames++;
      expect(frames).toBeLessThan(600);
    }
    expect(frames).toBeGreaterThan(3);
    expect(layout.shownFrame("b").x).toBeCloseTo(frame("b")[0], 1);
    expect(all.size).toBe(3);
  });

  it("ends with the same layout however it was reached", () => {
    const kinds = ["free", "row", "column", "wrap", "grid"] as const;
    for (let seed = 1; seed <= 40; seed++) {
      const random = randomFrom(seed * 7919);
      const kind = () => kinds[random(0, kinds.length - 1)];
      const count = random(2, 7);
      const canvas = createCanvas([
        section("board", [random(-50, 50), 0, 500, 400], {
          layout: { ...row, kind: kind() },
          layoutSize: ["fixed", "fit"],
        }),
        ...Array.from({ length: count }, (_, i) =>
          card(`c${i}`, i, [random(50, 200), random(50, 150)]),
        ),
      ]);
      for (let step = 0; step < 12; step++) {
        const id = `c${random(0, count - 1)}`;
        const isWarm = random(0, 1) === 1;
        switch (random(0, 4)) {
          case 0:
            canvas.edit(id, { frame: { width: random(50, 240) } }, isWarm);
            break;
          case 1:
            canvas.edit("board", { frame: { width: random(300, 700) } }, isWarm);
            break;
          case 2:
            canvas.edit("board", {
              data: { layout: { ...row, kind: kind(), gap: random(0, 30) } },
            });
            break;
          case 3:
            canvas.edit(id, { data: { layoutSize: [random(0, 1) || "fixed", "fixed"] } });
            break;
          default:
            canvas.edit("board", { data: { layoutPadding: [random(0, 40), 16, 8, 16] } });
        }
      }
      canvas.arrange();
      // What was written asks for nothing else, neither here nor for whoever opens it next.
      const label = `seed ${seed}`;
      expect(canvas.arrange(), label).toBe(0);
      const reopened = createCanvas([...canvas.all.values()]);
      for (const [id, shape] of canvas.all) {
        const [own, other] = [canvas.frame(id), reopened.frame(id)];
        own.forEach((value, i) => {
          expect(Math.abs(value - other[i]), `${label} ${id}`).toBeLessThan(0.1);
        });
        expect(layoutOrderOf(shape.data)).toBeTypeOf("number");
        expect(sizingOf(shape.data)).toHaveLength(2);
      }
    }
  });
});
