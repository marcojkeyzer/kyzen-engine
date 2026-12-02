/**
 * Self-playtest harness.
 *
 * Builds the app, serves it, runs it in headless Chromium with software WebGL
 * (SwiftShader), captures console / shader errors, drives the camera and
 * sliders, and records quantitative pixel stats + screenshots we can inspect.
 * Lets the engine developer self-review without a real browser/monitor.
 *
 * Usage:
 *   npm run build
 *   node scripts/playtest.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer';

const PORT = 4173;
const SHOTS = new URL('../scripts/shots/', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });

const errors = [];
const stats = [];
const logs = [];

const server = spawn(
  'npx',
  ['vite', 'preview', '--port', String(PORT), '--strictPort'],
  { stdio: 'ignore' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cp = (m) => process.stdout.write(`[ck] ${m}\n`);
const withTimeout = (p, ms, tag) =>
  Promise.race([p, sleep(ms).then(() => { throw new Error(`TIMEOUT ${tag}`); }) ]);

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

  const browser = await puppeteer.launch({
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
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });

  page.on('console', (m) => {
    const t = m.text();
    logs.push(t);
    if (m.type() === 'error' || /shader|glsl|webgl|error/i.test(t)) errors.push(`[${m.type()}] ${t}`);
  });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));

  cp('goto');
  await withTimeout(page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 }), 25000, 'goto');
  cp('wait canvas');
  await withTimeout(page.waitForSelector('canvas', { timeout: 15000 }), 20000, 'canvas');
  await sleep(1200);
  cp('booted');

  const glInfo = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
    return gl ? gl.getParameter(gl.VERSION) : 'NO WEBGL';
  });
  logs.push(`WebGL: ${glInfo}`);
  const dbg = await page.evaluate(() => JSON.stringify(window.__kyzen.terrain.group.userData));
  logs.push(`Chunk counts per LOD: ${dbg}`);

  // Snapshot with pixel stats (read via getImageData — CDP screenshots crash
  // SwiftShader under the heavy instanced scene).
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

  await snap('1_initial');
  stats.push('');

  // Free camera: move forward with W, then strafe left with A.
  async function hold(key, ms) {
    await page.keyboard.down(key);
    await sleep(ms);
    await page.keyboard.up(key);
    await sleep(250);
  }
  cp('move w');
  await withTimeout(hold('w', 700), 7000, 'move-w');
  await snap('2_moved_forward');
  stats.push('');

  // Reset button should restore the initial pose -> stats should match shot 1.
  cp('reset click');
  await withTimeout(page.click('.kyzen-reset'), 8000, 'reset-click');
  await sleep(400);
  const resetPos = await page.evaluate(() => {
    const p = window.__kyzen.cam.camera.position;
    return p.x.toFixed(1) + ',' + p.y.toFixed(1) + ',' + p.z.toFixed(1);
  });
  logs.push(`Camera pos after reset: ${resetPos}`);
  await snap('3_after_reset');
  const init = stats.find((s) => s.includes('1_initial'))?.match(/\{.*\}/)?.[0];
  const reset = stats.find((s) => s.includes('5_after_reset'))?.match(/\{.*\}/)?.[0];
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
    await sleep(400);
  };

  await setSlider('Terrain height', 34);
  await snap('4_high_terrain');

  await setSlider('Grass coverage', 0.02);
  await snap('5_low_grass');

  await setSlider('Foliage density', 60);
  await snap('6_dense_foliage');

  await browser.close();
}

try {
  await run();
} catch (e) {
  errors.push(`[harness] ${e.message}`);
} finally {
  server.kill();
}

console.log('\n===== LOGS =====');
logs.forEach((l) => console.log('  ' + l));
console.log('\n===== PIXEL STATS (per screenshot) =====');
stats.forEach((s) => console.log(s));
console.log('\n===== PROBLEMS (shader/console errors) =====');
console.log(errors.length ? errors.join('\n') : 'none');