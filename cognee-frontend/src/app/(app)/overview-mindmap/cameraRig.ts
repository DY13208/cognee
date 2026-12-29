import * as THREE from "three";
import { approach } from "./rhythm";

export const SHOT_NAMES = ["全局鸟瞰", "推进核心", "环绕集群", "深入连接", "顺流穿梭", "拉远归位"];
const SHOT_SECONDS = [12, 10.5, 12, 11, 10.5, 9];
const BLEND_SECONDS = 3.6;
const IDLE_SECONDS = 9;
/** Someone who opened a node is probably reading it. */
const READING_SECONDS = 45;

/** What the rig needs to know about the living scene. */
export interface RigWorld {
  extent: number;
  clusterCount: number;
  clusterPosition(cluster: number, out: THREE.Vector3): THREE.Vector3;
  clusterRadius(cluster: number): number;
  /** Point on the centre line of the nucleus -> cluster cable, s in [0, 1]. */
  trunkPoint(cluster: number, s: number, out: THREE.Vector3): THREE.Vector3;
  nodePosition(node: number, out: THREE.Vector3): THREE.Vector3;
}

interface Pose {
  target: THREE.Vector3;
  theta: number;
  phi: number;
  radius: number;
  fov: number;
  focus: number;
  aperture: number;
  roll: number;
}

interface ShotState {
  index: number;
  elapsed: number;
  theta: number;
  turn: number;
  cluster: number;
}

function createPose(): Pose {
  return { target: new THREE.Vector3(), theta: 0, phi: 1, radius: 60, fov: 40, focus: 60, aperture: 0.05, roll: 0 };
}

function copyPose(from: Pose, to: Pose): Pose {
  to.target.copy(from.target);
  to.theta = from.theta;
  to.phi = from.phi;
  to.radius = from.radius;
  to.fov = from.fov;
  to.focus = from.focus;
  to.aperture = from.aperture;
  to.roll = from.roll;
  return to;
}

