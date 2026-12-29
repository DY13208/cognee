import * as THREE from "three";
import { CameraRig, SHOT_NAMES, type RigWorld } from "./cameraRig";
import { isText, seededRandom, type KnowledgeGraph3D, type Quality } from "./graphLayout";
import { MAX_LIGHTS, PostPipeline } from "./postPipeline";
import { NEVER, propagatePulse } from "./pulse";
import { Motor, Rhythm } from "./rhythm";
import {
  DIAL_FRAG,
  DIAL_VERT,
  EDGE_FRAG,
  EDGE_VERT,
  LONG_VERT,
  NODE_FRAG,
  NODE_VERT,
  PARTICLE_FRAG,
  PARTICLE_VERT,
} from "./shaders";

export interface EngineHud {
  cruise: boolean;
  autoCruise: boolean;
  shot: number;
}

export interface EngineOptions {
  canvas: HTMLCanvasElement;
  /** Layer the engine writes node names into. */
  labels: HTMLElement;
  graph: KnowledgeGraph3D;
  quality: Quality;
  onHud: (hud: EngineHud) => void;
  /** A node was opened, or closed with -1. */
  onSelect: (node: number) => void;
  /** Called every frame with the progress of the current shot. Must not trigger a render. */
  onProgress: (progress: number) => void;
}

const TEX_WIDTH = 128;
const PULSE_SLOTS = 4;
const GIMBALS = [
  { radius: 4.5, tick: 0.2, count: 180, tilt: [0.35, 0.1], speed: 0.21 },
  { radius: 5.3, tick: 0.34, count: 240, tilt: [-0.55, 0.4], speed: -0.15 },
  { radius: 6.2, tick: 0.24, count: 300, tilt: [1.1, -0.3], speed: 0.11 },
  { radius: 7.2, tick: 0.5, count: 360, tilt: [0.12, -0.16], speed: -0.07 },
];

const fract = (value: number) => value - Math.floor(value);

function hash31(x: number, y: number, z: number): number {
  let a = fract(x * 0.1031);
  let b = fract(y * 0.1031);
  let c = fract(z * 0.1031);
  const d = a * (c + 31.32) + b * (b + 31.32) + c * (a + 31.32);
  a += d;
  b += d;
  c += d;
  return fract((a + b) * c);
}

/** Same value noise as the shaders, so the CPU knows where a node really is on screen. */
function noise3(x: number, y: number, z: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const ease = (f: number) => f * f * (3 - 2 * f);
  const fx = ease(x - ix);
  const fy = ease(y - iy);
  const fz = ease(z - iz);
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const row = (dy: number, dz: number) => mix(hash31(ix, iy + dy, iz + dz), hash31(ix + 1, iy + dy, iz + dz), fx);
  return mix(mix(row(0, 0), row(1, 0), fy), mix(row(0, 1), row(1, 1), fy), fz);
}

export function detectQuality(): Quality {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  const cores = navigator.hardwareConcurrency ?? 8;
  const small = Math.min(window.innerWidth, window.innerHeight) < 600;
  return memory <= 4 || cores <= 4 || small ? "low" : "high";
}

function labelText(name: string): string {
  return name.length > 18 ? `${name.slice(0, 17)}…` : name;
}

/** Close enough to keep names apart without measuring the DOM. */
/** The entity a cluster is built around. */
function isTopic(node: { kind: string; level: number }): boolean {
  return node.kind === "entity" && node.level === 0;
}

function labelWidth(text: string, hub: boolean): number {
  let width = 0;
  for (const char of text) width += char.charCodeAt(0) > 255 ? 13 : 7.5;
  return hub ? width * 1.25 : width;
}

interface Label {
  element: HTMLSpanElement;
  node: number;
  width: number;
}

