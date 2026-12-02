import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Renderer } from '../Renderer';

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
  private readonly controls: OrbitControls;

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      logarithmicDepthBuffer: true, // avoids z-fighting across the huge depth range (D1)
      preserveDrawingBuffer: true, // enables screenshot/readback for the playtest harness
    });
    this.domElement = this.renderer.domElement;
    container.appendChild(this.domElement);

    this.scene = new THREE.Scene();
    // Sky color = procedural fog color; far plane reaches beyond the outermost
    // LOD ring so nothing is ever clipped (D1: no distance culling).
    this.scene.background = new THREE.Color(0xbcd2e6);

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.5, 40000);
    this.camera.position.set(0, 30, 40);

    this.controls = new OrbitControls(this.camera, this.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2.05; // don't go under the terrain

    const size = container.getBoundingClientRect();
    this.resize(size.width, size.height);
  }

  resize(width: number, height: number): void {
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }

  /** @inheritdoc */
  render(): void {
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.controls.dispose();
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