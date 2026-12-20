import { loadMesh } from "#canvas-lib/model/load.ts";
import {
  lookAt,
  multiply,
  perspective,
  rotationX,
  rotationY,
  transformPoint,
  translation,
  type Vec3,
} from "#canvas-lib/model/math.ts";
import type { Mesh } from "#canvas-lib/model/mesh.ts";
import { sameOriginMediaUrl } from "#canvas-lib/render/imageSource.ts";
import { drawRoundedRect, rectQuad } from "#canvas-lib/render/primitives.ts";
import {
  type CanvasGpu,
  parseColor,
  useProgram,
  withScissor,
} from "#canvas-lib/render/webgl.ts";
import type {
  CanvasExtensionHost,
  CanvasPaintHelpers,
  CanvasPoint,
  CanvasPointerGestureHandlers,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";
import { pointInRotatedShape } from "#canvas-lib/runtime/geometry.ts";

const FOV_Y = (45 * Math.PI) / 180;
const INITIAL_PITCH = 0.35;
const RADIANS_PER_PIXEL = 0.01;
const MAX_PITCH = Math.PI / 2 - 0.01;

const meshes = new Map<string, Mesh | "loading" | "error">();

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;

type ModelView = { yaw: number; pitch: number; offset: Vec3; zoom: number };
const activeViews = new Map<string, ModelView>();
const zoomSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function readOffset(raw: unknown): Vec3 {
  if (
    Array.isArray(raw) &&
    raw.length === 3 &&
    raw.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return [raw[0], raw[1], raw[2]];
  }
  return [0, 0, 0];
}

function readZoom(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, raw));
  }
  return 1;
}

function viewFor(shape: CanvasShape): ModelView {
  const active = activeViews.get(shape.id);
  if (active) return active;
  return {
    yaw: typeof shape.data.yaw === "number" ? shape.data.yaw : 0,
    pitch: typeof shape.data.pitch === "number" ? shape.data.pitch : INITIAL_PITCH,
    offset: readOffset(shape.data.offset),
    zoom: readZoom(shape.data.zoom),
  };
}

const SHADOW_SIZE = 1024;

function sharedKeyDirection(
  centerX: number,
  centerY: number,
  screenWidth: number,
  screenHeight: number,
): Vec3 {
  const span = Math.max(screenWidth, screenHeight, 1);
  // Shared light anchored at top-middle of the canvas, slightly in front of the models.
  const lx = (screenWidth * 0.5 - centerX) / span;
  const ly = centerY / span + 0.55;
  const lz = 0.7;
  const len = Math.hypot(lx, ly, lz) || 1;
  return [lx / len, ly / len, lz / len];
}

const MODEL_VERTEX = `
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
uniform mat4 u_mvp;
uniform mat4 u_model;
uniform mat4 u_lightMvp;
out vec3 v_normal;
out vec2 v_uv;
out vec3 v_shadow;
void main() {
  gl_Position = u_mvp * vec4(a_position, 1.0);
  v_normal = (u_model * vec4(a_normal, 0.0)).xyz;
  v_uv = a_uv;
  v_shadow = (u_lightMvp * vec4(a_position, 1.0)).xyz * 0.5 + 0.5;
}
`;

