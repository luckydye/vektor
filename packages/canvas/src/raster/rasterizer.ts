import { unzlibSync, zlibSync } from "fflate";
import type { Font } from "#canvas-lib/render/font.ts";
import type { FontFace } from "#canvas-lib/render/fonts.ts";
import type { TextLayout } from "#canvas-lib/render/textLayout.ts";
import {
  type FillPaint,
  fillOpacity,
  gradientColorAt,
  isGradient,
} from "#canvas-lib/render/gradient.ts";
import type { FillPath } from "#canvas-lib/render/vector.ts";
import type { Rgba } from "#canvas-lib/render/webgl.ts";
import type { CanvasPoint } from "#canvas-lib/geometry.ts";

export interface Raster {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface RasterView {
  scale: number;
  dx: number;
  dy: number;
}

export function createRaster(width: number, height: number, background: Rgba): Raster {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = background[0] * 255;
    data[i + 1] = background[1] * 255;
    data[i + 2] = background[2] * 255;
    data[i + 3] = background[3] * 255;
  }
  return { width, height, data };
}

function accumulateLine(
  buffer: Float32Array,
  stride: number,
  rows: number,
  from: CanvasPoint,
  to: CanvasPoint,
) {
  if (from.y === to.y) return;
  const direction = from.y < to.y ? 1 : -1;
  const p0 = direction === 1 ? from : to;
  const p1 = direction === 1 ? to : from;
  const dxdy = (p1.x - p0.x) / (p1.y - p0.y);
  const limit = stride - 2;
  let x = p0.x;
  if (p0.y < 0) x -= p0.y * dxdy;
  const yStart = Math.max(0, Math.floor(p0.y));
  const yEnd = Math.min(rows, Math.ceil(p1.y));
  for (let y = yStart; y < yEnd; y++) {
    const row = y * stride;
    const dy = Math.min(y + 1, p1.y) - Math.max(y, p0.y);
    const xNext = x + dxdy * dy;
    const d = dy * direction;
    const x0 = Math.min(limit, Math.max(0, Math.min(x, xNext)));
    const x1 = Math.min(limit, Math.max(0, Math.max(x, xNext)));
    const x0floor = Math.floor(x0);
    const x0i = x0floor;
    const x1ceil = Math.ceil(x1);
    const x1i = x1ceil;
    if (x1i <= x0i + 1) {
      const xmf = 0.5 * (x0 + x1) - x0floor;
      buffer[row + x0i] += d - d * xmf;
      buffer[row + x0i + 1] += d * xmf;
    } else {
      const s = 1 / (x1 - x0);
      const x0f = x0 - x0floor;
      const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
      const x1f = x1 - x1ceil + 1;
      const am = 0.5 * s * x1f * x1f;
      buffer[row + x0i] += d * a0;
      if (x1i === x0i + 2) {
        buffer[row + x0i + 1] += d * (1 - a0 - am);
      } else {
        const a1 = s * (1.5 - x0f);
        buffer[row + x0i + 1] += d * (a1 - a0);
        for (let xi = x0i + 2; xi < x1i - 1; xi++) buffer[row + xi] += d * s;
        const a2 = a1 + (x1i - x0i - 3) * s;
        buffer[row + x1i - 1] += d * (1 - a2 - am);
      }
      buffer[row + x1i] += d * am;
    }
    x = xNext;
  }
}

