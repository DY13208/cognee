/**
 * GLSL for the knowledge network. Everything is additive light without depth writes, so
 *  - depth of field is resolved per vertex: a sprite or ribbon grows by its circle of confusion
 *    and dims by the same area, which stays exact where a depth-buffer blur would see nothing;
 *  - pulses are stored as arrival times (one RGBA channel per live pulse), so a wavefront can be
 *    evaluated at any point of any connection without touching the CPU.
 */

const NOISE = /* glsl */ `
float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
float hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash31(i), hash31(i + vec3(1, 0, 0)), f.x),
        mix(hash31(i + vec3(0, 1, 0)), hash31(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash31(i + vec3(0, 0, 1)), hash31(i + vec3(1, 0, 1)), f.x),
        mix(hash31(i + vec3(0, 1, 1)), hash31(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
`;

const PALETTE = /* glsl */ `
const vec3 DEEP = vec3(0.10, 0.30, 0.62);
const vec3 ICE = vec3(0.36, 0.70, 1.0);
const vec3 COLD = vec3(0.86, 0.94, 1.0);
`;

/** Shared by every vertex shader that places something in the network. */
const NETWORK = /* glsl */ `
uniform sampler2D uNodes;
uniform sampler2D uArrival;
uniform sampler2D uFrames;
uniform vec4 uPulseGain;
uniform float uTime;
uniform float uPx;
uniform float uFocus;
uniform float uAperture;
uniform float uDpr;
uniform float uHaze;

struct Frame { vec4 x; vec4 y; vec4 z; vec4 state; };

ivec2 texel(int i) {
  int w = textureSize(uNodes, 0).x;
  return ivec2(i % w, i / w);
}
Frame frameOf(int i) {
  return Frame(
    texelFetch(uFrames, ivec2(0, i), 0),
    texelFetch(uFrames, ivec2(1, i), 0),
    texelFetch(uFrames, ivec2(2, i), 0),
    texelFetch(uFrames, ivec2(3, i), 0));
}
vec3 placePoint(Frame f, vec3 p) {
  return vec3(dot(f.x.xyz, p) + f.x.w, dot(f.y.xyz, p) + f.y.w, dot(f.z.xyz, p) + f.z.w);
}
vec3 placeVector(Frame f, vec3 v) {
  return vec3(dot(f.x.xyz, v), dot(f.y.xyz, v), dot(f.z.xyz, v));
}
float pulseAt(vec4 arrival) {
  vec4 age = vec4(uTime) - arrival;
  vec4 glow = step(0.0, age) * exp(-max(age, 0.0) * 2.1);
  return dot(glow, uPulseGain);
}
/** Rest position -> live position in cluster space: shell twist, drift, noise swell, pulse kick. */
vec3 settle(vec4 node, float twist, float pulse) {
  float level = floor(fract(node.w) * 10.0 + 0.5);
  float seed = fract(dot(node.xyz, vec3(1.713, 2.391, 3.117)));
  float a = twist * level;
  float c = cos(a), s = sin(a);
  vec3 p = vec3(node.x * c - node.z * s, node.y, node.x * s + node.z * c);
  float live = step(0.5, level);
  p += live * 0.055 * vec3(
    sin(uTime * (0.5 + seed * 0.6) + seed * 40.0),
    sin(uTime * (0.43 + seed * 0.5) + seed * 71.0),
    cos(uTime * (0.37 + seed * 0.7) + seed * 23.0));
  float swell = noise3(node.xyz * 0.42 + vec3(0.0, uTime * 0.16, node.w)) - 0.5;
  return p * (1.0 + live * (swell * 0.13 + min(pulse, 1.6) * 0.035));
}
/** Circle of confusion in device pixels. */
float blurPx(float dist, float limit) {
  return min(limit, uAperture * abs(1.0 / max(dist, 0.05) - 1.0 / uFocus) / uPx);
}
float haze(float dist) {
  return exp(-max(dist - 4.0, 0.0) * uHaze) * smoothstep(0.35, 1.8, dist);
}
`;