const MODEL_FRAGMENT = `
in vec3 v_normal;
in vec2 v_uv;
in vec3 v_shadow;
uniform vec4 u_color;
uniform vec3 u_keyDir;
uniform sampler2D u_texture;
uniform highp sampler2DShadow u_shadowMap;
uniform float u_textured;
out vec4 outColor;

float shadowFactor(float nDotL) {
  if (
    v_shadow.x <= 0.0 || v_shadow.x >= 1.0 ||
    v_shadow.y <= 0.0 || v_shadow.y >= 1.0 ||
    v_shadow.z >= 1.0
  ) {
    return 1.0;
  }
  float bias = max(0.0015, 0.006 * (1.0 - nDotL));
  float lit = 0.0;
  float texel = 1.0 / ${SHADOW_SIZE}.0;
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      vec2 offset = vec2(float(x), float(y)) * texel;
      lit += texture(u_shadowMap, vec3(v_shadow.xy + offset, v_shadow.z - bias));
    }
  }
  return lit / 9.0;
}

void main() {
  vec3 n = normalize(v_normal);
  if (!gl_FrontFacing) n = -n;
  vec3 key = normalize(u_keyDir);
  vec3 fill = normalize(vec3(-key.x * 0.6, 0.2, 0.65));
  float keyDiffuse = max(dot(n, key), 0.0);
  vec3 light = vec3(1.0, 0.98, 0.95) * 0.92 * keyDiffuse * shadowFactor(keyDiffuse)
    + vec3(0.82, 0.88, 1.0) * 0.28 * max(dot(n, fill), 0.0);
  // Soft hemisphere sky/ground ambient fill so shadowed sides stay readable.
  light += mix(vec3(0.20, 0.20, 0.22), vec3(0.34, 0.36, 0.40), n.y * 0.5 + 0.5);
  vec3 base = u_color.rgb;
  if (u_textured > 0.5) base *= pow(texture(u_texture, v_uv).rgb, vec3(2.2));
  outColor = vec4(pow(base * light, vec3(1.0 / 2.2)), 1.0);
}
`;

const SHADOW_VERTEX = `
layout(location = 0) in vec3 a_position;
uniform mat4 u_lightMvp;
void main() {
  gl_Position = u_lightMvp * vec4(a_position, 1.0);
}
`;

const SHADOW_FRAGMENT = `
out vec4 outColor;
void main() {
  outColor = vec4(1.0);
}
`;

interface MeshBuffers {
  vao: WebGLVertexArrayObject;
  count: number;
}

function modelSource(shape: CanvasShape) {
  const src = typeof shape.data.src === "string" ? shape.data.src : "";
  if (!src || typeof window === "undefined") return src;
  try {
    return sameOriginMediaUrl(src);
  } catch {
    return src;
  }
}

function meshFor(src: string, helpers: CanvasPaintHelpers) {
  if (!src) return "error";
  const cached = meshes.get(src);
  if (cached) return cached;
  meshes.set(src, "loading");
  loadMesh(src).then(
    (mesh) => {
      meshes.set(src, mesh);
      helpers.invalidate();
    },
    () => meshes.set(src, "error"),
  );
  return "loading";
}

function vertexBuffer(
  gl: WebGL2RenderingContext,
  location: number,
  data: Float32Array,
  size = 3,
) {
  const buffer = gl.createBuffer();
  if (!buffer) throw new Error("createBuffer failed");
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
}

function meshBuffers(gpu: CanvasGpu, mesh: Mesh): MeshBuffers {
  const cached = gpu.resources.objects.get(mesh);
  if (cached) return cached as MeshBuffers;
  const { gl } = gpu;
  const vao = gl.createVertexArray();
  const indices = gl.createBuffer();
  if (!vao || !indices) throw new Error("Mesh buffer allocation failed");
  gl.bindVertexArray(vao);
  vertexBuffer(gl, 0, mesh.positions);
  vertexBuffer(gl, 1, mesh.normals);
  vertexBuffer(gl, 2, mesh.uvs, 2);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const buffers = { vao, count: mesh.indices.length };
  gpu.resources.objects.set(mesh, buffers);
  return buffers;
}

type ShadowTarget = { framebuffer: WebGLFramebuffer; depth: WebGLTexture };

