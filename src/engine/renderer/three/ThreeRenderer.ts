import * as THREE from 'three';
import type { Renderer } from '../Renderer';
import type { FoliagePass } from '../ssdm/FoliagePass';
import type { Settings } from '../../settings/Settings';
import type { Terrain } from '../../world/Terrain';
import { Atmosphere } from './Atmosphere';
import { SunLighting } from './SunLighting';
import type { Forest } from './Forest';
import { ViewWindPass } from '../ViewWindPass';
import { FrameBudget, GpuFrameTimer } from './FrameBudget';
import { OpaqueReflectionSource } from './OpaqueReflectionSource';
import { CloudLayer } from './CloudLayer';
import type { GroundScatter } from './GroundScatter';

/**
 * Three.js-backed renderer (WebGL2 today; Three supports a WebGPU backend
 * that can be swapped in behind the same interface).
 *
 * Owns the scene, camera and renderer. Engine/world systems add their objects
 * to `scene` and drive `update()` each frame. The scene graph lives here for
 * now; as the core matures it will own its own scene graph and hand snapshots
 * to the renderer — that's the boundary that lets us swap in raw WebGPU or a
 * WASM core later without touching the app.
 */
export class ThreeRenderer implements Renderer {
  readonly domElement: HTMLCanvasElement;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly gl: WebGL2RenderingContext;
  private readonly atmosphere: Atmosphere;
  private readonly sunlight?: SunLighting;
  private readonly viewWind: ViewWindPass;
  private windDelta = 0;
  private elapsed = 0;
  private readonly drawSize = new THREE.Vector2();
  private readonly viewport = new THREE.Vector2(1, 1);
  private readonly budget = new FrameBudget();
  private readonly gpuTimer: GpuFrameTimer;
  private reflections?: OpaqueReflectionSource;
  private readonly clouds: CloudLayer;
  private appliedScale = 1;
  private scaleLimit = 1;
  private adaptive = false;
  private fallbackStart: number | null = null;
  private readonly player = new THREE.Group();
  private readonly capsule = new THREE.Mesh(new THREE.CapsuleGeometry(0.35, 1.1, 4, 10), new THREE.MeshNormalMaterial());
  private readonly capsuleDebug = new THREE.Mesh(this.capsule.geometry, new THREE.MeshBasicMaterial({
    color: 0xffd166, wireframe: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }));
  private playerRadius = 0.35;
  private playerHeight = 1.8;
  private frameFence: WebGLSync | null = null;