function unionCoverage(
  rings: readonly (readonly CanvasPoint[])[],
  left: number,
  top: number,
  width: number,
  height: number,
  into: Float32Array,
) {
  const mask = new Uint16Array(width * height);
  for (const ring of rings) {
    const xs = ring.map((point) => point.x - left);
    const ys = ring.map((point) => point.y - top);
    const area = ring.reduce((sum, point, i) => {
      const next = ring[(i + 1) % ring.length];
      return sum + point.x * next.y - next.x * point.y;
    }, 0);
    const sign = area < 0 ? -1 : 1;
    const inside = (x: number, y: number) => {
      for (let i = 0; i < xs.length; i++) {
        const j = (i + 1) % xs.length;
        if (((xs[j] - xs[i]) * (y - ys[i]) - (ys[j] - ys[i]) * (x - xs[i])) * sign < 0)
          return false;
      }
      return true;
    };
    const fromY = Math.max(0, Math.floor(Math.min(...ys)));
    const toY = Math.min(height, Math.ceil(Math.max(...ys)));
    const fromX = Math.max(0, Math.floor(Math.min(...xs)));
    const toX = Math.min(width, Math.ceil(Math.max(...xs)));
    for (let y = fromY; y < toY; y++) {
      for (let x = fromX; x < toX; x++) {
        let bits = mask[y * width + x];
        if (bits === 0xffff) continue;
        for (let sample = 0; sample < 16; sample++) {
          if (bits & (1 << sample)) continue;
          if (inside(x + ((sample & 3) + 0.5) / 4, y + ((sample >> 2) + 0.5) / 4))
            bits |= 1 << sample;
        }
        mask[y * width + x] = bits;
      }
    }
  }
  for (let i = 0; i < mask.length; i++) {
    let bits = mask[i];
    let count = 0;
    while (bits) {
      bits &= bits - 1;
      count++;
    }
    into[i] = count / 16;
  }
}

interface Coverage {
  left: number;
  top: number;
  width: number;
  height: number;
  values: Float32Array;
}

function ringCoverage(
  raster: Pick<Raster, "width" | "height">,
  rings: readonly (readonly CanvasPoint[])[],
  union: boolean,
): Coverage | null {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const ring of rings) {
    for (const point of ring) {
      x0 = Math.min(x0, point.x);
      y0 = Math.min(y0, point.y);
      x1 = Math.max(x1, point.x);
      y1 = Math.max(y1, point.y);
    }
  }
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(raster.width, Math.ceil(x1) + 1);
  const bottom = Math.min(raster.height, Math.ceil(y1) + 1);
  if (right <= left || bottom <= top) return null;
  const width = right - left;
  const height = bottom - top;
  const stride = width + 2;
  const buffer = new Float32Array(stride * height);
  const accumulate = (ring: readonly CanvasPoint[]) => {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      accumulateLine(
        buffer,
        stride,
        height,
        { x: a.x - left, y: a.y - top },
        { x: b.x - left, y: b.y - top },
      );
    }
  };
  const resolve = (
    into: Float32Array,
    merge: (old: number, next: number) => number,
    rows: [number, number] = [0, height],
    columns: [number, number] = [0, width],
  ) => {
    for (let y = Math.max(0, rows[0]); y < Math.min(height, rows[1]); y++) {
      let sum = 0;
      const row = y * stride;
      for (let x = Math.max(0, columns[0]); x < Math.min(width, columns[1]); x++) {
        sum += buffer[row + x];
        buffer[row + x] = 0;
        into[y * width + x] = merge(into[y * width + x], Math.min(1, Math.abs(sum)));
      }
      for (let x = Math.min(width, columns[1]); x < Math.min(stride, columns[1] + 2); x++)
        buffer[row + x] = 0;
    }
  };
  const coverage = new Float32Array(width * height);
  if (union) unionCoverage(rings, left, top, width, height, coverage);
  else {
    for (const ring of rings) accumulate(ring);
    resolve(coverage, (_old, next) => next);
  }
  return { left, top, width, height, values: coverage };
}

function blendPixel(raster: Raster, x: number, y: number, color: Rgba, alpha: number) {
  if (alpha <= 0.002) return;
  const { data } = raster;
  const index = (y * raster.width + x) * 4;
  const under = data[index + 3] / 255;
  const outA = alpha + under * (1 - alpha);
  for (let c = 0; c < 3; c++) {
    data[index + c] =
      (color[c] * 255 * alpha + data[index + c] * under * (1 - alpha)) / outA;
  }
  data[index + 3] = outA * 255;
}

function fillPixelRings(
  raster: Raster,
  rings: readonly (readonly CanvasPoint[])[],
  color: Rgba,
  union: boolean,
) {
  const coverage = ringCoverage(raster, rings, union);
  if (!coverage) return;
  const { left, top, width, height, values } = coverage;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      blendPixel(raster, left + x, top + y, color, values[y * width + x] * color[3]);
    }
  }
}

