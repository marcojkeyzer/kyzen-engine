/**
 * Self-playtest harness.
 *
 * Builds the app, serves it, runs it in headless Chromium with software WebGL
 * (SwiftShader), captures console / shader errors, drives the camera and
 * sliders, and records pixel stats plus SSDM depth/sky assertions.
 *
 * Usage:
 *   npm run build
 *   node scripts/playtest.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { checkLargeWorldSsdm, checkSsdm, checkTerrainTiling } from './check-ssdm.mjs';
import { checkForest } from './check-forest.mjs';
import { checkTreeProfiles } from './check-tree-profiles.mjs';
import { checkRenderBudget } from './check-render-budget.mjs';
import { checkWater } from './check-water.mjs';
import { checkWaterAtmosphere } from './check-water-atmosphere.mjs';

const PORT = 4173;

const errors = [];
const stats = [];
const logs = [];

const server = spawn(
  process.execPath,
  [fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)), 'preview', '--port', String(PORT), '--strictPort'],
  { stdio: 'ignore' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cp = (m) => process.stdout.write(`[ck] ${m}\n`);
const withTimeout = (p, ms, tag) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`TIMEOUT ${tag}`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};
let browser;

// Read back the rendered canvas and compute coarse statistics (works because
// preserveDrawingBuffer is enabled). Runs inside the page.
const ANALYZE = () => {
  const canvas = document.querySelector('canvas');
  const w = Math.floor(canvas.width / 4);
  const h = Math.floor(canvas.height / 4);
  const t = document.createElement('canvas');
  t.width = w;
  t.height = h;
  const ctx = t.getContext('2d');
  ctx.drawImage(canvas, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;

  let r = 0, g = 0, b = 0, lum = 0, green = 0, sky = 0, dark = 0;
  const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2];
    r += R; g += G; b += B;
    const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    lum += L;
    if (G > R + 12 && G > B + 12) green++;
    // Count pale blue haze near the horizon, not the darker zenith.
    if (Math.abs(R - 188) < 40 && Math.abs(G - 210) < 40 && Math.abs(B - 230) < 40) sky++;
    if (L < 90) dark++;
  }
  const f = (x) => (x / n);
  return {
    mean: [Math.round(r / n), Math.round(g / n), Math.round(b / n)],
    brightness: Math.round(lum / n),
    greenRatio: +f(green).toFixed(3),
    skyRatio: +f(sky).toFixed(3),
    darkRatio: +f(dark).toFixed(3),
  };
};

async function run() {
  await sleep(2500);

  browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--enable-webgl',
      '--window-size=1280,720',
    ],
  });
  const url = `http://localhost:${PORT}/`;
  const openPage = async () => {
    const [tab] = await browser.pages();
    await tab.setViewport({ width: 960, height: 540 });
    tab.on('console', (m) => {
      const t = m.text();
      logs.push(t);
      if (m.type() === 'error' || /shader|glsl|webgl|error/i.test(t)) errors.push(`[${m.type()}] ${t}`);
    });
    tab.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    return tab;
  };

  cp('goto');
  const page = await withTimeout(openPage(), 25000, 'goto');
  cp('wait canvas');
  await withTimeout(page.waitForSelector('canvas', { timeout: 15000 }), 20000, 'canvas');
  await sleep(1200);
  cp('booted');
  await page.evaluate(() => window.__kyzen.terrain.settings.set('autoRenderScale', 0));
  const pacing = await page.evaluate(async () => {
    const { engine, terrain, cam } = window.__kyzen;
    const defaultMode = terrain.settings.get('fpsUncapped');
    const defaultGrid = terrain.settings.get('gridCell');
    const idleUncapped = engine.loop.isUncapped();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    const movingUncapped = engine.loop.isUncapped();
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    engine.stop();
    try {
      const requests = await new Promise((resolve) => {
        let uncapped = true, frames = 0, displayCalls = 0, uncappedDisplayCalls = 0, readinessChecks = 0;
        const trial = new engine.loop.constructor(() => {
          if (++frames === 3) {
            uncappedDisplayCalls = displayCalls;
            uncapped = false;
          } else if (frames === 4) {
            trial.stop();
            resolve([uncappedDisplayCalls, displayCalls, readinessChecks]);
          }
        }, () => uncapped, () => ++readinessChecks > 1);
        trial.start((cb) => {
          displayCalls++;
          return requestAnimationFrame(cb);
        });
      });
      const original = cam.getPose();
      cam.setPose({ ...original, speed: 1000000 });
      const speedCap = cam.getSpeed();
      const start = cam.camera.position.clone();
      cam.keys.add('KeyW');
      cam.keys.add('ShiftLeft');
      cam.update(0.01);
      const sprintSpeed = Math.round(start.distanceTo(cam.camera.position) / 0.01);
      cam.setPose(original);
      return { defaultMode, defaultGrid, idleUncapped, movingUncapped, requests, speedCap, sprintSpeed };
    } finally {
      engine.start();
    }
  });
  assert.deepEqual(pacing, { defaultMode: 1, defaultGrid: 1, idleUncapped: true, movingUncapped: false,
    requests: [0, 1, 4], speedCap: 100000, sprintSpeed: 100000 });
  logs.push('Frame pacing: uncapped idle, display-paced navigation, one-pixel grid by default');
  await page.keyboard.press('f');
  await page.waitForFunction(() => window.__kyzen.cam.isGrounded());
  assert.equal(await page.evaluate(() => window.__kyzen.cam.getSpeed()), 3.6);
  const walkMotion = await page.evaluate(async () => {
    const { cam, engine } = window.__kyzen;
    engine.stop();
    const probe = cam.groundHeight;
    let finish;
    cam.groundHeight = () => new Promise((resolve) => { finish = resolve; });
    try {
      cam.keys.add('KeyW');
      const steps = [];
      for (let i = 0; i < 4; i++) {
        const before = cam.playerPosition.clone();
        cam.update(0.016);
        steps.push(Math.hypot(cam.playerPosition.x - before.x, cam.playerPosition.z - before.z));
      }
      cam.keys.delete('KeyW');
      const before = cam.playerPosition.y;
      finish?.(cam.floorHeight + 0.2);
      await new Promise((done) => setTimeout(done, 0));
      const snap = cam.playerPosition.y - before;
      cam.groundHeight = probe;
      cam.update(0.016);
      return { steps, snap, ease: cam.playerPosition.y - before };
    } finally {
      cam.keys.delete('KeyW');
      cam.groundHeight = probe;
      engine.start();
    }
  });
  assert.ok(walkMotion.steps.every((step) => Math.abs(step - 3.6 * 0.016) < 0.0001),
    `Walk should move every frame while the ground probe is pending: ${JSON.stringify(walkMotion)}`);
  assert.ok(walkMotion.snap === 0 && walkMotion.ease > 0 && walkMotion.ease < 0.2,
    'New terrain heights should ease in rather than snapping the player');
  await page.keyboard.down('Shift');
  assert.equal(await page.evaluate(() => window.__kyzen.cam.getSpeed()), 7.2);
  await page.keyboard.up('Shift');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__kyzen.cam.jumpOffset > 0);
  await page.keyboard.press('t');
  await page.waitForFunction(() => {
    const { cam, renderer } = window.__kyzen;
    return cam.isThirdPerson() && renderer.capsule.visible && cam.camera.position.distanceTo(cam.playerPosition) > 3;
  });
  await page.keyboard.press('t');
  await page.keyboard.press('f');
  assert.equal(await page.evaluate(() => window.__kyzen.cam.isWalking()), false);
  logs.push('Player: F grounds walk mode, Shift sprints, Space jumps, T shows the capsule');

  // Display callbacks alone don't guarantee the uncapped GPU loop submitted
  // a new frame. Wait for a real engine tick after applying the camera pose.
  const waitForTerrain = async () => {
    const elapsed = await page.evaluate(() => window.__kyzen.engine.loop.clock.elapsed);
    await page.waitForFunction((last) => window.__kyzen.terrain.ready && window.__kyzen.engine.loop.clock.elapsed > last, {}, elapsed);
  };
  await withTimeout(page.click('.kyzen-btn'), 8000, 'reset-click');
  await waitForTerrain();

  const glInfo = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
    return gl ? gl.getParameter(gl.VERSION) : 'NO WEBGL';
  });
  logs.push(`WebGL: ${glInfo}`);
  const dbg = await page.evaluate(() => JSON.stringify(window.__kyzen.terrain.group.userData));
  logs.push(`Submitted tile vertices per LOD: ${dbg}`);

  // Analyze canvas pixels without HUD overlays.
  const snap = async (label) => {
    const s = await page.evaluate(ANALYZE);
    stats.push(`  ${label.padEnd(18)} ${JSON.stringify(s)}`);
  };

  // Frame-stability probe: with the camera still, two frames 200ms apart should
  // be nearly identical apart from subtle airborne particles.
  const stability = await page.evaluate(async () => {
    const t = (d) => {
      const c = document.querySelector('canvas');
      const w = Math.floor(c.width / 8), h = Math.floor(c.height / 8);
      const x = document.createElement('canvas'); x.width = w; x.height = h;
      const cx = x.getContext('2d'); cx.drawImage(c, 0, 0, w, h);
      const dd = cx.getImageData(0, 0, w, h).data;
      let sum = 0;
      for (let i = 0; i < dd.length; i += 4) {
        const L = (dd[i] + dd[i + 1] + dd[i + 2]) / 3;
        sum += L * L;
      }
      return { sum: sum / (dd.length / 4), d };
    };
    const a = t(performance.now());
    await new Promise((r) => setTimeout(r, 200));
    const b = t(performance.now());
    // report drift as relative mean-luminance change
    return { a: a.sum, b: b.sum, drift: +Math.abs(a.sum - b.sum).toFixed(4) };
  });
  logs.push(`Frame stability (lower=better, 0 = perfectly static): ${JSON.stringify(stability)}`);

  // FPS readout from the settings panel (updated ~4x/sec by the app).
  await sleep(300);
  const fpsRead = await page.evaluate(() => {
    const stats = Array.from(document.querySelectorAll('.kyzen-stat'));
    return stats[0] ? stats[0].textContent : '?';
  });
  logs.push(`FPS readout (SwiftShader): ${fpsRead}`);

  await snap('1_initial');
  stats.push('');

  // Free camera: move forward with W, then strafe left with A.
  async function hold(key, ms) {
    await page.keyboard.down(key);
    await sleep(ms + 500); // hold longer so SwiftShader's ~1 FPS still registers movement.
    await page.keyboard.up(key);
    await sleep(500);
  }
  cp('move w');
  await withTimeout(hold('w', 700), 7000, 'move-w');
  await snap('2_moved_forward');
  stats.push('');

  // Reset button should restore the initial pose -> stats should match shot 1.
  cp('reset click');
  await withTimeout(page.click('.kyzen-btn'), 8000, 'reset-click');
  await waitForTerrain();
  const resetPos = await page.evaluate(() => {
    const p = window.__kyzen.cam.camera.position;
    return p.x.toFixed(1) + ',' + p.y.toFixed(1) + ',' + p.z.toFixed(1);
  });
  logs.push(`Camera pos after reset: ${resetPos}`);
  await snap('3_after_reset');
  const init = stats.find((s) => s.includes('1_initial'))?.match(/\{.*\}/)?.[0];
  const reset = stats.find((s) => s.includes('3_after_reset'))?.match(/\{.*\}/)?.[0];
  logs.push(`Reset matches initial? ${init === reset ? 'YES' : 'NO'}`);

  const sliderNames = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.kyzen-settings-row')).map((r) => ({
      label: r.querySelector('span').textContent,
      value: r.querySelector('input, select').value,
    })),
  );
  logs.push(`Settings controls: ${sliderNames.length}`);

  const setSlider = async (label, value) => {
    await page.evaluate(
      (lbl, val) => {
        const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
        const row = rows.find((r) => r.querySelector('span').textContent.includes(lbl) && r.querySelector('input[type="range"]'));
        const input = row.querySelector('input');
        input.value = String(val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      },
      label,
      value,
    );
    await sleep(1200); // wait for slow SwiftShader frames
  };

  await setSlider('Terrain height', 34);
  await snap('4_high_terrain');

  await setSlider('Grass coverage', 0.02);
  await snap('5_low_grass');

  await setSlider('Foliage density', 60);
  await snap('6_dense_foliage');

  logs.push(`SSDM depth/ridge probe: ${await checkSsdm(page)}`);
  logs.push(`Terrain LOD tiling: ${await checkTerrainTiling(page)}`);
  logs.push(`Large-world SSDM: ${await checkLargeWorldSsdm(page)}`);
  logs.push(`Forest streaming, high-altitude biomes, and sun shadows: ${await checkForest(page)}`);
  logs.push(`Tree profile generation, copying, and removal: ${await checkTreeProfiles(page)}`);
  logs.push(`Horizon proxy, relief range, and render scale: ${await checkRenderBudget(page)}`);
  logs.push(`Ocean, river, lake, and sand generation: ${await checkWater(page)}`);
  logs.push(`Water reflections, displacement, wakes, and wind-driven clouds: ${await checkWaterAtmosphere(page)}`);

  const activeTab = () => page.$eval('[role=tab][aria-selected=true]', (tab) => tab.textContent);
  assert.equal(await activeTab(), 'Terrain');
  await page.focus('input[name="biomeScale"]');
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => window.__kyzen.terrain.settings.get('biomeScale')), 32000);
  await page.focus('[data-settings-tab=Terrain]');
  for (const tab of ['Water', 'Clouds', 'Trees', 'Meadow']) {
    await page.keyboard.press('ArrowRight');
    assert.equal(await activeTab(), tab);
  }
  assert.ok(await page.$('[role=tabpanel]:not([hidden]) input[name="grassStiffness"]'));
  for (const [label, prefix] of [['Grass', 'grass'], ['Snow', 'snow'], ['Dirt', 'dirt']]) {
    const section = `[role=tabpanel]:not([hidden]) [data-biome-section="${label}"]`;
    await page.$eval(section, (details) => { details.open = true; });
    const rebound = `${prefix}Rebound`;
    await page.focus(`${section} input[name="${rebound}"]`);
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate((key) => window.__kyzen.terrain.settings.get(key), rebound), 0);
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate((key) => window.__kyzen.terrain.settings.get(key), rebound), 0.001);
    const amount = `${prefix}Contact`;
    await page.focus(`${section} input[name="${amount}"]`);
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate((key) => window.__kyzen.terrain.settings.get(key), amount), 0.005);
  }
  logs.push('Contact controls: zero rebound and fine steps for foliage, snow, and dirt');
  for (const [label, prefix] of [['Fescue', 'fescue'], ['Tall Grass', 'tallGrass'], ['Wildflowers', 'wildflower']]) {
    const section = `[role=tabpanel]:not([hidden]) [data-biome-section="${label}"]`;
    await page.$eval(section, (details) => { details.open = true; });
    assert.deepEqual(await page.$$eval(`${section} input`, (inputs) => inputs.map((input) => input.name)),
      [`${prefix}Amount`, `${prefix}Height`, `${prefix}Variation`, `${prefix}Stiffness`, `${prefix}Contact`, `${prefix}Rebound`]);
  }
  for (const [label, prefix] of [['Dry Steppe', 'steppe'], ['Wetland', 'wetland'], ['Highland', 'highland']]) {
    await page.click(`[data-settings-tab="${label}"]`);
    assert.equal(await activeTab(), label);
    assert.ok(await page.$(`[role=tabpanel]:not([hidden]) input[name="${prefix}.grassHeight"]`));
    assert.ok(await page.$(`[role=tabpanel]:not([hidden]) [data-biome-section="Particles"] input[name="${prefix}.particleColor"]`));
    assert.ok(await page.$(`[role=tabpanel]:not([hidden]) [data-biome-section="Wind"] input[name="${prefix}.distantWind"]`));
    for (const material of ['Snow', 'Stone', 'Dirt']) {
      assert.ok(await page.$(`[role=tabpanel]:not([hidden]) [data-biome-section="${material}"] input[name="${prefix}.${material.toLowerCase()}Height"]`));
    }
  }
  logs.push('Settings tabs: regional foliage, particles, materials, wind, and large biome size passed');
  const copied = await page.evaluate(() => {
    const { settings } = window.__kyzen.terrain;
    const original = settings.snapshot();
    const savedPresets = localStorage.getItem('kyzen.engine.biome-presets.v1');
    const el = (selector) => document.querySelector(selector);
    const dialog = () => el('dialog[open][data-biome-copy]');
    try {
      settings.apply({ grassHeight: 0.8, grassTint: 0x5088bb, 'steppe.grassHeight': 0.2,
        'wetland.grassHeight': 0.45, 'highland.grassHeight': 0.25, 'wetland.grassTint': 0x446622 });
      el('[data-settings-tab="Meadow"]').click();
      const openSetting = () => el('[data-copy-biome-setting="grassHeight"]').click();
      openSetting();
      const targets = [...dialog().querySelectorAll('[data-copy-target-biome]')].map((input) => input.dataset.copyTargetBiome);
      const requiresSelection = dialog().querySelector('[type="submit"]').disabled;
      dialog().querySelector('[data-copy-target-biome="1"]').click();
      dialog().querySelector('[type="button"]').click();
      const canceled = settings.get('steppe.grassHeight');

      openSetting();
      dialog().querySelector('[data-copy-all-biomes]').click();
      dialog().querySelector('[data-copy-target-biome="1"]').click();
      const revision = settings.revision;
      dialog().querySelector('form').requestSubmit();
      const single = [settings.get('grassHeight'), settings.get('steppe.grassHeight'),
        settings.get('wetland.grassHeight'), settings.get('highland.grassHeight'), settings.get('wetland.grassTint')];
      const updates = settings.revision - revision;
      const refreshed = Number(el('input[name="wetland.grassHeight"]').value);
      const persisted = JSON.parse(localStorage.getItem('kyzen.engine.settings.v1'))['highland.grassHeight'];

      el('[role=tabpanel]:not([hidden]) [data-copy-biome-section="Grass"]').click();
      dialog().querySelector('[data-copy-target-biome="1"]').click();
      dialog().querySelector('form').requestSubmit();
      const section = [settings.get('steppe.grassHeight'), settings.get('steppe.grassTint'), settings.get('steppe.windSpeed')];
      return { targets, requiresSelection, canceled, single, updates, refreshed, persisted, section,
        originalWind: original['steppe.windSpeed'], presetsUnchanged: savedPresets === localStorage.getItem('kyzen.engine.biome-presets.v1') };
    } finally { settings.apply(original); }
  });
  assert.deepEqual(copied.targets, ['1', '2', '3']);
  assert.ok(copied.requiresSelection && copied.presetsUnchanged);
  assert.equal(copied.canceled, 0.2);
  assert.deepEqual(copied.single, [0.8, 0.2, 0.8, 0.8, 0x446622]);
  assert.deepEqual([copied.updates, copied.refreshed, copied.persisted], [1, 0.8, 0.8]);
  assert.deepEqual(copied.section, [0.8, 0x5088bb, copied.originalWind]);
  logs.push('Biome copy: single controls and sections, multi-select, cancel, and live persistence passed');
  await page.click('[data-settings-tab=View]');
  assert.deepEqual(await page.$$eval('input[name$="DistantRelief"]', (inputs) => inputs.map((input) => input.name)), ['globalDistantRelief']);
  await page.focus('input[name="globalDistantRelief"]');
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => window.__kyzen.terrain.settings.get('globalDistantRelief')), 200);
  await page.keyboard.press('Home');
  await page.click('[data-settings-tab="Player"]');
  assert.ok(await page.$('[role=tabpanel]:not([hidden]) input[name="collisionRadius"]'));
  assert.ok(await page.$('[role=tabpanel]:not([hidden]) input[name="playerDebug"]'));
  await page.$eval('input[name="cameraFov"]', (input) => {
    input.valueAsNumber = 90;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await page.evaluate(() => window.__kyzen.cam.camera.fov), 90);
  await page.focus('input[name="flySpeed"]');
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => window.__kyzen.cam.getPose().speed), 100000);
  const wheelSpeed = await page.evaluate(() => {
    const { renderer, cam, terrain } = window.__kyzen;
    renderer.domElement.dispatchEvent(new WheelEvent('wheel', { deltaY: 1, cancelable: true }));
    return [cam.getPose().speed, terrain.settings.get('flySpeed'),
      Number(document.querySelector('input[name="flySpeed"]').getAttribute('aria-valuetext'))];
  });
  assert.deepEqual(wheelSpeed, [80000, 80000, 80000]);
  await page.click('[data-settings-tab=View]');
  const hazeSlider = 'input[name="fogDensity"]';
  const hazeValue = () => page.evaluate(() => window.__kyzen.terrain.settings.get('fogDensity'));
  await page.focus(hazeSlider);
  await page.keyboard.press('Home');
  assert.equal(await hazeValue(), 0);
  await page.keyboard.press('ArrowRight');
  assert.equal(await hazeValue(), 0.000001, 'One keypress from zero should be a fine haze adjustment');
  await page.$eval(hazeSlider, (input) => {
    input.valueAsNumber = Number(input.max) / 6;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await hazeValue(), 0.0001, 'Light haze should have room on the track');
  await page.keyboard.press('End');
  assert.equal(await hazeValue(), 0.02, 'Heavy fog is still available');
  logs.push('Atmospheric haze: true zero, fine low-end adjustments, and full range passed');
  await page.focus('input[name="airborneParticles"]');
  await page.keyboard.press('End');
  const particles = await page.evaluate(() => {
    const { renderer, terrain } = window.__kyzen;
    const max = terrain.settings.get('airborneParticles');
    renderer.updateAtmosphere(0, 0);
    const high = renderer.atmosphere.particles.geometry.drawRange.count;
    terrain.settings.set('airborneParticles', 1);
    renderer.updateAtmosphere(0, 0);
    const low = renderer.atmosphere.particles.geometry.drawRange.count;
    terrain.settings.apply({ particleDensity: 60, particleColor: 0x3060c0 });
    renderer.updateAtmosphere(0, 0);
    const dense = renderer.atmosphere.particles.geometry.drawRange.count;
    const color = renderer.atmosphere.particles.material.uniforms.uParticleColor.value[0].getHex();
    return { max, high, low, dense, color };
  });
  assert.equal(particles.max, 10);
  assert.ok(particles.low > 0 && particles.high === particles.low * 10, 'Particle slider should scale density, not just opacity');
  assert.deepEqual([particles.dense, particles.color], [102000, 0x3060c0]);

  // Drive the same controls as the screenshot runner and verify the slider
  // readouts, camera controller, and reload persistence all agree.
  const presetSnapshot = () => page.evaluate(() => {
    const { cam, terrain } = window.__kyzen;
    return {
      position: cam.camera.position.toArray(),
      direction: cam.camera.getWorldDirection(cam.camera.position.clone()).toArray(),
      speed: cam.getSpeed(),
      height: terrain.settings.get('grassHeight'),
      tallHeight: terrain.settings.get('tallGrassHeight'),
      tallAmount: terrain.settings.get('tallGrassAmount'),
      mountain: terrain.settings.get('mountainHeight'),
      density: terrain.settings.get('grassDensity'),
      range: terrain.settings.get('terrainRange'),
      fog: terrain.settings.get('fogDensity'),
      biomeRoster: terrain.settings.biomes,
      sliderMismatches: Array.from(document.querySelectorAll('.kyzen-settings input')).filter((input) => {
        const expected = terrain.settings.get(input.name);
        if (input.type === 'checkbox') return Number(input.checked) !== expected;
        if (input.type === 'color') return Number.parseInt(input.value.slice(1), 16) !== expected;
        return Number(input.getAttribute('aria-valuetext') ?? input.value) !== expected ||
          Number(input.parentElement.querySelector('.kyzen-settings-value').textContent) !== expected;
      }).map((input) => input.name),
    };
  });
  const tallPreset = '[data-view-preset="tall-grass"]';
  await page.focus(tallPreset);
  await page.keyboard.press('Space');
  const tall = await presetSnapshot();
  assert.deepEqual(tall.position, [6.8, 1.9, 19]);
  assert.ok(tall.direction[0] > 0.3 && tall.direction[2] < -0.8, 'Tall grass camera must aim at its preset target');
  assert.deepEqual([tall.height, tall.tallHeight, tall.tallAmount, tall.density, tall.range, tall.speed], [0.3, 1.65, 0.85, 36, 1, 6]);
  assert.deepEqual(tall.sliderMismatches, []);
  const customLoad = '[data-custom-preset="load"]';
  const customStatus = () => page.$eval('.kyzen-preset-status', (status) => status.textContent);
  const liveSettings = () => page.evaluate(() =>
    Object.fromEntries(window.__kyzen.terrain.settings.defs.map(({ key, value }) => [key, value])));
  assert.equal(await page.$eval(customLoad, (button) => button.disabled), true);
  await setSlider('Snow relief (m)', 0.47);
  await setSlider('Gust strength', 0.95);
  await page.click('[data-settings-tab="Wetland"]');
  const colorState = (key) => page.evaluate((name) => ({
    live: window.__kyzen.terrain.settings.get(name),
    saved: JSON.parse(localStorage.getItem('kyzen.engine.settings.v1'))[name],
  }), key);
  const chooseColor = async (key, hex, cancel = false) => {
    const before = await colorState(key);
    await page.click(`input[name="${key}"]`);
    const picker = 'dialog[data-color-editor][open]';
    assert.equal(await page.$eval(picker, (dialog) => {
      const { top, right, bottom, left } = dialog.getBoundingClientRect();
      return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
    }), true, 'Color picker must stay inside the viewport');
    const wheel = await page.$eval(`${picker} .kyzen-color-wheel`, (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2, radius: width / 2 };
    });
    await page.mouse.move(wheel.x, wheel.y);
    await page.mouse.down();
    const center = await colorState(key);
    await page.mouse.move(wheel.x + wheel.radius * 0.75, wheel.y);
    const dragged = await colorState(key);
    await page.mouse.up();
    assert.notEqual(center.live, before.live, 'Pressing the wheel should preview the selected color');
    assert.notEqual(dragged.live, center.live, 'Dragging should change the preview before releasing');
    assert.equal(dragged.saved, before.saved, 'Dragging should not write transient colors to storage');
    await page.$eval(`${picker} input[name="hex"]`, (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, hex);
    const expected = parseInt(hex.slice(1), 16);
    assert.deepEqual(await colorState(key), { live: expected, saved: before.saved }, 'Hex edits should preview without saving');
    if (cancel) {
      await page.keyboard.press('Escape');
      await page.waitForFunction((name, original) => !document.querySelector('dialog[data-color-editor][open]') &&
        window.__kyzen.terrain.settings.get(name) === original, {}, key, before.live);
      assert.deepEqual(await colorState(key), before, 'Cancel should restore the original color');
    } else {
      await page.click(`${picker} button[type="submit"]`);
      assert.deepEqual(await colorState(key), { live: expected, saved: expected });
      assert.equal(await page.$eval(`input[name="${key}"]`, (input) => input.value), hex);
    }
  };
  await page.$eval('[role=tabpanel]:not([hidden]) [data-biome-section="Particles"]', (details) => { details.open = true; });
  await chooseColor('wetland.particleColor', '#507ac4');
  await chooseColor('wetland.particleColor', '#123456', true);
  await page.evaluate(() => {
    for (const [name, value] of Object.entries({ 'wetland.particleDensity': 8.5,
      'wetland.snowLine': 310, 'wetland.windSpeed': 11.5, 'wetland.stoneHeight': 0.75, 'wetland.dirtExposure': 0.36 })) {
      const input = document.querySelector(`input[name="${name}"]`);
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.click('[data-save-biome="wetland"]');
  assert.equal(await page.$eval('[role=tabpanel]:not([hidden]) [role=status]', (status) => status.textContent), 'Saved as the biome default.');
  await page.click('[data-add-biome]');
  const biomeEditor = 'dialog[data-biome-editor][open]';
  assert.equal(await page.$eval(`${biomeEditor} select`, (input) => input.selectedOptions[0].textContent), 'Wetland');
  await page.type(`${biomeEditor} input[name="biomeName"]`, 'Silver marsh');
  await page.click(`${biomeEditor} button[type="submit"]`);
  assert.equal(await activeTab(), 'Silver marsh');
  assert.equal(await page.$eval('input[name="custom-1.particleColor"]', (input) => input.value), '#507ac4');
  await chooseColor('custom-1.grassTint', '#547dec');
  await page.click('[data-save-biome="custom-1"]');
  await page.click('[data-settings-tab=View]');
  await page.evaluate(() => {
    for (const [key, value] of Object.entries({ fescueStiffness: 2.1, wildflowerStiffness: 1.75,
      globalDistantRelief: 50, distantWind: 1.5, airborneParticles: 1.25, 'wetland.particleDensity': 11 })) {
      const input = document.querySelector(`input[name="${key}"]`);
      input.valueAsNumber = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  const uncappedToggle = 'input[name="fpsUncapped"]';
  assert.equal(await page.$eval(uncappedToggle, (input) => input.checked), true);
  await page.focus(uncappedToggle);
  await page.keyboard.press('Space');
  await page.evaluate(() => window.__kyzen.cam.setView({ position: [8.5, 3, 17], target: [2, 0, -4], speed: 9 }));
  const customSettings = await liveSettings();
  const savedView = await presetSnapshot();
  await page.click('[data-custom-preset="save"]');
  assert.equal(await customStatus(), 'Custom preset saved.');
  assert.equal(customSettings.fpsUncapped, 0);
  const savedControls = await page.evaluate(() => {
    const { settings } = window.__kyzen.terrain;
    const saved = JSON.parse(localStorage.getItem('kyzen.engine.custom-preset.v1'));
    return {
      keys: Array.from(document.querySelectorAll('.kyzen-settings input'), (input) => input.name).sort(),
      active: settings.defs.filter(({ biome }) => biome === undefined || settings.biomes[biome].active).map(({ key }) => key).sort(),
      settings: saved.settings, roster: saved.biomeRoster,
    };
  });
  assert.deepEqual(savedControls.keys, savedControls.active, 'Every active setting should be in the menu');
  assert.deepEqual(savedControls.settings, customSettings, 'The saved slot must store exact values for all controls');
  assert.deepEqual(savedControls.roster, savedView.biomeRoster, 'Custom scenes should store their biome roster');
  // A new tab in the same browser context loads the same saved settings
  // and pose without reloading a live SwiftShader context in place.
  cp('reopen for preset persistence');
  await withTimeout(page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }), 25000, 'reload');
  await page.waitForFunction(() => !!window.__kyzen);
  const restored = await presetSnapshot();
  assert.deepEqual(restored, savedView, 'Camera, settings, and added biomes should survive reload');
  await page.click('[data-settings-tab="Silver marsh"]');
  await page.click('[data-remove-biome="custom-1"]');
  assert.equal(await page.$('[data-settings-tab="Silver marsh"]'), null);
  await page.click('[data-view-preset="grass-ground-level"]');
  assert.equal(await page.$('[data-settings-tab="Silver marsh"]'), null, 'Built-in scene presets should respect removals');
  const ground = await presetSnapshot();
  assert.deepEqual(ground.position, [6, 1.4, 20]);
  assert.deepEqual([ground.height, ground.density, ground.speed], [0.35, 32, 5]);
  const sceneBiomes = await liveSettings();
  assert.deepEqual(['particleDensity', 'particleColor', 'snowLine', 'windSpeed', 'stoneHeight', 'dirtExposure']
    .map((key) => sceneBiomes[`wetland.${key}`]), [8.5, 0x507ac4, 310, 11.5, 0.75, 0.36],
  'Saved biome defaults should apply to future built-in scenes');
  await page.click('[data-view-preset="mountain-overlook"]');
  await waitForTerrain();
  const mountain = await presetSnapshot();
  assert.deepEqual(mountain.position, [-215, 145, 255]);
  assert.deepEqual([mountain.mountain, mountain.fog, mountain.speed], [670, 0.0003, 32]);
  assert.deepEqual(mountain.sliderMismatches, []);
  assert.equal(await page.evaluate(() => window.__kyzen.terrain.material.uniforms.uMountainHeight.value), 670);
  await page.click('[data-view-preset="meadow-overview"]');
  const overview = await presetSnapshot();
  assert.deepEqual(overview.position, [0, 20, 40]);
  assert.deepEqual([overview.density, overview.fog, overview.speed, overview.mountain], [24, 0.0005, 16, 0]);
  assert.deepEqual([...ground.sliderMismatches, ...overview.sliderMismatches], []);
  logs.push('Scene presets: settings, sliders, camera orientation and reload passed');

  assert.equal(await page.$eval(customLoad, (button) => button.disabled), false);
  assert.notDeepEqual(await liveSettings(), customSettings, 'Switching scenes changes the live settings');
  await page.click(customLoad);
  assert.equal(await customStatus(), 'Custom preset loaded.');
  assert.deepEqual(await liveSettings(), customSettings, 'Custom snapshot survives reopening and switching scenes');
  assert.deepEqual(await presetSnapshot(), savedView, 'Load restores settings, camera pose, and the removed biome');
  assert.ok(await page.$('[data-settings-tab="Silver marsh"]'));
  logs.push('Biome editor: roster snapshots and viewport-safe live color wheels (including cancel) passed');
  await page.evaluate(() => {
    const key = 'kyzen.engine.custom-preset.v1';
    const preset = JSON.parse(localStorage.getItem(key));
    delete preset.settings.fpsUncapped;
    preset.settings.grassDistantRelief = 2.35;
    delete preset.settings['highland.windSpeed'];
    localStorage.setItem(key, JSON.stringify(preset));
  });
  await page.click(customLoad);
  assert.equal(await page.$eval(uncappedToggle, (input) => input.checked), true,
    'Older saves should restore defaults for missing controls');
  const migrated = await liveSettings();
  assert.equal(migrated.globalDistantRelief, customSettings.globalDistantRelief + 2.35);
  assert.equal(migrated['highland.windSpeed'], customSettings.windSpeed);
  logs.push('Custom preset: exact menu settings, camera, and backwards-compatible defaults passed');
  const named = await page.evaluate(() => {
    const { terrain, cam } = window.__kyzen;
    const el = (selector) => document.querySelector(selector);
    const key = 'kyzen.engine.named-scenes.v1';
    el('[data-scene-library]').open = true;
    el('[data-scene-action="add"]').click();
    el('dialog[open] input[name="sceneName"]').value = 'Windy marsh';
    el('dialog[open] form').requestSubmit();
    const added = JSON.parse(localStorage.getItem(key));
    terrain.settings.apply({ flySpeed: 64000, 'wetland.tallGrassRebound': 5.1 });
    el('[data-scene-action="save"]').click();
    const updated = JSON.parse(localStorage.getItem(key));
    terrain.settings.apply({ flySpeed: 100, 'wetland.tallGrassRebound': 2 });
    el('[data-scene-action="load"]').click();
    const loaded = terrain.settings.snapshot();
    const speed = cam.getPose().speed;
    el('[data-scene-action="remove"]').click();
    return { added, updated, loaded, speed, remaining: JSON.parse(localStorage.getItem(key)) };
  });
  assert.equal(named.added[0].name, 'Windy marsh');
  assert.equal(named.updated[0].snapshot.settings['wetland.tallGrassRebound'], 5.1);
  assert.deepEqual(named.loaded, named.updated[0].snapshot.settings);
  assert.equal(named.speed, 64000);
  assert.deepEqual(named.remaining, []);
  logs.push('Named scene library: add, update, load all settings, and remove passed');
}

try {
  await run();
} catch (e) {
  errors.push(`[harness] ${e.message}`);
} finally {
  try {
    await browser?.close();
  } finally {
    server.kill();
  }
}

console.log('\n===== LOGS =====');
logs.forEach((l) => console.log('  ' + l));
console.log('\n===== PIXEL STATS (per view) =====');
stats.forEach((s) => console.log(s));
console.log('\n===== PROBLEMS (shader/console errors) =====');
console.log(errors.length ? [...new Set(errors)].join('\n') : 'none');
if (errors.length) process.exitCode = 1;