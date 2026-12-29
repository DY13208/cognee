import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { COMPOSITE_FRAG, DOWN_FRAG, SCREEN_VERT, TRAIL_FRAG, UP_FRAG, VOLUME_FRAG } from "./shaders";

export const MAX_LIGHTS = 15;

export interface PostSettings {
  bloomLevels: number;
  trails: boolean;
  rays: boolean;
}

export interface FrameLook {
  dt: number;
  time: number;
  exposure: number;
  bloom: number;
  surge: number;
  fadeIn: number;
  lightCount: number;
}

function pass(fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: SCREEN_VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
}

function target(): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
}

/** HDR scene -> trails -> bloom pyramid + volumetric light -> graded output. */
export class PostPipeline {
  settings: PostSettings;
  readonly lights: THREE.Vector4[] = Array.from({ length: MAX_LIGHTS }, () => new THREE.Vector4());

  private readonly scene = target();
  private trail = target();
  private history = target();
  private readonly volume = target();
  private readonly down: THREE.WebGLRenderTarget[];
  private readonly up: THREE.WebGLRenderTarget[];
  private readonly quad = new FullScreenQuad();
  private readonly trailMat = pass(TRAIL_FRAG, {
    uScene: { value: null }, uHistory: { value: null }, uTexel: { value: new THREE.Vector2() }, uDecay: { value: 0 },
  });
  private readonly downMat = pass(DOWN_FRAG, { uSource: { value: null }, uTexel: { value: new THREE.Vector2() } });
  private readonly upMat = pass(UP_FRAG, {
    uSource: { value: null }, uBase: { value: null }, uTexel: { value: new THREE.Vector2() }, uSpread: { value: 0.86 },
  });
  private readonly volumeMat: THREE.ShaderMaterial;
  private readonly compositeMat = pass(COMPOSITE_FRAG, {
    uScene: { value: null }, uTrail: { value: null }, uBloom: { value: null }, uVolume: { value: null },
    uBloomGain: { value: 0.1 }, uTrailGain: { value: 0 }, uExposure: { value: 1 }, uTime: { value: 0 }, uFadeIn: { value: 0 },
  });
  private readonly right = new THREE.Vector3();
  private readonly upward = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly core = new THREE.Vector3();

  constructor(private readonly renderer: THREE.WebGLRenderer, settings: PostSettings) {
    this.settings = settings;
    this.down = Array.from({ length: settings.bloomLevels }, target);
    this.up = Array.from({ length: settings.bloomLevels }, target);
    this.volumeMat = pass(VOLUME_FRAG, {
      uEye: { value: new THREE.Vector3() }, uRay: { value: new THREE.Matrix3() }, uLights: { value: this.lights },
      uLightCount: { value: 1 }, uTime: { value: 0 }, uSurge: { value: 0 }, uBright: { value: null },
      uCoreUv: { value: new THREE.Vector2() }, uRays: { value: 0 },
    });
  }

  setSize(width: number, height: number): void {
    this.scene.setSize(width, height);
    const halfW = Math.max(1, Math.round(width / 2));
    const halfH = Math.max(1, Math.round(height / 2));
    this.trail.setSize(halfW, halfH);
    this.history.setSize(halfW, halfH);
    this.volume.setSize(Math.max(1, Math.round(width / 4)), Math.max(1, Math.round(height / 4)));
    for (let i = 0; i < this.down.length; i += 1) {
      const w = Math.max(1, Math.round(width / 2 ** (i + 2)));
      const h = Math.max(1, Math.round(height / 2 ** (i + 2)));
      this.down[i].setSize(w, h);
      this.up[i].setSize(w, h);
    }
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, look: FrameLook): void {
    const { renderer } = this;
    renderer.setRenderTarget(this.scene);
    renderer.clear();
    renderer.render(scene, camera);

    // Trails, decayed by elapsed time rather than by frame.
    const trail = this.trailMat.uniforms;
    trail.uScene.value = this.scene.texture;
    trail.uHistory.value = this.history.texture;
    trail.uTexel.value.set(1 / this.scene.width, 1 / this.scene.height);
    trail.uDecay.value = this.settings.trails ? Math.exp(-look.dt * 7.5) : 0;
    this.draw(this.trailMat, this.trail);

    let source = this.trail;
    for (const level of this.down) {
      this.downMat.uniforms.uSource.value = source.texture;
      this.downMat.uniforms.uTexel.value.set(1 / source.width, 1 / source.height);
      this.draw(this.downMat, level);
      source = level;
    }
    for (let i = this.down.length - 2; i >= 0; i -= 1) {
      this.upMat.uniforms.uSource.value = source.texture;
      this.upMat.uniforms.uBase.value = this.down[i].texture;
      this.upMat.uniforms.uTexel.value.set(1 / source.width, 1 / source.height);
      this.draw(this.upMat, this.up[i]);
      source = this.up[i];
    }

    this.renderVolume(camera, look);

    const composite = this.compositeMat.uniforms;
    composite.uScene.value = this.scene.texture;
    composite.uTrail.value = this.trail.texture;
    composite.uBloom.value = source.texture;
    composite.uVolume.value = this.volume.texture;
    composite.uTrailGain.value = this.settings.trails ? 0.34 : 0;
    composite.uBloomGain.value = look.bloom;
    composite.uExposure.value = look.exposure;
    composite.uTime.value = look.time;
    composite.uFadeIn.value = look.fadeIn;
    this.draw(this.compositeMat, null);

    [this.trail, this.history] = [this.history, this.trail];
  }

  dispose(): void {
    for (const item of [this.scene, this.trail, this.history, this.volume, ...this.down, ...this.up]) item.dispose();
    for (const item of [this.trailMat, this.downMat, this.upMat, this.volumeMat, this.compositeMat]) item.dispose();
    this.quad.dispose();
  }

  private renderVolume(camera: THREE.PerspectiveCamera, look: FrameLook): void {
    const uniforms = this.volumeMat.uniforms;
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    camera.matrixWorld.extractBasis(this.right, this.upward, this.forward);
    this.right.multiplyScalar(tan * camera.aspect);
    this.upward.multiplyScalar(tan);
    this.forward.negate();
    (uniforms.uRay.value as THREE.Matrix3).set(
      this.right.x, this.upward.x, this.forward.x,
      this.right.y, this.upward.y, this.forward.y,
      this.right.z, this.upward.z, this.forward.z,
    );
    uniforms.uEye.value.copy(camera.position);
    uniforms.uLightCount.value = Math.min(MAX_LIGHTS, look.lightCount);
    uniforms.uTime.value = look.time;
    uniforms.uSurge.value = look.surge;
    uniforms.uBright.value = this.down[0].texture;

    this.core.set(this.lights[0].x, this.lights[0].y, this.lights[0].z).applyMatrix4(camera.matrixWorldInverse);
    const inFront = THREE.MathUtils.smoothstep(-this.core.z, 0.5, 4);
    if (inFront > 0) {
      this.core.applyMatrix4(camera.projectionMatrix);
      uniforms.uCoreUv.value.set(this.core.x * 0.5 + 0.5, this.core.y * 0.5 + 0.5);
    }
    const off = Math.max(Math.abs(this.core.x), Math.abs(this.core.y));
    uniforms.uRays.value = this.settings.rays && inFront > 0
      ? inFront * (1 - THREE.MathUtils.smoothstep(off, 1, 2)) * (0.32 + look.surge * 0.5)
      : 0;
    this.draw(this.volumeMat, this.volume);
  }

  private draw(material: THREE.ShaderMaterial, output: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material;
    this.renderer.setRenderTarget(output);
    this.quad.render(this.renderer);
  }
}