function pixelRings(view: RasterView, path: FillPath): CanvasPoint[][] {
  return path.rings
    .filter((ring) => ring.length >= 3)
    .map((ring) =>
      ring.map((point) => ({
        x: point.x * view.scale + view.dx,
        y: point.y * view.scale + view.dy,
      })),
    );
}

/** Fills the path; a gradient lies relative to `at`, in world units. */
export function fillWorldPath(
  raster: Raster,
  view: RasterView,
  path: FillPath,
  paint: FillPaint,
  at: CanvasPoint = { x: 0, y: 0 },
) {
  const rings = pixelRings(view, path);
  if (rings.length === 0 || fillOpacity(paint).max <= 0) return;
  const union = path.rule === "union";
  if (!isGradient(paint)) {
    fillPixelRings(raster, rings, paint, union);
    return;
  }
  const coverage = ringCoverage(raster, rings, union);
  if (!coverage) return;
  const { left, top, width, height, values } = coverage;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const covered = values[y * width + x];
      if (covered <= 0) continue;
      const color = gradientColorAt(
        paint,
        (left + x + 0.5 - view.dx) / view.scale - at.x,
        (top + y + 0.5 - view.dy) / view.scale - at.y,
      );
      blendPixel(raster, left + x, top + y, color, covered * color[3]);
    }
  }
}

function averageLines(
  from: Float32Array,
  to: Float32Array,
  lines: { count: number; step: number; total: number; next: number },
  channels: number,
  radius: number,
) {
  const { count, step, total, next } = lines;
  const size = radius * 2 + 1;
  for (let line = 0; line < total; line++) {
    for (let channel = 0; channel < channels; channel++) {
      const at = (i: number) =>
        (line * next + Math.min(count - 1, Math.max(0, i)) * step) * channels +
        channel;
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += from[at(i)];
      for (let i = 0; i < count; i++) {
        to[at(i)] = sum / size;
        sum += from[at(i + radius + 1)] - from[at(i - radius)];
      }
    }
  }
}

/** The radius at which three moving averages come close to a gaussian. */
function averageRadius(raster: Raster, sigma: number) {
  const deviation = Math.min(sigma, Math.max(raster.width, raster.height) / 4);
  return Math.round((Math.sqrt(4 * deviation * deviation + 1) - 1) / 2);
}

function blurred(
  values: Float32Array,
  width: number,
  height: number,
  channels: number,
  radius: number,
): Float32Array {
  let from: Float32Array = values;
  let to: Float32Array = new Float32Array(values.length);
  const rows = { count: width, step: 1, total: height, next: width };
  const columns = { count: height, step: width, total: width, next: 1 };
  for (const lines of [rows, rows, rows, columns, columns, columns]) {
    averageLines(from, to, lines, channels, radius);
    [from, to] = [to, from];
  }
  return from;
}

