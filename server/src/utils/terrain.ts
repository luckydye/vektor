import { MINECRAFT } from "./terrainMinecraft.ts";

const VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

/** The land, which both programs below start with. */
const LAND = `#version 300 es
precision highp float;

uniform vec2 size;     // CSS pixels
uniform float scale;   // device pixels per CSS pixel
uniform float time;
uniform vec3 pointer;  // CSS pixels, and how strongly it is answered to
uniform vec3 color;
uniform int pattern;
uniform int lastPattern;
uniform float changed; // how far the pattern has taken over from the last one
uniform float zoom;
uniform float strength;
uniform float clearing; // how much room the form is given
uniform vec2 heart;     // where a new space comes from
uniform float gather;   // how far the land has been drawn towards it
uniform float wave;     // how far out the wave is that leaves it, far below zero without one
out vec4 result;

const float TURN = 6.2831853;

// The color a pattern paints with, which it may shift.
vec3 tint;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(
    mix(hash(cell), hash(cell + vec2(1, 0)), f.x),
    mix(hash(cell + vec2(0, 1)), hash(cell + vec2(1, 1)), f.x),
    f.y
  );
}

vec3 hueShift(vec3 base, float angle) {
  vec3 grey = vec3(0.57735);
  return clamp(
    base * cos(angle) + cross(grey, base) * sin(angle)
      + grey * dot(grey, base) * (1.0 - cos(angle)),
    0.0, 1.0
  );
}

float nearPointer(vec2 at, float reach) {
  vec2 from = (at - pointer.xy) / reach;
  return pointer.z * exp(-dot(from, from));
}

float ground(vec2 p) {
  vec2 bend = vec2(noise(p * 0.7 + time * 0.035), noise(p * 0.7 + 17.0 - time * 0.03));
  p += bend * 1.6;
  return noise(p) * 0.62 + noise(p * 2.1 + 5.0) * 0.27 + noise(p * 4.3 + 11.0) * 0.11;
}

float heightAt(vec2 at) {
  return ground(at / (330.0 * zoom) + 40.0) + 0.16 * nearPointer(at, 170.0);
}

float ridge(float x, float row) {
  vec2 at = vec2(x, row * 17.0 * zoom);
  float rise = pow(smoothstep(0.3, 0.85, heightAt(at)), 1.5);
  float away = length((at - heart) * vec2(1.0, 1.25));
  float peak = exp(-away * away / 32000.0) * (0.75 + 0.5 * noise(at / vec2(34.0, 26.0)));
  rise = mix(rise, rise * (1.0 - 0.6 * smoothstep(120.0, 560.0, away)) + peak, gather);
  float from = (away - wave) / 95.0;
  rise = rise * smoothstep(-2.2, 0.2, from) + exp(-from * from) * (0.55 + 0.5 * noise(at / 60.0));
  return min(rise, 1.5) / 1.5;
}
`;

/** Writes how far each row of hills rises, a row of pixels each, in two bytes. */
const RIDGES = `${LAND}
void main() {
  float rise = ridge(gl_FragCoord.x, floor(gl_FragCoord.y)) * 255.0;
  result = vec4(floor(rise) / 255.0, fract(rise), 0.0, 1.0);
}`;

