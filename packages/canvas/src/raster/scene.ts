import { stackShapes } from "#canvas-lib/document/shapeLayout.ts";
import type { Font } from "#canvas-lib/render/font.ts";
import type { FontFace } from "#canvas-lib/render/fonts.ts";
import {
  averageFill,
  type FillPaint,
  fillOpacity,
  shapeFill,
} from "#canvas-lib/render/gradient.ts";
import {
  contrastText,
  dashPattern,
  GEO_PARAGRAPH_GAP,
  geoLabelBox,
  geoOutline,
  imageCrop,
  insetPolyline,
  lineHead,
  lineLabelCenter,
  lineStyle,
  nodesToWorld,
  outlineStyle,
  resolveLine,
  sectionFill,
  type ShapeLike,
  shapeShadow,
} from "#canvas-lib/render/shapeGeometry.ts";
import type { TextLayout } from "#canvas-lib/render/textLayout.ts";
import {
  type FillPath,
  flattenPath,
  strokePath,
  type VectorNode,
} from "#canvas-lib/render/vector.ts";
import { parseColor, type Rgba } from "#canvas-lib/render/webgl.ts";
import { pointOnRotatedShape } from "#canvas-lib/geometry.ts";
import {
  blitRaster,
  blurWorldPath,
  createRaster,
  drawRasterText,
  fillWorldPath,
  type Raster,
  type RasterView,
  shadowWorldPaths,
} from "./rasterizer.ts";
import { layoutLine, layoutMarkdown, serverFonts } from "./text.ts";

export const THEME = {
  background: "#fafaf9",
  text: "#111827",
  muted: "#6b7280",
  border: "rgba(15, 23, 42, 0.14)",
  frame: "#9ca3af",
};

export interface SceneShape extends ShapeLike {
  style: { color: string };
  z: number;
}

export interface SceneStroke {
  points: { x: number; y: number; width: number }[];
  color: string;
  width: number;
}

const TEXT_FONT_SIZE = 15;
const TEXT_INSET = 5;

export function measureTextShape(
  data: Record<string, unknown>,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const text = typeof data.text === "string" ? data.text : "";
  const size = TEXT_FONT_SIZE * (Number(data.fontScale) || 1);
  const layout = layoutMarkdown(
    text,
    { size, color: THEME.text },
    Number.POSITIVE_INFINITY,
    faces,
  );
  return {
    width: Math.max(32, Math.ceil(layout.width + TEXT_INSET * 2)),
    height: Math.max(40, Math.ceil(layout.height + TEXT_INSET * 2)),
  };
}

function rgba(color: string): Rgba {
  return parseColor(color);
}

function placement(shape: ShapeLike, view: RasterView, local: { x: number; y: number }) {
  const world = pointOnRotatedShape(shape.frame, local);
  return {
    origin: { x: world.x * view.scale + view.dx, y: world.y * view.scale + view.dy },
    scale: view.scale,
    rotation: (shape.frame.rotation * Math.PI) / 180,
  };
}

function rectPath(shape: ShapeLike, radius = 0): FillPath {
  const outline = geoOutline("rect", shape.frame, { radius });
  return {
    rings: [flattenPath(nodesToWorld(shape.frame, outline.nodes), true, 0.5)],
    rule: "nonzero",
  };
}

function strokeRect(
  raster: Raster,
  view: RasterView,
  shape: ShapeLike,
  color: string,
  width: number,
  radius = 0,
) {
  const outline = geoOutline("rect", shape.frame, { radius });
  const points = flattenPath(nodesToWorld(shape.frame, outline.nodes), true, 0.5);
  fillWorldPath(
    raster,
    view,
    strokePath([{ points, closed: true }], {
      width,
      join: "miter",
      pattern: null,
      tolerance: 0.5,
    }),
    rgba(color),
  );
}

