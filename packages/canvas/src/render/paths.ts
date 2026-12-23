import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import { type FillPath, isConvex, polygonBounds } from "./vector.ts";
import {
  type CanvasGpu,
  flushPending,
  type Rgba,
  setColor,
  useProgram,
} from "./webgl.ts";

const PATH_VERTEX = `
layout(location = 0) in vec2 a_world;
uniform vec2 u_offset;
void main() {
  gl_Position = screenToClip(worldToScreen(a_world + u_offset));
}
`;

const PATH_FRAGMENT = `
uniform vec4 u_color;
out vec4 outColor;
void main() {
  outColor = u_color;
}
`;

interface PathMesh {
  vao: WebGLVertexArrayObject;
  /** Vertices of the ring fans, which the covering quad follows. */
  fanVertices: number;
  convex: boolean;
}

function pathMesh(gpu: CanvasGpu, path: FillPath): PathMesh | null {
  const cached = gpu.resources.objects.get(path) as PathMesh | undefined;
  if (cached) return cached;
  const rings = path.rings.filter((ring) => ring.length >= 3);
  if (rings.length === 0) return null;

  const fanVertices = rings.reduce((sum, ring) => sum + (ring.length - 2) * 3, 0);
  const data = new Float32Array((fanVertices + 6) * 2);
  let offset = 0;
  for (const ring of rings) {
    const origin = ring[0];
    for (let i = 1; i < ring.length - 1; i++) {
      data[offset++] = origin.x;
      data[offset++] = origin.y;
      data[offset++] = ring[i].x;
      data[offset++] = ring[i].y;
      data[offset++] = ring[i + 1].x;
      data[offset++] = ring[i + 1].y;
    }
  }
  const { x: x0, y: y0, width, height } = polygonBounds(rings);
  const x1 = x0 + width;
  const y1 = y0 + height;
  data.set([x0, y0, x1, y0, x0, y1, x0, y1, x1, y0, x1, y1], offset);

  const { gl } = gpu;
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  if (!vao || !buffer) throw new Error("Path buffer allocation failed");
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
  gl.bindVertexArray(null);
  const mesh = { vao, fanVertices, convex: rings.length === 1 && isConvex(rings[0]) };
  gpu.resources.objects.set(path, mesh);
  return mesh;
}

function bindPath(gpu: CanvasGpu, mesh: PathMesh, at: CanvasPoint) {
  flushPending(gpu);
  const program = useProgram(gpu, "vectorPath", PATH_VERTEX, PATH_FRAGMENT);
  gpu.gl.uniform2f(program.uniform("u_offset"), at.x, at.y);
  gpu.gl.bindVertexArray(mesh.vao);
  return program;
}

/** Marks the bound path in the stencil and lets only the marked pixels through. */
function stencilPath(gpu: CanvasGpu, path: FillPath, mesh: PathMesh) {
  const { gl } = gpu;
  gl.enable(gl.STENCIL_TEST);
  gl.colorMask(false, false, false, false);
  gl.stencilFunc(gl.ALWAYS, 1, 0xff);
  if (path.rule === "union") {
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  } else {
    gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
    gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
  }
  gl.drawArrays(gl.TRIANGLES, 0, mesh.fanVertices);
  gl.colorMask(true, true, true, true);
  gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
}

/** Fills the path moved by `at`. Its mesh stays on the GPU as long as the path object lives, so reuse the object. */
export function fillPath(gpu: CanvasGpu, path: FillPath, at: CanvasPoint, color: Rgba) {
  if (color[3] <= 0) return;
  const mesh = pathMesh(gpu, path);
  if (!mesh) return;
  const { gl } = gpu;
  const program = bindPath(gpu, mesh, at);
  setColor(gpu, program.uniform("u_color"), color);
  // Without the stencil overlapping pieces are painted twice, which only shows when translucent.
  if (mesh.convex || (path.rule === "union" && color[3] >= 1)) {
    gl.drawArrays(gl.TRIANGLES, 0, mesh.fanVertices);
  } else {
    stencilPath(gpu, path, mesh);
    gl.stencilOp(gl.ZERO, gl.ZERO, gl.ZERO);
    gl.drawArrays(gl.TRIANGLES, mesh.fanVertices, 6);
    gl.disable(gl.STENCIL_TEST);
  }
  gl.bindVertexArray(null);
}

/** Shows only what `draw` paints inside the path moved by `at`, or outside it; `draw` must not fill paths itself. */
export function clipToPath(
  gpu: CanvasGpu,
  path: FillPath,
  at: CanvasPoint,
  draw: () => void,
  side: "inside" | "outside" = "inside",
) {
  const mesh = pathMesh(gpu, path);
  if (!mesh) return;
  const { gl } = gpu;
  bindPath(gpu, mesh, at);
  stencilPath(gpu, path, mesh);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
  if (side === "outside") gl.stencilFunc(gl.EQUAL, 0, 0xff);
  gl.bindVertexArray(null);
  draw();

  bindPath(gpu, mesh, at);
  gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
  gl.colorMask(false, false, false, false);
  gl.stencilOp(gl.ZERO, gl.ZERO, gl.ZERO);
  gl.drawArrays(gl.TRIANGLES, mesh.fanVertices, 6);
  gl.colorMask(true, true, true, true);
  gl.disable(gl.STENCIL_TEST);
  gl.bindVertexArray(null);
}
