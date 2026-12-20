import type { Mesh } from "./mesh.ts";
import { type ModelFormat, parseModelBytes, sniffModelFormat } from "./render.ts";

export type Vec3Tuple = [number, number, number];

export interface ModelSliceQuery {
  axis: "x" | "y" | "z";
  at: number;
}

export interface ModelRayQuery {
  origin: Vec3Tuple;
  direction: Vec3Tuple;
}

export interface ModelMeasureQuery {
  from: Vec3Tuple;
  to: Vec3Tuple;
}

export interface ModelInspectOptions {
  format?: ModelFormat;
  slice?: ModelSliceQuery;
  ray?: ModelRayQuery;
  measure?: ModelMeasureQuery;
}

export interface ModelInspection {
  format: ModelFormat;
  units: "meters" | "unknown";
  bounds: {
    min: Vec3Tuple;
    max: Vec3Tuple;
    size: Vec3Tuple;
    center: Vec3Tuple;
    diagonal: number;
  };
  stats: {
    vertices: number;
    triangles: number;
    groups: number;
    surfaceArea: number;
    volume: number;
  };
  slice?: {
    axis: "x" | "y" | "z";
    at: number;
    hitCount: number;
    min: Vec3Tuple;
    max: Vec3Tuple;
    size: Vec3Tuple;
  } | null;
  ray?: {
    origin: Vec3Tuple;
    direction: Vec3Tuple;
    hits: Array<{ distance: number; point: Vec3Tuple }>;
    span: number | null;
  };
  measure?: {
    from: Vec3Tuple;
    to: Vec3Tuple;
    delta: Vec3Tuple;
    distance: number;
  };
}

const round = (n: number) => Math.round(n * 10000) / 10000;
const round3 = (v: Vec3Tuple): Vec3Tuple => [round(v[0]), round(v[1]), round(v[2])];

function computeSurfaceAndVolume(mesh: Mesh): { surfaceArea: number; volume: number } {
  const { positions, indices } = mesh;
  let area = 0;
  let signedVolume = 0;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;

    const ax = positions[a];
    const ay = positions[a + 1];
    const az = positions[a + 2];
    const bx = positions[b];
    const by = positions[b + 1];
    const bz = positions[b + 2];
    const cx = positions[c];
    const cy = positions[c + 1];
    const cz = positions[c + 2];

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;

    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    area += 0.5 * Math.hypot(crx, cry, crz);

    // Signed volume of tetrahedron (0, a, b, c)
    signedVolume +=
      (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) /
      6;
  }

  return {
    surfaceArea: round(area),
    volume: round(Math.abs(signedVolume)),
  };
}

function sliceMesh(mesh: Mesh, query: ModelSliceQuery) {
  const axisIdx = query.axis === "x" ? 0 : query.axis === "y" ? 1 : 2;
  const { positions, indices } = mesh;
  const min: Vec3Tuple = [Infinity, Infinity, Infinity];
  const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
  let hits = 0;

  const recordPoint = (x: number, y: number, z: number) => {
    hits++;
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  };

  const testEdge = (ia: number, ib: number) => {
    const a: Vec3Tuple = [positions[ia], positions[ia + 1], positions[ia + 2]];
    const b: Vec3Tuple = [positions[ib], positions[ib + 1], positions[ib + 2]];
    const da = a[axisIdx] - query.at;
    const db = b[axisIdx] - query.at;
    if ((da < 0 && db < 0) || (da > 0 && db > 0)) return;
    if (da === 0 && db === 0) {
      recordPoint(a[0], a[1], a[2]);
      recordPoint(b[0], b[1], b[2]);
      return;
    }
    const t = da / (da - db);
    recordPoint(
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    );
  };

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;
    testEdge(i0, i1);
    testEdge(i1, i2);
    testEdge(i2, i0);
  }

  if (hits === 0) return null;
  return {
    axis: query.axis,
    at: round(query.at),
    hitCount: hits,
    min: round3(min),
    max: round3(max),
    size: round3([max[0] - min[0], max[1] - min[1], max[2] - min[2]]),
  };
}

