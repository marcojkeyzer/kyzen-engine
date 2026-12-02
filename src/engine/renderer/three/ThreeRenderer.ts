import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Renderer } from '../Renderer';

/**
 * Three.js-backed renderer (WebGL2 today; Three supports a WebGPU backend
 * that can be swapped in behind the same interface).
 *
 * The scene graph lives here for now (Three's Object3D tree). As the engine
 * matures, the core should own its own scene graph and hand snapshots to the
 * renderer — that's the boundary that lets us swap in raw WebGPU or a WASM
 * core later without touching the app.
 */
export class ThreeRenderer implements Renderer {
  readonly domElement: HTMLCanvasElement;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.domElement = this.renderer.domElement;
    container.appendChild(this.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b0d12);

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    this.camera.position.set(3, 2, 4);

    this.controls = new OrbitControls(this.camera, this.domElement);
    this.controls.enableDamping = true;

    this.addLights();
    this.addDemoScene();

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

  private addLights(): void {
    const ambient = new THREE.HemisphereLight(0xffffff, 0x444455, 0.6);
    const key = new THREE.DirectionalLight(0xffffff, 2);
    key.position.set(4, 6, 3);
    this.scene.add(ambient, key);
  }

  private addDemoScene(): void {
    const grid = new THREE.GridHelper(20, 20, 0x334, 0x222833);
    this.scene.add(grid);

    const box = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x5a8dff, metalness: 0.3, roughness: 0.4 }),
    );
    box.position.y = 0.5;
    this.scene.add(box);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(20, 20),
      new THREE.MeshStandardMaterial({ color: 0x181b23, roughness: 0.9 }),
    );
    ground.rotation.x = -Math.PI / 2;
    this.scene.add(ground);
  }
}