const RIBBON = /* glsl */ `
out float vAcross;
out float vHalf;
out float vBlur;
out float vFade;
/** Expands a curve point into a camera-facing ribbon that never gets thinner than a pixel. */
void ribbon(vec3 viewPos, vec3 viewTangent, float side, float worldWidth, float minPx, float glowPx) {
  float dist = -viewPos.z;
  float unit = max(dist, 0.05) * uPx;
  float trueHalf = worldWidth * 0.5 / unit;
  float halfPx = max(trueHalf, minPx * 0.5) + glowPx;
  float blur = blurPx(dist, 22.0 * uDpr);
  float outer = halfPx + blur + 1.0;
  vec3 across = normalize(cross(viewTangent, viewPos) + vec3(1e-6, 0.0, 0.0));
  vAcross = side * outer;
  vHalf = halfPx;
  vBlur = blur;
  vFade = haze(dist) * (halfPx / (halfPx + blur)) * clamp(0.42 + trueHalf / (minPx * 0.5), 0.0, 1.0);
  gl_Position = projectionMatrix * vec4(viewPos + across * side * outer * unit, 1.0);
}
`;

const RIBBON_FRAG = /* glsl */ `
in float vAcross;
in float vHalf;
in float vBlur;
in float vFade;
float ribbonMask() {
  float soft = 0.5 + vBlur;
  return (1.0 - smoothstep(vHalf - soft, vHalf + soft, abs(vAcross))) * vFade;
}
`;

export const NODE_VERT = /* glsl */ `
${NOISE}
${NETWORK}
in vec4 aMeta; // frame + level, kind, seed, importance
uniform float uSelected;
uniform float uHover;
out vec2 vP;
out vec4 vShape; // dot radius px, blur px, kind, brightness
out vec3 vSignal; // pulse, ripple radius px, ripple strength

void main() {
  vec4 arrival = texelFetch(uArrival, texel(gl_InstanceID), 0);
  float pulse = pulseAt(arrival);
  Frame f = frameOf(int(aMeta.x));
  vec3 local = settle(vec4(instanceMatrix[3].xyz, aMeta.x), f.state.x, pulse);
  vec4 mv = viewMatrix * vec4(placePoint(f, local), 1.0);
  float dist = -mv.z;
  float unit = max(dist, 0.05) * uPx;

  float flare = pulse * f.state.z * (aMeta.y > 2.5 ? 0.5 : aMeta.y > 1.5 ? 0.6 : 1.0);
  flare /= 1.0 + flare * 0.7; // several pulses at once must not stack up to white
  float calm = aMeta.y < 1.5 ? 1.0 : mix(0.45, 1.0, f.state.z);
  float breath = 0.86 + 0.14 * sin(uTime * (0.6 + aMeta.z * 1.1) + aMeta.z * 60.0);
  float marked = max(step(abs(float(gl_InstanceID) - uSelected), 0.5), 0.6 * step(abs(float(gl_InstanceID) - uHover), 0.5));
  float worldSize = length(instanceMatrix[0].xyz) * (1.0 + min(flare, 2.0) * 0.4 + marked * 0.35);
  float truePx = worldSize / unit;
  // Close up, nodes grow slower than perspective asks: they stay instruments, not lamps.
  float knee = 3.2 * uDpr;
  truePx = min(truePx, knee) + max(truePx - knee, 0.0) * 0.3;
  float dotPx = max(truePx, 0.62 * uDpr);
  float blur = blurPx(dist, 20.0 * uDpr);

  // One ripple per live pulse would be four rings; the freshest one reads best.
  vec4 age = vec4(uTime) - arrival;
  age = mix(age, vec4(1e3), step(age, vec4(0.0)));
  float youngest = min(min(age.x, age.y), min(age.z, age.w));
  float named = step(aMeta.y, 2.5);
  float ripple = named * exp(-youngest * 2.4) * step(youngest, 2.0);
  float rippleR = dotPx * (2.6 + youngest * 9.0);

  float reach = named > 0.5 ? max(dotPx * 4.6, ripple > 0.02 ? rippleR + 3.0 : 0.0) : dotPx;
  float ext = reach + blur * 1.3 + 2.0;
  float coverage = min(1.0, truePx / dotPx);
  float energy = dotPx / (dotPx + blur);

  vP = position.xy * 2.0 * ext;
  vShape = vec4(dotPx, blur, aMeta.y,
    haze(dist) * (0.25 + 0.75 * coverage) * energy * energy * breath * calm * (0.45 + aMeta.w * 0.75 + f.state.y * 0.35));
  vSignal = vec3(flare + marked * 1.4, rippleR, ripple * f.state.z);
  mv.xy += position.xy * 2.0 * ext * unit;
  gl_Position = projectionMatrix * mv;
}
`;

