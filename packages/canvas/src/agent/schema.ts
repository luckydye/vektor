import {
  GEO_KINDS,
  IMAGE_SHAPES,
  LINE_HEADS,
  LINE_ROUTES,
} from "#canvas-lib/render/shapeGeometry.ts";

const ELEMENT_TYPES = [
  ...GEO_KINDS,
  "circle",
  "text",
  "arrow",
  "line",
  "frame",
  "slide",
  "image",
  "model",
  "page",
  "ink",
];
const point = { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 };
const end = {
  type: ["string", "array", "object"],
  description:
    'Arrow end: an element id (attaches and follows it), {"id", "anchor": "top"|"bottom"|"left"|"right"|"center"|[ax, ay] as 0–1 fractions}, or a point [x, y] relative to the frame origin.',
};

export const CANVAS_OPERATION_SCHEMA = {
  type: "object",
  properties: {
    op: {
      type: "string",
      enum: [
        "add",
        "patch",
        "update",
        "delete",
        "front",
        "back",
        "align",
        "distribute",
        "diagram",
        "chart",
      ],
      description:
        'add: a new element (type "ink" for freehand strokes). patch/update: change fields of id/ids to the flat fields read_canvas returns. ' +
        "delete/front/back: ids. align: ids along edge. distribute: ids along axis. diagram/chart: laid out for you.",
    },
    props: {
      type: "object",
      additionalProperties: true,
      description:
        "patch: optional stored properties ({frame, style, data, points}) for advanced edits. Prefer flat fields.",
    },
    type: {
      enum: ELEMENT_TYPES,
      description:
        'add: what to make; use "ink" for a freehand stroke. A slide is a 1920×1080 frame placed after the last one. patch/update: geo shapes and circle/text can change type.',
    },
    id: {
      type: "string",
      description:
        'Your own short element id, e.g. "s2-title"; for diagram/chart, running it again with the same id replaces it.',
    },
    ids: {
      type: "array",
      items: { type: "string" },
      description:
        "Elements to target. A diagram's or chart's id stands for all its parts when deleting.",
    },
    in: {
      type: ["string", "null"],
      description:
        "A frame or slide id: every coordinate in this operation is relative to its top-left.",
    },
    x: { type: "number" },
    y: { type: "number" },
    w: { type: "number", description: "Shapes fit their text when w/h are left out." },
    h: { type: "number" },
    rotation: { type: "number", description: "Degrees." },
    text: {
      type: "string",
      description:
        "Markdown: **bold**, *italic*, - lists; a blank line starts a spaced paragraph.",
    },
    title: {
      type: "string",
      description:
        'frame/slide: a slide shows it as its title text box, id "<slide>-title"; update the slide\'s title to change it. page: its header.',
    },
    fill: {
      type: "string",
      description:
        'Colour (#rrggbb, rgba(), "transparent"). Shapes default to white; on a frame it is an accent tint.',
    },
    gradient: {
      type: ["object", "null"],
      properties: {
        type: { type: "string", enum: ["linear", "radial"] },
        color: { type: "string" },
        angle: { type: "number" },
      },
      description:
        "shapes: runs from fill to this colour. {type: \"linear\", color, angle: 180}, angle as in CSS linear-gradient (180 is top to bottom, 90 left to right); radial runs from the centre to the edges. null removes it.",
    },
    background: { type: "string", description: "frame/slide: opaque background colour." },
    stroke: {
      type: "string",
      description:
        "Outline or line colour, #334155 by default; an image has no outline until this is set. Ink drawings use it as their colour.",
    },
    strokeWidth: {
      type: "number",
      description: "2 by default; 0 for no outline. Ink drawings use it as their width.",
    },
    opacity: { type: "number", description: "ink: 0 to 1 (default 1)." },
    dash: { type: "string", enum: ["solid", "dashed", "dotted"] },
    shape: {
      type: "string",
      enum: [...IMAGE_SHAPES],
      description: "image: the shape it fills (rect).",
    },
    crop: {
      type: "array",
      items: { type: "number" },
      description:
        "image: the part of the picture shown, [x, y, w, h] in fractions of it. It fills the element's w and h, so set those to match.",
    },
    radius: { type: "number", description: "rect or image corner radius." },
    shadow: {
      type: ["object", "null"],
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        blur: { type: "number" },
        color: { type: "string" },
      },
      description:
        "shapes and images: like CSS box-shadow, {x: 0, y: 8, blur: 24, color: \"#00000059\"} for what is left out. null removes it.",
    },
    blur: {
      type: "number",
      description:
        "shapes and text: blurs what lies behind a translucent fill, like CSS backdrop-filter blur in px (0).",
    },
    fontSize: {
      type: "number",
      description:
        "Defaults: shapes 18, text 24, arrow labels 14; on a slide shapes 28, text 32 and labels 24.",
    },
    textColor: { type: "string", description: "Default contrasts with the fill." },
    align: { type: "string", enum: ["start", "center", "end"] },
    valign: { type: "string", enum: ["top", "middle", "bottom"] },
    padding: {
      type: "number",
      description: "Between a shape's outline and its text: 12, text boxes 0.",
    },
    points: {
      type: "array",
      items: { type: ["array", "object"] },
      description:
        "path: [[x, y], …] relative to x, y. Ink: [[x, y], …] or [{x, y, width}].",
    },
    closed: { type: "boolean", description: "path: false draws an open polyline." },
    from: end,
    to: end,
    via: { type: "array", items: point, description: "arrow: points it passes through." },
    route: {
      type: "string",
      enum: [...LINE_ROUTES],
      description: "arrow; for diagram, how its edges run (curve by default).",
    },
    startHead: { type: "string", enum: [...LINE_HEADS] },
    endHead: {
      type: "string",
      enum: [...LINE_HEADS],
      description: 'An "arrow" ends with "arrow" by default.',
    },
    label: { type: "string", description: "arrow label." },
    labelAt: {
      type: "number",
      description: "arrow: where the label sits, 0 to 1 along it (0.5).",
    },
    src: {
      type: "string",
      description:
        "URL for image, 3D model (.glb, .gltf, .obj) or, on a page, an uploaded .html file.",
    },
    documentId: {
      type: "string",
      description: "page: the repository document whose HTML it shows, instead of src.",
    },
    commit: {
      type: ["string", "null"],
      description:
        "page: the commit it is pinned to; null (default) follows the latest one live.",
    },
    path: {
      type: "string",
      description: "page: the HTML file in the repository (index.html).",
    },
    alt: { type: "string" },
    clip: { type: "boolean", description: "frame: crop what overhangs it." },
    edge: {
      type: "string",
      enum: ["left", "center", "right", "top", "middle", "bottom"],
      description: "align.",
    },
    axis: { type: "string", enum: ["x", "y"], description: "distribute." },
    gap: {
      type: "number",
      description: "distribute: space between; diagram: between layers (90).",
    },
    direction: {
      type: "string",
      enum: ["right", "down"],
      description: "diagram flow direction.",
    },
    spacing: { type: "number", description: "diagram: between nodes in a layer (40)." },
    nodes: {
      type: "array",
      items: { type: "object" },
      description:
        "diagram: [{id, text, type?, …any shape field}]; sizes follow the text. Without x, y the diagram is centred in `in`.",
    },
    edges: {
      type: "array",
      items: { type: "object" },
      description: "diagram: [{from, to, label?, …any arrow field}].",
    },
    style: {
      type: "object",
      description: "diagram: shape fields for every node, w and h included.",
    },
    kind: {
      type: "string",
      enum: ["column", "bar", "line"],
      description: "chart kind.",
    },
    data: {
      type: "array",
      items: { type: "object" },
      description:
        'chart: [{label, value, text?}]; text replaces the value label, e.g. "1 day".',
    },
    labels: {
      type: "array",
      items: { type: "string" },
      description: "chart with several series.",
    },
    series: {
      type: "array",
      items: { type: "object" },
      description: "chart: [{name, values, color?}] with labels.",
    },
    min: { type: "number", description: "chart axis; 0 by default." },
    max: { type: "number" },
    decimals: { type: "number", description: "chart value labels." },
    prefix: { type: "string", description: 'chart values, e.g. "$".' },
    suffix: { type: "string", description: 'chart values, e.g. "M".' },
    values: { type: "boolean", description: "chart: false hides value labels." },
    grid: { type: "boolean", description: "chart: false hides gridlines." },
    color: { type: "string", description: "chart with one series." },
  },
  required: ["op"],
} as const;