function drawLabel(
  raster: Raster,
  layout: TextLayout,
  faces: ReadonlyMap<FontFace, Font>,
  at: ReturnType<typeof placement>,
) {
  drawRasterText(raster, layout, faces, at);
}

function outlineWorld(view: RasterView, shape: ShapeLike) {
  const style = outlineStyle(shape);
  const outline = geoOutline(style.kind, shape.frame, shape.data);
  const tolerance = 0.3 / view.scale;
  const flat = (line: { nodes: VectorNode[]; closed: boolean }) => ({
    points: flattenPath(nodesToWorld(shape.frame, line.nodes), line.closed, tolerance),
    closed: line.closed,
  });
  const body = flat(outline);
  const fill: FillPath = { rings: [body.points], rule: "nonzero" };
  const stroke =
    style.strokeWidth > 0 && style.stroke !== "transparent"
      ? strokePath([body, ...outline.details.map(flat)], {
          width: style.strokeWidth,
          join: style.kind === "ellipse" ? "round" : "miter",
          pattern: dashPattern(style.dash, style.strokeWidth),
          tolerance,
        })
      : null;
  return { style, closed: outline.closed, fill, stroke };
}

function shadowOutline(
  raster: Raster,
  view: RasterView,
  shape: ShapeLike,
  { closed, fill, stroke }: ReturnType<typeof outlineWorld>,
  filled: boolean,
) {
  const shadow = shapeShadow(shape.data);
  if (!shadow) return;
  const body = closed && filled ? fill : null;
  const { x, y, blur, color } = shadow;
  shadowWorldPaths(
    raster,
    view,
    [body, stroke].filter((path) => path !== null),
    body,
    { x, y, sigma: blur / 2, color: rgba(color) },
  );
}

function paintSurface(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  fill: FillPaint,
) {
  const outlined = outlineWorld(view, shape);
  const { style } = outlined;
  const opacity = fillOpacity(fill);
  shadowOutline(raster, view, shape, outlined, opacity.max > 0);
  if (outlined.closed) {
    if (style.blur > 0 && opacity.min < 1)
      blurWorldPath(raster, view, outlined.fill, style.blur);
    fillWorldPath(raster, view, outlined.fill, fill, shape.frame);
  }
  if (outlined.stroke) fillWorldPath(raster, view, outlined.stroke, rgba(style.stroke));
}

function paintGeo(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  faces: ReadonlyMap<FontFace, Font>,
) {
  paintSurface(raster, view, shape, shapeFill(shape));
  const style = outlineStyle(shape);
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  if (!text.trim()) return;
  const box = geoLabelBox(style, shape.frame);
  const textColor = style.textColor || contrastText(averageFill(shape), THEME.text);
  const layout = layoutMarkdown(
    text,
    { size: style.fontSize, color: textColor, align: style.align, paragraphGap: GEO_PARAGRAPH_GAP },
    box.width,
    faces,
  );
  const free = box.height - layout.height;
  const y =
    style.valign === "top"
      ? box.y
      : style.valign === "bottom"
        ? box.y + free
        : box.y + free / 2;
  drawLabel(raster, layout, faces, placement(shape, view, { x: box.x, y }));
}