function shadowTarget(gpu: CanvasGpu): ShadowTarget {
  const cached = gpu.resources.named.get("model-shadow");
  if (cached) return cached as ShadowTarget;
  const { gl } = gpu;
  const framebuffer = gl.createFramebuffer();
  const depth = gl.createTexture();
  if (!framebuffer || !depth) throw new Error("Shadow target allocation failed");
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.DEPTH_COMPONENT24,
    SHADOW_SIZE,
    SHADOW_SIZE,
    0,
    gl.DEPTH_COMPONENT,
    gl.UNSIGNED_INT,
    null,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  gl.drawBuffers([gl.NONE]);
  gl.readBuffer(gl.NONE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.activeTexture(gl.TEXTURE0);
  const target = { framebuffer, depth };
  gpu.resources.named.set("model-shadow", target);
  return target;
}

function lightMatrix(mesh: Mesh, keyDir: Vec3, offset: Vec3) {
  const { radius } = framing(mesh);
  const extent = radius * 1.05;
  const eye: Vec3 = [
    offset[0] + keyDir[0] * radius * 2,
    offset[1] + keyDir[1] * radius * 2,
    offset[2] + keyDir[2] * radius * 2,
  ];
  const view = lookAt(eye, offset, [0, 1, 0]);
  const near = radius * 0.5;
  const far = radius * 3.6;
  const proj = new Float32Array(16);
  proj[0] = 1 / extent;
  proj[5] = 1 / extent;
  proj[10] = -2 / (far - near);
  proj[14] = -(far + near) / (far - near);
  proj[15] = 1;
  return multiply(proj, view);
}

function renderShadowMap(
  gpu: CanvasGpu,
  mesh: Mesh,
  buffers: MeshBuffers,
  lightMvp: Float32Array,
) {
  const { gl } = gpu;
  const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const previousViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
  const target = shadowTarget(gpu);
  const program = useProgram(gpu, "model-shadow", SHADOW_VERTEX, SHADOW_FRAGMENT);
  gl.uniformMatrix4fv(program.uniform("u_lightMvp"), false, lightMvp);
  gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
  gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
  gl.disable(gl.SCISSOR_TEST);
  gl.depthMask(true);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  gl.bindVertexArray(buffers.vao);
  gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
  gl.bindVertexArray(null);
  gl.disable(gl.DEPTH_TEST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer);
  gl.viewport(
    previousViewport[0],
    previousViewport[1],
    previousViewport[2],
    previousViewport[3],
  );
  return target;
}

function fallbackWhiteTexture(gpu: CanvasGpu): WebGLTexture {
  const cached = gpu.resources.named.get("model-white");
  if (cached) return cached as WebGLTexture;
  const { gl } = gpu;
  const texture = gl.createTexture();
  if (!texture) throw new Error("createTexture failed");
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([255, 255, 255, 255]),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gpu.resources.named.set("model-white", texture);
  return texture;
}

function materialTexture(gpu: CanvasGpu, image: ImageBitmap): WebGLTexture {
  const cached = gpu.resources.objects.get(image);
  if (cached) return cached as WebGLTexture;
  const { gl } = gpu;
  const texture = gl.createTexture();
  if (!texture) throw new Error("createTexture failed");
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gpu.resources.objects.set(image, texture);
  return texture;
}

function framing(mesh: Mesh, aspect = 1) {
  const halfX = (mesh.max[0] - mesh.min[0]) * 0.5;
  const halfY = (mesh.max[1] - mesh.min[1]) * 0.5;
  const halfZ = (mesh.max[2] - mesh.min[2]) * 0.5;
  const radius = Math.hypot(halfX, halfY, halfZ) || 1;
  const horizRadius = Math.hypot(halfX, halfZ) || radius;
  const center: Vec3 = [
    (mesh.min[0] + mesh.max[0]) / 2,
    (mesh.min[1] + mesh.max[1]) / 2,
    (mesh.min[2] + mesh.max[2]) / 2,
  ];
  const halfTanY = Math.tan(FOV_Y / 2);
  const safeAspect = aspect > 0 ? aspect : 1;
  const distY = halfY / halfTanY + horizRadius;
  const distX = horizRadius / (halfTanY * safeAspect) + horizRadius;
  return { center, radius, distance: Math.max(distY, distX) * 1.08 };
}

function modelMatrices(mesh: Mesh, aspect: number, view3d: ModelView) {
  const { center, distance } = framing(mesh, aspect);
  const camDistance = distance / view3d.zoom;
  const recenter = translation(-center[0], -center[1], -center[2]);
  const rotated = multiply(
    rotationX(view3d.pitch),
    multiply(rotationY(view3d.yaw), recenter),
  );
  const [ox, oy, oz] = view3d.offset;
  const model =
    ox !== 0 || oy !== 0 || oz !== 0
      ? multiply(translation(ox, oy, oz), rotated)
      : rotated;
  const proj = perspective(FOV_Y, aspect, 0.01, Math.max(distance, camDistance) * 100);
  const view = lookAt([0, 0, camDistance], [0, 0, 0], [0, 1, 0]);
  return { model, mvp: multiply(proj, multiply(view, model)) };
}

function paintModel(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const { gl } = gpu;
  const { screen } = gpu.view;
  const x = shape.frame.x * helpers.scale + helpers.dx;
  const y = shape.frame.y * helpers.scale + helpers.dy;
  const width = shape.frame.width * helpers.scale;
  const height = shape.frame.height * helpers.scale;
  if (width <= 0 || height <= 0) return;

  const mesh = meshFor(modelSource(shape), helpers);
  if (typeof mesh === "string") {
    drawRoundedRect(gpu, rectQuad(x, y, width, height), {
      fill: parseColor(helpers.color("--canvas-handle-bg")),
      radius: 8 * helpers.scale,
    });
    return;
  }

  const view3d = viewFor(shape);
  const { model, mvp } = modelMatrices(mesh, width / height, view3d);
  const place = new Float32Array(16);
  place[0] = width / screen.width;
  place[5] = height / screen.height;
  place[10] = 1;
  place[12] = ((x + width / 2) / screen.width) * 2 - 1;
  place[13] = 1 - ((y + height / 2) / screen.height) * 2;
  place[15] = 1;

  const buffers = meshBuffers(gpu, mesh);
  const keyDir = sharedKeyDirection(
    x + width * 0.5,
    y + height * 0.5,
    screen.width,
    screen.height,
  );
  const lightMvp = multiply(lightMatrix(mesh, keyDir, view3d.offset), model);
  const shadow = renderShadowMap(gpu, mesh, buffers, lightMvp);

  const program = useProgram(gpu, "model", MODEL_VERTEX, MODEL_FRAGMENT);
  gl.uniformMatrix4fv(program.uniform("u_mvp"), false, multiply(place, mvp));
  gl.uniformMatrix4fv(program.uniform("u_model"), false, model);
  gl.uniformMatrix4fv(program.uniform("u_lightMvp"), false, lightMvp);
  gl.uniform3fv(program.uniform("u_keyDir"), keyDir);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, shadow.depth);
  gl.uniform1i(program.uniform("u_shadowMap"), 1);
  withScissor(gpu, { x, y, width, height }, () => {
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.bindVertexArray(buffers.vao);
    const white = fallbackWhiteTexture(gpu);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(program.uniform("u_texture"), 0);
    for (const group of mesh.groups) {
      const { color, image } = group.material;
      gl.uniform4fv(program.uniform("u_color"), color);
      gl.uniform1f(program.uniform("u_textured"), image ? 1 : 0);
      gl.bindTexture(gl.TEXTURE_2D, image ? materialTexture(gpu, image) : white);
      gl.drawElements(gl.TRIANGLES, group.count, gl.UNSIGNED_INT, group.start * 4);
    }
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  });
}