export const NODE_FRAG = /* glsl */ `
${PALETTE}
in vec2 vP;
in vec4 vShape;
in vec3 vSignal;
out vec4 outColor;

float line(float d, float w, float soft) {
  return 1.0 - smoothstep(w, w + soft, abs(d));
}

void main() {
  float d = length(vP);
  float r = vShape.x + vShape.y;
  float soft = 0.7 + vShape.y * 0.3;
  float disc = 1.0 - smoothstep(r - soft, r + soft, d);
  float crisp = exp(-vShape.y * 0.35);
  float kind = vShape.z;
  float marks = 0.0;

  if (kind < 1.5) {
    // Nucleus and hubs: a gauge ring broken into arcs, plus four index marks.
    float a = atan(vP.y, vP.x);
    float arcs = smoothstep(0.12, 0.2, abs(fract(a * 0.4775 + 0.25) - 0.5));
    marks += line(d - vShape.x * 2.5, 0.35, 1.0) * arcs;
    vec2 q = abs(vP);
    float tick = line(min(q.x, q.y), 0.3, 0.9) * step(vShape.x * 3.0, d) * step(d, vShape.x * 4.0);
    marks += tick * 0.8;
  } else if (kind < 2.5) {
    marks += line(d - vShape.x * 2.3, 0.25, 0.95) * 0.7;
  }
  float ripple = line(d - vSignal.y, 0.4, 1.4) * vSignal.z;

  float heat = min(vSignal.x, 2.5);
  vec3 tone = mix(ICE, COLD, clamp(0.12 + heat * 0.32 + step(kind, 2.5) * 0.4, 0.0, 1.0));
  // Large enough to resolve: hot core, dark glass body, machined rim.
  float detail = smoothstep(2.4, 5.0, vShape.x) * crisp;
  float core = 1.0 - smoothstep(vShape.x * 0.34 - 0.6, vShape.x * 0.34 + 0.9, d);
  float shell = line(d - vShape.x + 0.6, 0.3, 1.0);
  disc = mix(disc, core * 1.25 + shell * 0.7 + disc * 0.09, detail);
  float light = disc * (0.5 + heat * mix(0.25, 0.8, crisp) + step(kind, 1.5) * 1.1) + (marks * (0.55 + heat) + ripple * 0.9) * crisp;
  outColor = vec4(tone * light * vShape.w, 1.0);
}
`;

const SIGNAL_VARYINGS = /* glsl */ `
flat out vec4 vFrom;
flat out vec4 vTo;
flat out vec4 vInfo; // seed, length, kind, cluster energy
flat out float vCrowd; // how far a crowded cluster holds its pulses back
out float vAlong;
`;

export const EDGE_VERT = /* glsl */ `
${NOISE}
${NETWORK}
${RIBBON}
${SIGNAL_VARYINGS}
in vec4 aEdge; // source, target, seed, kind

void main() {
  int ia = int(aEdge.x);
  int ib = int(aEdge.y);
  vec4 na = texelFetch(uNodes, texel(ia), 0);
  vec4 nb = texelFetch(uNodes, texel(ib), 0);
  vFrom = texelFetch(uArrival, texel(ia), 0);
  vTo = texelFetch(uArrival, texel(ib), 0);
  Frame f = frameOf(int(na.w));
  vec3 a = settle(na, f.state.x, pulseAt(vFrom));
  vec3 b = settle(nb, f.state.x, pulseAt(vTo));

  // Leaves the parent along its shell, then turns outward to the child.
  vec3 mid = mix(a, b, 0.68);
  float reach = mix(length(a), length(b), 0.3) * 1.04;
  vec3 ctrl = mix(mid, normalize(mid + vec3(1e-5)) * reach, 0.62 * step(0.05, length(a)));

  float s = position.x;
  vec3 p = mix(mix(a, ctrl, s), mix(ctrl, b, s), s);
  vec3 t = mix(ctrl - a, b - ctrl, s) + (b - a) * 1e-3;
  vAlong = s;
  vInfo = vec4(aEdge.z, distance(a, b), aEdge.w, f.state.y);
  vCrowd = f.state.z;

  vec3 viewPos = (viewMatrix * vec4(placePoint(f, p), 1.0)).xyz;
  vec3 viewTangent = mat3(viewMatrix) * placeVector(f, t);
  ribbon(viewPos, viewTangent, position.y, aEdge.w < 0.5 ? 0.017 : 0.011, 0.95 * uDpr, 0.0);
}
`;