function paintLine(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  lookup: (id: string) => ShapeLike | undefined,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const style = lineStyle(shape.data);
  const tolerance = 0.3 / view.scale;
  const { points, start, end } = resolveLine(shape.data, lookup, tolerance);
  const color = rgba(style.color);
  const heads = [
    lineHead(style.start, start, style.width),
    lineHead(style.end, end, style.width),
  ];
  const stroke = (
    lines: { points: { x: number; y: number }[]; closed: boolean }[],
    pattern: [number, number] | null,
  ) =>
    fillWorldPath(
      raster,
      view,
      strokePath(lines, { width: style.width, join: "round", pattern, tolerance }),
      color,
    );
  stroke(
    [{ points: insetPolyline(points, heads[0].inset, heads[1].inset), closed: false }],
    dashPattern(style.dash, style.width),
  );
  stroke(
    heads.flatMap((head) =>
      head.stroke ? [{ points: head.stroke, closed: false }] : [],
    ),
    null,
  );
  for (const head of heads) {
    if (head.fill)
      fillWorldPath(raster, view, { rings: [head.fill], rule: "nonzero" }, color);
  }
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  if (!text) return;
  const layout = layoutLine(
    text,
    { face: "regular", size: style.fontSize, color: THEME.text },
    faces,
    240,
  );
  const mid = lineLabelCenter(points, style.labelAt, layout);
  const pad = 4;
  const box: ShapeLike = {
    id: "",
    type: "",
    data: {},
    frame: {
      x: mid.x - layout.width / 2 - pad,
      y: mid.y - layout.height / 2 - pad / 2,
      width: layout.width + pad * 2,
      height: layout.height + pad,
      rotation: 0,
    },
  };
  fillWorldPath(raster, view, rectPath(box, 4), rgba(THEME.background));
  drawLabel(raster, layout, faces, {
    origin: {
      x: (mid.x - layout.width / 2) * view.scale + view.dx,
      y: (mid.y - layout.height / 2) * view.scale + view.dy,
    },
    scale: view.scale,
    rotation: 0,
  });
}

function paintSection(raster: Raster, view: RasterView, shape: SceneShape) {
  paintSurface(raster, view, shape, rgba(sectionFill(shape.data)));
  if (shape.style.color === "transparent") return;
  const color = rgba(shape.style.color);
  fillWorldPath(raster, view, rectPath(shape, outlineStyle(shape).radius), [
    color[0],
    color[1],
    color[2],
    color[3] * 0.06,
  ]);
}

function paintSectionChrome(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const transparent = shape.style.color === "transparent";
  strokeRect(
    raster,
    view,
    shape,
    transparent ? THEME.frame : shape.style.color,
    1 / view.scale,
  );
  const title =
    typeof shape.data.text === "string" && shape.data.text ? shape.data.text : "Section";
  const layout = layoutLine(
    title,
    { face: "regular", size: 12, color: THEME.muted },
    faces,
    Math.max(1, shape.frame.width * view.scale),
  );
  drawLabel(raster, layout, faces, {
    origin: {
      x: shape.frame.x * view.scale + view.dx,
      y: shape.frame.y * view.scale + view.dy - 20,
    },
    scale: 1,
    rotation: 0,
  });
}

function paintText(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  const size = TEXT_FONT_SIZE * (Number(shape.data.fontScale) || 1);
  const layout = layoutMarkdown(
    text,
    { size, color: THEME.text },
    Number.POSITIVE_INFINITY,
    faces,
  );
  drawLabel(
    raster,
    layout,
    faces,
    placement(shape, view, { x: TEXT_INSET, y: TEXT_INSET }),
  );
}

