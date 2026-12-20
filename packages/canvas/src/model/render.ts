import { encodePng } from "#canvas-lib/raster/rasterizer.ts";
import { parseGltf } from "./loaders/gltf.ts";
import { parseObj } from "./loaders/obj.ts";
import {
  lookAt,
  multiply,
  perspective,
  rotationX,
  rotationY,
  translation,
} from "./math.ts";
import type { Mesh } from "./mesh.ts";

export type ModelFormat = "obj" | "gltf" | "glb";
export type ModelViewPreset =
  | "iso"
  | "front"
  | "back"
  | "left"
  | "right"
  | "top"
  | "bottom";

export interface ModelRenderOptions {
  format?: ModelFormat;
  view?: ModelViewPreset;
  projection?: "perspective" | "orthographic";
  width?: number;
  height?: number;
  yaw?: number;
  pitch?: number;
  maxTriangles?: number;
}

const VIEW_ANGLES: Record<ModelViewPreset, { yaw: number; pitch: number }> = {
  iso: { yaw: 0.65, pitch: 0.42 },
  front: { yaw: 0, pitch: 0 },
  back: { yaw: Math.PI, pitch: 0 },
  right: { yaw: -Math.PI / 2, pitch: 0 },
  left: { yaw: Math.PI / 2, pitch: 0 },
  top: { yaw: 0, pitch: Math.PI / 2 - 0.001 },
  bottom: { yaw: 0, pitch: -(Math.PI / 2 - 0.001) },
};

function orthographic(
  halfW: number,
  halfH: number,
  near: number,
  far: number,
): Float32Array {
  const out = new Float32Array(16);
  out[0] = 1 / halfW;
  out[5] = 1 / halfH;
  out[10] = -2 / (far - near);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
  return out;
}

const GLB_MAGIC = 0x46546c67;
const FOV_Y = (45 * Math.PI) / 180;
const DEFAULT_MAX_TRIANGLES = 100_000;
const MAX_PIXEL_EVALUATIONS = 4_000_000;

export function sniffModelFormat(bytes: Uint8Array): ModelFormat | null {
  if (bytes.byteLength >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) === GLB_MAGIC) return "glb";
  }
  const head = new TextDecoder()
    .decode(bytes.subarray(0, Math.min(512, bytes.byteLength)))
    .trimStart();
  if (head.startsWith("{")) return "gltf";
  if (/^(v|vn|vt|f|o|g|mtllib)\s/m.test(head)) return "obj";
  return null;
}

export async function parseModelBytes(
  bytes: Uint8Array,
  format?: ModelFormat,
): Promise<Mesh> {
  const resolved = format ?? sniffModelFormat(bytes);
  if (!resolved) throw new Error("Unsupported or unrecognised 3D format");
  if (resolved === "obj") {
    return parseObj(new TextDecoder().decode(bytes));
  }
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return parseGltf(buffer, "http://local/", resolved === "glb");
}

function transformClip(
  m: Float32Array,
  x: number,
  y: number,
  z: number,
): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