export const LONG_VERT = /* glsl */ `
${NOISE}
${NETWORK}
${RIBBON}
${SIGNAL_VARYINGS}
in vec4 aEdge;   // source, target, seed, kind (3 trunk, 4 bridge)
in vec4 aStrand; // angle, radius, bow, lift

vec3 nodeWorld(int id, vec4 arrival) {
  vec4 n = texelFetch(uNodes, texel(id), 0);
  Frame f = frameOf(int(n.w));
  return placePoint(f, settle(n, f.state.x, pulseAt(arrival)));
}

vec3 curve(vec3 a, vec3 c, vec3 b, vec3 n1, vec3 n2, float s) {
  vec3 p = mix(mix(a, c, s), mix(c, b, s), s);
  // Cable profile: splayed at both sockets, bundled tight in the middle, slowly twisting.
  float splay = 0.24 + 0.76 * pow(abs(2.0 * s - 1.0), 2.2);
  splay *= smoothstep(0.0, 0.12, s) * smoothstep(1.0, 0.88, s);
  float phi = aStrand.x + s * 5.2 + uTime * 0.07;
  float ripple = 1.0 + 0.3 * sin(s * 21.0 - uTime * 1.3 + aEdge.z * 40.0);
  return p + (n1 * cos(phi) + n2 * sin(phi)) * aStrand.y * splay * ripple;
}

void main() {
  int ia = int(aEdge.x);
  int ib = int(aEdge.y);
  vFrom = texelFetch(uArrival, texel(ia), 0);
  vTo = texelFetch(uArrival, texel(ib), 0);
  vec3 a = nodeWorld(ia, vFrom);
  vec3 b = nodeWorld(ib, vTo);
  vec3 chord = b - a;
  float len = max(length(chord), 0.01);
  vec3 dir = chord / len;
  vec3 n1 = normalize(cross(dir, vec3(0.0, 1.0, 0.0)) + vec3(1e-5));
  vec3 n2 = cross(n1, dir);
  vec3 c = (a + b) * 0.5 + (n1 * aStrand.z + vec3(0.0, 1.0, 0.0) * aStrand.w) * len;

  // Samples crowd towards the sockets, where the strands turn hardest.
  float s = mix(position.x, smoothstep(0.0, 1.0, position.x), 0.55);
  vec3 p = curve(a, c, b, n1, n2, s);
  vec3 q = curve(a, c, b, n1, n2, s + 0.004);
  vAlong = s;
  Frame target = frameOf(int(texelFetch(uNodes, texel(ib), 0).w));
  vInfo = vec4(aEdge.z, len, aEdge.w, target.state.y);
  vCrowd = 1.0;
  vec3 viewPos = (viewMatrix * vec4(p, 1.0)).xyz;
  vec3 viewTangent = mat3(viewMatrix) * (q - p);
  ribbon(viewPos, viewTangent, position.y, 0.013, 0.95 * uDpr, 0.0);
}
`;

