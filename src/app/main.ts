import { Engine } from '../engine/Engine';
import { FreeCamera } from '../engine/camera/FreeCamera';
import { ThreeRenderer } from '../engine/renderer/three/ThreeRenderer';
import { Settings, DEFAULT_SETTINGS } from '../engine/settings/Settings';
import { SettingsPanel } from '../engine/ui/SettingsPanel';
import { initShortcutGuard } from '../engine/ui/ShortcutGuard';
import { Terrain } from '../engine/world/Terrain';
import './style.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app not found');

const renderer = new ThreeRenderer(app);

const settings = new Settings(DEFAULT_SETTINGS(), () => {});
const terrain = new Terrain(settings);
renderer.scene.add(terrain.group);

// Free-fly camera drives the renderer's camera.
const cam = new FreeCamera(renderer.camera, renderer.domElement);

// Tweakable settings UI (D5) — reads the same store terrain/shader use.
const panel = new SettingsPanel(settings);
app.appendChild(panel.el);

// Reset-camera button (top-left).
const resetBtn = document.createElement('button');
resetBtn.className = 'kyzen-reset';
resetBtn.textContent = '⟲ Reset camera';
resetBtn.addEventListener('click', () => cam.reset());
app.appendChild(resetBtn);

// Block browser hotkeys (Ctrl+S/D/W…) while the game runs.
initShortcutGuard();

// Keep the canvas sized to its container.
const resize = () => {
  const rect = app.getBoundingClientRect();
  renderer.resize(rect.width, rect.height);
};
window.addEventListener('resize', resize);

const engine = new Engine(
  renderer,
  {},
  (delta) => {
    cam.update(delta);
    // Re-center clipmap rings on the camera and refresh shader uniforms.
    terrain.update(renderer.camera);
  },
);
engine.start();

// Debug/playtest hook.
(window as unknown as { __kyzen: unknown }).__kyzen = { renderer, terrain, cam };

// Basic cleanup for HMR-friendly dev.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    engine.stop();
    renderer.dispose();
    window.removeEventListener('resize', resize);
  });
}