function transformNormal(
  m: Float32Array,
  nx: number,
  ny: number,
  nz: number,
): [number, number, number] {
  const x = m[0] * nx + m[4] * ny + m[8] * nz;
  const y = m[1] * nx + m[5] * ny + m[9] * nz;
  const z = m[2] * nx + m[6] * ny + m[10] * nz;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function rasterizeMesh(
  mesh: Mesh,
  options: Omit<ModelRenderOptions, "format">,
): { width: number; height: number; data: Uint8ClampedArray } {
  const maxTriangles = options.maxTriangles ?? DEFAULT_MAX_TRIANGLES;
  if (mesh.indices.length / 3 > maxTriangles) {
    throw new Error(
      `Model has too many triangles to preview (${Math.floor(mesh.indices.length / 3)} > ${maxTriangles})`,
    );
  }
  const width = Math.max(16, Math.min(1024, Math.round(options.width ?? 320)));
  const height = Math.max(16, Math.min(1024, Math.round(options.height ?? 220)));
  const preset = options.view ? VIEW_ANGLES[options.view] : undefined;
  const yaw = options.yaw ?? preset?.yaw ?? 0.6;
  const pitch = options.pitch ?? preset?.pitch ?? 0.35;
  const projection =
    options.projection ??
    (options.view && options.view !== "iso" ? "orthographic" : "perspective");

  const cx = (mesh.min[0] + mesh.max[0]) * 0.5;
  const cy = (mesh.min[1] + mesh.max[1]) * 0.5;
  const cz = (mesh.min[2] + mesh.max[2]) * 0.5;
  const radius =
    Math.hypot(
      mesh.max[0] - mesh.min[0],
      mesh.max[1] - mesh.min[1],
      mesh.max[2] - mesh.min[2],
    ) * 0.5 || 1;
  const distance = (radius / Math.sin(FOV_Y / 2)) * 1.15;
  const aspect = width / height;

  const proj =
    projection === "orthographic"
      ? orthographic(
          aspect >= 1 ? radius * 1.2 * aspect : radius * 1.2,
          aspect >= 1 ? radius * 1.2 : (radius * 1.2) / aspect,
          0.01 * radius,
          distance * 10,
        )
      : perspective(FOV_Y, aspect, 0.01 * radius, distance * 10);
  const view = lookAt([0, 0, distance], [0, 0, 0], [0, 1, 0]);
  const model = multiply(
    rotationX(pitch),
    multiply(rotationY(yaw), translation(-cx, -cy, -cz)),
  );
  const mvp = multiply(proj, multiply(view, model));

  const data = new Uint8ClampedArray(width * height * 4);
  const depth = new Float32Array(width * height);
  depth.fill(Number.POSITIVE_INFINITY);

  // Key and fill directional lights (matches the WebGL2 canvas shader feel).
  const keyLen = Math.hypot(0.5, 0.8, 0.6);
  const kx = 0.5 / keyLen;
  const ky = 0.8 / keyLen;
  const kz = 0.6 / keyLen;

  const fillLen = Math.hypot(-0.6, 0.3, -0.5);
  const fx = -0.6 / fillLen;
  const fy = 0.3 / fillLen;
  const fz = -0.5 / fillLen;

  const { positions, normals, indices } = mesh;
  const groups =
    mesh.groups.length > 0
      ? mesh.groups
      : [
          {
            start: 0,
            count: indices.length,
            material: { color: [0.6, 0.65, 0.72, 1] as [number, number, number, number] },
          },
        ];

  let evaluatedPixels = 0;

  for (const group of groups) {
    const [baseR, baseG, baseB, baseA] = group.material.color;
    const end = Math.min(indices.length, group.start + group.count);

    for (let i = group.start; i + 2 < end; i += 3) {
      if (evaluatedPixels >= MAX_PIXEL_EVALUATIONS) break;
      const i0 = indices[i] * 3;
      const i1 = indices[i + 1] * 3;
      const i2 = indices[i + 2] * 3;

      const c0 = transformClip(mvp, positions[i0], positions[i0 + 1], positions[i0 + 2]);
      const c1 = transformClip(mvp, positions[i1], positions[i1 + 1], positions[i1 + 2]);
      const c2 = transformClip(mvp, positions[i2], positions[i2 + 1], positions[i2 + 2]);
      if (c0[3] <= 0 || c1[3] <= 0 || c2[3] <= 0) continue;

      const x0 = ((c0[0] / c0[3]) * 0.5 + 0.5) * width;
      const y0 = (0.5 - (c0[1] / c0[3]) * 0.5) * height;
      const z0 = c0[2] / c0[3];

      const x1 = ((c1[0] / c1[3]) * 0.5 + 0.5) * width;
      const y1 = (0.5 - (c1[1] / c1[3]) * 0.5) * height;
      const z1 = c1[2] / c1[3];

      const x2 = ((c2[0] / c2[3]) * 0.5 + 0.5) * width;
      const y2 = (0.5 - (c2[1] / c2[3]) * 0.5) * height;
      const z2 = c2[2] / c2[3];

      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (Math.abs(area) < 1e-4) continue;
      const invArea = 1 / area;

      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
      const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
      const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));
      if (minX > maxX || minY > maxY) continue;
      evaluatedPixels += (maxX - minX + 1) * (maxY - minY + 1);

      const n0 = transformNormal(model, normals[i0], normals[i0 + 1], normals[i0 + 2]);
      const n1 = transformNormal(model, normals[i1], normals[i1 + 1], normals[i1 + 2]);
      const n2 = transformNormal(model, normals[i2], normals[i2 + 1], normals[i2 + 2]);

      const aByte = Math.round(Math.max(0, Math.min(1, baseA)) * 255);

      for (let py = minY; py <= maxY; py++) {
        const cyPix = py + 0.5;
        for (let px = minX; px <= maxX; px++) {
          const cxPix = px + 0.5;
          const w0 =
            ((x1 - cxPix) * (y2 - cyPix) - (y1 - cyPix) * (x2 - cxPix)) * invArea;
          const w1 =
            ((x2 - cxPix) * (y0 - cyPix) - (y2 - cyPix) * (x0 - cxPix)) * invArea;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;

          const z = w0 * z0 + w1 * z1 + w2 * z2;
          const idx = py * width + px;
          if (z >= depth[idx]) continue;
          depth[idx] = z;

          let nx = w0 * n0[0] + w1 * n1[0] + w2 * n2[0];
          let ny = w0 * n0[1] + w1 * n1[1] + w2 * n2[1];
          let nz = w0 * n0[2] + w1 * n1[2] + w2 * n2[2];
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen;
          ny /= nLen;
          nz /= nLen;

          const key = Math.max(0, nx * kx + ny * ky + nz * kz);
          const fill = Math.max(0, nx * fx + ny * fy + nz * fz);
          const hemi = ny * 0.5 + 0.5;
          const shade = 0.24 + 0.14 * hemi + 0.58 * key + 0.18 * fill;

          const p = idx * 4;
          data[p] = Math.min(255, Math.round(baseR * shade * 255));
          data[p + 1] = Math.min(255, Math.round(baseG * shade * 255));
          data[p + 2] = Math.min(255, Math.round(baseB * shade * 255));
          data[p + 3] = aByte;
        }
      }
    }
  }

  return { width, height, data };
}