function rayHitMesh(shape: CanvasShape, mesh: Mesh, point: CanvasPoint): Vec3 | null {
  const { frame } = shape;
  const aspect = frame.width / frame.height;
  const ndcX = ((point.x - frame.x) / frame.width) * 2 - 1;
  const ndcY = 1 - ((point.y - frame.y) / frame.height) * 2;
  const tan = Math.tan(FOV_Y / 2);
  const { center, distance } = framing(mesh, aspect);
  const view = viewFor(shape);
  const camDistance = distance / view.zoom;
  const [ox, oy, oz] = view.offset;
  const inverse = multiply(rotationY(-view.yaw), rotationX(-view.pitch));

  const o: Vec3 = [0, 0, 0];
  const d: Vec3 = [0, 0, 0];
  transformPoint(inverse, -ox, -oy, camDistance - oz, o);
  transformPoint(inverse, ndcX * tan * aspect, ndcY * tan, -1, d);
  for (let axis = 0; axis < 3; axis++) o[axis] += center[axis];

  let near = -Infinity;
  let far = Infinity;
  for (let axis = 0; axis < 3; axis++) {
    const inv = 1 / d[axis];
    const a = (mesh.min[axis] - o[axis]) * inv;
    const b = (mesh.max[axis] - o[axis]) * inv;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  if (far < Math.max(near, 0)) return null;

  const { positions, indices } = mesh;
  let bestT = Infinity;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;
    const e1x = positions[b] - positions[a];
    const e1y = positions[b + 1] - positions[a + 1];
    const e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a];
    const e2y = positions[c + 1] - positions[a + 1];
    const e2z = positions[c + 2] - positions[a + 2];
    const px = d[1] * e2z - d[2] * e2y;
    const py = d[2] * e2x - d[0] * e2z;
    const pz = d[0] * e2y - d[1] * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;
    const tx = o[0] - positions[a];
    const ty = o[1] - positions[a + 1];
    const tz = o[2] - positions[a + 2];
    const u = (tx * px + ty * py + tz * pz) / det;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) / det;
    if (t > 0 && t < bestT) bestT = t;
  }
  if (!Number.isFinite(bestT)) return null;
  return [o[0] + d[0] * bestT, o[1] + d[1] * bestT, o[2] + d[2] * bestT];
}