const FRAGMENT = `${LAND}
uniform sampler2D risen; // what the program above wrote

float contour(float level, float width) {
  float away = abs(fract(level - 0.5) - 0.5) / fwidth(level);
  return 1.0 - smoothstep(width, width + 1.0, away);
}

float stroke(float away, float width) {
  return 1.0 - smoothstep(width - 0.5, width + 0.5, abs(away));
}

float mapLines(float height) {
  float level = height * 22.0;
  float lines = contour(level, 0.35 * scale) * 0.2;
  lines = max(lines, contour(level / 5.0, 0.6 * scale) * 0.42);
  return lines + 0.09 * smoothstep(0.35, 0.8, height);
}

float contours(vec2 at) {
  return mapLines(heightAt(at));
}

float riseAt(float x, float row) {
  vec2 one = texelFetch(risen, ivec2(int(x), int(row)), 0).xy;
  vec2 two = texelFetch(risen, ivec2(int(x) + 1, int(row)), 0).xy;
  return 142.5 * zoom * mix(one.x + one.y / 255.0, two.x + two.y / 255.0, fract(x));
}

// Rows of hills, the near ones hiding those behind them.
float ridges(vec2 at) {
  float gap = 17.0 * zoom;
  float first = floor(at.y / gap);
  for (int i = 9; i >= 0; i--) {
    float row = first + float(i);
    float rise = riseAt(at.x, row);
    float over = at.y - row * gap + rise;
    float slope = riseAt(at.x + 1.0, row) - rise;
    float away = over / sqrt(1.0 + slope * slope);
    if (away > -1.5) return stroke(away, 0.8) * (0.15 + 0.36 * rise / (95.0 * zoom));
  }
  return 0.0;
}

// Engraved rings that tick around the form, and meet at one mark now and then.
float compass(vec2 at) {
  vec2 from = at - size * vec2(0.5, 0.5);
  float away = length(from);
  float outer = 150.0 * zoom;
  float inner = outer;
  int ring = -1;
  for (int i = 0; i < 24; i++) {
    inner = outer;
    outer += (24.0 + 34.0 * hash(vec2(i, 4.0))) * zoom;
    if (away < outer) {
      ring = i;
      break;
    }
  }
  if (ring < 0 || away < inner) return 0.0;

  float number = float(ring);
  float wide = outer - inner;
  float clock = time / 1.7 - number * 0.035;
  float beat = fract(clock);
  // It overshoots a little and swings back, as a clock's hand does.
  float tick = 1.0 - exp(-beat * 16.0) * cos(beat * 30.0);
  float steps = floor(clock) - 1.0 + tick;
  float pace = (1.0 + floor(hash(vec2(ring, 9.0)) * 3.0)) * (ring % 2 == 0 ? 1.0 : -1.0);
  float angle = atan(from.x, -from.y) - steps * pace * TURN / 24.0;
  float met = mod(floor(clock), 24.0) == 0.0 ? exp(-beat * 2.0) : 0.0;

  float depth = away - inner;
  int kind = int(floor(hash(vec2(ring, 21.0)) * 5.0));
  float light = 0.0;
  float count = kind == 0 ? 120.0 : kind == 1 ? 48.0 : kind == 2 ? 24.0 : 72.0;
  float place = angle / TURN * count;
  float index = mod(floor(place + 0.5), count);
  float side = (fract(place + 0.5) - 0.5) * TURN / count * away;
  if (kind == 0) {
    float tall = mod(index, 10.0) == 0.0 ? 0.75 : mod(index, 5.0) == 0.0 ? 0.5 : 0.26;
    light = stroke(side, 0.6) * step(1.0 - tall, depth / wide) * (0.3 + tall * 0.5);
  } else if (kind == 1) {
    float dot_ = length(vec2(side, depth - wide * 0.5)) - 3.6;
    light = mod(index, 4.0) == 0.0 ? 1.0 - smoothstep(-0.5, 0.5, dot_) : stroke(dot_, 0.5);
    light *= 0.6;
  } else if (kind == 2) {
    float half_ = (1.0 - depth / wide) * 9.0;
    light = (1.0 - smoothstep(-0.5, 0.5, abs(side) - half_)) * (mod(index, 6.0) == 0.0 ? 0.75 : 0.25);
  } else if (kind == 3) {
    float row = step(0.5, depth / wide);
    light = mod(index + row, 2.0) * step(0.18, depth / wide) * step(depth / wide, 0.82) * 0.3;
  } else {
    for (int i = 0; i < 4; i++) {
      float phase = angle * 36.0 + float(i) * TURN / 8.0;
      float swing = wide * 0.36;
      float slope = cos(phase) * swing * 36.0 / away;
      light += stroke((depth - wide * 0.5 - sin(phase) * swing) / sqrt(1.0 + slope * slope), 0.4) * 0.3;
    }
  }
  light = max(light, stroke(min(depth, wide - depth), 0.5) * 0.28);

  float mark = (fract(angle / TURN + 0.5) - 0.5) * TURN * away;
  float marked = 1.0 - smoothstep(1.5, 2.5, abs(mark));
  tint = mix(color, hueShift(color, -1.2), max(marked, hash(vec2(ring, 33.0)) * 0.6));
  return max(light * (0.75 + met), marked * (0.8 + met)) + nearPointer(at, 130.0) * light * 0.8;
}

// The map on a wall of flaps, which fall over to show the next one.
float flaps(vec2 at) {
  vec2 cell = vec2(66.0, 52.0) * zoom;
  vec2 id = floor(at / cell);
  vec2 middle = (id + 0.5) * cell;
  vec2 inside = at - middle;
  float clock = time / 8.0 + 1.0 - (middle.x + middle.y * 0.5) / 3600.0 - hash(id) * 0.04;
  float next = floor(clock);
  float fall = clamp(fract(clock) * 13.0, 0.0, 1.0);
  fall *= fall;
  float lean = cos(fall * TURN * 0.5);
  float reach = abs(lean) * cell.y * 0.5;
  bool upper = inside.y < 0.0;
  bool onFlap = abs(inside.y) < reach && upper == (lean > 0.0);
  bool old = onFlap ? lean > 0.0 : !upper;
  if (fall >= 1.0) {
    onFlap = false;
    old = false;
  }
  float seenY = onFlap ? inside.y / max(abs(lean), 0.02) : inside.y;
  float map = next - (old ? 1.0 : 0.0);
  vec2 seen = vec2(at.x, middle.y + seenY);
  float height = ground(seen / (330.0 * zoom) + 40.0 + map * vec2(13.0, 29.0));

  vec2 rim = cell * 0.5 - abs(inside);
  float edge = min(min(rim.x, rim.y), abs(inside.y) + 0.5);
  float turning = onFlap ? 1.0 - abs(lean) * 0.6 : 0.0;
  tint = mix(color, hueShift(color, -1.2), max(turning, 0.7 * smoothstep(0.55, 0.8, height)));
  float light = mapLines(height) * 1.7 * smoothstep(0.6, 2.0, edge);
  float card = smoothstep(1.0, 2.0, min(rim.x, rim.y)) * (0.05 + 0.04 * hash(id + 9.0));
  return light + card + turning * 0.2 + card * nearPointer(at, 150.0) * 2.0;
}

const int DIGITS[10] = int[10](
  31599, 11415, 29671, 29647, 23497, 31183, 31215, 29257, 31727, 31695
);

// Three figures of three by five dots each.
float figures(vec2 at, float value) {
  vec2 dot_ = floor(at / 1.5);
  if (dot_.x < 0.0 || dot_.x > 10.0 || dot_.y < 0.0 || dot_.y > 4.0) return 0.0;
  int column = int(dot_.x) % 4;
  if (column == 3) return 0.0;
  int digit = int(mod(floor(value / pow(10.0, 2.0 - floor(dot_.x / 4.0))), 10.0));
  return float((DIGITS[digit] >> (14 - int(dot_.y) * 3 - column)) & 1);
}

// A survey under way: a line passes over and draws what it finds.
float survey(vec2 at) {
  float across = size.x + 260.0;
  float head = mod(time * 120.0, across) - 60.0;
  float behind = mod(head - at.x, across);
  float found = exp(-behind / 620.0);
  float height = heightAt(at);
  float seen = max(found, min(nearPointer(at, 150.0) * 1.3, 1.0));
  float light = mapLines(height) * 2.3 * (0.07 + seen);
  tint = mix(hueShift(color, -1.2), color, smoothstep(0.0, 260.0, behind));

  float grid = 132.0 * zoom;
  vec2 id = floor(at / grid + 0.5);
  vec2 from = at - id * grid;
  float reach = max(abs(from.x), abs(from.y));
  float cross_ = max(stroke(from.x, 0.5), stroke(from.y, 0.5)) * step(reach, 5.0);
  float level = floor(ground(id * grid / (330.0 * zoom) + 40.0) * 999.0);
  light = max(light, max(cross_ * 0.7, figures(from - vec2(8.0, 5.0), level) * 0.8) * (0.15 + seen));

  float line = head - at.x;
  light += stroke(line, 0.8) * 0.9 + step(0.0, line) * exp(-abs(line) / 45.0) * 0.16;
  return light;
}

float slideOf(float strip, float stage) {
  float at = mod(stage, 5.0);
  if (at < 2.0) return 0.0;
  return (floor(hash(vec2(strip, stage)) * 7.0) - 3.0) * 58.0;
}

// The map cut into strips, which slide apart and back into one picture.
float strips(vec2 at) {
  float wide = 70.0 * zoom;
  float strip = floor(at.x / wide);
  float inside = at.x - strip * wide;
  float clock = time / 2.2 - strip * 0.025;
  float stage = floor(clock);
  float moved = 1.0 - pow(1.0 - clamp(fract(clock) * 2.6, 0.0, 1.0), 4.0);
  float slide = mix(slideOf(strip, stage - 1.0), slideOf(strip, stage), moved) * zoom;
  float height = heightAt(at + vec2(0.0, slide));
  float edge = min(inside, wide - inside);
  float apart = smoothstep(0.0, 60.0, abs(slide));
  tint = mix(color, hueShift(color, -1.2), apart * (0.35 + 0.65 * hash(vec2(strip, 5.0))));
  return mapLines(height) * (1.6 + apart * 0.6) * smoothstep(0.6, 2.0, edge)
    + stroke(edge, 0.4) * apart * 0.2;
}

// Lines of a metro that grow out of the icon, stop by stop.
float metro(vec2 at) {
  vec2 middle = size * vec2(0.5, 0.42);
  float unit = 46.0 * zoom;
  vec2 out_ = at - middle;
  float light = 0.0;
  for (int i = 0; i < 16; i++) {
    float number = float(i);
    float heading = floor(number * 0.5) * TURN / 8.0;
    // A line strays no more than 45 degrees, so most of them never come by here.
    if (dot(out_, vec2(cos(heading), sin(heading))) < 0.6 * length(out_) - 30.0) continue;
    float clock = time / 24.0 + hash(vec2(i, 2.0));
    float life = fract(clock);
    float trip = floor(clock);
    float built = life * 2600.0;
    float faded = 1.0 - smoothstep(0.82, 1.0, life);
    float home = number * 0.5;
    float octant = floor(home);
    // The two lines of a direction leave next to each other.
    vec2 here = middle + vec2(-sin(heading), cos(heading)) * (fract(home) - 0.25) * 28.0;
    float off = 0.0;
    float line = 0.0;
    for (int n = 0; n < 9; n++) {
      float seed = hash(vec2(number * 7.0 + float(n), trip + 3.0));
      off = n == 0 ? 0.0 : clamp(off + floor(seed * 3.0) - 1.0, -1.0, 1.0);
      float angle = (octant + off) * TURN / 8.0;
      vec2 way = vec2(cos(angle), sin(angle));
      float whole = unit * (2.0 + floor(fract(seed * 23.0) * 3.0)) * (n == 0 ? 1.6 : 1.0);
      vec2 from = at - here;
      float along = clamp(dot(from, way), 0.0, min(built, whole));
      line = max(line, stroke(length(from - way * along), 1.6) * 0.62);
      if (built < whole) {
        float tip = length(from - way * built);
        line = max(line, exp(-tip * tip / 60.0));
        break;
      }
      built -= whole;
      here += way * whole;
      float stop_ = length(at - here);
      float lit = exp(-built / 90.0);
      if (stop_ < 6.5) line = stroke(stop_ - 4.6, 1.0) * (0.75 + 0.25 * lit);
      line = max(line, stroke(stop_ - 6.0 - built * 0.25, 0.7) * lit * 0.8);
    }
    line *= faded;
    if (line > light) {
      light = line;
      tint = hueShift(color, floor(hash(vec2(i, 8.0)) * 3.0) * -0.6);
    }
  }
  return light * (1.0 + nearPointer(at, 140.0) * 0.6);
}

${MINECRAFT}
// Falling signs, the lowest of each trail the brightest.
float matrix_(vec2 at) {
  vec2 cell = vec2(16.0, 21.0) * zoom;
  vec2 id = floor(at / cell);
  float light = 0.0;
  float head = 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 seed = vec2(id.x, float(i) * 9.0 + 4.0);
    float length_ = 34.0 + 46.0 * hash(seed);
    float fallen = floor(time * (5.0 + 9.0 * hash(seed + 3.0)) + hash(seed + 5.0) * 300.0);
    float behind = mod(fallen - id.y, length_ + 30.0);
    light = max(light, exp(-behind / (length_ * 0.24)));
    if (behind == 0.0) head = 1.0;
  }
  float turn = floor(time * (0.4 + 2.5 * hash(id + 8.0)) + hash(id) * 40.0);
  vec2 dot_ = floor((at - id * cell) / (cell / vec2(7.0, 9.0))) - 1.0;
  if (min(dot_.x, dot_.y) < 0.0 || dot_.x > 4.0 || dot_.y > 6.0) return light * 0.03;
  // Strokes along rows and columns, which look more like writing than loose dots do.
  float across = step(0.52, hash(vec2(dot_.y, turn) + id * 7.0)) * step(mod(dot_.y, 2.0), 0.5);
  float down = step(0.55, hash(vec2(turn, dot_.x + 20.0) + id * 5.0)) * step(mod(dot_.x, 2.0), 0.5);
  float sign_ = max(across, down * step(0.25, hash(vec2(dot_.x, floor(dot_.y / 3.0)) + id + turn)));
  tint = mix(vec3(0.1, 0.78, 0.33), vec3(0.65, 1.0, 0.78), head);
  return max(sign_ * (light * 0.85 + nearPointer(at, 120.0) * 0.4), light * 0.03);
}

const int PIECES[7] = int[7](0x00F0, 0x0660, 0x0270, 0x0360, 0x0630, 0x0470, 0x0170);
const vec3 PIECE_COLORS[7] = vec3[7](
  vec3(0.2, 0.78, 0.9), vec3(0.95, 0.77, 0.2), vec3(0.66, 0.36, 0.85), vec3(0.35, 0.76, 0.38),
  vec3(0.9, 0.3, 0.32), vec3(0.28, 0.45, 0.9), vec3(0.95, 0.55, 0.2)
);

// Pieces come down step by step and turn on the way, onto rows with a gap left in them.
float tetris(vec2 at) {
  float wide = 30.0 * zoom;
  vec2 cell = floor(at / wide);
  vec2 inside = abs(fract(at / wide) - 0.5);
  float rows = floor(size.y / wide);
  int kind = -1;

  float settled = rows - cell.y;
  if (settled < 1.0 + floor(3.0 * noise(vec2(cell.x * 0.35, 2.0)))) {
    if (hash(cell + 3.0) > 0.12)
      kind = int(hash(vec2(floor(cell.x / 2.0), settled)) * 7.0);
  } else {
    float lane = floor(cell.x / 5.0);
    float pace = 1.6 + 1.6 * hash(vec2(lane, 1.0));
    float steps = floor(time * pace + hash(vec2(lane, 2.0)) * 90.0);
    float down = cell.y - steps;
    float number = floor(down / 9.0);
    vec2 seed = vec2(lane, number);
    vec2 place = vec2(cell.x - lane * 5.0 - floor(hash(seed + 4.0) * 2.0), down - number * 9.0);
    if (place.x >= 0.0 && place.x < 4.0 && place.y < 4.0) {
      int turns = int(mod(floor(steps / 5.0) + floor(hash(seed + 9.0) * 4.0), 4.0));
      for (int i = 0; i < turns; i++) place = vec2(place.y, 3.0 - place.x);
      int piece = int(hash(seed) * 7.0);
      if (((PIECES[piece] >> int(place.y * 4.0 + place.x)) & 1) == 1) kind = piece;
    }
  }

  float rim = max(inside.x, inside.y);
  if (kind < 0) return (1.0 - smoothstep(0.02, 0.06, 0.5 - rim)) * (0.05 + nearPointer(at, 150.0) * 0.3);
  vec2 corner = fract(at / wide) - 0.5;
  tint = PIECE_COLORS[kind];
  if (rim > 0.36) tint *= corner.x + corner.y < 0.0 ? 1.25 : 0.68;
  return (1.0 - smoothstep(0.46, 0.48, rim)) * 0.8;
}

// The jump to lightspeed, out of the icon.
float hyperspace(vec2 at) {
  vec2 start = size * vec2(0.5, 0.42);
  start += (pointer.xy - start) * 0.12 * min(pointer.z, 2.0);
  vec2 from = at - start;
  float away = length(from);
  float reach = length(size) * 0.62;
  // Mostly cruising, with a jump now and then.
  float jump = pow(0.5 + 0.5 * sin(time * 0.55 - 1.2), 6.0);
  float light = 0.0;
  for (int i = 0; i < 5; i++) {
    float layer = float(i);
    float lanes = 90.0 + layer * 37.0;
    float lane = (atan(from.y, from.x) / TURN + 0.5) * lanes + layer * 0.31;
    float seed = hash(vec2(mod(floor(lane), lanes), layer));
    float way = fract(seed * 17.0 + time * (0.06 + 0.1 * fract(seed * 91.0)));
    float head = 40.0 + pow(way, 2.2) * reach;
    float tail = head - (4.0 + way * way * 160.0 * zoom) * (1.0 + 5.0 * jump);
    float side = (fract(lane) - 0.5) * TURN / lanes * away;
    float body = smoothstep(tail, head, away) * (1.0 - smoothstep(head, head + 1.5, away));
    light += body * stroke(side, 0.35 + way * 1.2) * smoothstep(0.0, 0.25, way);
  }
  tint = mix(color, hueShift(color, -0.8), smoothstep(0.2, 1.0, away / reach));
  return min(light, 1.0) * 0.95 + jump * 0.12 * exp(-away / 260.0);
}

float drawn(int pattern, vec2 at) {
  tint = color;
  if (pattern == 0) return contours(at);
  if (pattern == 1) return ridges(at);
  if (pattern == 2) return compass(at);
  if (pattern == 3) return flaps(at);
  if (pattern == 4) return survey(at);
  if (pattern == 5) return strips(at);
  if (pattern == 6) return metro(at);
  if (pattern == 7) return minecraft(at);
  if (pattern == 8) return matrix_(at);
  if (pattern == 9) return tetris(at);
  return hyperspace(at);
}

void main() {
  vec2 at = vec2(gl_FragCoord.x, size.y * scale - gl_FragCoord.y) / scale;

  // The next pattern opens in a circle around the icon.
  float rim = length(at - size * vec2(0.5, 0.42)) - changed * length(size) * 0.75;
  int shown = rim < 0.0 ? pattern : lastPattern;
  float away = length((at - heart) * vec2(1.0, 1.25));
  float crest = exp(-pow((away - wave) / 95.0, 2.0));
  // The hills rise with the wave, any other pattern is bent by it.
  float light = drawn(shown, shown == 1 ? at : at - normalize(at - heart + 0.01) * crest * 26.0);
  if (changed < 1.0) {
    float ring = exp(-abs(rim) / 7.0);
    tint = mix(tint, color, ring);
    light = max(light, ring * 0.8);
  }

  vec2 fromForm = (at - size * vec2(0.5, 0.52)) / vec2(300.0, 330.0);
  // A picture keeps more of itself behind the form than lines do.
  bool picture = shown == 7;
  float open = clearing > 0.0
    ? smoothstep(0.55, picture ? 1.3 : 1.7, length(fromForm) / clearing) : 1.0;
  open = mix(open, 1.0, gather);
  float top = smoothstep(52.0, picture ? 90.0 : 190.0, at.y);

  // Only the line drawings need a glow of their own.
  float glow = shown < 2 ? 0.13 * exp(-dot(fromForm, fromForm) * 0.55) : 0.0;
  float alpha = light * mix(picture ? 0.3 : 0.1, 1.0, open) * strength * top + glow * (1.0 + gather);
  // The wave carries light, and leaves clear ground behind.
  tint = mix(tint, vec3(1.0), 0.35 * crest * night);
  alpha = (alpha * (1.0 + 0.9 * crest) + 0.07 * crest) * smoothstep(wave - 200.0, wave - 40.0, away);
  // Breaks up the bands a faint gradient shows in 8 bits.
  alpha = clamp(alpha + (hash(gl_FragCoord.xy) - 0.5) / 128.0, 0.0, 1.0);
  result = vec4(tint * alpha, alpha);
}`;