export async function renderModelPng(
  bytes: Uint8Array,
  options: ModelRenderOptions = {},
): Promise<Uint8Array> {
  const mesh = await parseModelBytes(bytes, options.format);
  return encodePng(rasterizeMesh(mesh, options));
}

/**
 * Renders a 2x2 multi-angle sheet (isometric, front, right, top) on a light
 * neutral canvas so an agent or user can inspect all sides in one image.
 */
export async function renderModelSheetPng(
  bytes: Uint8Array,
  options: { format?: ModelFormat; cellSize?: number; maxTriangles?: number } = {},
): Promise<Uint8Array> {
  const mesh = await parseModelBytes(bytes, options.format);
  const cell = Math.max(120, Math.min(512, Math.round(options.cellSize ?? 320)));
  const gap = 2;
  const width = cell * 2 + gap;
  const height = cell * 2 + gap;
  const data = new Uint8ClampedArray(width * height * 4);

  // Neutral background (#f4f4f5) with subtle divider (#d4d4d8)
  for (let y = 0; y < height; y++) {
    const isRowGap = y >= cell && y < cell + gap;
    for (let x = 0; x < width; x++) {
      const isColGap = x >= cell && x < cell + gap;
      const p = (y * width + x) * 4;
      const v = isRowGap || isColGap ? 212 : 244;
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = isRowGap || isColGap ? 216 : 245;
      data[p + 3] = 255;
    }
  }

  const views: Array<{ view: ModelViewPreset; col: number; row: number }> = [
    { view: "iso", col: 0, row: 0 },
    { view: "front", col: 1, row: 0 },
    { view: "right", col: 0, row: 1 },
    { view: "top", col: 1, row: 1 },
  ];

  for (const { view, col, row } of views) {
    const tile = rasterizeMesh(mesh, {
      view,
      width: cell,
      height: cell,
      maxTriangles: options.maxTriangles,
    });
    const ox = col * (cell + gap);
    const oy = row * (cell + gap);
    for (let y = 0; y < cell; y++) {
      for (let x = 0; x < cell; x++) {
        const sp = (y * cell + x) * 4;
        const a = tile.data[sp + 3];
        if (a === 0) continue;
        const dp = ((oy + y) * width + (ox + x)) * 4;
        const alpha = a / 255;
        const inv = 1 - alpha;
        data[dp] = Math.round(tile.data[sp] * alpha + data[dp] * inv);
        data[dp + 1] = Math.round(tile.data[sp + 1] * alpha + data[dp + 1] * inv);
        data[dp + 2] = Math.round(tile.data[sp + 2] * alpha + data[dp + 2] * inv);
        data[dp + 3] = 255;
      }
    }
  }

  return encodePng({ width, height, data });
}