export const EDGE_FRAG = /* glsl */ `
${NOISE}
${PALETTE}
${RIBBON_FRAG}
flat in vec4 vFrom;
flat in vec4 vTo;
flat in vec4 vInfo;
flat in float vCrowd;
in float vAlong;
uniform float uTime;
uniform float uFlow;
uniform float uActivity;
uniform vec4 uPulseGain;
uniform float uLineGain;
out vec4 outColor;

void main() {
  float mask = ribbonMask();
  if (mask < 0.002) discard;
  float seed = vInfo.x;
  float kind = vInfo.z;
  bool isLong = kind > 2.5;

  // Data packets: sharp leading edge, long exponential tail, always source -> target.
  float cells = isLong ? 1.4 + seed * 1.8 : clamp(vInfo.y * 0.4, 0.35, 1.2);
  float speed = isLong ? 0.22 + seed * 0.34 : 0.3 + seed * 0.75;
  float phase = vAlong * cells - uFlow * speed + seed * 31.0;
  float x = fract(phase);
  float open = step(hash11(floor(phase) * 7.13 + seed * 911.0), uActivity * (isLong ? 0.75 : 0.42) + vInfo.w * 0.3);
  float packet = open * (pow(x, isLong ? 26.0 : 9.0) + pow(x, 90.0) * 0.5) * smoothstep(1.0, 0.992 - min(vBlur * 0.012, 0.25), x);

  // Pulse fronts: each connection knows when both ends light up, so the front runs in between.
  vec4 first = min(vFrom, vTo);
  vec4 last = max(vFrom, vTo);
  vec4 along = mix(vec4(1.0 - vAlong), vec4(vAlong), step(vFrom, vTo));
  vec4 front = (vec4(uTime) - first) / max(last - first, vec4(0.09));
  // Strands of one cable fire slightly apart, so a pulse frays instead of cutting a flat disc.
  if (isLong) front = front * 1.32 - seed * 0.32;
  // Unreached ends hold a huge time; clamp before exp() so they cannot overflow into NaN.
  float edge = 0.002 + min(vBlur * 0.014, 0.3);
  vec4 valid = step(last, vec4(1e5)) * smoothstep(vec4(0.0), vec4(edge), front - along);
  vec4 behind = clamp(front - along, 0.0, 40.0);
  vec4 fade = exp(-max(vec4(uTime) - last, 0.0) * 2.3);
  vec4 wake = exp(-behind * (isLong ? 5.0 : 2.0)) * fade;
  vec4 head = exp(-behind * (isLong ? 46.0 : 15.0)) * step(front, vec4(1.12));
  float pulse = dot(valid * (wake * 0.42 * vCrowd + head * 0.95), uPulseGain) * vCrowd * (isLong ? 1.0 : 0.8);
  pulse /= 1.0 + pulse * 0.6;

  float rest = kind < 0.5 ? 0.135 : kind < 1.5 ? 0.062 : kind < 2.5 ? 0.17 : kind < 3.5 ? 0.07 : 0.04;
  rest *= (0.55 + seed * 0.9) * (1.0 + vInfo.w * 0.9 * vCrowd) * mix(0.6, 1.0, vCrowd) * uLineGain;
  if (isLong) rest *= 0.5 + 0.5 * smoothstep(0.5, 0.0, min(vAlong, 1.0 - vAlong));
  vec3 col = mix(DEEP, ICE, 0.55 + 0.35 * seed) * rest;
  float crisp = exp(-vBlur * 0.16);
  col += mix(ICE, COLD, clamp(packet, 0.0, 1.0) * crisp * 0.45) * packet * (isLong ? 0.46 : 0.32 * sqrt(vCrowd));
  col += mix(ICE, COLD, clamp(pulse * 0.4, 0.0, 0.6) * crisp) * pulse * (isLong ? 0.75 : 0.62);
  outColor = vec4(col * mask, 1.0);
}
`;

/** Graduated rings: gimbals around the nucleus, a dial on every cluster, and the orbit rails. */
export const DIAL_VERT = /* glsl */ `
${NOISE}
${NETWORK}
${RIBBON}
uniform float uFlow;
in vec4 aArc;  // angle, radius, tick length (0 = arc piece), frame
in vec3 aDial; // arc span, brightness, seed
out float vLight;

void main() {
  Frame f = frameOf(int(aArc.w));
  vec3 a;
  vec3 b;
  float light = aDial.y;
  if (aArc.z == 0.0) {
    float a1 = aArc.x + aDial.x;
    a = vec3(cos(aArc.x), 0.0, sin(aArc.x)) * aArc.y;
    b = vec3(cos(a1), 0.0, sin(a1)) * aArc.y;
  } else {
    // Tick length is a live readout: smooth noise, quantised so the ring steps like an encoder.
    float level = noise3(vec3(cos(aArc.x) * 2.6, sin(aArc.x) * 2.6, uFlow * 0.22 + aArc.w * 9.0));
    level = floor(smoothstep(0.25, 0.8, level) * 6.0) / 6.0;
    float len = aArc.z * (0.3 + 1.5 * level * aDial.z);
    vec3 dir = vec3(cos(aArc.x), 0.0, sin(aArc.x));
    a = dir * aArc.y;
    b = dir * (aArc.y + len);
    light *= 0.45 + 1.6 * level * level;
  }
  light *= 1.0 + f.state.y * 1.6;
  vec3 pa = placePoint(f, a);
  vec3 pb = placePoint(f, b);
  vec3 p = mix(pa, pb, position.x);
  vLight = light;
  ribbon((viewMatrix * vec4(p, 1.0)).xyz, mat3(viewMatrix) * (pb - pa), position.y, 0.014, 0.9 * uDpr, 0.0);
}
`;

