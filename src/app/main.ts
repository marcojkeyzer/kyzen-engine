import { Engine } from '../engine/Engine';
import { FreeCamera } from '../engine/camera/FreeCamera';
import { FoliagePass } from '../engine/renderer/ssdm/FoliagePass';
import { ThreeRenderer } from '../engine/renderer/three/ThreeRenderer';
import { Settings, DEFAULT_SETTINGS } from '../engine/settings/Settings';
import { SettingsPanel } from '../engine/ui/SettingsPanel';
import { initShortcutGuard } from '../engine/ui/ShortcutGuard';
import { Terrain } from '../engine/world/Terrain';
import { createCustomPreset, PRESET_DEFAULTS, SCENE_PRESETS } from './scenePresets';
import './style.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app not found');

const settings = new Settings(DEFAULT_SETTINGS(), () => {});
const surfaceRelief = new FoliagePass(settings);
const renderer = new ThreeRenderer(app, surfaceRelief);
const terrain = new Terrain(settings);
renderer.scene.add(terrain.group);

// Free-fly camera drives the renderer's camera.
const cam = new FreeCamera(renderer.camera, renderer.domElement);

// Tweakable settings UI (D5) — reads the same store terrain/shader use.
const sceneActions = SCENE_PRESETS.map(({ id, label, view, settings: overrides }) => ({
  id,
  label,
  apply: () => {
    settings.apply({ ...PRESET_DEFAULTS, ...overrides });
    cam.setView(view);
  },
}));
const panel = new SettingsPanel(settings, sceneActions, createCustomPreset(settings, cam));
app.appendChild(panel.el);

// Top-left toolbar: reset camera + fullscreen toggle.
const toolbar = document.createElement('div');
toolbar.className = 'kyzen-toolbar';

const resetBtn = document.createElement('button');
resetBtn.className = 'kyzen-btn';
resetBtn.textContent = '⟲ Reset camera';
resetBtn.addEventListener('click', () => cam.reset());
toolbar.appendChild(resetBtn);

const fsBtn = document.createElement('button');
fsBtn.className = 'kyzen-btn';
fsBtn.textContent = '⛶ Fullscreen';
const syncFSText = () => {
  fsBtn.textContent = document.fullscreenElement ? '⛶ Exit fullscreen' : '⛶ Fullscreen';
};
fsBtn.addEventListener('click', async () => {
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
  } else {
    await document.documentElement.requestFullscreen().catch(() => {});
  }
  syncFSText();
});
document.addEventListener('fullscreenchange', syncFSText);
toolbar.appendChild(fsBtn);

app.appendChild(toolbar);

// Block browser hotkeys (Ctrl+S/D/W…) while the game runs.
initShortcutGuard();

// Keep the canvas sized to its container.
const resize = () => {
  const rect = app.getBoundingClientRect();
  renderer.resize(rect.width, rect.height);
};
window.addEventListener('resize', resize);

let fpsAccum = 0;
let fpsFrames = 0;
let lastFpsUpdate = performance.now();

const engine = new Engine(
  renderer,
  {},
  (delta, elapsed) => {
    surfaceRelief.setTime(elapsed);
    cam.update(delta);
    terrain.update(renderer.camera);

    // Update FPS + speed readouts ~4x/sec.
    fpsAccum += delta;
    fpsFrames++;
    const now = performance.now();
    if (now - lastFpsUpdate >= 250) {
      panel.setFps(fpsAccum > 0 ? fpsFrames / fpsAccum : 0);
      panel.setSpeed(cam.getSpeed());
      fpsAccum = 0;
      fpsFrames = 0;
      lastFpsUpdate = now;
    }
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