  constructor(container: HTMLElement, private readonly settings: Settings, private readonly foliage?: FoliagePass, private readonly forest?: Forest, private readonly terrain?: Terrain, private readonly scatter?: GroundScatter) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      logarithmicDepthBuffer: true, // avoids z-fighting across the huge depth range (D1)
      preserveDrawingBuffer: true, // enables screenshot/readback for the playtest harness
    });
    // Three r163+ requires WebGL2; its TypeScript return type still allows WebGL1.
    this.gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.gpuTimer = new GpuFrameTimer(this.gl);
    this.domElement = this.renderer.domElement;
    container.appendChild(this.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xbcd2e6); // clear color behind the sky pass
    this.atmosphere = new Atmosphere(settings);
    this.clouds = new CloudLayer(settings);
    terrain?.water.setClouds(this.clouds);
    if (terrain) this.sunlight = new SunLighting(settings, terrain);
    this.viewWind = foliage?.viewWind ?? new ViewWindPass(settings);
    this.scene.add(this.atmosphere.sky);
    this.player.add(this.capsule, this.capsuleDebug);
    this.player.visible = false;

    // Beyond even the corners of the outer LOD ring at maximum render range.
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.5, 140000);
    // Free-fly camera starts its pose; the FreeCamera controller drives this object.
    this.camera.position.set(0, 20, 40);
    this.camera.lookAt(0, 0, 0);

    const size = container.getBoundingClientRect();
    this.resize(size.width, size.height);
  }

  resize(width: number, height: number): void {
    this.viewport.set(Math.max(1, width), Math.max(1, height));
    this.scaleLimit = this.settings.get('renderScale', 100) / 100;
    this.budget.reset(this.scaleLimit);
    this.gpuTimer.reset();
    this.fallbackStart = null;
    this.applyResolution(this.scaleLimit);
    this.camera.aspect = this.viewport.x / this.viewport.y;
    this.camera.updateProjectionMatrix();
  }

  private applyResolution(scale: number): void {
    this.appliedScale = scale;
    this.renderer.setSize(Math.max(1, Math.round(this.viewport.x * scale)), Math.max(1, Math.round(this.viewport.y * scale)), false);
    this.renderer.getDrawingBufferSize(this.drawSize);
    this.foliage?.resize(this.drawSize.x, this.drawSize.y);
  }

  sampleGround(terrain: Terrain, x: number, z: number, radius: number): Promise<number | null> {
    return terrain.sampleGround(this.renderer, this.camera, x, z, radius);
  }

  updatePlayer(eye: THREE.Vector3, eyeHeight: number, radius: number, height: number, thirdPerson: boolean, debug: boolean, grounded = false): void {
    this.terrain?.water.trackPlayer(eye, eyeHeight, grounded, this.elapsed);
    this.player.visible = thirdPerson || debug;
    this.capsule.visible = thirdPerson;
    this.capsuleDebug.visible = debug;
    if (!this.player.visible) return;
    if (radius !== this.playerRadius || height !== this.playerHeight) {
      this.playerRadius = radius;
      this.playerHeight = height;
      this.capsule.geometry.dispose();
      this.capsule.geometry = new THREE.CapsuleGeometry(radius, Math.max(0, height - 2 * radius), 4, 10);
      this.capsuleDebug.geometry = this.capsule.geometry;
    }
    this.player.position.set(eye.x, eye.y - eyeHeight + height / 2, eye.z);
  }

  updateAtmosphere(delta: number, elapsed: number): void {
    this.windDelta = delta;
    this.elapsed = elapsed;
    this.atmosphere.update(elapsed);
    this.clouds.update(delta);
  }

  /** @inheritdoc */
  render(_world?: unknown, trackGpuCompletion = false): void {
    const limit = this.settings.get('renderScale', 100) / 100;
    // Direct renders used by probes and offline captures stay deterministic.
    const adaptive = false;
    if (adaptive !== this.adaptive || limit !== this.scaleLimit) {
      this.adaptive = adaptive;
      this.scaleLimit = limit;
      this.budget.reset(limit);
      this.gpuTimer.reset();
      this.fallbackStart = null;
    }
    if (adaptive) this.gpuTimer.poll((ms) => this.budget.sample(ms));
    const scale = adaptive ? this.budget.scale : limit;
    if (scale !== this.appliedScale) this.applyResolution(scale);
    const start = adaptive && !this.gpuTimer.available ? performance.now() : null;
    if (adaptive) this.gpuTimer.begin();
    try { this.drawFrame(); }
    finally { if (adaptive) this.gpuTimer.end(); }
    if (this.frameFence || trackGpuCompletion) {
      const gl = this.gl;
      if (this.frameFence) gl.deleteSync(this.frameFence);
      this.frameFence = trackGpuCompletion ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
      if (this.frameFence) gl.flush();
    }
    this.fallbackStart = this.frameFence ? start : null;
    if (start !== null && !this.frameFence) this.budget.sample(performance.now() - start);
  }

  private drawFrame(): void {
    const atmosphereTime = this.foliage?.windElapsed ?? this.elapsed;
    this.forest?.prepare(this.camera, this.viewport.y, this.drawSize.y, atmosphereTime);
    this.forest?.update(this.renderer, this.camera);
    this.scatter?.update(this.renderer, this.camera, atmosphereTime);
    this.sunlight?.update(this.renderer, this.camera, this.forest);
    const water = this.terrain?.water;
    const reflectWater = water?.needsReflection;
    this.clouds.update();
    const opaque = reflectWater || this.clouds.enabled
      ? (this.reflections ??= new OpaqueReflectionSource()).acquire(this.drawSize.x, this.drawSize.y)
      : undefined;
    if (!opaque) this.reflections?.release();
    if (!this.clouds.enabled) this.clouds.release();
    let split = false;
    if (this.foliage) {
      split = this.foliage.renderToScreen(this.renderer, this.scene, this.camera, this.windDelta, this.forest, this.terrain, opaque, this.scatter);
      if (opaque) this.renderer.setRenderTarget(opaque);
    } else {
      this.viewWind.update(this.renderer, this.camera, this.windDelta);
      if (opaque) this.renderer.setRenderTarget(opaque);
      this.renderer.render(this.scene, this.camera);
    }
    this.windDelta = 0;
    if (split) this.terrain!.setDistanceLayer(1);
    try {
      this.forest?.render(this.renderer, this.camera, false);
      this.scatter?.render(this.renderer, this.camera);
    } finally { if (split) this.terrain!.setDistanceLayer(0); }
    if (this.player.visible) {
      // Render after SSDM: the player never enters the terrain capture.
      const autoClear = this.renderer.autoClear;
      this.renderer.autoClear = false;
      try { this.renderer.render(this.player, this.camera); }
      finally { this.renderer.autoClear = autoClear; }
    }
    if (opaque) this.reflections!.present(this.renderer, this.camera, opaque);
    water?.render(this.renderer, this.camera, this.elapsed, reflectWater ? opaque : undefined);
    if (opaque) this.clouds.render(this.renderer, this.camera, opaque);
    this.sunlight?.renderShafts(this.renderer, this.camera);
    this.atmosphere.renderParticles(this.renderer, this.camera, this.drawSize.y, this.viewWind.texture);
  }

  canSubmitFrame(): boolean {
    if (!this.frameFence) return true;
    const gl = this.gl;
    const status = gl.clientWaitSync(this.frameFence, 0, 0);
    if (status === gl.TIMEOUT_EXPIRED) return false;
    gl.deleteSync(this.frameFence);
    this.frameFence = null;
    if (this.fallbackStart !== null && status !== gl.WAIT_FAILED) this.budget.sample(performance.now() - this.fallbackStart);
    this.fallbackStart = null;
    return true;
  }

  dispose(): void {
    if (this.frameFence) this.gl.deleteSync(this.frameFence);
    this.frameFence = null;
    this.gpuTimer.dispose();
    this.reflections?.dispose();
    this.clouds.dispose();
    if (this.foliage) this.foliage.dispose();
    else this.viewWind.dispose();
    this.forest?.dispose();
    this.scatter?.dispose();
    this.atmosphere.dispose();
    this.sunlight?.dispose();
    this.capsule.geometry.dispose();
    this.capsule.material.dispose();
    this.capsuleDebug.material.dispose();
    this.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        const mat = obj.material as THREE.Material | THREE.Material[];
        (Array.isArray(mat) ? mat : [mat]).forEach((m) => m.dispose());
      }
    });
    this.renderer.dispose();
    this.domElement.remove();
  }
}