import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import {
  createRenderTexture,
  deleteRenderTexture,
  gaussianBlur,
  type RenderTexture,
} from "./blur.ts";
import { clipToPath, fillPath } from "./paths.ts";
import type { ShapeShadow } from "./shapeGeometry.ts";
import { type FillPath, polygonBounds } from "./vector.ts";
import {
  type CanvasGpu,
  flushPending,
  parseColor,
  resumePass,
  setColor,
  useProgram,
} from "./webgl.ts";

/** Standard deviation in texels: enough for a smooth mask at any zoom. */
const MASK_SIGMA = 3;
/** Deviation of the softest edge that still looks sharp, in device pixels. */
const SHARP_SIGMA = 0.7;
const MAX_MASK_SIZE = 2048;
const MAX_CACHED_TEXELS = 64_000_000;

const SHADOW_VERTEX = `
uniform vec4 u_rect;
out vec2 v_uv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_uv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = screenToClip(worldToScreen(u_rect.xy + corner * u_rect.zw));
}
`;

const SHADOW_FRAGMENT = `
uniform sampler2D u_mask;
uniform vec4 u_color;
in vec2 v_uv;
out vec4 outColor;
void main() {
  outColor = u_color * texture(u_mask, v_uv).r;
}
`;

interface ShadowMask extends RenderTexture {
  x: number;
  y: number;
  /** World units a texel covers. */
  texel: number;
}

function createMask(gpu: CanvasGpu, paths: readonly FillPath[], sigma: number) {
  const { gl, view } = gpu;
  const bounds = polygonBounds(paths.flatMap((path) => path.rings));
  const margin = sigma * 3;
  const x = bounds.x - margin;
  const y = bounds.y - margin;
  const worldWidth = bounds.width + margin * 2;
  const worldHeight = bounds.height + margin * 2;
  const texel = Math.max(
    sigma / MASK_SIGMA,
    Math.max(worldWidth, worldHeight) / MAX_MASK_SIZE,
  );
  const width = Math.ceil(worldWidth / texel);
  const height = Math.ceil(worldHeight / texel);

  flushPending(gpu);
  gl.disable(gl.SCISSOR_TEST);
  const scratch = createRenderTexture(gpu, width, height, "mask");
  const mask = createRenderTexture(gpu, width, height, "mask");
  const stencil = gl.createRenderbuffer();
  if (!stencil) throw new Error("Shadow stencil allocation failed");
  gl.bindRenderbuffer(gl.RENDERBUFFER, stencil);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, width, height);
  gl.framebufferRenderbuffer(
    gl.FRAMEBUFFER,
    gl.DEPTH_STENCIL_ATTACHMENT,
    gl.RENDERBUFFER,
    stencil,
  );
  gl.viewport(0, 0, width, height);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  gpu.view = {
    transform: { scale: 1 / texel, dx: -x / texel, dy: -y / texel },
    screen: { width, height },
    dpr: 1,
  };
  for (const path of paths) fillPath(gpu, path, { x: 0, y: 0 }, [1, 1, 1, 1]);
  gpu.view = view;

  gl.disable(gl.BLEND);
  gaussianBlur(gpu, mask, scratch, [0, 0, width, height], sigma / texel);
  gl.enable(gl.BLEND);
  gl.deleteRenderbuffer(stencil);
  deleteRenderTexture(gpu, scratch);
  resumePass(gpu);
  return { ...mask, x, y, texel };
}

/** Keeps the masks used last, as every size of a shape being resized leaves one behind. */
function shadowMask(gpu: CanvasGpu, key: string, create: () => ShadowMask): ShadowMask {
  const { named } = gpu.resources;
  const masks = (named.get("shadows") as Map<string, ShadowMask>) ?? new Map();
  named.set("shadows", masks);
  const mask = masks.get(key) ?? create();
  masks.delete(key);
  masks.set(key, mask);
  let texels = 0;
  for (const { width, height } of masks.values()) texels += width * height;
  for (const [oldest, { width, height }] of masks) {
    if (texels <= MAX_CACHED_TEXELS || oldest === key) break;
    deleteRenderTexture(gpu, masks.get(oldest) as ShadowMask);
    masks.delete(oldest);
    texels -= width * height;
  }
  return mask;
}

/** Paints the shadow of `paths`, moved by `at`, leaving out what lies under `body`. `key` identifies the paths. */
export function drawShadow(
  gpu: CanvasGpu,
  key: string,
  paths: readonly FillPath[],
  body: FillPath | null,
  at: CanvasPoint,
  shadow: ShapeShadow,
) {
  const color = parseColor(shadow.color);
  if (color[3] <= 0 || !paths.some((path) => path.rings.length > 0)) return;
  const { transform, dpr } = gpu.view;
  const detail = 2 ** Math.ceil(Math.log2(transform.scale * dpr));
  const sigma = Math.max(shadow.blur / 2, SHARP_SIGMA / detail);
  const mask = shadowMask(gpu, `${key}|${sigma}`, () => createMask(gpu, paths, sigma));

  const { gl } = gpu;
  const draw = () => {
    const program = useProgram(gpu, "shadow", SHADOW_VERTEX, SHADOW_FRAGMENT);
    gl.uniform4f(
      program.uniform("u_rect"),
      at.x + shadow.x + mask.x,
      at.y + shadow.y + mask.y,
      mask.width * mask.texel,
      mask.height * mask.texel,
    );
    setColor(gpu, program.uniform("u_color"), color);
    gl.uniform1i(program.uniform("u_mask"), 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, mask.texture);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  flushPending(gpu);
  if (body) clipToPath(gpu, body, at, draw, "outside");
  else draw();
}
