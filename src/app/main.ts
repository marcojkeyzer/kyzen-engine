import { Engine } from '../engine/Engine';
import { FreeCamera } from '../engine/camera/FreeCamera';
import { FoliagePass } from '../engine/renderer/ssdm/FoliagePass';
import { Forest } from '../engine/renderer/three/Forest';
import { GroundScatter } from '../engine/renderer/three/GroundScatter';
import { createSurfaceGrainTexture } from '../engine/renderer/three/SurfaceGrainTexture';
import { ThreeRenderer } from '../engine/renderer/three/ThreeRenderer';
import { Settings, DEFAULT_SETTINGS } from '../engine/settings/Settings';
import { SettingsPanel } from '../engine/ui/SettingsPanel';
import { initShortcutGuard } from '../engine/ui/ShortcutGuard';
import { Terrain } from '../engine/world/Terrain';
import { createBuiltInSceneActions, createCustomPreset, createSceneLibrary } from './scenePresets';
import './style.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app not found');

let cameraController: FreeCamera | undefined;
let settingsPanel: SettingsPanel | undefined;
const syncPlayer = () => {
  cameraController?.setFlySpeed(settings.get('flySpeed'));
  cameraController?.configurePlayer({
    walkSpeed: settings.get('walkSpeed'), jumpHeight: settings.get('jumpHeight'), radius: settings.get('collisionRadius'),
    height: settings.get('collisionHeight'), fov: settings.get('cameraFov'), thirdPerson: settings.get('thirdPerson') > 0,
  });
};
const settings: Settings = new Settings(DEFAULT_SETTINGS(), syncPlayer);
const surfaceGrain = createSurfaceGrainTexture();
const terrain = new Terrain(settings, surfaceGrain);
const surfaceRelief = new FoliagePass(settings, surfaceGrain);
const forest = new Forest(settings, terrain, surfaceRelief.treeReliefTextures);
const groundScatter = new GroundScatter(settings, terrain, surfaceRelief.treeReliefTextures);
const renderer = new ThreeRenderer(app, settings, surfaceRelief, forest, terrain, groundScatter);
renderer.scene.add(terrain.group);

// Free-fly camera drives the renderer's camera.
const cam = cameraController = new FreeCamera(renderer.camera, renderer.domElement,
  (x, z, radius) => renderer.sampleGround(terrain, x, z, radius),
  (speed) => { settings.set('flySpeed', speed); settingsPanel?.refreshSetting('flySpeed'); },
  (enabled) => { settings.set('thirdPerson', Number(enabled)); settingsPanel?.refreshSetting('thirdPerson'); });
if (settings.get('flySpeed') !== cam.getPose().speed) settings.set('flySpeed', cam.getPose().speed);
syncPlayer();

// Tweakable settings UI (D5) — reads the same store terrain/shader use.
const sceneActions = createBuiltInSceneActions(settings, cam);
const panel = settingsPanel = new SettingsPanel(settings, sceneActions, createCustomPreset(settings, cam), createSceneLibrary(settings, cam));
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

const modeBtn = document.createElement('button');
modeBtn.className = 'kyzen-btn';
modeBtn.title = 'Toggle fly / walk mode (F)';
const updateMode = () => {
  const label = cam.isWalking() ? 'Walk [F]' : 'Fly [F]';
  if (modeBtn.textContent !== label) modeBtn.textContent = label;
};
modeBtn.addEventListener('click', () => { cam.toggleFlyMode(); updateMode(); });
updateMode();
toolbar.appendChild(modeBtn);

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
    renderer.updateAtmosphere(delta, elapsed);
    cam.update(delta);
    surfaceRelief.setWalker(cam.isGrounded() ? cam.playerPosition : null, elapsed);
    renderer.updatePlayer(cam.playerPosition, cam.eyeHeight, cam.capsuleRadius, cam.capsuleHeight, cam.isThirdPerson(),
      settings.get('playerDebug') > 0, cam.isGrounded());
    updateMode();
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
  () => settings.get('fpsUncapped') === 1 && !(settings.get('smoothNavigation') && cam.isNavigating()),
);
engine.start();

// Debug/playtest hook.
(window as unknown as { __kyzen: unknown }).__kyzen = { engine, renderer, terrain, cam, forest };

// Basic cleanup for HMR-friendly dev.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    engine.stop();
    terrain.dispose();
    surfaceGrain.dispose();
    renderer.dispose();
    window.removeEventListener('resize', resize);
  });
}