/** Paints the shadow of `paths`, leaving out what lies under `body`; `sigma` and the offset are in world units. */
export function shadowWorldPaths(
  raster: Raster,
  view: RasterView,
  paths: readonly FillPath[],
  body: FillPath | null,
  shadow: { x: number; y: number; sigma: number; color: Rgba },
) {
  const { scale } = view;
  const radius = averageRadius(raster, shadow.sigma * scale);
  const margin = radius * 3;
  const width = raster.width + margin * 2;
  const height = raster.height + margin * 2;
  const moved = {
    scale,
    dx: view.dx + shadow.x * scale + margin,
    dy: view.dy + shadow.y * scale + margin,
  };
  const silhouettes = paths.flatMap((path) => {
    const rings = pixelRings(moved, path);
    const covered = ringCoverage({ width, height }, rings, path.rule === "union");
    return covered ? [covered] : [];
  });
  if (silhouettes.length === 0) return;
  const left = Math.max(0, Math.min(...silhouettes.map((part) => part.left)) - margin);
  const top = Math.max(0, Math.min(...silhouettes.map((part) => part.top)) - margin);
  const right = Math.min(
    width,
    Math.max(...silhouettes.map((part) => part.left + part.width)) + margin,
  );
  const bottom = Math.min(
    height,
    Math.max(...silhouettes.map((part) => part.top + part.height)) + margin,
  );
  const mask = new Float32Array((right - left) * (bottom - top));
  for (const part of silhouettes) {
    for (let y = 0; y < part.height; y++) {
      for (let x = 0; x < part.width; x++) {
        const at = (part.top + y - top) * (right - left) + part.left + x - left;
        mask[at] = Math.max(mask[at], part.values[y * part.width + x]);
      }
    }
  }
  const values =
    radius > 0 ? blurred(mask, right - left, bottom - top, 1, radius) : mask;
  const hidden =
    body && ringCoverage(raster, pixelRings(view, body), body.rule === "union");
  const covers = (x: number, y: number) =>
    hidden &&
    x >= hidden.left &&
    y >= hidden.top &&
    x < hidden.left + hidden.width &&
    y < hidden.top + hidden.height
      ? hidden.values[(y - hidden.top) * hidden.width + x - hidden.left]
      : 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const value = values[(y - top) * (right - left) + x - left] * shadow.color[3];
      const px = x - margin;
      const py = y - margin;
      if (px < 0 || py < 0 || px >= raster.width || py >= raster.height) continue;
      blendPixel(raster, px, py, shadow.color, value * (1 - covers(px, py)));
    }
  }
}

/** Blurs what is already painted inside the path; `sigma` is in world units, as in CSS `blur()`. */
export function blurWorldPath(
  raster: Raster,
  view: RasterView,
  path: FillPath,
  sigma: number,
) {
  const coverage = ringCoverage(raster, pixelRings(view, path), path.rule === "union");
  if (!coverage) return;
  const radius = averageRadius(raster, sigma * view.scale);
  if (radius < 1) return;
  const margin = radius * 3;
  const left = Math.max(0, coverage.left - margin);
  const top = Math.max(0, coverage.top - margin);
  const width = Math.min(raster.width, coverage.left + coverage.width + margin) - left;
  const height = Math.min(raster.height, coverage.top + coverage.height + margin) - top;
  const source = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = ((top + y) * raster.width + left) * 4;
    source.set(raster.data.subarray(start, start + width * 4), y * width * 4);
  }
  const pixels = blurred(source, width, height, 4, radius);
  for (let y = 0; y < coverage.height; y++) {
    for (let x = 0; x < coverage.width; x++) {
      const covered = coverage.values[y * coverage.width + x];
      if (covered <= 0) continue;
      const to = ((coverage.top + y) * raster.width + coverage.left + x) * 4;
      const from = ((coverage.top + y - top) * width + coverage.left + x - left) * 4;
      for (let c = 0; c < 4; c++) {
        raster.data[to + c] += (pixels[from + c] - raster.data[to + c]) * covered;
      }
    }
  }
}

interface RasterTextPlacement {
  origin: CanvasPoint;
  scale: number;
  rotation: number;
}

