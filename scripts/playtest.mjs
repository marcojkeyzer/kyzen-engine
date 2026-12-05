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
import { checkSsdm, checkTerrainTiling } from './check-ssdm.mjs';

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
    // fog/sky is ~ (188,210,230)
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
    const tab = await browser.newPage();
    await tab.setViewport({ width: 1280, height: 720 });
    tab.on('console', (m) => {
      const t = m.text();
      logs.push(t);
      if (m.type() === 'error' || /shader|glsl|webgl|error/i.test(t)) errors.push(`[${m.type()}] ${t}`);
    });
    tab.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    await tab.goto(url, { waitUntil: 'networkidle0', timeout: 20000 });
    return tab;
  };

  cp('goto');
  let page = await withTimeout(openPage(), 25000, 'goto');
  cp('wait canvas');
  await withTimeout(page.waitForSelector('canvas', { timeout: 15000 }), 20000, 'canvas');
  await sleep(1200);
  cp('booted');

  // Terrain LOD is rebuilt over several frames. Wait for it before comparing
  // the same camera pose; a fixed delay is unreliable on software WebGL.
  const waitForTerrain = async () => {
    // Let the reset pose reach terrain.update before checking the queue.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => window.__kyzen.terrain.queuedBands.size === 0);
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
  logs.push(`Chunk counts per LOD: ${dbg}`);

  // Analyze canvas pixels without HUD overlays.
  const snap = async (label) => {
    const s = await page.evaluate(ANALYZE);
    stats.push(`  ${label.padEnd(18)} ${JSON.stringify(s)}`);
  };

  // Frame-stability probe: with the camera still, two frames 200ms apart should
  // be nearly identical (proves nothing self-animates / no continuous slosh).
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
      value: r.querySelector('input').value,
    })),
  );
  logs.push(`Sliders: ${JSON.stringify(sliderNames)}`);

  const setSlider = async (label, value) => {
    await page.evaluate(
      (lbl, val) => {
        const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
        const row = rows.find((r) => r.querySelector('span').textContent.includes(lbl));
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

  const activeTab = () => page.$eval('[role=tab][aria-selected=true]', (tab) => tab.textContent);
  assert.equal(await activeTab(), 'Terrain');
  await page.focus('[data-settings-tab=Terrain]');
  await page.keyboard.press('ArrowRight');
  assert.equal(await activeTab(), 'Grass');
  await page.click('[data-settings-tab=Wind]');
  assert.equal(await activeTab(), 'Wind');
  assert.equal(await page.$eval('[role=tabpanel]:not([hidden]) input', (input) => input.name), 'windSpeed');
  logs.push('Settings tabs: mouse, keyboard, and category controls passed');

  // Drive the same controls as the screenshot runner and verify the slider
  // readouts, camera controller, and reload persistence all agree.
  const presetSnapshot = () => page.evaluate(() => {
    const { cam, terrain } = window.__kyzen;
    return {
      position: cam.camera.position.toArray(),
      direction: cam.camera.getWorldDirection(cam.camera.position.clone()).toArray(),
      speed: cam.getSpeed(),
      height: terrain.settings.get('grassHeight'),
      mountain: terrain.settings.get('mountainHeight'),
      density: terrain.settings.get('grassDensity'),
      range: terrain.settings.get('terrainRange'),
      fog: terrain.settings.get('fogDensity'),
      sliderMismatches: Array.from(document.querySelectorAll('.kyzen-settings input')).filter((input) =>
        input.valueAsNumber !== terrain.settings.get(input.name) ||
        Number(input.parentElement.querySelector('.kyzen-settings-value').textContent) !== input.valueAsNumber,
      ).map((input) => input.name),
    };
  });
  const tallPreset = '[data-view-preset="tall-grass"]';
  await page.focus(tallPreset);
  await page.keyboard.press('Space');
  const tall = await presetSnapshot();
  assert.deepEqual(tall.position, [6.8, 1.9, 19]);
  assert.ok(tall.direction[0] > 0.3 && tall.direction[2] < -0.8, 'Tall grass camera must aim at its preset target');
  assert.deepEqual([tall.height, tall.density, tall.range, tall.speed], [1.05, 36, 1, 6]);
  assert.deepEqual(tall.sliderMismatches, []);
  const customLoad = '[data-custom-preset="load"]';
  const customStatus = () => page.$eval('.kyzen-preset-status', (status) => status.textContent);
  const liveSettings = () => page.evaluate(() =>
    Object.fromEntries(window.__kyzen.terrain.settings.defs.map(({ key, value }) => [key, value])));
  assert.equal(await page.$eval(customLoad, (button) => button.disabled), true);
  await setSlider('Snow relief (m)', 0.47);
  await setSlider('Gust strength', 0.95);
  await page.evaluate(() => window.__kyzen.cam.setView({ position: [8.5, 3, 17], target: [2, 0, -4], speed: 9 }));
  const customSettings = await liveSettings();
  const savedView = await presetSnapshot();
  await page.click('[data-custom-preset="save"]');
  assert.equal(await customStatus(), 'Custom preset saved.');
  // A new tab in the same browser context loads the same saved settings
  // and pose without reloading a live SwiftShader context in place.
  cp('reopen for preset persistence');
  await page.close();
  page = await withTimeout(openPage(), 25000, 'reopen');
  await page.waitForFunction(() => !!window.__kyzen);
  const restored = await presetSnapshot();
  assert.deepEqual(restored, savedView, 'Both camera and settings should survive reload');
  await page.click('[data-view-preset="grass-ground-level"]');
  const ground = await presetSnapshot();
  assert.deepEqual(ground.position, [6, 1.4, 20]);
  assert.deepEqual([ground.height, ground.density, ground.speed], [0.35, 32, 5]);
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
  assert.deepEqual([overview.density, overview.fog, overview.speed, overview.mountain], [24, 0.0008, 16, 0]);
  assert.deepEqual([...ground.sliderMismatches, ...overview.sliderMismatches], []);
  logs.push('Scene presets: settings, sliders, camera orientation and reload passed');

  assert.equal(await page.$eval(customLoad, (button) => button.disabled), false);
  assert.notDeepEqual(await liveSettings(), customSettings, 'Switching scenes changes the live settings');
  await page.click(customLoad);
  assert.equal(await customStatus(), 'Custom preset loaded.');
  assert.deepEqual(await liveSettings(), customSettings, 'Custom snapshot survives reopening and switching scenes');
  assert.deepEqual(await presetSnapshot(), savedView, 'Load restores settings, camera position, direction, and speed');
  logs.push('Custom preset: persistent settings and camera snapshot, with slider sync, passed');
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