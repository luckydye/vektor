/**
 * A diorama of cubes in front of stepped mountains: at dusk in the dark theme, by day in the
 * light one. Goes into the terrain's shader, whose `hash`, `noise` and uniforms it uses.
 */
export const MINECRAFT = `
uniform float night;

const float CAMERA = 16.0; // blocks in front of the land
const float EYE = 5.0;     // blocks above it
const float FAR = 14.0;    // where the land ends

const int PLANKS = 0;
const int ROOF = 1;
const int LOG = 2;
const int BLOSSOM = 3;
const int LEAVES = 4;
const int CREEPER = 5;
const int CREEPER_HEAD = 6;
const int SKIN = 7;
const int SHIRT = 8;
const int TROUSERS = 9;
const int TORCH = 10;
const int DOORSTEP = 11;

// Half of what is seen of the front row, and where things stand along it, in blocks.
float reach;
float house;
float pond;
float tree;
float creeper;

// The nearest box on the line of sight, and where and on which side it is met.
float nearest;
int kind;
int face; // 0 above or below, 1 in front, 2 at the side
vec3 corner;

void box(vec3 from, vec3 way, vec3 low, vec3 high, int what) {
  vec3 one = (low - from) / way;
  vec3 two = (high - from) / way;
  vec3 enter = min(one, two);
  vec3 leave = max(one, two);
  float hit = max(max(enter.x, enter.y), enter.z);
  if (hit >= min(min(leave.x, leave.y), leave.z) || hit <= 0.0 || hit >= nearest) return;
  nearest = hit;
  kind = what;
  face = hit == enter.y ? 0 : hit == enter.z ? 1 : 2;
  corner = low;
}

bool wet(vec2 cell) {
  return cell.x >= pond && cell.x < pond + 3.0 + step(2.0, cell.y) * 2.0 && cell.y < 5.0;
}

float landAt(vec2 cell) {
  if (wet(cell)) return -0.2;
  float side = abs(cell.x) / reach;
  float level = floor(
    noise(cell * vec2(0.23, 0.31) + vec2(3.0, 9.0)) * 3.0 + cell.y * 0.13 + side * side * 1.2 - 1.7
  );
  bool flat_ = (cell.x >= house - 1.0 && cell.x < house + 9.0 && cell.y < 7.0)
    || (abs(cell.x - floor(creeper)) < 2.0 && cell.y < 4.0);
  if (flat_) level = 0.0;
  if (cell.y < 2.0) {
    float cut = floor(noise(vec2(cell.x * 0.37 + 8.0, cell.y * 0.9)) * 3.4 - cell.y * 0.7);
    level = min(level, 1.0) - max(cut, 0.0) * (flat_ && cell.y > 0.0 ? 0.0 : 1.0);
  }
  return level;
}

vec3 grass(float grain) {
  return vec3(0.35, 0.56, 0.2) * (0.9 + 0.2 * grain);
}

// What the land is made of, seen from the front or the side; y counts up from its top.
vec3 soil(vec2 on, float depth, vec2 seed) {
  vec2 dot_ = floor(on * 16.0);
  float grain = hash(dot_ + seed * 16.0);
  float below = -floor(depth * 16.0) - 1.0;
  if (below < 2.0 + floor(hash(vec2(dot_.x, 3.0) + seed) * 4.0)) return grass(grain) * 0.72;
  if (depth > -2.0 - floor(hash(vec2(floor(on.x), 4.0)) * 2.0)) {
    vec3 dirt = vec3(0.45, 0.27, 0.17) * (0.94 + 0.1 * grain);
    return grain > 0.965 ? vec3(0.6, 0.46, 0.38) : dirt;
  }
  float dash = hash(vec2(floor(dot_.x / 5.0 + hash(vec2(dot_.y, 8.0)) * 5.0), dot_.y));
  return vec3(0.41, 0.4, 0.46) * (0.95 + 0.06 * grain) * (dash > 0.8 ? 1.16 : dash < 0.12 ? 0.86 : 1.0);
}

vec3 planks(vec2 on, vec3 wood) {
  vec2 dot_ = floor(on * 16.0);
  float board = floor(dot_.y / 4.0);
  float grain = hash(vec2(floor(dot_.x / 5.0), dot_.y));
  float seam = mod(dot_.y, 4.0) == 0.0 || mod(dot_.x + board * 7.0, 16.0) == 0.0 ? 0.68 : 1.0;
  return wood * (0.92 + 0.14 * grain) * seam;
}

vec3 blossom(vec2 on) {
  vec2 dot_ = floor(on * 16.0);
  vec2 patch_ = floor(dot_ / 8.0);
  vec2 from = abs(mod(dot_, 8.0) - 3.0 - floor(hash(patch_) * 2.0));
  float petals = from.x + from.y;
  if (petals == 0.0) return vec3(0.72, 0.13, 0.32);
  if (petals <= 2.0 && from.x != from.y) return vec3(0.95, 0.66, 0.84);
  return vec3(0.8, 0.38, 0.62) * (0.92 + 0.14 * hash(dot_ + 50.0));
}

bool creeperFace(vec2 dot_) {
  float side = dot_.x < 4.0 ? 3.0 - dot_.x : dot_.x - 4.0;
  float down = 7.0 - dot_.y;
  if (down == 2.0 || down == 3.0) return side == 1.0 || side == 2.0;
  if (down == 4.0) return side == 0.0;
  if (down == 5.0 || down == 6.0) return side <= 1.0;
  return down == 7.0 && side == 1.0;
}

void buildHouse(vec3 eye, vec3 way) {
  vec3 at = vec3(house, 0.0, 3.0);
  box(eye, way, at, at + vec3(7.0, 3.0, 3.0), PLANKS);
  for (int i = 0; i < 4; i++) {
    float up = float(i) * 0.5;
    box(eye, way, at + vec3(-0.25, 2.9 + up, -0.4 + up), at + vec3(7.25, 3.4 + up, 3.4 - up), ROOF);
  }
  box(eye, way, at + vec3(2.94, 1.35, -0.14), at + vec3(3.06, 1.85, 0.0), TORCH);
  box(eye, way, at + vec3(3.5, 0.0, -1.0), at + vec3(5.5, 0.12, 0.0), DOORSTEP);
}

void buildTrees(vec3 eye, vec3 way) {
  vec3 at = vec3(tree, 0.0, 5.0);
  box(eye, way, at, at + vec3(1.0, 5.0, 1.0), LOG);
  box(eye, way, at + vec3(-4.0, 4.0, -1.5), at + vec3(2.5, 6.6, 2.5), BLOSSOM);
  box(eye, way, at + vec3(-5.5, 3.1, -1.0), at + vec3(-3.0, 5.4, 1.5), BLOSSOM);
  box(eye, way, at + vec3(-2.0, 6.0, -1.0), at + vec3(5.0, 8.1, 3.0), BLOSSOM);
  box(eye, way, at + vec3(1.0, 3.4, -1.0), at + vec3(6.0, 6.8, 2.0), BLOSSOM);
  box(eye, way, at + vec3(0.0, 8.0, -0.5), at + vec3(5.0, 9.4, 2.5), BLOSSOM);

  at = vec3(house - 3.0, 0.0, 5.0);
  box(eye, way, at, at + vec3(1.0, 4.0, 1.0), LOG);
  box(eye, way, at + vec3(-3.0, 3.0, -1.5), at + vec3(2.5, 5.0, 2.5), LEAVES);
  box(eye, way, at + vec3(-2.0, 4.9, -1.0), at + vec3(1.6, 6.6, 2.0), LEAVES);
}

void buildCreeper(vec3 eye, vec3 way, float swell) {
  // Grown around its feet.
  float grown = 1.2 + 0.12 * swell;
  vec3 from = (eye - vec3(creeper, 0.0, 2.5)) / grown;
  way /= grown;
  box(from, way, vec3(-0.25, 1.05, -0.25), vec3(0.25, 1.55, 0.25), CREEPER_HEAD);
  box(from, way, vec3(-0.25, 0.35, -0.125), vec3(0.25, 1.05, 0.125), CREEPER);
  box(from, way, vec3(-0.27, 0.0, -0.375), vec3(-0.02, 0.375, -0.1), CREEPER);
  box(from, way, vec3(0.02, 0.0, -0.375), vec3(0.27, 0.375, -0.1), CREEPER);
  box(from, way, vec3(-0.27, 0.0, 0.1), vec3(0.27, 0.375, 0.375), CREEPER);
}

// Leans what is above or below the height, for limbs that swing.
void limb(vec3 from, vec3 way, float height, float lean, vec3 low, vec3 high, int what) {
  box(
    from - vec3((from.y - height) * lean, 0.0, 0.0), way - vec3(way.y * lean, 0.0, 0.0),
    low, high, what
  );
}

// Walks up and down in front of the house.
void buildWalker(vec3 eye, vec3 way) {
  float path = 7.0;
  float along = mod(time * 0.55, path * 2.0);
  float ahead = along < path ? 1.0 : -1.0;
  vec3 from = eye - vec3(house + min(along, path * 2.0 - along), 0.0, 1.5);
  // Mirrored on the way back.
  from.x *= ahead;
  way.x *= ahead;
  float step_ = sin(time * 3.6) * 0.55;
  limb(from, way, 0.75, step_, vec3(-0.125, 0.0, -0.25), vec3(0.125, 0.75, 0.0), TROUSERS);
  limb(from, way, 0.75, -step_, vec3(-0.125, 0.0, 0.0), vec3(0.125, 0.75, 0.25), TROUSERS);
  box(from, way, vec3(-0.125, 0.75, -0.25), vec3(0.125, 1.5, 0.25), SHIRT);
  box(from, way, vec3(-0.25, 1.5, -0.25), vec3(0.25, 2.0, 0.25), SKIN);
  if (night > 0.5) {
    box(from, way, vec3(0.0, 1.22, -0.5), vec3(0.75, 1.46, -0.25), SKIN);
  } else {
    limb(from, way, 1.5, -step_, vec3(-0.12, 0.8, -0.5), vec3(0.12, 1.5, -0.25), SKIN);
  }
}

vec3 boxColor(vec3 on, float swell, out float glow) {
  glow = 0.0;
  vec2 flat_ = face == 0 ? on.xz : face == 1 ? on.xy : on.zy;
  vec2 dot_ = floor(flat_ * 16.0);
  float grain = hash(dot_);
  if (kind == PLANKS) {
    if (face == 1) {
      // The door, and a window with the light on.
      vec2 door = dot_ - vec2(60.0, 0.0);
      if (door.x >= 0.0 && door.x < 16.0 && door.y < 32.0) {
        bool pane = door.y > 20.0 && door.y < 29.0 && mod(door.x, 6.0) > 1.0 && door.x > 2.0 && door.x < 14.0;
        if (door.x == 13.0 && door.y > 13.0 && door.y < 16.0) return vec3(0.95, 0.75, 0.3);
        return planks(flat_.yx, vec3(0.32, 0.19, 0.1)) * (pane ? 0.55 : 1.0);
      }
      vec2 pane = dot_ - vec2(16.0, 16.0);
      if (min(pane.x, pane.y) >= 0.0 && pane.x < 20.0 && pane.y < 18.0) {
        if (min(pane.x, pane.y) == 0.0 || pane.x == 19.0 || pane.y == 17.0) return vec3(0.8, 0.88, 0.9);
        glow = 0.85 * night;
        bool shine = abs(pane.x - pane.y - 3.0) < 1.5;
        return mix(vec3(0.55, 0.75, 0.88), vec3(0.98, 0.7, 0.34), night) * (shine ? 1.1 : 0.92);
      }
    }
    return planks(flat_, vec3(0.68, 0.51, 0.31));
  }
  if (kind == DOORSTEP) return planks(flat_, vec3(0.6, 0.43, 0.26));
  if (kind == ROOF) return planks(flat_ + vec2(corner.y * 3.0, 0.0), vec3(0.36, 0.21, 0.12));
  if (kind == LOG) return vec3(0.3, 0.2, 0.17) * (hash(vec2(dot_.x, floor(dot_.y / 5.0))) > 0.6 ? 0.75 : 1.0);
  if (kind == BLOSSOM) return blossom(flat_);
  if (kind == LEAVES) return vec3(0.24, 0.42, 0.18) * (0.78 + 0.36 * grain);
  if (kind == CREEPER_HEAD || kind == CREEPER) {
    if (kind == CREEPER_HEAD && face == 1 && creeperFace(dot_)) return vec3(0.03, 0.05, 0.03);
    vec3 skin = mix(vec3(0.27, 0.62, 0.25), vec3(0.55, 0.82, 0.5), floor(grain * 4.0) / 4.0);
    return mix(skin, vec3(1.0), 0.45 * swell);
  }
  if (kind == TORCH) {
    glow = dot_.y > 5.0 ? 1.0 : 0.0;
    return dot_.y > 5.0 ? vec3(1.0, 0.86, 0.45) : vec3(0.42, 0.3, 0.17);
  }
  vec3 cloth = 0.92 + vec3(0.12 * grain);
  if (kind == SHIRT) return vec3(0.1, 0.6, 0.62) * cloth;
  if (kind == TROUSERS) return (dot_.y < 2.0 ? vec3(0.35) : vec3(0.24, 0.2, 0.58)) * cloth;
  bool hair = night < 0.5 && corner.y > 1.4 && (dot_.y > 5.0 || (dot_.x < 3.0 && dot_.y > 2.0));
  if (hair) return vec3(0.22, 0.13, 0.08) * cloth;
  if (corner.y > 1.4 && face == 1 && dot_.x == 6.0 && dot_.y == 3.0) return vec3(0.08);
  return mix(vec3(0.76, 0.55, 0.43), vec3(0.32, 0.5, 0.26), night) * cloth;
}

// How high a range of hills stands, in steps. It rises by the last figure to the sides.
float range(float x, float number, float wide, float tall, float sides) {
  float step_ = floor(x * 5.0) / 5.0;
  float rise = noise(vec2(step_ / wide, number)) * 0.8 + noise(vec2(step_ * 3.0 / wide, number + 5.0)) * 0.2;
  float side = min(abs(step_) / reach, 1.4);
  return floor((rise * tall + side * side * sides) * 5.0) / 5.0;
}

// The sky, the hills and the woods, x and y in blocks from the middle of the horizon.
vec3 distance_(vec2 at, float drift) {
  float up = at.y / 9.5;
  vec3 dusk = mix(vec3(0.47, 0.29, 0.5), vec3(0.17, 0.15, 0.4), smoothstep(0.15, 0.55, up));
  dusk = mix(dusk, vec3(0.06, 0.07, 0.23), smoothstep(0.5, 1.1, up));
  vec3 day = mix(vec3(0.8, 0.91, 1.0), vec3(0.42, 0.66, 0.98), smoothstep(0.1, 1.1, up));
  vec3 sky = mix(day, dusk, night);

  vec2 star = floor(at * 1.4);
  float bright = hash(star + 60.0);
  if (bright > 0.93) {
    vec2 from = abs(fract(at * 1.4) - 0.2 - 0.6 * vec2(hash(star), hash(star + 7.0)));
    float twinkle = 0.6 + 0.4 * sin(time * (0.5 + bright) + bright * 900.0);
    if (max(from.x, from.y) < 0.03 + 0.05 * hash(star + 3.0))
      sky = mix(sky, vec3(0.85, 0.85, 1.0), night * twinkle * smoothstep(0.2, 0.6, up));
  }
  vec2 light = at - vec2(reach * 0.52, 7.0);
  if (max(abs(light.x), abs(light.y)) < 0.6) {
    float spot = hash(floor((light + 0.6) / 0.15) + 2.0);
    sky = mix(vec3(1.0, 0.95, 0.6), vec3(0.86, 0.88, 0.95) * (spot > 0.75 ? 0.9 : 1.0), night);
  }
  vec2 cloud = floor(vec2(at.x * 0.7 + time * 0.09, at.y * 3.0));
  float cover = step(0.68, noise(vec2(cloud.x * 0.45, cloud.y * 3.1)));
  sky = mix(sky, mix(vec3(1.0), vec3(0.4, 0.38, 0.62), night), cover * step(4.5, at.y) * mix(0.8, 0.12, night));

  vec3 seen = sky;
  if (at.y < 1.2 + range(at.x + drift * 0.15, 3.0, 3.4, 4.4, 1.0))
    seen = mix(vec3(0.62, 0.76, 0.93), vec3(0.13, 0.14, 0.32), night);
  float x = at.x + drift * 0.3;
  float hill = range(x, 14.0, 4.6, 4.2, 3.0) - 0.8;
  if (at.y < hill) seen = mix(vec3(0.42, 0.6, 0.72), vec3(0.075, 0.08, 0.2), night);
  // A lone tree here and there on the ridge.
  float spot = floor(x / 3.0);
  if (hash(vec2(spot, 41.0)) < 0.45) {
    float trunk = spot * 3.0 + 1.5;
    float foot = range(trunk, 14.0, 4.6, 4.2, 3.0) - 0.8;
    vec2 from = vec2(abs(x - trunk), at.y - foot);
    if ((from.x < 0.1 && from.y < 0.8 && from.y > -0.5) || (from.x < 0.5 && abs(from.y - 0.9) < 0.25)
      || (from.x < 0.3 && abs(from.y - 1.2) < 0.25)) seen = mix(vec3(0.42, 0.6, 0.72), vec3(0.075, 0.08, 0.2), night);
  }
  for (int i = 0; i < 2; i++) {
    float row = float(i);
    float along = floor((at.x + drift * (0.45 + row * 0.15)) * 5.0) / 5.0;
    float crown = 0.1 - row * 1.1 + floor(noise(vec2(along * 0.75, 30.0 + row)) * 8.0 + hash(vec2(along, row)) * 1.6) / 5.0;
    if (at.y < crown) {
      float leaf = hash(floor(at * 5.0) + row * 9.0);
      seen = mix(vec3(0.3, 0.5, 0.33), vec3(0.11, 0.06, 0.16), night) * (1.0 - row * 0.3) * (0.92 + 0.16 * leaf);
    }
  }
  return seen;
}

float minecraft(vec2 at) {
  float block = size.y / 19.0 * zoom;
  vec2 from = vec2(at.x - size.x * 0.5, size.y * 0.5 - at.y) / block;
  reach = max(size.x * 0.5 / block, 4.0);
  // There is no room for all of it on a narrow screen.
  house = reach > 8.0 ? floor(-reach) + 2.0 : -40.0;
  pond = floor(reach * 0.25);
  tree = floor(reach) - 1.0;
  creeper = floor(reach * 0.72) + 0.5;

  float look = clamp((pointer.x - size.x * 0.5) / size.x, -0.5, 0.5) * min(pointer.z, 1.0);
  float drift = sin(time * 0.12) * 0.5 + look * 2.4;
  vec3 eye = vec3(drift, EYE, -CAMERA);
  // The front row stays in place, and all behind it moves.
  vec3 way = vec3(from.x - drift, from.y, CAMERA);

  // It swells when the pointer comes close.
  vec2 near_ = vec2(pointer.x - size.x * 0.5, size.y * 0.5 - pointer.y) / block;
  near_ -= vec2(creeper, 1.0 - EYE) * CAMERA / (CAMERA + 2.5);
  float swell = min(pointer.z, 1.0) * exp(-dot(near_, near_) / 3.0);
  swell *= 0.5 + 0.5 * sin(time * 5.0);

  nearest = 1e6;
  if (from.x < house + 9.0) {
    buildHouse(eye, way);
    buildWalker(eye, way);
  }
  buildTrees(eye, way);
  if (abs(from.x - creeper) < 3.0) buildCreeper(eye, way, swell);

  float glow = 0.0;
  bool found = nearest < 1e5;
  vec3 seen = vec3(0.0);
  vec3 spot = eye + way * nearest;
  if (found) {
    vec3 on = spot - corner;
    // Creatures are measured from their own middle.
    if (kind == CREEPER || kind == CREEPER_HEAD) on = (spot - vec3(creeper, 0.0, 2.5)) / (1.2 + 0.12 * swell) - corner;
    if (kind == SKIN || kind == SHIRT || kind == TROUSERS) {
      float along = mod(time * 0.55, 14.0);
      on = spot - vec3(house + min(along, 14.0 - along), 0.0, 1.5);
      on.x *= along < 7.0 ? 1.0 : -1.0;
      on -= corner;
    }
    seen = boxColor(on + 0.0005, swell, glow);
  }

  // Through the land, one column at a time. It never rises to the eye.
  if (way.y < 0.0) {
    vec2 slope = way.xz;
    float enter = 1.0;
    vec2 cell = vec2(floor(from.x), 0.0);
    vec2 turn = vec2(slope.x < 0.0 ? -1.0 : 1.0, 1.0);
    bool front = true;
    for (int i = 0; i < 40; i++) {
      if (cell.y >= FAR || enter >= nearest) break;
      float level = landAt(cell);
      vec2 next = (cell + max(turn, 0.0) - eye.xz) / slope;
      float leave = min(next.x, next.y);
      bool water = wet(cell);
      if (eye.y + way.y * enter < level) {
        nearest = enter;
        spot = eye + way * enter;
        face = front ? 1 : 2;
        vec2 on = vec2(front ? spot.x : spot.z, spot.y);
        if (water) {
          vec2 dot_ = floor(vec2(on.x, on.y + time * 1.6) * vec2(8.0, 5.0));
          seen = mix(vec3(0.12, 0.3, 0.85), vec3(0.35, 0.58, 1.0), step(0.72, hash(vec2(dot_.x, floor(dot_.y / 3.0)))) * 0.6);
        } else {
          seen = soil(on, spot.y - level, front ? vec2(cell.y, 0.0) : vec2(cell.x, 7.0));
        }
        found = true;
        glow = 0.0;
        break;
      }
      float sprouts = hash(cell + 5.0);
      if (!water && sprouts < 0.34 && !(cell.x >= house && cell.x < house + 7.0 && cell.y > 0.0 && cell.y < 6.0)) {
        float middle = (cell.y + 0.5 - eye.z) / way.z;
        vec3 leaf = eye + way * middle - vec3(cell.x, level, 0.0);
        leaf.x += sin(time * 0.9 + cell.x) * 0.05 * leaf.y;
        vec2 dot_ = floor(leaf.xy * 16.0);
        if (middle < nearest && dot_.x >= 1.0 && dot_.x < 15.0 && dot_.y >= 0.0 && dot_.y < 16.0) {
          bool flower = sprouts < 0.07;
          float blade = 14.0 * hash(vec2(dot_.x, sprouts * 90.0)) * (1.0 - abs(dot_.x - 7.5) / 13.0);
          vec2 bloom = abs(dot_ - vec2(7.0, 9.0));
          bool hit = flower ? (dot_.x == 7.0 && dot_.y < 9.0) || bloom.x + bloom.y < 3.0 : dot_.y < blade + 1.0;
          if (hit) {
            nearest = middle;
            spot = eye + way * middle;
            face = 0;
            seen = grass(hash(dot_)) * (0.55 + dot_.y * 0.03);
            if (flower && dot_.y > 6.0)
              seen = bloom.x + bloom.y < 1.0 ? vec3(0.95, 0.72, 0.2) : sprouts < 0.035 ? vec3(0.93, 0.9, 0.96) : vec3(0.86, 0.25, 0.25);
            found = true;
            glow = 0.0;
            break;
          }
        }
      }
      float down = (level - eye.y) / way.y;
      if (down <= leave) {
        if (down >= nearest) break;
        nearest = down;
        spot = eye + way * down;
        face = 0;
        vec2 dot_ = floor(spot.xz * 16.0);
        if (water) {
          float wave = noise(floor(spot.xz * 8.0) * vec2(0.2, 0.5) + time * vec2(0.3, 0.2));
          seen = mix(vec3(0.13, 0.31, 0.88), vec3(0.3, 0.52, 0.98), step(0.62, wave) * 0.6);
        } else {
          seen = grass(hash(dot_)) * 1.12;
          // Darker where the next step rises.
          if (landAt(cell + vec2(0.0, 1.0)) > level) seen *= 1.0 - 0.35 * smoothstep(0.4, 1.0, spot.z - cell.y);
        }
        found = true;
        glow = 0.0;
        break;
      }
      front = next.y < next.x;
      cell += front ? vec2(0.0, 1.0) : vec2(turn.x, 0.0);
      enter = leave;
    }
  }

  if (!found) {
    tint = distance_(vec2(from.x, from.y), drift);
  } else {
    float shade = face == 0 ? (way.y > 0.0 ? 0.45 : 1.0) : face == 1 ? 0.76 : 0.52;
    vec3 lit = mix(vec3(1.12, 1.1, 1.04), vec3(0.62, 0.58, 0.78), night) * shade;
    // The torch at the house, in the dark.
    vec3 torch = spot - vec3(house + 3.0, 1.8, 2.6);
    lit += night * vec3(1.05, 0.62, 0.26) * exp(-length(torch) * 0.42) * (1.5 + 0.08 * sin(time * 7.0) * sin(time * 3.1));
    seen = mix(seen * lit, seen, glow);
    vec3 haze = mix(vec3(0.7, 0.83, 0.95), vec3(0.1, 0.07, 0.17), night);
    tint = mix(seen, haze, smoothstep(3.0, FAR + 2.0, spot.z) * 0.6 * (1.0 - glow));
  }

  // Petals that come off the tree.
  for (int i = 0; i < 2; i++) {
    float layer = float(i);
    vec2 air = from + vec2(time * (0.35 + 0.2 * layer) + sin(time * 0.6 + layer) * 0.15, time * (0.5 + 0.2 * layer));
    vec2 cell = floor(air * 0.8);
    vec2 inside = abs(fract(air * 0.8) - 0.2 - 0.6 * vec2(hash(cell + layer), hash(cell + 9.0)));
    float around = smoothstep(9.0, 3.0, abs(from.x - tree + 2.0)) * smoothstep(3.5, 1.0, from.y) * smoothstep(-7.0, -4.0, from.y);
    if (hash(cell + 31.0 + layer) < 0.24 * around && max(inside.x, inside.y) < 0.05) tint = vec3(0.93, 0.62, 0.82) * mix(1.0, 0.75, night);
  }
  tint = clamp(tint, 0.0, 1.0);
  return 1.0;
}
`;