function hitTestModel(shape: CanvasShape, point: CanvasPoint) {
  if (!pointInRotatedShape(point, shape.frame)) return null;
  const mesh = meshes.get(modelSource(shape));
  return typeof mesh === "object" && rayHitMesh(shape, mesh, point) !== null
    ? "model"
    : "body";
}

function grabModel(
  shape: CanvasShape,
  host: CanvasExtensionHost,
  _region: string,
  point?: CanvasPoint,
  event?: PointerEvent,
): CanvasPointerGestureHandlers {
  const initial = viewFor(shape);
  const view: ModelView = {
    yaw: initial.yaw,
    pitch: initial.pitch,
    offset: [...initial.offset],
    zoom: initial.zoom,
  };
  activeViews.set(shape.id, view);

  const panMode = Boolean(event?.shiftKey);
  const aspect = shape.frame.width / Math.max(1, shape.frame.height);
  const mesh = meshes.get(modelSource(shape));
  const meshFraming = typeof mesh === "object" ? framing(mesh, aspect) : null;
  let pivotRel: Vec3 | null = null;
  let pivotWorld: Vec3 | null = null;
  if (!panMode && typeof mesh === "object" && meshFraming && point) {
    const hit = rayHitMesh(shape, mesh, point);
    if (hit) {
      const { center } = meshFraming;
      pivotRel = [hit[0] - center[0], hit[1] - center[1], hit[2] - center[2]];
      const rot0 = multiply(rotationX(view.pitch), rotationY(view.yaw));
      const rotated0: Vec3 = [0, 0, 0];
      transformPoint(rot0, pivotRel[0], pivotRel[1], pivotRel[2], rotated0);
      pivotWorld = [
        rotated0[0] + view.offset[0],
        rotated0[1] + view.offset[1],
        rotated0[2] + view.offset[2],
      ];
    }
  }

  let last: CanvasPoint | null = null;
  let moved = false;
  return {
    onMove: ({ screen }, ctx) => {
      if (last) {
        const dx = screen.x - last.x;
        const dy = screen.y - last.y;
        if (panMode && meshFraming) {
          const zDepth = Math.max(
            meshFraming.radius * 0.25,
            meshFraming.distance / view.zoom - view.offset[2],
          );
          const screenHeight = Math.max(1, shape.frame.height * ctx.viewportScale());
          const worldPerPx = (2 * zDepth * Math.tan(FOV_Y / 2)) / screenHeight;
          view.offset[0] += dx * worldPerPx;
          view.offset[1] -= dy * worldPerPx;
        } else {
          view.yaw += dx * RADIANS_PER_PIXEL;
          view.pitch = Math.max(
            -MAX_PITCH,
            Math.min(MAX_PITCH, view.pitch + dy * RADIANS_PER_PIXEL),
          );
          if (pivotRel && pivotWorld) {
            const rot = multiply(rotationX(view.pitch), rotationY(view.yaw));
            const rotated: Vec3 = [0, 0, 0];
            transformPoint(rot, pivotRel[0], pivotRel[1], pivotRel[2], rotated);
            view.offset = [
              pivotWorld[0] - rotated[0],
              pivotWorld[1] - rotated[1],
              pivotWorld[2] - rotated[2],
            ];
          }
        }
        moved = true;
      }
      last = screen;
    },
    onEnd: () => {
      activeViews.delete(shape.id);
      if (moved) {
        const round4 = (n: number) => Math.round(n * 10000) / 10000;
        host.updateData(shape.id, {
          yaw: round4(view.yaw),
          pitch: round4(view.pitch),
          offset: [
            round4(view.offset[0]),
            round4(view.offset[1]),
            round4(view.offset[2]),
          ],
        });
      }
    },
    onCancel: () => {
      activeViews.delete(shape.id);
    },
  };
}