export function drawRasterText(
  raster: Raster,
  layout: TextLayout,
  fonts: ReadonlyMap<FontFace, Font>,
  placement: RasterTextPlacement,
) {
  const cos = Math.cos(placement.rotation) * placement.scale;
  const sin = Math.sin(placement.rotation) * placement.scale;
  const map = (x: number, y: number) => ({
    x: placement.origin.x + x * cos - y * sin,
    y: placement.origin.y + x * sin + y * cos,
  });
  for (const rect of layout.rects) {
    const corners = [
      map(rect.x, rect.y),
      map(rect.x + rect.width, rect.y),
      map(rect.x + rect.width, rect.y + rect.height),
      map(rect.x, rect.y + rect.height),
    ];
    if (rect.fill) fillPixelRings(raster, [corners], rect.fill, false);
  }
  for (const glyph of layout.glyphs) {
    const font = fonts.get(glyph.face);
    if (!font) throw new Error(`Font ${glyph.face} is not loaded`);
    const { curves } = font.glyph(glyph.index);
    if (curves.length === 0) continue;
    const rings: CanvasPoint[][] = [];
    let ring: CanvasPoint[] = [];
    let last: { x: number; y: number } | null = null;
    const steps = glyph.size * placement.scale > 24 ? 6 : 3;
    for (let i = 0; i < curves.length; i += 6) {
      const [ax, ay, bx, by, cx, cy] = curves.subarray(i, i + 6);
      if (!last || Math.abs(last.x - ax) > 1e-5 || Math.abs(last.y - ay) > 1e-5) {
        if (ring.length > 2) rings.push(ring);
        ring = [];
      }
      for (let s = ring.length === 0 ? 0 : 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const ex = u * u * ax + 2 * u * t * bx + t * t * cx;
        const ey = u * u * ay + 2 * u * t * by + t * t * cy;
        ring.push(map(glyph.x + ex * glyph.size, glyph.y - ey * glyph.size));
      }
      last = { x: cx, y: cy };
    }
    if (ring.length > 2) rings.push(ring);
    fillPixelRings(raster, rings, glyph.color, false);
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodePng(raster: Raster): Uint8Array {
  const { width, height, data } = raster;
  const scanlines = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    scanlines.set(
      data.subarray(y * width * 4, (y + 1) * width * 4),
      y * (width * 4 + 1) + 1,
    );
  }
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(body.length + 12);
    const view = new DataView(out.buffer);
    view.setUint32(0, body.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(body, 8);
    view.setUint32(body.length + 8, crc32(out.subarray(4, body.length + 8)));
    return out;
  };
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlibSync(scanlines, { level: 6 })),
    chunk("IEND", new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(bytes: Uint8Array): Raster | null {
  if (bytes.length < 33) return null;
  if (
    bytes[0] !== 137 ||
    bytes[1] !== 80 ||
    bytes[2] !== 78 ||
    bytes[3] !== 71 ||
    bytes[4] !== 13 ||
    bytes[5] !== 10 ||
    bytes[6] !== 26 ||
    bytes[7] !== 10
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;
    if (type === "IHDR" && length >= 13) {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) return null;
  const bpp =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  if (bpp === 0 || idatChunks.length === 0) return null;
  if (colorType === 3 && !palette) return null;

  const compressed = new Uint8Array(
    idatChunks.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.length;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(compressed);
  } catch {
    return null;
  }

  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) return null;
  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  const data = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const value = raw[rowStart + 1 + i];
      const left = i >= bpp ? curr[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 0) curr[i] = value;
      else if (filter === 1) curr[i] = (value + left) & 0xff;
      else if (filter === 2) curr[i] = (value + up) & 0xff;
      else if (filter === 3) curr[i] = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) curr[i] = (value + paethPredictor(left, up, upLeft)) & 0xff;
      else return null;
    }

    const outRow = y * width * 4;
    if (colorType === 6) {
      data.set(curr, outRow);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = outRow + x * 4;
        data[d] = curr[s];
        data[d + 1] = curr[s + 1];
        data[d + 2] = curr[s + 2];
        data[d + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const v = curr[x];
        const d = outRow + x * 4;
        data[d] = v;
        data[d + 1] = v;
        data[d + 2] = v;
        data[d + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const v = curr[x * 2];
        const d = outRow + x * 4;
        data[d] = v;
        data[d + 1] = v;
        data[d + 2] = v;
        data[d + 3] = curr[x * 2 + 1];
      }
    } else if (colorType === 3 && palette) {
      for (let x = 0; x < width; x++) {
        const idx = curr[x];
        const p = idx * 3;
        const d = outRow + x * 4;
        data[d] = palette[p] ?? 0;
        data[d + 1] = palette[p + 1] ?? 0;
        data[d + 2] = palette[p + 2] ?? 0;
        data[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(curr);
  }
  return { width, height, data };
}

/** Draws `src` into a rectangle, `rotation` in radians, showing only what lies inside `clip`. `crop` is the part of `src` it shows, in fractions. */
export function blitRaster(
  dst: Raster,
  src: Raster,
  view: RasterView,
  rect: { x: number; y: number; width: number; height: number; rotation: number },
  clip: FillPath,
  crop = { x: 0, y: 0, width: 1, height: 1 },
): void {
  const x = rect.x * view.scale + view.dx;
  const y = rect.y * view.scale + view.dy;
  const width = rect.width * view.scale;
  const height = rect.height * view.scale;
  const { rotation } = rect;
  const coverage = ringCoverage(dst, pixelRings(view, clip), clip.rule === "union");
  if (!coverage) return;
  if (width <= 0 || height <= 0 || src.width <= 0 || src.height <= 0) return;
  const cx = x + width / 2;
  const cy = y + height / 2;
  const cos = Math.cos(-rotation);
  const sin = Math.sin(-rotation);
  const hw = width / 2;
  const hh = height / 2;
  const rx = Math.abs(hw * cos) + Math.abs(hh * sin);
  const ry = Math.abs(hw * sin) + Math.abs(hh * cos);
  const x0 = Math.max(coverage.left, Math.floor(cx - rx));
  const x1 = Math.min(coverage.left + coverage.width - 1, Math.ceil(cx + rx));
  const y0 = Math.max(coverage.top, Math.floor(cy - ry));
  const y1 = Math.min(coverage.top + coverage.height - 1, Math.ceil(cy + ry));
  if (x1 < x0 || y1 < y0) return;

  const invW = (crop.width * (src.width - 1)) / Math.max(1, width - 1);
  const invH = (crop.height * (src.height - 1)) / Math.max(1, height - 1);
  const sxMax = src.width - 1;
  const syMax = src.height - 1;

  for (let py = y0; py <= y1; py++) {
    const dy = py + 0.5 - cy;
    for (let px = x0; px <= x1; px++) {
      const covered =
        coverage.values[(py - coverage.top) * coverage.width + px - coverage.left];
      if (covered <= 0) continue;
      const dx = px + 0.5 - cx;
      const lx = rotation === 0 ? dx + hw : dx * cos - dy * sin + hw;
      const ly = rotation === 0 ? dy + hh : dx * sin + dy * cos + hh;

      const fx = Math.min(sxMax, Math.max(0, crop.x * sxMax + lx * invW));
      const fy = Math.min(syMax, Math.max(0, crop.y * syMax + ly * invH));
      const ix0 = Math.floor(fx);
      const iy0 = Math.floor(fy);
      const ix1 = Math.min(sxMax, ix0 + 1);
      const iy1 = Math.min(syMax, iy0 + 1);
      const tx = fx - ix0;
      const ty = fy - iy0;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      const i00 = (iy0 * src.width + ix0) * 4;
      const i10 = (iy0 * src.width + ix1) * 4;
      const i01 = (iy1 * src.width + ix0) * 4;
      const i11 = (iy1 * src.width + ix1) * 4;

      const sr =
        src.data[i00] * w00 +
        src.data[i10] * w10 +
        src.data[i01] * w01 +
        src.data[i11] * w11;
      const sg =
        src.data[i00 + 1] * w00 +
        src.data[i10 + 1] * w10 +
        src.data[i01 + 1] * w01 +
        src.data[i11 + 1] * w11;
      const sb =
        src.data[i00 + 2] * w00 +
        src.data[i10 + 2] * w10 +
        src.data[i01 + 2] * w01 +
        src.data[i11 + 2] * w11;
      const sa =
        (covered *
          (src.data[i00 + 3] * w00 +
            src.data[i10 + 3] * w10 +
            src.data[i01 + 3] * w01 +
            src.data[i11 + 3] * w11)) /
        255;
      if (sa <= 0) continue;

      const di = (py * dst.width + px) * 4;
      if (sa >= 0.999) {
        dst.data[di] = sr;
        dst.data[di + 1] = sg;
        dst.data[di + 2] = sb;
        dst.data[di + 3] = 255;
      } else {
        const invA = 1 - sa;
        dst.data[di] = sr * sa + dst.data[di] * invA;
        dst.data[di + 1] = sg * sa + dst.data[di + 1] * invA;
        dst.data[di + 2] = sb * sa + dst.data[di + 2] * invA;
        dst.data[di + 3] = Math.min(255, sa * 255 + dst.data[di + 3] * invA);
      }
    }
  }
}