function smooth(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

function shortestAngle(from: number, to: number): number {
  return THREE.MathUtils.euclideanModulo(to - from + Math.PI, Math.PI * 2) - Math.PI;
}

/** Drives the camera: a looping film of six shots, or the visitor's hand. */
export class CameraRig {
  cruising = true;
  autoCruise = true;
  /** Called when the film moves to a new shot, so the network can react to it. */
  onShot: (shot: number, cluster: number) => void = () => {};

  private shot: ShotState;
  private previous: ShotState | null = null;
  private frozen: Pose | null = null;
  private readonly pose = createPose();
  private readonly fromPose = createPose();
  private readonly offset = new THREE.Vector3();
  private readonly scratch = new THREE.Vector3();
  private readonly spherical = new THREE.Spherical();
  private portrait = 0;
  /** Extra distance for frames narrower than 16:9, so the outer clusters stay in view. */
  private fit = 1;

  // Manual state
  private goalRadius = 60;
  private velTheta = 0;
  private velPhi = 0;
  private readonly velTarget = new THREE.Vector3();
  private follow = -1;
  private idle = 0;
  private held = false;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly world: () => RigWorld,
    private readonly pickCluster: () => number,
    private readonly random: () => number,
  ) {
    this.shot = this.createShot(0, 0.7);
  }

  get shotIndex(): number {
    return this.shot.index;
  }

  get shotProgress(): number {
    return Math.min(1, this.shot.elapsed / SHOT_SECONDS[this.shot.index]);
  }

  get focusDistance(): number {
    return this.pose.focus;
  }

  get aperture(): number {
    return this.pose.aperture;
  }

  get followed(): number {
    return this.follow;
  }

  setAspect(aspect: number): void {
    this.portrait = THREE.MathUtils.clamp((1.15 - aspect) / 0.6, 0, 1);
    this.fit = THREE.MathUtils.lerp(THREE.MathUtils.clamp(1.72 / aspect, 1, 1.4), 1, this.portrait);
  }

  /** The graph was replaced: anything pointing at old nodes or clusters is stale. */
  reset(): void {
    this.follow = -1;
    this.previous = null;
    this.frozen = copyPose(this.pose, createPose());
    this.shot = this.createShot(0, this.pose.theta);
  }

  setAutoCruise(enabled: boolean): void {
    this.autoCruise = enabled;
    if (enabled) this.resume();
    else this.takeOver();
  }

  jumpTo(index: number): void {
    this.autoCruise = true;
    this.enterShot(index);
  }

  /** Hands control to the visitor. The film's momentum carries over and fades out. */
  takeOver(): void {
    this.idle = 0;
    if (!this.cruising) return;
    this.cruising = false;
    this.previous = null;
    this.frozen = null;
    this.goalRadius = this.pose.radius;
  }

  hold(active: boolean): void {
    this.held = active;
    this.idle = 0;
  }

  rotate(dx: number, dy: number): void {
    this.takeOver();
    this.velTheta = THREE.MathUtils.lerp(this.velTheta, -dx * 0.32, 0.5);
    this.velPhi = THREE.MathUtils.lerp(this.velPhi, -dy * 0.32, 0.5);
    this.pose.theta -= dx * 0.0042;
    this.pose.phi -= dy * 0.0042;
  }

  pan(dx: number, dy: number, viewportHeight: number): void {
    this.takeOver();
    this.follow = -1;
    const scale = (2 * Math.tan(THREE.MathUtils.degToRad(this.pose.fov) / 2) * this.pose.radius) / viewportHeight;
    this.scratch.setFromMatrixColumn(this.camera.matrixWorld, 0).multiplyScalar(-dx * scale);
    this.pose.target.add(this.scratch);
    this.scratch.setFromMatrixColumn(this.camera.matrixWorld, 1).multiplyScalar(dy * scale);
    this.pose.target.add(this.scratch);
    this.pose.target.clampLength(0, this.world().extent * 1.5);
  }

  zoom(factor: number): void {
    this.takeOver();
    this.goalRadius = THREE.MathUtils.clamp(this.goalRadius * factor, 1.4, this.world().extent * 4);
  }

  focusNode(node: number, distance: number): void {
    this.takeOver();
    this.follow = node;
    this.goalRadius = distance;
  }

  /** Stops following a node without moving the camera. */
  release(): void {
    this.follow = -1;
    this.idle = 0;
  }

  /** Returns true when cruise state changed on its own. */
  update(dt: number, time: number, surge: number): boolean {
    let changed = false;
    if (!this.cruising) {
      this.updateManual(dt);
      if (!this.held) this.idle += dt;
      if (this.autoCruise && this.idle > (this.follow >= 0 ? READING_SECONDS : IDLE_SECONDS)) {
        this.resume();
        changed = true;
      }
    }
    if (this.cruising) changed = this.updateCruise(dt) || changed;
    this.apply(time, surge);
    return changed;
  }

  private resume(): void {
    if (this.cruising) return;
    this.enterShot(this.follow >= 0 ? 5 : this.shot.index);
  }

  private enterShot(index: number): void {
    this.frozen = copyPose(this.pose, createPose());
    this.previous = null;
    this.follow = -1;
    this.cruising = true;
    this.shot = this.createShot(index, this.pose.theta);
    this.onShot(index, this.shot.cluster);
  }

  private createShot(index: number, theta: number): ShotState {
    return {
      index,
      elapsed: 0,
      theta,
      turn: this.random() < 0.5 ? -1 : 1,
      cluster: index >= 2 && index <= 4 ? this.pickCluster() : 1,
    };
  }

  private updateCruise(dt: number): boolean {
    let changed = false;
    this.shot.elapsed += dt;
    if (this.previous) this.previous.elapsed += dt;
    if (this.shot.elapsed >= SHOT_SECONDS[this.shot.index]) {
      const next = (this.shot.index + 1) % SHOT_NAMES.length;
      const cluster = this.shot.cluster;
      this.previous = this.shot;
      this.frozen = null;
      this.shot = this.createShot(next, this.pose.theta);
      // Orbit and dive stay with the same cluster, so the cut reads as one continuous move.
      if (next === 3) this.shot.cluster = cluster;
      this.onShot(next, this.shot.cluster);
      changed = true;
    }

    const previousTheta = this.pose.theta;
    const previousPhi = this.pose.phi;
    this.scratch.copy(this.pose.target);

    const live = this.evaluate(this.shot, this.pose);
    const blend = smooth(this.shot.elapsed / BLEND_SECONDS);
    if (blend < 1 && (this.previous || this.frozen)) {
      const from = this.previous ? this.evaluate(this.previous, this.fromPose) : (this.frozen as Pose);
      live.target.lerpVectors(from.target, live.target, blend);
      live.theta = from.theta + shortestAngle(from.theta, live.theta) * blend;
      live.phi = THREE.MathUtils.lerp(from.phi, live.phi, blend);
      // Distances blend in log space, which feels like constant zoom speed.
      live.radius = Math.exp(THREE.MathUtils.lerp(Math.log(from.radius), Math.log(live.radius), blend));
      live.focus = Math.exp(THREE.MathUtils.lerp(Math.log(from.focus), Math.log(live.focus), blend));
      live.fov = THREE.MathUtils.lerp(from.fov, live.fov, blend);
      live.aperture = THREE.MathUtils.lerp(from.aperture, live.aperture, blend);
      live.roll = THREE.MathUtils.lerp(from.roll, live.roll, blend);
    } else if (blend >= 1) {
      this.previous = null;
      this.frozen = null;
    }

    if (dt > 0) {
      this.velTheta = THREE.MathUtils.clamp(shortestAngle(previousTheta, live.theta) / dt, -1, 1);
      this.velPhi = THREE.MathUtils.clamp((live.phi - previousPhi) / dt, -1, 1);
      this.velTarget.subVectors(live.target, this.scratch).divideScalar(dt).clampLength(0, 12);
    }
    return changed;
  }

  private updateManual(dt: number): void {
    const { pose } = this;
    const damping = Math.exp(-dt * (this.held ? 14 : 3.4));
    if (!this.held) {
      pose.theta += this.velTheta * dt;
      pose.phi += this.velPhi * dt;
    }
    this.velTheta *= damping;
    this.velPhi *= damping;
    if (this.follow >= 0) {
      this.world().nodePosition(this.follow, this.scratch);
      pose.target.lerp(this.scratch, approach(3.6, dt));
      this.velTarget.set(0, 0, 0);
    } else {
      pose.target.addScaledVector(this.velTarget, dt);
      this.velTarget.multiplyScalar(Math.exp(-dt * 3));
    }
    pose.phi = THREE.MathUtils.clamp(pose.phi, 0.08, Math.PI - 0.08);
    pose.radius = Math.exp(THREE.MathUtils.lerp(Math.log(pose.radius), Math.log(this.goalRadius), approach(5, dt)));
    const ease = approach(1.8, dt);
    pose.fov = THREE.MathUtils.lerp(pose.fov, 42 + this.portrait * 14, ease);
    pose.roll = THREE.MathUtils.lerp(pose.roll, 0, ease);
    pose.focus = THREE.MathUtils.lerp(pose.focus, pose.radius, approach(5, dt));
    pose.aperture = THREE.MathUtils.lerp(pose.aperture, this.follow >= 0 ? 0.05 : 0.03, ease);
  }

  private evaluate(shot: ShotState, out: Pose): Pose {
    const world = this.world();
    const t = shot.elapsed;
    const u = t / SHOT_SECONDS[shot.index];
    const tall = this.portrait;
    const wide = world.extent * (2.24 + tall * 1.5) * this.fit;
    const sway = Math.sin(t * 0.43 + shot.theta);
    out.roll = 0;

    switch (shot.index) {
      case 0: {
        out.target.set(0, -world.extent * (0.06 + tall * 0.22), 0);
        out.theta = shot.theta + shot.turn * (0.045 * t + 0.1 * smooth(u));
        out.phi = THREE.MathUtils.lerp(1.08, 0.5, tall) - 0.2 * smooth(u * 0.9);
        out.radius = wide * (1 - 0.13 * smooth(u));
        out.fov = 40 + tall * 14;
        out.focus = out.radius * 0.92;
        out.aperture = 0.055;
        break;
      }
      case 1: {
        // Falls in fast, then brakes into a slow creep just outside the gimbals.
        const fall = 1 - Math.pow(1 - THREE.MathUtils.clamp((t - 0.6) / 7.2, 0, 1), 3);
        out.target.set(0, 0, 0);
        out.theta = shot.theta + shot.turn * (0.5 * fall + 0.05 * t);
        out.phi = 1.24 + 0.09 * sway;
        out.radius = THREE.MathUtils.lerp(world.extent * 1.05, 10.5 + tall * 6, fall) - Math.max(0, t - 5) * 0.32;
        out.fov = 44 + tall * 14;
        out.focus = Math.max(3, out.radius - 2.4);
        out.aperture = 0.042;
        break;
      }
      case 2: {
        const radius = world.clusterRadius(shot.cluster);
        world.clusterPosition(shot.cluster, out.target);
        const sweep = 0.5 * u + 0.5 * smooth(u);
        out.theta = shot.theta + shot.turn * (0.3 + 2.1 * sweep);
        out.phi = 1.3 - 0.45 * Math.sin(sweep * Math.PI);
        out.radius = radius * (3.1 - 0.75 * smooth(u) + tall * 1.5);
        out.fov = 40 + tall * 12;
        out.focus = out.radius - radius * 0.55;
        out.aperture = 0.052;
        out.roll = shot.turn * 0.07 * Math.sin(u * Math.PI);
        break;
      }
      case 3: {
        // Between the shells, looking across the lattice.
        const radius = world.clusterRadius(shot.cluster);
        world.clusterPosition(shot.cluster, out.target);
        const drift = shot.theta + shot.turn * (0.12 * t);
        out.target.x += Math.cos(drift * 1.3) * radius * 0.24;
        out.target.y += Math.sin(t * 0.24) * radius * 0.16;
        out.target.z += Math.sin(drift * 1.3) * radius * 0.24;
        out.theta = drift;
        out.phi = 1.42 + 0.16 * Math.sin(t * 0.31);
        out.radius = radius * (1.02 - 0.34 * smooth(u));
        out.fov = 54 + tall * 8;
        out.focus = radius * (0.62 + 0.24 * Math.sin(t * 0.5));
        out.aperture = 0.036;
        out.roll = shot.turn * 0.05 * sway;
        break;
      }
      case 4: {
        // Rides the cable outward with the data: hesitates, accelerates, brakes at the socket.
        const ride = 0.12 * u + 0.88 * smooth(u * 1.04);
        const s = 0.17 + 0.66 * ride;
        world.trunkPoint(shot.cluster, s, this.offset);
        world.trunkPoint(shot.cluster, Math.min(1, s + 0.2), out.target);
        this.scratch.subVectors(out.target, this.offset).normalize();
        this.offset.y += 0.62;
        this.offset.x += -this.scratch.z * 0.75 * shot.turn;
        this.offset.z += this.scratch.x * 0.75 * shot.turn;
        this.offset.sub(out.target);
        this.spherical.setFromVector3(this.offset);
        out.theta = this.spherical.theta;
        out.phi = this.spherical.phi;
        out.radius = Math.max(1.2, this.spherical.radius);
        out.fov = 60 + 8 * Math.sin(Math.min(1, u) * Math.PI) + tall * 6;
        out.focus = 6.5;
        out.aperture = 0.034;
        out.roll = shot.turn * 0.16 * Math.sin(ride * Math.PI * 2);
        break;
      }
      default: {
        const lift = smooth(u * 1.05);
        out.target.set(0, 0, 0);
        out.theta = shot.theta + shot.turn * (0.35 * lift + 0.04 * t);
        out.phi = THREE.MathUtils.lerp(1.4, THREE.MathUtils.lerp(1.12, 0.55, tall), lift);
        out.radius = THREE.MathUtils.lerp(world.extent * 0.8, wide * 1.06, lift);
        out.fov = 46 - 6 * lift + tall * 14;
        out.focus = out.radius * 0.9;
        out.aperture = 0.055;
      }
    }
    return out;
  }

  private apply(time: number, surge: number): void {
    const { pose, camera } = this;
    // Breath of an operated camera; scales with distance so it reads the same in every shot.
    const breath = 0.0028;
    const theta = pose.theta + Math.sin(time * 0.61) * breath + Math.sin(time * 1.37 + 2) * breath * 0.4;
    const phi = THREE.MathUtils.clamp(pose.phi + Math.sin(time * 0.53 + 1) * breath, 0.05, Math.PI - 0.05);
    this.offset.setFromSphericalCoords(pose.radius, phi, theta);
    camera.position.addVectors(pose.target, this.offset);
    camera.up.set(0, 1, 0);
    camera.lookAt(pose.target);
    camera.rotateZ(pose.roll);
    camera.fov = pose.fov + surge * 2.2;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }
}