export const DIAL_FRAG = /* glsl */ `
${PALETTE}
${RIBBON_FRAG}
in float vLight;
out vec4 outColor;
void main() {
  outColor = vec4(mix(ICE, COLD, clamp(vLight, 0.0, 1.0)) * vLight * ribbonMask(), 1.0);
}
`;

export const PARTICLE_VERT = /* glsl */ `
${NOISE}
${NETWORK}
in vec4 aRand;
in float aLayer; // 0 far field, 1 orbital stream, 2 foreground dust
uniform mat4 uShutter; // view-projection a fixed exposure time ago
uniform vec2 uResolution;
uniform float uFlow;
uniform float uExtent;
uniform float uSurge;
out vec2 vP;
flat out vec4 vCapsule; // streak vector px, radius px, blur px
flat out float vLight;

void main() {
  vec3 world;
  float size;
  float light;
  if (aLayer < 0.5) {
    float y = aRand.y * 2.0 - 1.0;
    float a = aRand.x * 6.2831853 + uTime * 0.0022;
    float ring = sqrt(max(0.0, 1.0 - y * y));
    world = vec3(cos(a) * ring, y, sin(a) * ring) * uExtent * (2.2 + aRand.z * 3.6);
    size = 0.06 + pow(aRand.w, 12.0) * 0.2;
    light = 0.34 + 0.22 * sin(uTime * (0.3 + aRand.w) + aRand.x * 90.0);
  } else if (aLayer < 1.5) {
    // Streams on nested orbits; inner lanes run faster and all of them ride the flow clock.
    float lane = floor(aRand.y * 9.0) / 9.0;
    float r = mix(4.6, uExtent * 1.12, pow(lane, 0.85)) + (aRand.z - 0.5) * 2.4;
    float a = aRand.x * 6.2831853 + uFlow * (1.1 / (2.0 + r * 0.55)) * (0.75 + aRand.w * 0.5) * (mod(lane * 9.0, 2.0) < 0.5 ? 1.0 : -0.7);
    float tilt = (lane - 0.5) * 0.9;
    vec3 p = vec3(cos(a) * r, (aRand.w - 0.5) * (0.5 + r * 0.05), sin(a) * r);
    vec3 warp = vec3(noise3(p * 0.21 + uTime * 0.05), noise3(p.yzx * 0.21 + 17.0 - uTime * 0.04), noise3(p.zxy * 0.21 + 41.0)) - 0.5;
    p += warp * (1.6 + r * 0.12);
    world = vec3(p.x, p.y * cos(tilt) - p.z * sin(tilt), p.y * sin(tilt) + p.z * cos(tilt));
    size = 0.014 + aRand.w * 0.022;
    light = 0.2 + 0.34 * aRand.z + uSurge * 0.35;
  } else {
    vec3 box = vec3(26.0, 18.0, 26.0);
    vec3 drift = vec3(0.012, 0.018, -0.009) * uTime + vec3(0.0, uFlow * 0.006, 0.0);
    world = cameraPosition + (fract(aRand.xyz + drift - cameraPosition / box) - 0.5) * box;
    vec3 edge = abs(world - cameraPosition) / (box * 0.5);
    size = 0.008 + aRand.w * aRand.w * 0.02;
    light = 0.9 * smoothstep(1.0, 0.7, max(edge.x, max(edge.y, edge.z)));
  }

  vec4 mv = viewMatrix * vec4(world, 1.0);
  vec4 now = projectionMatrix * mv;
  vec4 then = uShutter * vec4(world, 1.0);
  float dist = -mv.z;
  if (dist < 0.4 || then.w < 0.2) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 a = now.xy / now.w * 0.5 * uResolution;
  vec2 b = then.xy / then.w * 0.5 * uResolution;
  vec2 streak = b - a;
  float len = length(streak);
  float maxLen = 130.0 * uDpr;
  if (len > maxLen) { streak *= maxLen / len; len = maxLen; }

  float truePx = size / (dist * uPx);
  float dotPx = clamp(truePx, 0.55 * uDpr, 9.0 * uDpr);
  float blur = blurPx(dist, (aLayer > 1.5 ? 26.0 : 9.0) * uDpr);
  float r = dotPx + blur;
  float ext = r + blur * 0.3 + 1.5;
  vec2 dir = len > 0.01 ? streak / len : vec2(1.0, 0.0);
  // Defocused dust stays round; only motion longer than its own disc becomes a streak.
  len = max(0.0, len - blur * 2.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  vec2 local = vec2(mix(-ext, len + ext, position.x + 0.5), position.y * 2.0 * ext);
  vP = local;
  vCapsule = vec4(len, dotPx, blur, 0.0);
  float energy = dotPx / r;
  float dim = aLayer < 0.5 ? 1.0 : haze(dist);
  vLight = light * dim * energy * energy * min(1.0, 0.3 + truePx / dotPx) / (1.0 + len / (3.0 * r)) * (aLayer > 1.5 ? 0.7 : 1.0);
  vec2 px = a + dir * local.x + nrm * local.y;
  gl_Position = vec4(px / (0.5 * uResolution), 0.0, 1.0);
}
`;

