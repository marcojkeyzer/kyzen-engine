import * as THREE from 'three';
import type { Renderer } from '../Renderer';
import type { FoliagePass } from '../ssdm/FoliagePass';
import type { Settings } from '../../settings/Settings';
import type { Terrain } from '../../world/Terrain';
import { Atmosphere } from './Atmosphere';
import { SunLighting } from './SunLighting';
import type { Forest } from './Forest';
import { ViewWindPass } from '../ViewWindPass';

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
  private readonly drawSize = new THREE.Vector2();
  private readonly player = new THREE.Group();
  private readonly capsule = new THREE.Mesh(new THREE.CapsuleGeometry(0.35, 1.1, 4, 10), new THREE.MeshNormalMaterial());
  private readonly capsuleDebug = new THREE.Mesh(this.capsule.geometry, new THREE.MeshBasicMaterial({
    color: 0xffd166, wireframe: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }));
  private playerRadius = 0.35;
  private playerHeight = 1.8;
  private frameFence: WebGLSync | null = null;

  constructor(container: HTMLElement, settings: Settings, private readonly foliage?: FoliagePass, private readonly forest?: Forest, terrain?: Terrain) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      logarithmicDepthBuffer: true, // avoids z-fighting across the huge depth range (D1)
      preserveDrawingBuffer: true, // enables screenshot/readback for the playtest harness
    });
    // Three r163+ requires WebGL2; its TypeScript return type still allows WebGL1.
    this.gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.domElement = this.renderer.domElement;
    container.appendChild(this.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xbcd2e6); // clear color behind the sky pass
    this.atmosphere = new Atmosphere(settings);
    if (terrain) this.sunlight = new SunLighting(settings, terrain);
    this.viewWind = foliage?.viewWind ?? new ViewWindPass(settings);
    this.scene.add(this.atmosphere.sky);
    this.player.add(this.capsule, this.capsuleDebug);
    this.player.visible = false;

    // Beyond even the corners of the outer LOD ring at maximum render range.
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.5, 50000);
    // Free-fly camera starts its pose; the FreeCamera controller drives this object.
    this.camera.position.set(0, 20, 40);
    this.camera.lookAt(0, 0, 0);

    const size = container.getBoundingClientRect();
    this.resize(size.width, size.height);
  }

  resize(width: number, height: number): void {
    this.renderer.setSize(Math.max(1, width), Math.max(1, height), false);
    this.renderer.getDrawingBufferSize(this.drawSize);
    this.foliage?.resize(this.drawSize.x, this.drawSize.y);
    this.camera.aspect = this.drawSize.x / this.drawSize.y;
    this.camera.updateProjectionMatrix();
  }

  sampleGround(terrain: Terrain, x: number, z: number, radius: number): Promise<number | null> {
    return terrain.sampleGround(this.renderer, this.camera, x, z, radius);
  }

  updatePlayer(eye: THREE.Vector3, eyeHeight: number, radius: number, height: number, thirdPerson: boolean, debug: boolean): void {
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
    this.atmosphere.update(elapsed);
  }

  /** @inheritdoc */
  render(_world?: unknown, trackGpuCompletion = false): void {
    this.forest?.prepare(this.camera, this.drawSize.y);
    this.forest?.update(this.renderer, this.camera);
    this.sunlight?.update(this.renderer, this.camera, this.forest);
    if (this.foliage) {
      this.foliage.renderToScreen(this.renderer, this.scene, this.camera, this.windDelta);
    } else {
      this.viewWind.update(this.renderer, this.camera, this.windDelta);
      this.renderer.render(this.scene, this.camera);
    }
    this.windDelta = 0;
    this.forest?.render(this.renderer, this.camera);
    if (this.player.visible) {
      // Render after SSDM: the player never enters the terrain capture.
      const autoClear = this.renderer.autoClear;
      this.renderer.autoClear = false;
      try { this.renderer.render(this.player, this.camera); }
      finally { this.renderer.autoClear = autoClear; }
    }
    this.sunlight?.renderShafts(this.renderer, this.camera);
    this.atmosphere.renderParticles(this.renderer, this.camera, this.drawSize.y, this.viewWind.texture);
    if (this.frameFence || trackGpuCompletion) {
      const gl = this.gl;
      if (this.frameFence) gl.deleteSync(this.frameFence);
      this.frameFence = trackGpuCompletion ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
      if (this.frameFence) gl.flush();
    }
  }

  canSubmitFrame(): boolean {
    if (!this.frameFence) return true;
    const gl = this.gl;
    if (gl.clientWaitSync(this.frameFence, 0, 0) === gl.TIMEOUT_EXPIRED) return false;
    gl.deleteSync(this.frameFence);
    this.frameFence = null;
    return true;
  }

  dispose(): void {
    if (this.frameFence) this.gl.deleteSync(this.frameFence);
    this.frameFence = null;
    if (this.foliage) this.foliage.dispose();
    else this.viewWind.dispose();
    this.forest?.dispose();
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