function raycastMesh(mesh: Mesh, query: ModelRayQuery) {
  const [ox, oy, oz] = query.origin;
  const dLen = Math.hypot(query.direction[0], query.direction[1], query.direction[2]);
  if (dLen < 1e-12) throw new Error("Ray direction must be non-zero");
  const dx = query.direction[0] / dLen;
  const dy = query.direction[1] / dLen;
  const dz = query.direction[2] / dLen;

  const { positions, indices } = mesh;
  const rawHits: number[] = [];
  const EPS = 1e-7;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;

    const v0x = positions[a];
    const v0y = positions[a + 1];
    const v0z = positions[a + 2];
    const e1x = positions[b] - v0x;
    const e1y = positions[b + 1] - v0y;
    const e1z = positions[b + 2] - v0z;
    const e2x = positions[c] - v0x;
    const e2y = positions[c + 1] - v0y;
    const e2z = positions[c + 2] - v0z;

    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < EPS) continue;

    const invDet = 1 / det;
    const tx = ox - v0x;
    const ty = oy - v0y;
    const tz = oz - v0z;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < -EPS || u > 1 + EPS) continue;

    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < -EPS || u + v > 1 + EPS) continue;

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t >= 0) rawHits.push(t);
  }

  rawHits.sort((a, b) => a - b);
  // Deduplicate shared-edge hits within 1e-5
  const deduped: number[] = [];
  for (const t of rawHits) {
    if (deduped.length === 0 || t - deduped[deduped.length - 1] > 1e-5) {
      deduped.push(t);
    }
  }

  const hits = deduped.map((t) => ({
    distance: round(t),
    point: round3([ox + dx * t, oy + dy * t, oz + dz * t]),
  }));

  return {
    origin: round3(query.origin),
    direction: round3([dx, dy, dz]),
    hits,
    span: deduped.length >= 2 ? round(deduped[deduped.length - 1] - deduped[0]) : null,
  };
}

export async function inspectModel(
  bytes: Uint8Array,
  options: ModelInspectOptions = {},
): Promise<ModelInspection> {
  const format = options.format ?? sniffModelFormat(bytes);
  if (!format) throw new Error("Unsupported or unrecognised 3D format");
  const mesh = await parseModelBytes(bytes, format);
  const size: Vec3Tuple = [
    mesh.max[0] - mesh.min[0],
    mesh.max[1] - mesh.min[1],
    mesh.max[2] - mesh.min[2],
  ];
  const center: Vec3Tuple = [
    (mesh.min[0] + mesh.max[0]) * 0.5,
    (mesh.min[1] + mesh.max[1]) * 0.5,
    (mesh.min[2] + mesh.max[2]) * 0.5,
  ];
  const { surfaceArea, volume } = computeSurfaceAndVolume(mesh);

  const result: ModelInspection = {
    format,
    units: format === "obj" ? "unknown" : "meters",
    bounds: {
      min: round3(mesh.min),
      max: round3(mesh.max),
      size: round3(size),
      center: round3(center),
      diagonal: round(Math.hypot(size[0], size[1], size[2])),
    },
    stats: {
      vertices: mesh.positions.length / 3,
      triangles: Math.floor(mesh.indices.length / 3),
      groups: mesh.groups.length || 1,
      surfaceArea,
      volume,
    },
  };

  if (options.slice) {
    result.slice = sliceMesh(mesh, options.slice);
  }
  if (options.ray) {
    result.ray = raycastMesh(mesh, options.ray);
  }
  if (options.measure) {
    const { from, to } = options.measure;
    const delta: Vec3Tuple = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    result.measure = {
      from: round3(from),
      to: round3(to),
      delta: round3(delta),
      distance: round(Math.hypot(delta[0], delta[1], delta[2])),
    };
  }

  return result;
}