export const PARTICLE_FRAG = /* glsl */ `
${PALETTE}
in vec2 vP;
flat in vec4 vCapsule;
flat in float vLight;
out vec4 outColor;
void main() {
  float x = vP.x - clamp(vP.x, 0.0, vCapsule.x);
  float d = length(vec2(x, vP.y));
  float r = vCapsule.y + vCapsule.z;
  float soft = 0.6 + vCapsule.z * 0.28;
  float a = 1.0 - smoothstep(r - soft, r + soft, d);
  // A faint rim gives defocused dust the look of a real lens.
  a *= 1.0 + 0.5 * smoothstep(0.55, 0.95, d / r) * step(3.0, vCapsule.z);
  // Comet, not capsule: the streak dims towards where the particle came from.
  a *= 1.0 - 0.88 * clamp((vP.x + r) / (vCapsule.x + 2.0 * r), 0.0, 1.0) * smoothstep(1.0, 4.0, vCapsule.x / r);
  outColor = vec4(mix(ICE, COLD, 0.18) * a * vLight, 1.0);
}
`;

/* ------------------------------------------------------------------ post */

export const SCREEN_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** Highlights plus a decaying history of themselves: motion trails that never smear the fine lines. */
export const TRAIL_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uHistory;
uniform vec2 uTexel;
uniform float uDecay;
out vec4 outColor;
void main() {
  vec3 c = texture(uScene, vUv + uTexel * vec2(-0.5, -0.5)).rgb
         + texture(uScene, vUv + uTexel * vec2(0.5, -0.5)).rgb
         + texture(uScene, vUv + uTexel * vec2(-0.5, 0.5)).rgb
         + texture(uScene, vUv + uTexel * vec2(0.5, 0.5)).rgb;
  c = min(c * 0.25, vec3(12.0));
  float peak = max(c.r, max(c.g, c.b));
  vec3 bright = c * smoothstep(0.22, 0.95, peak);
  vec3 past = texture(uHistory, vUv).rgb * uDecay;
  outColor = vec4(max(bright, past - 0.0006), 1.0);
}
`;

export const DOWN_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D uSource;
uniform vec2 uTexel;
out vec4 outColor;
void main() {
  vec3 c = texture(uSource, vUv).rgb * 4.0;
  c += texture(uSource, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  c += texture(uSource, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  c += texture(uSource, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  c += texture(uSource, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  outColor = vec4(c / 8.0, 1.0);
}
`;