function wheelModel(
  shape: CanvasShape,
  host: CanvasExtensionHost,
  event: WheelEvent,
): boolean {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return false;
  // On macOS, Shift+scroll often reports vertical wheel movement in deltaX.
  const delta =
    Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
  if (delta === 0) return true;
  const current = viewFor(shape);
  const view: ModelView = {
    yaw: current.yaw,
    pitch: current.pitch,
    offset: [...current.offset],
    zoom: Math.max(
      MIN_ZOOM,
      Math.min(MAX_ZOOM, current.zoom * Math.exp(-delta * 0.0025)),
    ),
  };
  activeViews.set(shape.id, view);

  const prev = zoomSaveTimers.get(shape.id);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    zoomSaveTimers.delete(shape.id);
    activeViews.delete(shape.id);
    host.updateData(shape.id, {
      zoom: Math.round(view.zoom * 10000) / 10000,
    });
  }, 180);
  zoomSaveTimers.set(shape.id, timer);
  return true;
}

export const CanvasModel = CanvasElement.create({
  name: "model",

  addOptions() {
    return {
      size: { width: 260, height: 220 },
      minSize: { width: 120, height: 100 },
    };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: "transparent" },
      data: { text: "" },
    };
  },

  isValid: (shape) => Boolean(modelSource(shape)),

  addRender() {
    return {
      paint: paintModel,
      hitTest: hitTestModel,
    };
  },

  addBehavior() {
    return {
      transform: { move: true, resize: "box" as const, rotate: false },
      press: (_shape, region, event) =>
        (event?.metaKey || event?.ctrlKey) &&
        (region === "model" || Boolean(event?.shiftKey))
          ? "grab"
          : "drag",
    };
  },

  addEvents() {
    return { grab: grabModel, wheel: wheelModel };
  },

  parseData(data, context) {
    const src = data.src;
    return {
      ...data,
      src:
        typeof src === "string" && src.startsWith("/")
          ? `${context.currentOrigin}${src}`
          : src,
    };
  },
});

export function createModelShape(params: {
  at: { x: number; y: number };
  src: string;
  filename: string;
  origin?: "center" | "top-left";
}): CanvasShape {
  const origin = params.origin ?? "center";
  const size = CanvasModel.defaults.size;
  return {
    id: `shape-${crypto.randomUUID()}`,
    type: "model",
    frame: {
      x: Math.round(origin === "center" ? params.at.x - size.width / 2 : params.at.x),
      y: Math.round(origin === "center" ? params.at.y - size.height / 2 : params.at.y),
      width: size.width,
      height: size.height,
      rotation: 0,
    },
    style: { ...CanvasModel.defaults.style },
    data: { ...CanvasModel.defaults.data, src: params.src, alt: params.filename },
    updatedAt: Date.now(),
  };
}