/** In the order the shader numbers them. */
export const TERRAIN_PATTERNS = [
  "Contours",
  "Ridges",
  "Compass",
  "Flaps",
  "Survey",
  "Strips",
  "Metro",
  "Minecraft",
  "Matrix",
  "Tetris",
  "Hyperspace",
] as const;

export interface TerrainSettings {
  pattern: (typeof TERRAIN_PATTERNS)[number];
  zoom: number;
  speed: number;
  strength: number;
  clearing: number;
  /** How strongly the pattern answers to the pointer. */
  hill: number;
}

export const TERRAIN_DEFAULTS: TerrainSettings = {
  pattern: "Ridges",
  zoom: 1,
  speed: 1,
  strength: 1,
  clearing: 1,
  hill: 1,
};

/** The names, or parts of names, that bring out a pattern of their own. */
const EASTER_EGGS: Partial<Record<TerrainSettings["pattern"], string[]>> = {
  Minecraft: ["minecraft", "creeper", "herobrine", "mojang", "nether"],
  Matrix: ["matrix", "morpheus", "zion", "red pill"],
  Tetris: ["tetris", "tetromino", "tetrominoes"],
  Hyperspace: ["hyperspace", "star wars", "star trek", "nasa", "spacex"],
  Metro: ["metro", "subway", "u bahn", "ubahn", "underground"],
  Flaps: ["airport", "departures", "flughafen"],
  Compass: ["compass", "kompass", "clockwork", "astrolabe"],
  Survey: ["survey", "cartography", "geology", "vermessung"],
};