export const UP_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D uSource;
uniform sampler2D uBase;
uniform vec2 uTexel;
uniform float uSpread;
out vec4 outColor;
void main() {
  vec3 c = texture(uSource, vUv + uTexel * vec2(-1.0, 0.0)).rgb
         + texture(uSource, vUv + uTexel * vec2(1.0, 0.0)).rgb
         + texture(uSource, vUv + uTexel * vec2(0.0, -1.0)).rgb
         + texture(uSource, vUv + uTexel * vec2(0.0, 1.0)).rgb;
  c += 2.0 * (texture(uSource, vUv + uTexel * vec2(-0.5, 0.5)).rgb
            + texture(uSource, vUv + uTexel * vec2(0.5, 0.5)).rgb
            + texture(uSource, vUv + uTexel * vec2(0.5, -0.5)).rgb
            + texture(uSource, vUv + uTexel * vec2(-0.5, -0.5)).rgb);
  outColor = vec4(texture(uBase, vUv).rgb + c / 12.0 * uSpread, 1.0);
}
`;

/** Light scattered by the medium: closed-form airlight per source, shafts of noise at the nucleus. */
export const VOLUME_FRAG = /* glsl */ `
${NOISE}
in vec2 vUv;
uniform vec3 uEye;
uniform mat3 uRay; // columns: right * aspect * tan, up * tan, forward
uniform vec4 uLights[15];
uniform int uLightCount;
uniform float uTime;
uniform float uSurge;
uniform sampler2D uBright;
uniform vec2 uCoreUv;
uniform float uRays;
out vec4 outColor;

float airlight(vec3 q, vec3 d, float soft, out vec3 nearest) {
  float b = dot(q, d);
  nearest = d * b - q;
  float h = sqrt(dot(nearest, nearest) + soft * soft);
  return (atan(b / h) + 1.5707963) / h;
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 dir = normalize(uRay * vec3(ndc, 1.0));
  vec3 nearest;
  float core = airlight(uLights[0].xyz - uEye, dir, 1.5, nearest);
  vec3 n = normalize(nearest + vec3(1e-4));
  float shaft = noise3(n * 4.2 + vec3(0.0, uTime * 0.11, 0.0)) * noise3(n * 11.0 - vec3(uTime * 0.07));
  float fall = exp(-length(nearest) * 0.085);
  float light = core * uLights[0].w * fall * (0.35 + 4.2 * shaft * (0.7 + uSurge));
  for (int i = 1; i < uLightCount; i++) {
    vec3 ignore;
    float a = airlight(uLights[i].xyz - uEye, dir, 2.6, ignore);
    light += a * a * uLights[i].w;
  }
  // Toe: thin haze falls back to black, only real concentrations of light stay visible.
  light = light * light / (light + 0.05);
  light *= 0.75 + 0.5 * noise3(uEye * 0.05 + dir * 5.0 + vec3(uTime * 0.03));
  vec3 col = vec3(0.16, 0.42, 0.85) * light + vec3(0.5, 0.62, 0.7) * light * light * 0.5;

  if (uRays > 0.0) {
    vec2 stepUv = (uCoreUv - vUv) * 0.62 / 18.0;
    vec2 at = vUv + stepUv * hash31(vec3(gl_FragCoord.xy, 1.0));
    float weight = 1.0;
    vec3 sum = vec3(0.0);
    for (int i = 0; i < 18; i++) {
      sum += min(texture(uBright, at).rgb, vec3(2.0)) * weight;
      weight *= 0.9;
      at += stepUv;
    }
    col += sum * uRays * vec3(0.34, 0.53, 0.68) / 18.0;
  }
  outColor = vec4(col, 1.0);
}
`;

export const COMPOSITE_FRAG = /* glsl */ `
${NOISE}
in vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uTrail;
uniform sampler2D uBloom;
uniform sampler2D uVolume;
uniform float uBloomGain;
uniform float uTrailGain;
uniform float uExposure;
uniform float uTime;
uniform float uFadeIn;
out vec4 outColor;

vec3 filmic(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 c = vUv - 0.5;
  float edge = dot(c, c);
  vec2 shift = c * edge * 0.0045;
  vec3 col = vec3(texture(uScene, vUv + shift).r, texture(uScene, vUv).g, texture(uScene, vUv - shift).b);
  col += texture(uTrail, vUv).rgb * uTrailGain;
  col += texture(uBloom, vUv).rgb * uBloomGain;
  col += texture(uVolume, vUv).rgb;
  col += vec3(0.0010, 0.0017, 0.0032);
  col *= uExposure * uFadeIn * (1.0 - smoothstep(0.12, 0.62, edge) * 0.62);
  col = pow(filmic(col), vec3(1.0 / 2.2));
  float grain = hash31(vec3(gl_FragCoord.xy, fract(uTime * 7.31) * 311.0)) - 0.5;
  outColor = vec4(col + grain * 0.014, 1.0);
}
`;
