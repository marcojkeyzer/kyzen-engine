import * as THREE from 'three';
import type { Renderer } from '../Renderer';
import type { FoliagePass } from '../ssdm/FoliagePass';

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
  private readonly drawSize = new THREE.Vector2();

  constructor(container: HTMLElement, private readonly foliage?: FoliagePass) {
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

  /** @inheritdoc */
  render(): void {
    if (this.foliage) {
      this.foliage.renderToScreen(this.renderer, this.scene, this.camera);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  dispose(): void {
    this.foliage?.dispose();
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