export class KnowledgeNetworkEngine {
  private readonly options: EngineOptions;
  private readonly canvas: HTMLCanvasElement;
  private readonly quality: Quality;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1200);
  private readonly post: PostPipeline;
  private readonly rig: CameraRig;
  private readonly random = seededRandom(Date.now());
  private readonly rhythm = new Rhythm(this.random);
  private readonly calm: boolean;

  private graph: KnowledgeGraph3D;
  private group = new THREE.Group();
  private motors: Motor[] = [];
  private readonly bands = [new Motor(0.034, this.random), new Motor(-0.021, this.random)];
  private readonly gimbals = GIMBALS.map((ring) => new Motor(ring.speed, this.random));
  private matrices: THREE.Matrix4[] = [];
  private nodeTexture: THREE.DataTexture | null = null;
  private arrivalTexture: THREE.DataTexture | null = null;
  private frameTexture: THREE.DataTexture | null = null;
  private trunkBow: Float32Array = new Float32Array(0);
  private named: number[] = [];
  private readonly slotEnd = new Float32Array(PULSE_SLOTS);
  private readonly pulseGain = new Float32Array(PULSE_SLOTS);
  /** Fades live pulses out when bursts are switched off. */
  private burstLevel = 1;
  private arrivals: Array<{ cluster: number; time: number; amount: number }> = [];
  private scheduled: Array<{ time: number; run: () => void }> = [];

  private readonly uniforms = {
    uNodes: { value: null as THREE.Texture | null },
    uArrival: { value: null as THREE.Texture | null },
    uFrames: { value: null as THREE.Texture | null },
    uPulseGain: { value: new THREE.Vector4() },
    uTime: { value: 0 },
    uFlow: { value: 0 },
    uActivity: { value: 0.5 },
    uSurge: { value: 0 },
    uPx: { value: 0.001 },
    uFocus: { value: 60 },
    uAperture: { value: 0.05 },
    uDpr: { value: 1 },
    uHaze: { value: 0.01 },
    uExtent: { value: 40 },
    uLineGain: { value: 1 },
    uSelected: { value: -1 },
    uHover: { value: -1 },
    uShutter: { value: new THREE.Matrix4() },
    uResolution: { value: new THREE.Vector2(1, 1) },
  };

  private raf = 0;
  private running = false;
  private lastFrame = 0;
  private time = 0;
  private nextPulse = 1.6;
  private width = 1;
  private height = 1;
  private ratio = 1;
  private maxRatio = 1;
  private particles: THREE.InstancedBufferGeometry | null = null;
  private particleCount = 0;

  // Frame-time governor
  private frameAverage = 1 / 60;
  private slowFor = 0;
  private settleFor = 2.5;
  private degraded = 0;

  private readonly pointers = new Map<number, { x: number; y: number }>();
  private pressAt = { x: 0, y: 0, moved: false, pan: false };
  private pinch = 0;
  private hover = -1;
  private hoverAt: { x: number; y: number } | null = null;
  private labels: Label[] = [];
  private labelTimer = 0;
  private hoverTimer = 0;
  private readonly observer: ResizeObserver;

  private readonly lastPosition = new THREE.Vector3();
  private readonly lastRotation = new THREE.Quaternion();
  private readonly shutterCamera = new THREE.PerspectiveCamera();
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly euler = new THREE.Euler();

  constructor(options: EngineOptions) {
    this.options = options;
    this.canvas = options.canvas;
    this.graph = options.graph;
    this.quality = options.quality;
    this.calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: false, // ribbons and sprites are analytically antialiased in the shaders
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.toneMapping = THREE.NoToneMapping;
    const high = this.quality === "high";
    this.post = new PostPipeline(this.renderer, { bloomLevels: high ? 5 : 4, trails: high, rays: high });

    this.scene.matrixAutoUpdate = false;
    this.scene.add(this.group);
    this.buildParticles();
    this.buildGraph();

    this.rig = new CameraRig(this.camera, () => this.rigWorld, () => this.pickCluster(), this.random);
    this.rig.onShot = (shot, cluster) => this.reactToShot(shot, cluster);
    if (this.calm) this.rig.setAutoCruise(false);

    this.bind();
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.canvas.parentElement ?? this.canvas);
    this.resize();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrame = performance.now();
    this.emitHud();
    this.raf = requestAnimationFrame(this.tick);
  }

  dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    this.unbind();
    this.disposeGraph();
    this.particles?.dispose();
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh) (object.material as THREE.Material).dispose();
    });
    this.post.dispose();
    this.renderer.dispose();
    this.options.labels.replaceChildren();
  }

  setGraph(graph: KnowledgeGraph3D): void {
    if (graph === this.graph) return;
    this.graph = graph;
    this.disposeGraph();
    this.buildGraph();
    this.rig.reset();
    this.hover = -1;
    this.nextPulse = this.time + 1.2;
    this.emitHud();
  }

  setAutoCruise(enabled: boolean): void {
    this.rig.setAutoCruise(enabled);
    if (enabled) this.select(-1);
    this.emitHud();
  }

  /** Pulses and surges on or off. The steady flow of light and particles is not affected. */
  setBursts(enabled: boolean): void {
    if (this.rhythm.bursts === enabled) return;
    this.rhythm.bursts = enabled;
    if (enabled) {
      // Whatever was still on its way when they were switched off must not come back.
      this.clearPulses();
      this.burstLevel = 1;
      this.nextPulse = this.time + 0.4;
    } else {
      this.arrivals = [];
      this.scheduled = [];
    }
  }

  jumpToShot(index: number): void {
    this.select(-1);
    this.rig.jumpTo(index);
    this.emitHud();
  }

  /** Flies to a node, opens it and lets a pulse run out from it. */
  focus(node: number): void {
    const target = this.graph.nodes[node];
    if (!target) return;
    const { kind, cluster } = target;
    this.rig.focusNode(node, kind === "hub" ? this.graph.clusters[cluster].radius * 2.7 : kind === "core" ? 14 : 6.5);
    this.select(node);
    this.firePulse(node, 1.4, 60, true);
    this.nextPulse = Math.max(this.nextPulse, this.time + 5);
    this.emitHud();
  }

  closeNode(): void {
    this.select(-1);
    this.rig.release();
  }

  /* ---------------------------------------------------------------- build */

  private material(vertexShader: string, fragmentShader: string): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: this.uniforms,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
  }

  private dataTexture(width: number, height: number): THREE.DataTexture {
    const texture = new THREE.DataTexture(
      new Float32Array(width * height * 4), width, height, THREE.RGBAFormat, THREE.FloatType,
    );
    texture.needsUpdate = true;
    return texture;
  }

  private addMesh(geometry: THREE.BufferGeometry, material: THREE.Material): void {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    this.group.add(mesh);
  }

  /** Strip with `segments` steps along x in [0, 1] and two sides at y = -1, 1. */
  private strip(segments: number): THREE.InstancedBufferGeometry {
    const geometry = new THREE.InstancedBufferGeometry();
    const positions = new Float32Array((segments + 1) * 6);
    const indices: number[] = [];
    for (let i = 0; i <= segments; i += 1) {
      positions.set([i / segments, -1, 0, i / segments, 1, 0], i * 6);
      if (i < segments) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    return geometry;
  }

  private buildGraph(): void {
    const { nodes, edges, longLinks, clusters, extent } = this.graph;
    const rand = seededRandom(nodes.length * 31 + clusters.length);
    const high = this.quality === "high";
    const count = nodes.length;

    this.motors = clusters.map((_, i) =>
      new Motor((i === 0 ? 0.1 : 0.07 + rand() * 0.07) * (i % 2 === 0 ? 1 : -1), this.random, 0.26));
    // Frames: clusters, then gimbals, then one static orbit rail per cluster.
    const frameCount = clusters.length + GIMBALS.length + clusters.length;
    this.matrices = Array.from({ length: frameCount }, () => new THREE.Matrix4());
    this.frameTexture = this.dataTexture(4, frameCount);
    const rows = Math.ceil(count / TEX_WIDTH);
    this.nodeTexture = this.dataTexture(TEX_WIDTH, rows);
    this.arrivalTexture = this.dataTexture(TEX_WIDTH, rows);
    this.clearPulses();
    this.uniforms.uNodes.value = this.nodeTexture;
    this.uniforms.uArrival.value = this.arrivalTexture;
    this.uniforms.uFrames.value = this.frameTexture;
    this.uniforms.uExtent.value = extent;
    this.uniforms.uHaze.value = 0.36 / extent;
    this.uniforms.uSelected.value = -1;
    this.uniforms.uHover.value = -1;

    // Nodes: one InstancedMesh, instance matrix = rest position and size in cluster space.
    const quad = new THREE.PlaneGeometry(1, 1);
    const mesh = new THREE.InstancedMesh(quad, this.material(NODE_VERT, NODE_FRAG), count);
    mesh.frustumCulled = false;
    const meta = new Float32Array(count * 4);
    const nodeData = this.nodeTexture.image.data as Float32Array;
    const matrix = new THREE.Matrix4();
    this.named = [];
    nodes.forEach((node, i) => {
      const slot = node.cluster + node.level * 0.1;
      // Hundreds of passages at full strength would melt a brain into one white ball.
      const quiet = node.kind === "entity" && isText(node);
      const size = node.kind === "core" ? 0.34
        : node.kind === "hub" ? 0.2
          : isTopic(node) ? 0.17
            : quiet ? 0.044 + node.importance * 0.026
              : node.kind === "entity" ? 0.075 + node.importance * 0.055
            : 0.024 + rand() ** 3 * 0.042;
      matrix.makeScale(size, size, size).setPosition(node.x, node.y, node.z);
      mesh.setMatrixAt(i, matrix);
      const kind = node.kind === "core" ? 0 : node.kind === "hub" ? 1 : node.kind === "entity" && !quiet ? 2 : 3;
      meta.set([slot, kind, rand(), node.importance * (quiet ? 0.6 : 1)], i * 4);
      nodeData.set([node.x, node.y, node.z, slot], i * 4);
      if (node.kind !== "synapse") this.named.push(i);
    });
    quad.setAttribute("aMeta", new THREE.InstancedBufferAttribute(meta, 4));
    this.group.add(mesh);

    // Connections inside clusters.
    const kinds = { tree: 0, lateral: 1, link: 2, trunk: 3, bridge: 4 } as const;
    const edgeData = new Float32Array(edges.length * 4);
    edges.forEach((edge, i) => edgeData.set([edge.source, edge.target, rand(), kinds[edge.kind]], i * 4));
    const edgeGeometry = this.strip(high ? 14 : 6);
    edgeGeometry.setAttribute("aEdge", new THREE.InstancedBufferAttribute(edgeData, 4));
    edgeGeometry.instanceCount = edges.length;
    this.addMesh(edgeGeometry, this.material(EDGE_VERT, EDGE_FRAG));

    // Cables from the nucleus and arcs between clusters.
    const strands = high ? 46 : 20;
    const ends: number[] = [];
    const shape: number[] = [];
    this.trunkBow = new Float32Array(clusters.length * 2);
    for (const link of longLinks) {
      if (link.kind === "trunk") {
        const cluster = nodes[link.target].cluster;
        const bow = (rand() - 0.5) * 0.34;
        const lift = 0.05 + rand() * 0.13;
        this.trunkBow.set([bow, lift], cluster * 2);
        const topic = clusters[cluster].berth !== undefined;
        for (let i = 0; i < (topic ? strands * 0.3 : strands); i += 1) {
          ends.push(link.source, link.target, rand(), kinds.trunk);
          shape.push(rand() * Math.PI * 2, 0.12 + Math.sqrt(rand()) * (topic ? 0.6 : 1.5), bow + (rand() - 0.5) * 0.02, lift + (rand() - 0.5) * 0.02);
        }
      } else {
        ends.push(link.source, link.target, rand(), kinds.bridge);
        shape.push(0, 0, (rand() - 0.5) * 0.36, (rand() - 0.35) * 0.5);
      }
    }
    const longGeometry = this.strip(high ? 96 : 32);
    longGeometry.setAttribute("aEdge", new THREE.InstancedBufferAttribute(new Float32Array(ends), 4));
    longGeometry.setAttribute("aStrand", new THREE.InstancedBufferAttribute(new Float32Array(shape), 4));
    longGeometry.instanceCount = ends.length / 4;
    this.addMesh(longGeometry, this.material(LONG_VERT, EDGE_FRAG));

    this.buildDials(rand);
    this.updateFrames(0);
  }

  private buildDials(rand: () => number): void {
    const { clusters } = this.graph;
    const arcs: number[] = [];
    const looks: number[] = [];
    const circle = (frame: number, radius: number, pieces: number, light: number, open = 0) => {
      const span = (Math.PI * 2) / pieces;
      for (let i = 0; i < pieces; i += 1) {
        if (open > 0 && Math.sin(i * span * 2 + frame) > 1 - open) continue;
        arcs.push(i * span, radius, 0, frame);
        looks.push(span, light, 0);
      }
    };
    const ticks = (frame: number, radius: number, count: number, length: number, light: number, live: number) => {
      for (let i = 0; i < count; i += 1) {
        const major = i % 30 === 0 ? 1.9 : i % 5 === 0 ? 1.25 : 0.8;
        arcs.push((i / count) * Math.PI * 2, radius, length * major, frame);
        looks.push(0, light, live);
      }
    };

    GIMBALS.forEach((ring, i) => {
      const frame = clusters.length + i;
      circle(frame, ring.radius, 144, 0.34, i % 2 === 0 ? 0 : 0.4);
      circle(frame, ring.radius - 0.12, 144, 0.13);
      ticks(frame, ring.radius + 0.05, ring.count, ring.tick, 0.26, 1);
    });
    clusters.forEach((cluster, i) => {
      if (i === 0) return;
      if (cluster.berth) {
        circle(i, cluster.radius * 1.25, 72, 0.12, 0.45);
        return;
      }
      circle(i, cluster.radius * 1.2, 108, 0.11, 0.45);
      ticks(i, cluster.radius * 1.215, 120, 0.13 + rand() * 0.08, 0.13, 0.8);
      circle(clusters.length + GIMBALS.length + i, cluster.orbitRadius, 220, 0.034);
    });

    const geometry = this.strip(1);
    geometry.setAttribute("aArc", new THREE.InstancedBufferAttribute(new Float32Array(arcs), 4));
    geometry.setAttribute("aDial", new THREE.InstancedBufferAttribute(new Float32Array(looks), 3));
    geometry.instanceCount = arcs.length / 4;
    this.addMesh(geometry, this.material(DIAL_VERT, DIAL_FRAG));
  }

  private buildParticles(): void {
    const layers = this.quality === "high" ? [2600, 5200, 420] : [1100, 1700, 150];
    this.particleCount = layers.reduce((sum, count) => sum + count, 0);
    const random = new Float32Array(this.particleCount * 4);
    const layer = new Float32Array(this.particleCount);
    // Shuffled, so lowering instanceCount thins every layer evenly.
    const order = layers.flatMap((count, index) => new Array<number>(count).fill(index));
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (let i = 0; i < this.particleCount; i += 1) {
      layer[i] = order[i];
      for (let k = 0; k < 4; k += 1) random[i * 4 + k] = this.random();
    }
    const quad = new THREE.PlaneGeometry(1, 1);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = quad.index;
    geometry.setAttribute("position", quad.getAttribute("position"));
    geometry.setAttribute("aRand", new THREE.InstancedBufferAttribute(random, 4));
    geometry.setAttribute("aLayer", new THREE.InstancedBufferAttribute(layer, 1));
    geometry.instanceCount = this.particleCount;
    const mesh = new THREE.Mesh(geometry, this.material(PARTICLE_VERT, PARTICLE_FRAG));
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.particles = geometry;
  }

  private disposeGraph(): void {
    this.group.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
      if (object instanceof THREE.InstancedMesh) object.dispose();
    });
    this.group.clear();
    this.nodeTexture?.dispose();
    this.arrivalTexture?.dispose();
    this.frameTexture?.dispose();
    this.labels = [];
    this.options.labels.replaceChildren();
  }

  /* ------------------------------------------------------------ kinematics */

  private updateFrames(dt: number): void {
    const { clusters } = this.graph;
    const { rate } = this.rhythm;
    for (const band of this.bands) band.update(dt, rate);
    for (const motor of this.motors) motor.update(dt, rate);
    for (const motor of this.gimbals) motor.update(dt, rate);

    const data = this.frameTexture?.image.data as Float32Array;
    const write = (index: number, matrix: THREE.Matrix4, twist: number, energy: number) => {
      // Light adds up on screen: the more nodes a cluster packs, the less each may flare when a pulse passes.
      const crowd = Math.min(1, Math.sqrt(450 / Math.max(1, clusters[index]?.nodeCount ?? 1)));
      const e = matrix.elements;
      data.set([e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14], twist, energy, crowd, 0], index * 16);
    };

    clusters.forEach((cluster, i) => {
      const motor = this.motors[i];
      this.q1.setFromEuler(this.euler.set(cluster.tiltX, 0, cluster.tiltZ));
      if (cluster.berth) {
        // Topic clusters travel with their brain and sway a little around their berth. Brains come first in the list.
        const { reach, out, up, side } = cluster.berth;
        this.v3.setFromMatrixPosition(this.matrices[cluster.home]);
        const flat = Math.hypot(this.v3.x, this.v3.z) || 1;
        const ox = this.v3.x / flat;
        const oz = this.v3.z / flat;
        const along = side + 0.16 * Math.sin(this.time * 0.17 + cluster.phase);
        this.v1.set(ox * out - oz * along, up + 0.08 * Math.sin(this.time * 0.23 + cluster.phase * 2), oz * out + ox * along)
          .normalize().multiplyScalar(reach).add(this.v3);
      } else if (i > 0) {
        const angle = cluster.phase + this.bands[cluster.band].angle + cluster.slack * Math.sin(motor.angle * 1.7);
        this.v1.set(Math.cos(angle), 0, Math.sin(angle)).multiplyScalar(cluster.orbitRadius).applyQuaternion(this.q1);
        this.v1.y += cluster.lift + Math.sin(this.time * 0.19 + cluster.phase * 3) * 0.7;
        const rail = clusters.length + GIMBALS.length + i;
        this.matrices[rail].compose(this.v2.set(0, cluster.lift, 0), this.q1, this.v3.set(1, 1, 1));
        write(rail, this.matrices[rail], 0, motor.energy * 0.5);
      } else {
        this.v1.set(0, 0, 0);
      }
      this.q2.setFromEuler(this.euler.set(0.24 * Math.sin(this.time * 0.11 + i), motor.angle, 0.2 * Math.cos(this.time * 0.09 + i * 2)));
      const scale = 1 + 0.014 * Math.sin(this.time * 0.7 + i * 1.9) + Math.min(0.05, motor.energy * 0.03) - (this.rhythm.holding ? 0.012 : 0);
      this.matrices[i].compose(this.v1, this.q1.multiply(this.q2), this.v2.setScalar(scale));
      write(i, this.matrices[i], motor.twist, Math.min(1.6, motor.energy));
    });

    GIMBALS.forEach((ring, i) => {
      const motor = this.gimbals[i];
      this.q1.setFromEuler(this.euler.set(ring.tilt[0] + this.time * 0.021 * (i + 1), 0, ring.tilt[1] + this.time * 0.013 * (4 - i)));
      this.q2.setFromEuler(this.euler.set(0, motor.angle + motor.twist, 0));
      const index = clusters.length + i;
      this.matrices[index].compose(this.v1.set(0, 0, 0), this.q1.multiply(this.q2), this.v2.setScalar(1 + this.rhythm.surge * 0.05));
      write(index, this.matrices[index], 0, this.motors[0].energy * 0.7 + this.rhythm.beat * 0.25);
    });
    if (this.frameTexture) this.frameTexture.needsUpdate = true;
  }

  private nodeWorld = (index: number, out: THREE.Vector3): THREE.Vector3 => {
    const node = this.graph.nodes[index];
    const angle = this.motors[node.cluster].twist * node.level;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    out.set(node.x * c - node.z * s, node.y, node.x * s + node.z * c);
    if (node.level > 0) {
      // Mirrors settle() in the shaders, minus the pulse kick.
      const t = this.time;
      const seed = fract(node.x * 1.713 + node.y * 2.391 + node.z * 3.117);
      out.x += 0.055 * Math.sin(t * (0.5 + seed * 0.6) + seed * 40);
      out.y += 0.055 * Math.sin(t * (0.43 + seed * 0.5) + seed * 71);
      out.z += 0.055 * Math.cos(t * (0.37 + seed * 0.7) + seed * 23);
      const slot = node.cluster + node.level * 0.1;
      out.multiplyScalar(1 + (noise3(node.x * 0.42, node.y * 0.42 + t * 0.16, node.z * 0.42 + slot) - 0.5) * 0.13);
    }
    return out.applyMatrix4(this.matrices[node.cluster]);
  };

  private readonly rigWorld: RigWorld = (() => {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const engine = this;
    const end = new THREE.Vector3();
    const control = new THREE.Vector3();
    return {
      get extent() { return engine.graph.extent; },
      get clusterCount() { return engine.graph.clusters.length; },
      clusterPosition: (cluster: number, out: THREE.Vector3) => out.setFromMatrixPosition(engine.matrices[cluster]),
      clusterRadius: (cluster: number) => engine.graph.clusters[cluster].radius,
      nodePosition: engine.nodeWorld,
      // Same quadratic as LONG_VERT, without the strand offset.
      trunkPoint: (cluster: number, s: number, out: THREE.Vector3) => {
        end.setFromMatrixPosition(engine.matrices[cluster]);
        const length = end.length();
        control.set(-end.z, 0, end.x).normalize().multiplyScalar(engine.trunkBow[cluster * 2]);
        control.y += engine.trunkBow[cluster * 2 + 1];
        control.multiplyScalar(length).addScaledVector(end, 0.5);
        return out.copy(control).multiplyScalar(2 * s * (1 - s)).addScaledVector(end, s * s);
      },
    };
  })();

  /* --------------------------------------------------------------- activity */

  private clearPulses(): void {
    if (this.arrivalTexture) {
      (this.arrivalTexture.image.data as Float32Array).fill(NEVER);
      this.arrivalTexture.needsUpdate = true;
    }
    this.slotEnd.fill(0);
    this.arrivals = [];
    this.scheduled = [];
  }

  private firePulse(origin: number, strength: number, reach = 60, force = false): boolean {
    if (!this.rhythm.bursts) return false;
    let slot = -1;
    for (let i = 0; i < PULSE_SLOTS; i += 1) {
      if (this.slotEnd[i] <= this.time && (slot < 0 || this.slotEnd[i] < this.slotEnd[slot])) slot = i;
    }
    if (slot < 0) {
      if (!force) return false;
      slot = this.slotEnd.indexOf(Math.min(...this.slotEnd));
    }
    const texture = this.arrivalTexture;
    if (!texture) return false;
    const data = texture.image.data as Float32Array;
    const last = propagatePulse(this.graph.adjacency, origin, this.time, reach, data, PULSE_SLOTS, slot);
    texture.needsUpdate = true;
    this.slotEnd[slot] = last + 1.6;
    this.pulseGain[slot] = strength;
    this.graph.clusters.forEach((cluster, index) => {
      const time = data[cluster.hub * PULSE_SLOTS + slot];
      if (time < NEVER) this.arrivals.push({ cluster: index, time, amount: strength * 0.7 });
    });
    return true;
  }

  private after(seconds: number, run: () => void): void {
    if (!this.rhythm.bursts) return;
    this.scheduled.push({ time: this.time + seconds, run });
  }

  private randomNamed(cluster?: number): number {
    const pool = cluster == null ? this.named : this.named.filter((index) => this.graph.nodes[index].cluster === cluster);
    return pool[Math.floor(this.random() * pool.length)] ?? 0;
  }

  /** The film follows the activity: the most energised cluster is the likeliest next subject. */
  private pickCluster(): number {
    const { orbitCount } = this.graph;
    if (orbitCount < 1) return 0;
    let best = 1;
    let bestScore = -1;
    for (let i = 1; i <= orbitCount; i += 1) {
      const score = this.motors[i].energy + this.random() * 0.9;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return best;
  }

  private reactToShot(shot: number, cluster: number): void {
    const hub = this.graph.clusters[cluster]?.hub ?? 0;
    if (shot === 1) this.after(3.2, () => this.firePulse(0, 1.3, 60, true));
    if (shot === 2) this.after(2.4, () => this.firePulse(hub, 1.2, 3.2, true));
    if (shot === 3) {
      this.after(2.6, () => this.firePulse(this.randomNamed(cluster), 1, 1.7, true));
      this.after(6.2, () => this.firePulse(hub, 1.1, 2, true));
    }
    if (shot === 4) {
      this.after(3.4, () => this.firePulse(0, 1.5, 60, true));
      this.after(6, () => this.firePulse(0, 1.1, 60));
    }
    if (shot === 5) this.after(2.8, () => this.firePulse(hub, 1.4, 60, true));
  }

  private updateActivity(dt: number): void {
    if (!this.rhythm.bursts && this.burstLevel > 0) {
      this.burstLevel *= Math.exp(-dt * 6);
      if (this.burstLevel < 0.01) {
        this.burstLevel = 0;
        this.clearPulses();
      }
    }
    for (const event of this.rhythm.update(dt)) {
      if (event === "surge") {
        this.firePulse(0, 2, 60, true);
        this.after(0.55, () => this.firePulse(this.randomNamed(), 1.1, 60));
        this.motors.forEach((motor) => motor.kick((this.random() - 0.5) * 0.7));
        this.gimbals.forEach((motor, i) => motor.kick((i % 2 ? -1 : 1) * (0.9 + this.random() * 0.8)));
        this.nextPulse = this.time + 5;
      } else {
        const ring = this.gimbals[Math.floor(this.random() * this.gimbals.length)];
        ring.kick((this.random() < 0.7 ? 1 : -1) * (Math.PI / 24) * (1 + Math.floor(this.random() * (event === "accent" ? 6 : 3))));
        if (event === "accent" || this.random() < 0.3) {
          this.motors[Math.floor(this.random() * this.motors.length)].kick((this.random() - 0.5) * 0.34);
        }
        if (event === "accent" && this.random() < 0.6) this.firePulse(this.randomNamed(), 0.7, 1.5);
      }
    }
    if (this.time >= this.nextPulse && !this.rhythm.holding) {
      this.firePulse(this.random() < 0.55 ? 0 : this.randomNamed(), 1, 60);
      this.nextPulse = this.time + 4.5 + this.random() * 4;
    }
    this.arrivals = this.arrivals.filter((item) => {
      if (item.time > this.time) return true;
      this.motors[item.cluster].energy = Math.min(2, this.motors[item.cluster].energy + item.amount);
      return false;
    });
    const due = this.scheduled.filter((item) => item.time <= this.time);
    this.scheduled = this.scheduled.filter((item) => item.time > this.time);
    due.forEach((item) => item.run());
  }

  /* ------------------------------------------------------------------ frame */

  private tick = (now: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.tick);
    const elapsed = (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    this.govern(elapsed);
    const dt = Math.min(Math.max(elapsed, 0), 0.1) * (this.calm ? 0.35 : 1);
    this.time += dt;

    this.updateActivity(dt);
    this.updateFrames(dt);
    if (this.rig.update(dt, this.time, this.rhythm.surge)) {
      if (this.rig.cruising) this.select(-1);
      this.emitHud();
    }
    this.updateShutter(dt);
    this.updateUniforms();
    this.updateHover(dt);
    this.updateLabels(dt);
    this.options.onProgress(this.rig.cruising ? this.rig.shotProgress : 0);

    const { surge, beat, holding } = this.rhythm;
    this.post.render(this.scene, this.camera, {
      dt,
      time: this.time,
      exposure: (holding ? 0.94 : 1) * (1.2 + surge * 0.12),
      bloom: 0.115 + surge * 0.07 + beat * 0.012,
      surge,
      fadeIn: THREE.MathUtils.smoothstep(this.time, 0, 1.6),
      lightCount: Math.min(MAX_LIGHTS, this.graph.orbitCount + 1),
    });
  };

  /** Camera pose a fixed exposure ago, so streak length does not depend on the frame rate. */
  private updateShutter(dt: number): void {
    const { camera, shutterCamera } = this;
    if (dt > 0 && this.lastPosition.lengthSq() > 0) {
      const back = Math.min(3, 0.026 / dt);
      shutterCamera.position.lerpVectors(camera.position, this.lastPosition, back);
      this.q1.copy(camera.quaternion).invert().multiply(this.lastRotation);
      const angle = 2 * Math.acos(Math.min(1, Math.abs(this.q1.w)));
      if (angle > 1e-5) {
        const sign = this.q1.w < 0 ? -1 : 1;
        this.v1.set(this.q1.x, this.q1.y, this.q1.z).multiplyScalar(sign).normalize();
        this.q1.setFromAxisAngle(this.v1, angle * back);
        shutterCamera.quaternion.copy(camera.quaternion).multiply(this.q1);
      } else {
        shutterCamera.quaternion.copy(camera.quaternion);
      }
    } else {
      shutterCamera.position.copy(camera.position);
      shutterCamera.quaternion.copy(camera.quaternion);
    }
    this.lastPosition.copy(camera.position);
    this.lastRotation.copy(camera.quaternion);
    shutterCamera.updateMatrixWorld(true);
    this.uniforms.uShutter.value.multiplyMatrices(camera.projectionMatrix, shutterCamera.matrixWorldInverse);
  }

  private updateUniforms(): void {
    const u = this.uniforms;
    u.uTime.value = this.time;
    for (let slot = 0; slot < PULSE_SLOTS; slot += 1) u.uPulseGain.value.setComponent(slot, this.pulseGain[slot] * this.burstLevel);
    u.uFlow.value = this.rhythm.flow;
    u.uSurge.value = this.rhythm.surge;
    u.uActivity.value = this.rhythm.holding ? 0.18 : 0.3 + this.rhythm.tension * 0.3 + this.rhythm.surge * 0.4;
    u.uPx.value = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) / u.uResolution.value.y;
    u.uFocus.value = this.rig.focusDistance;
    u.uAperture.value = this.rig.aperture;
    u.uHover.value = this.hover;

    const lights = this.post.lights;
    lights[0].set(0, 0, 0, 0.034 + this.motors[0].energy * 0.018 + this.rhythm.surge * 0.05 + this.rhythm.beat * 0.006);
    for (let i = 1; i < Math.min(MAX_LIGHTS, this.graph.orbitCount + 1); i += 1) {
      this.v1.setFromMatrixPosition(this.matrices[i]);
      lights[i].set(this.v1.x, this.v1.y, this.v1.z, 0.022 + this.motors[i].energy * 0.035);
    }
  }

  /** Trades resolution first, then effects, for frame rate. */
  private govern(elapsed: number): void {
    // Browsers and power savers throttle quiet windows to exactly 10 Hz. That is not a slow GPU.
    if (elapsed <= 0 || elapsed > 0.25 || Math.abs(elapsed - 0.1) < 0.0015) return;
    if (this.settleFor > 0) {
      this.settleFor -= elapsed;
      this.frameAverage = 1 / 60;
      return;
    }
    // Clamped, so one long hitch counts little while a steady slowdown still adds up.
    this.frameAverage += (Math.min(elapsed, 0.034) - this.frameAverage) * 0.05;
    this.slowFor = this.frameAverage > 1 / 54 ? this.slowFor + elapsed : 0;
    if (this.slowFor < 0.8) return;
    this.slowFor = 0;
    this.settleFor = 1;
    if (this.ratio > Math.max(0.75, this.maxRatio * 0.62)) {
      this.applyRatio(this.ratio * 0.87);
    } else if (this.degraded === 0) {
      this.degraded = 1;
      this.post.settings = { ...this.post.settings, rays: false };
      if (this.particles) this.particles.instanceCount = Math.floor(this.particleCount * 0.5);
    } else if (this.degraded === 1) {
      this.degraded = 2;
      this.post.settings = { ...this.post.settings, trails: false };
    }
  }

  private resize(): void {
    const box = (this.canvas.parentElement ?? this.canvas).getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return;
    this.width = box.width;
    this.height = box.height;
    this.camera.aspect = this.width / this.height;
    this.rig.setAspect(this.camera.aspect);
    // A pixel budget rather than a fixed ratio: 4K walls and phones both land near 60 FPS.
    const budget = this.quality === "high" ? 3.1e6 : 1.3e6;
    const previous = this.maxRatio;
    this.maxRatio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(budget / (this.width * this.height)));
    this.applyRatio(previous === 1 ? this.maxRatio : Math.min(this.maxRatio, this.maxRatio * (this.ratio / previous)));
    this.settleFor = Math.max(this.settleFor, 1);
  }

  private applyRatio(ratio: number): void {
    this.ratio = ratio;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(this.width, this.height, false);
    const { width, height } = this.canvas;
    this.uniforms.uResolution.value.set(width, height);
    this.uniforms.uDpr.value = Math.max(1, ratio);
    this.post.setSize(width, height);
  }

  /* ----------------------------------------------------------------- labels */

  private project(index: number, out: THREE.Vector3): number {
    this.nodeWorld(index, out);
    const distance = out.distanceTo(this.camera.position);
    out.project(this.camera);
    if (out.z > 1) return -1;
    out.x = (out.x * 0.5 + 0.5) * this.width;
    out.y = (-out.y * 0.5 + 0.5) * this.height;
    return distance;
  }

  /** A few times a second, pick which names are worth reading and keep them from colliding. */
  private chooseLabels(): void {
    const near = this.graph.extent * 0.42;
    const narrow = this.width < 700;
    const limit = narrow ? 8 : 18;
    const floor = this.height - (narrow ? 200 : 90); // keeps names clear of the controls
    const focused = this.uniforms.uSelected.value;
    const candidates: Array<{ node: number; score: number; x: number; y: number; width: number }> = [];
    const pointed = [focused, this.hover].filter((index) => index >= 0 && this.graph.nodes[index].kind === "synapse");
    for (const index of [...this.named, ...pointed]) {
      const node = this.graph.nodes[index];
      if (node.kind === "core") continue;
      const distance = this.project(index, this.v3);
      if (distance < 1.2) continue;
      const { x, y } = this.v3;
      if (x < 12 || y < 24 || x > this.width - 96 || y > floor) continue;
      const pinned = index === focused || index === this.hover;
      const topic = isTopic(node);
      if (!pinned && !topic && node.kind === "entity" && distance > near) continue;
      const score = (pinned ? 100 : 0) + (node.kind === "hub" ? 10 : topic ? 4 : 0) + node.importance * 2 - distance / near;
      candidates.push({ node: index, score, x, y, width: labelWidth(labelText(node.name), node.kind === "hub" || topic) });
    }
    candidates.sort((a, b) => b.score - a.score);
    const chosen: typeof candidates = [];
    for (const item of candidates) {
      if (chosen.length >= limit) break;
      const clear = chosen.every((other) => {
        if (Math.abs(other.y - item.y) > 22) return true;
        const left = other.x < item.x ? other : item;
        return Math.abs(other.x - item.x) > left.width + 24;
      });
      if (clear) chosen.push(item);
    }

    const keep = new Set(chosen.map((item) => item.node));
    this.labels = this.labels.filter((label) => {
      if (keep.has(label.node)) return true;
      // The next pointed-at name lands on the same spot, so this one cannot linger and fade.
      if (this.graph.nodes[label.node].kind === "synapse") {
        label.element.remove();
        return false;
      }
      label.element.dataset.state = "out";
      window.setTimeout(() => label.element.remove(), 420);
      return false;
    });
    const shown = new Set(this.labels.map((label) => label.node));
    for (const { node } of chosen) {
      if (shown.has(node)) continue;
      const source = this.graph.nodes[node];
      const element = document.createElement("span");
      element.className = "omm-label";
      element.dataset.kind = isTopic(source) ? "topic" : source.kind;
      element.textContent = labelText(source.name);
      this.options.labels.append(element);
      this.labels.push({ element, node, width: 0 });
      requestAnimationFrame(() => { element.dataset.state = "in"; });
    }
  }

  private updateLabels(dt: number): void {
    this.labelTimer -= dt;
    if (this.labelTimer <= 0) {
      this.labelTimer = 0.28;
      this.chooseLabels();
    }
    const focused = this.uniforms.uSelected.value;
    for (const label of this.labels) {
      const distance = this.project(label.node, this.v3);
      if (distance < 0) {
        label.element.style.visibility = "hidden";
        continue;
      }
      const hub = this.graph.nodes[label.node].level === 0;
      const gap = Math.min(46, 9 + ((hub ? 0.8 : 0.5) / distance) * this.height * 0.6);
      label.element.style.visibility = "visible";
      label.element.style.transform = `translate3d(${(this.v3.x + gap).toFixed(1)}px, ${this.v3.y.toFixed(1)}px, 0) translateY(-50%)`;
      label.element.toggleAttribute("data-active", label.node === focused || label.node === this.hover);
    }
  }

  /* ------------------------------------------------------------ interaction */

  private bind(): void {
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    this.canvas.addEventListener("contextmenu", this.onContextMenu);
  }

  private unbind(): void {
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerUp);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.canvas.removeEventListener("wheel", this.onWheel);
    this.canvas.removeEventListener("contextmenu", this.onContextMenu);
  }

  private onContextMenu = (event: Event): void => event.preventDefault();

  private onPointerDown = (event: PointerEvent): void => {
    this.canvas.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    this.pinch = 0;
    if (this.pointers.size === 1) {
      this.pressAt = { x: event.clientX, y: event.clientY, moved: false, pan: event.button === 2 || event.shiftKey };
    } else {
      this.pressAt.moved = true;
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    const previous = this.pointers.get(event.pointerId);
    if (!previous) {
      if (event.pointerType === "mouse") this.hoverAt = this.toLocal(event);
      return;
    }
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const span = Math.hypot(a.x - b.x, a.y - b.y);
      if (this.pinch > 0 && span > 0) this.rig.zoom(this.pinch / span);
      this.pinch = span;
      this.rig.pan(dx / 2, dy / 2, this.height);
      this.emitHud();
      return;
    }
    if (!this.pressAt.moved) {
      if (Math.hypot(event.clientX - this.pressAt.x, event.clientY - this.pressAt.y) < 5) return;
      this.pressAt.moved = true;
      this.rig.takeOver();
      this.rig.hold(true);
      this.emitHud();
    }
    if (this.pressAt.pan) this.rig.pan(dx, dy, this.height);
    else this.rig.rotate(dx, dy);
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (!this.pointers.delete(event.pointerId)) return;
    this.pinch = 0;
    if (this.pointers.size > 0) return;
    this.rig.hold(false);
    if (this.pressAt.moved || event.type === "pointercancel") return;
    const node = this.pick(this.toLocal(event), event.pointerType === "mouse" ? 20 : 34);
    if (node >= 0) this.focus(node);
    else if (this.uniforms.uSelected.value >= 0) this.closeNode();
  };

  private onPointerLeave = (): void => {
    this.hoverAt = null;
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const pixels = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
    this.rig.zoom(Math.exp(THREE.MathUtils.clamp(pixels, -240, 240) * 0.0015));
    this.emitHud();
  };

  private toLocal(event: PointerEvent): { x: number; y: number } {
    const box = this.canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  private updateHover(dt: number): void {
    // Every node is a candidate, so this runs about 15 times a second rather than every frame.
    this.hoverTimer -= dt;
    if (this.hoverTimer > 0) return;
    this.hoverTimer = 0.065;
    const next = this.hoverAt && this.pointers.size === 0 ? this.pick(this.hoverAt, 18) : -1;
    if (next === this.hover) return;
    this.hover = next;
    this.labelTimer = 0;
    this.canvas.style.cursor = next >= 0 ? "pointer" : "";
  }

  /** Nearest node around a screen point. Named nodes win over fillers that are about as close. */
  private pick(point: { x: number; y: number }, reach: number): number {
    let best = -1;
    let bestScore = Infinity;
    for (let index = 0; index < this.graph.nodes.length; index += 1) {
      const distance = this.project(index, this.v3);
      if (distance < 0.6) continue;
      const offset = Math.hypot(this.v3.x - point.x, this.v3.y - point.y);
      if (offset > reach) continue;
      const { kind } = this.graph.nodes[index];
      const score = offset + distance * 0.12 - (kind === "synapse" ? 0 : kind === "entity" ? 7 : 11);
      if (score < bestScore) {
        bestScore = score;
        best = index;
      }
    }
    return best;
  }

  private select(node: number): void {
    if (this.uniforms.uSelected.value === node) return;
    this.uniforms.uSelected.value = node;
    this.labelTimer = 0;
    this.options.onSelect(node);
  }

  private emitHud(): void {
    this.options.onHud({ cruise: this.rig.cruising, autoCruise: this.rig.autoCruise, shot: this.rig.shotIndex });
  }
}

export { SHOT_NAMES };