/** The pattern a name refers to, looking at whole words only. */
export function easterEggFor(name: string): TerrainSettings["pattern"] | undefined {
  const words = ` ${name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .join(" ")} `;
  return TERRAIN_PATTERNS.find((pattern) =>
    EASTER_EGGS[pattern]?.some((reference) => words.includes(` ${reference} `)),
  );
}

/** What the land does as a space comes out of it, in CSS pixels. */
interface TerrainBirth {
  heart: [number, number];
  gather: number;
  wave: number;
}

/** How long the wave takes to leave the land behind, in milliseconds. */
export const TERRAIN_WAVE_MS = 800;

export interface Terrain {
  setSettings: (settings: TerrainSettings) => void;
  setColor: (hex: string) => void;
  /** Draws the land towards a point of the canvas, or lets go of it again. */
  gather: (heart: [number, number] | null) => void;
  /** Sends a wave out from that point, which clears the land. */
  release: () => void;
  destroy: () => void;
}

function rgbOf(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

function createProgram(gl: WebGL2RenderingContext, fragment: string): WebGLProgram {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Could not create a shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  return program;
}

/** Works out the rows of hills once a frame, as every pixel looks at several of them. */
function createRidges(gl: WebGL2RenderingContext) {
  const program = createProgram(gl, RIDGES);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const uniforms = {
    time: uniform("time"),
    zoom: uniform("zoom"),
    pointer: uniform("pointer"),
    heart: uniform("heart"),
    gather: uniform("gather"),
    wave: uniform("wave"),
  };
  const texture = gl.createTexture();
  const target = gl.createFramebuffer();
  let columns = 0;
  let rows = 0;

  return {
    /** Leaves the result bound as the texture to read. */
    draw(
      width: number,
      height: number,
      time: number,
      zoom: number,
      pointer: number[],
      birth: TerrainBirth,
    ) {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const needed = [Math.ceil(width) + 3, Math.ceil(height / (17 * zoom)) + 8];
      if (columns !== needed[0] || rows !== needed[1]) {
        [columns, rows] = needed;
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          columns,
          rows,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        texture,
        0,
      );
      gl.viewport(0, 0, columns, rows);
      gl.useProgram(program);
      gl.uniform1f(uniforms.time, time);
      gl.uniform1f(uniforms.zoom, zoom);
      gl.uniform3fv(uniforms.pointer, pointer);
      gl.uniform2fv(uniforms.heart, birth.heart);
      gl.uniform1f(uniforms.gather, birth.gather);
      gl.uniform1f(uniforms.wave, birth.wave);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    },
    destroy() {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(target);
      gl.deleteProgram(program);
    },
  };
}

/** Draws a pattern that moves slowly and answers to the pointer. */
export function createTerrain(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
  initialColor: string,
  initialSettings: TerrainSettings,
): Terrain {
  const program = createProgram(gl, FRAGMENT);
  const ridges = createRidges(gl);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const uniforms = {
    size: uniform("size"),
    scale: uniform("scale"),
    time: uniform("time"),
    pointer: uniform("pointer"),
    color: uniform("color"),
    pattern: uniform("pattern"),
    lastPattern: uniform("lastPattern"),
    changed: uniform("changed"),
    zoom: uniform("zoom"),
    strength: uniform("strength"),
    clearing: uniform("clearing"),
    night: uniform("night"),
    heart: uniform("heart"),
    gather: uniform("gather"),
    wave: uniform("wave"),
  };

  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const target = {
    color: rgbOf(initialColor),
    pointer: [0, 0, 0],
  };
  const current = {
    color: [...target.color],
    pointer: [...target.pointer],
  };
  let settings = initialSettings;
  const shown = { last: settings.pattern, pattern: settings.pattern, changed: 1 };
  const birth: TerrainBirth = { heart: [0, 0], gather: 0, wave: -1e4 };
  let gathering = 0;
  let released: number | undefined;
  let time = 0;
  let last: number | undefined;
  let frame: number | undefined;

  function approach(values: number[], goals: number[], seconds: number, rate: number) {
    const step = still ? 1 : 1 - Math.exp(-seconds * rate);
    for (let i = 0; i < values.length; i++) values[i] += (goals[i] - values[i]) * step;
  }

  function draw(now: number) {
    // A tab that was hidden goes on from where it was.
    const seconds = Math.min((now - (last ?? now)) / 1000, 0.1);
    last = now;
    time += seconds * settings.speed;
    approach(current.color, target.color, seconds, 5);
    approach(current.pointer, target.pointer, seconds, 4);

    shown.changed = still ? 1 : Math.min(shown.changed + seconds / 0.9, 1);
    // A change is seen through before the next one begins.
    if (shown.changed === 1 && shown.pattern !== settings.pattern) {
      shown.last = shown.pattern;
      shown.pattern = settings.pattern;
      shown.changed = still ? 1 : 0;
    }

    const gathered = [birth.gather];
    approach(gathered, [gathering], seconds, 6);
    birth.gather = gathered[0];
    if (released !== undefined) {
      const passed = Math.min((now - released) / TERRAIN_WAVE_MS, 1);
      const [x, y] = birth.heart;
      const reach = Math.hypot(
        Math.max(x, canvas.clientWidth - x),
        Math.max(y, canvas.clientHeight - y) * 1.25,
      );
      // Quick to leave, slower the further it gets.
      birth.wave = (1 - (1 - passed) ** 1.35) * (reach + 270) - 120;
    }

    const scale = Math.min(window.devicePixelRatio, 2);
    const width = Math.round(canvas.clientWidth * scale);
    const height = Math.round(canvas.clientHeight * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const [x, y, raised] = current.pointer;
    const pointer = [x, y, raised * settings.hill];
    if (shown.pattern === "Ridges" || shown.last === "Ridges") {
      ridges.draw(width / scale, height / scale, time, settings.zoom, pointer, birth);
    }

    gl.useProgram(program);
    gl.viewport(0, 0, width, height);
    gl.uniform2f(uniforms.size, width / scale, height / scale);
    gl.uniform1f(uniforms.scale, scale);
    gl.uniform1f(uniforms.time, time);
    gl.uniform3fv(uniforms.pointer, pointer);
    gl.uniform1i(uniforms.pattern, TERRAIN_PATTERNS.indexOf(shown.pattern));
    gl.uniform1i(uniforms.lastPattern, TERRAIN_PATTERNS.indexOf(shown.last));
    gl.uniform1f(uniforms.changed, 1 - (1 - shown.changed) ** 3);
    gl.uniform1f(uniforms.zoom, settings.zoom);
    gl.uniform1f(uniforms.strength, settings.strength);
    gl.uniform1f(uniforms.clearing, settings.clearing);
    gl.uniform1f(uniforms.night, getComputedStyle(canvas).colorScheme === "dark" ? 1 : 0);
    gl.uniform3fv(uniforms.color, current.color);
    gl.uniform2fv(uniforms.heart, birth.heart);
    gl.uniform1f(uniforms.gather, birth.gather);
    gl.uniform1f(uniforms.wave, birth.wave);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function animate(now: number) {
    draw(now);
    frame = still ? undefined : requestAnimationFrame(animate);
  }

  function requestDraw() {
    frame ??= requestAnimationFrame(animate);
  }

  function onPointerMove(event: PointerEvent) {
    const box = canvas.getBoundingClientRect();
    const [x, y] = [event.clientX - box.left, event.clientY - box.top];
    // It is answered to where it came in, instead of from a corner.
    if (target.pointer[2] === 0) current.pointer = [x, y, current.pointer[2]];
    target.pointer = [x, y, 1];
  }

  function onPointerLeave() {
    target.pointer[2] = 0;
  }

  const resized = new ResizeObserver(requestDraw);
  resized.observe(canvas);
  if (!still) {
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
  }
  requestDraw();

  return {
    setSettings(next) {
      settings = next;
      requestDraw();
    },
    setColor(hex) {
      target.color = rgbOf(hex);
      requestDraw();
    },
    gather(heart) {
      if (heart) birth.heart = heart;
      gathering = heart ? 1 : 0;
      requestDraw();
    },
    release() {
      released = performance.now();
      requestDraw();
    },
    destroy() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resized.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      gl.deleteProgram(program);
      ridges.destroy();
    },
  };
}
