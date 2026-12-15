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
import { createBuiltInSceneActions, createSceneLibrary } from './scenePresets';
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
const settings = new Settings(DEFAULT_SETTINGS(), syncPlayer);
const surfaceGrain = createSurfaceGrainTexture();
const terrain = new Terrain(settings, surfaceGrain);
const surfaceRelief = new FoliagePass(settings, surfaceGrain);
const forest = new Forest(settings, terrain, surfaceRelief.treeReliefTextures);
const groundScatter = new GroundScatter(settings, terrain, surfaceRelief.treeReliefTextures);
const renderer = new ThreeRenderer(app, settings, surfaceRelief, forest, terrain, groundScatter);
renderer.scene.add(terrain.group);
const cam = cameraController = new FreeCamera(renderer.camera, renderer.domElement,
  (x, z, radius) => renderer.sampleGround(terrain, x, z, radius),
  speed => { settings.set('flySpeed', speed); settingsPanel?.refreshSetting('flySpeed'); },
  enabled => { settings.set('thirdPerson', Number(enabled)); settingsPanel?.refreshSetting('thirdPerson'); },
  (x, z, radius) => terrain.sampleGroundNow(x, z, radius));
if (settings.get('flySpeed') !== cam.getPose().speed) settings.set('flySpeed', cam.getPose().speed);
syncPlayer();
cam.startKinematics();
const updatePlayer = () => renderer.updatePlayer(cam.playerPosition, cam.eyeHeight, cam.capsuleRadius, cam.capsuleHeight,
  cam.isThirdPerson(), settings.get('playerDebug') > 0, cam.isGrounded());
renderer.sampleLatestInput = () => {
  const input = cam.sampleKinematics();
  updatePlayer();
  return input;
};
// Keep the interface in the browser's compositor, not the scaled world framebuffer.
const scenes = createSceneLibrary(settings, cam);
const sceneLibrary = { ...scenes, load(name: string) {
  if (!scenes.load(name)) return false;
  renderer.presentation.invalidate();
  return true;
} };
const sceneActions = createBuiltInSceneActions(settings, cam).map(scene => ({ ...scene, apply() {
  scene.apply();
  renderer.presentation.invalidate();
} }));
const panel = settingsPanel = new SettingsPanel(settings, sceneActions, sceneLibrary);
app.appendChild(panel.el);

const events = new AbortController();
const toolbar = document.createElement('div');
toolbar.className = 'kyzen-toolbar';
const button = (label: string, run: () => void) => {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'kyzen-btn';
  control.textContent = label;
  control.addEventListener('click', run);
  toolbar.appendChild(control);
  return control;
};
button('⟲ Reset camera', () => { cam.reset(); renderer.presentation.invalidate(); });
const fsBtn = button('⛶ Fullscreen', () => {
  const operation = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  void operation.catch(() => {});
});
document.addEventListener('fullscreenchange', () => {
  fsBtn.textContent = document.fullscreenElement ? '⛶ Exit fullscreen' : '⛶ Fullscreen';
}, { signal: events.signal });
const modeBtn = button('Fly [F]', () => cam.toggleFlyMode());
app.appendChild(toolbar);

const stopGuard = initShortcutGuard();
const resize = () => { const rect = app.getBoundingClientRect(); renderer.resize(rect.width, rect.height); };
window.addEventListener('resize', resize, { signal: events.signal });
let lastStatsUpdate = -Infinity;
const engine = new Engine(renderer, {}, (delta, elapsed) => {
  surfaceRelief.setTime(elapsed);
  renderer.updateAtmosphere(delta, elapsed);
  cam.sampleKinematics();
  surfaceRelief.setWalker(cam.isGrounded() ? cam.playerPosition : null, elapsed);
  updatePlayer();
  const modeLabel = cam.isWalking() ? 'Walk [F]' : 'Fly [F]';
  if (modeBtn.textContent !== modeLabel) modeBtn.textContent = modeLabel;
  const now = performance.now();
  if (now - lastStatsUpdate >= 250) {
    lastStatsUpdate = now;
    const t = renderer.presentation.telemetry;
    panel.setFps(t.fps);
    panel.setSpeed(cam.getSpeed());
    panel.setPresentationStats(`${t.gpuTiming ? 'GPU' : 'CPU submit'}: base ${t.baseMs.toFixed(1)} ms · warp ${t.warpMs.toFixed(1)} ms · input age ${t.inputAgeMs.toFixed(1)} ms`);
  }
}); // Presentation is always display-paced: no uncapped heavy submissions between rAFs.
engine.start();

(window as unknown as { __kyzen: unknown }).__kyzen = { engine, renderer, terrain, cam, forest, settings, sceneLibrary };
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    engine.stop(); cam.dispose(); events.abort(); stopGuard();
    panel.el.remove(); toolbar.remove();
    terrain.dispose(); surfaceGrain.dispose(); renderer.dispose();
  });
}