function paintCard(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  faces: ReadonlyMap<FontFace, Font>,
) {
  fillWorldPath(raster, view, rectPath(shape, 8), rgba("#e5e7eb"));
  strokeRect(raster, view, shape, THEME.border, 1, 8);
  const name =
    [
      shape.data.title,
      shape.data.name,
      shape.data.alt,
      shape.data.url,
      shape.data.src,
    ].find((value): value is string => typeof value === "string" && value.length > 0) ??
    "";
  const label = `${shape.type}${name ? `: ${name}` : ""}`;
  const layout = layoutMarkdown(
    label.replace(/[*_`[\]]/g, ""),
    { size: 14, color: THEME.muted, align: "center" },
    shape.frame.width - 24,
    faces,
  );
  drawLabel(
    raster,
    layout,
    faces,
    placement(shape, view, { x: 12, y: (shape.frame.height - layout.height) / 2 }),
  );
}

function paintStroke(raster: Raster, view: RasterView, stroke: SceneStroke) {
  if (stroke.points.length === 0) return;
  const width =
    stroke.points.reduce((sum, point) => sum + point.width, 0) / stroke.points.length ||
    stroke.width;
  fillWorldPath(
    raster,
    view,
    strokePath([{ points: stroke.points, closed: false }], {
      width,
      join: "round",
      pattern: null,
      tolerance: 0.3 / view.scale,
    }),
    rgba(stroke.color),
  );
}

function typeLayer(type: string) {
  return type === "section" ? -1 : 0;
}

function paintImage(
  raster: Raster,
  view: RasterView,
  shape: SceneShape,
  images: ReadonlyMap<string, Raster> | undefined,
  faces: ReadonlyMap<FontFace, Font>,
) {
  const src = typeof shape.data.src === "string" ? shape.data.src : "";
  const image = src ? images?.get(src) : undefined;
  if (!image) {
    paintCard(raster, view, shape, faces);
    return;
  }
  const rotation = ((shape.frame.rotation ?? 0) * Math.PI) / 180;
  const rect = { ...shape.frame, rotation };
  if (shape.type !== "image") {
    blitRaster(raster, image, view, rect, rectPath(shape));
    return;
  }
  const outlined = outlineWorld(view, shape);
  const { style, fill, stroke } = outlined;
  shadowOutline(raster, view, shape, outlined, true);
  blitRaster(raster, image, view, rect, fill, imageCrop(shape.data));
  if (stroke) fillWorldPath(raster, view, stroke, rgba(style.stroke));
}

export async function renderScene(options: {
  shapes: readonly SceneShape[];
  strokes: readonly SceneStroke[];
  region: { x: number; y: number; width: number; height: number };
  scale: number;
  ids?: boolean;
  idLabels?: ReadonlyMap<string, string>;
  images?: ReadonlyMap<string, Raster>;
}): Promise<Raster> {
  const faces = await serverFonts();
  const { region, scale } = options;
  const width = Math.max(1, Math.round(region.width * scale));
  const height = Math.max(1, Math.round(region.height * scale));
  const raster = createRaster(width, height, rgba(THEME.background));
  const view: RasterView = { scale, dx: -region.x * scale, dy: -region.y * scale };
  const byId = new Map(options.shapes.map((shape) => [shape.id, shape]));
  const lookup = (id: string) => byId.get(id);
  const ordered = stackShapes(options.shapes, typeLayer);
  for (const shape of ordered) {
    if (shape.type === "geo") paintGeo(raster, view, shape, faces);
    else if (shape.type === "line") paintLine(raster, view, shape, lookup, faces);
    else if (shape.type === "section") paintSection(raster, view, shape);
    else if (shape.type === "text") paintText(raster, view, shape, faces);
    else if (shape.type === "image" || shape.type === "model")
      paintImage(raster, view, shape, options.images, faces);
    else paintCard(raster, view, shape, faces);
  }
  for (const stroke of options.strokes) paintStroke(raster, view, stroke);
  for (const shape of ordered) {
    if (shape.type === "section") paintSectionChrome(raster, view, shape, faces);
  }
  if (options.ids) {
    for (const shape of ordered) {
      if (shape.type === "line") continue;
      const tag = layoutLine(
        options.idLabels?.get(shape.id) ?? shape.id,
        { face: "mono", size: 11, color: "#ffffff" },
        faces,
      );
      const x = shape.frame.x * scale + view.dx;
      const y = shape.frame.y * scale + view.dy;
      const box: ShapeLike = {
        id: "",
        type: "",
        data: {},
        frame: {
          x: x - 2,
          y: y - 2,
          width: tag.width + 6,
          height: tag.height + 2,
          rotation: 0,
        },
      };
      fillWorldPath(
        raster,
        { scale: 1, dx: 0, dy: 0 },
        rectPath(box, 3),
        [0.15, 0.39, 0.92, 0.85],
      );
      drawRasterText(raster, tag, faces, {
        origin: { x: x + 1, y: y - 1 },
        scale: 1,
        rotation: 0,
      });
    }
  }
  return raster;
}
