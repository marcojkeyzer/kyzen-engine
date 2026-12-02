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

  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.waitForSelector('canvas', { timeout: 15000 });
  await sleep(1200);

  const glInfo = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
    return gl ? gl.getParameter(gl.VERSION) : 'NO WEBGL';
  });
  logs.push(`WebGL: ${glInfo}`);

  // Snapshot with pixel stats.
  const snap = async (label) => {
    await page.screenshot({ path: `${SHOTS}${label}.png` });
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

  // Pan (right-drag) and tilt, then snap again.
  async function drag(from, to, button = 'right') {
    await page.mouse.move(from[0], from[1]);
    await page.mouse.down({ button });
    const steps = 20;
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(
        from[0] + ((to[0] - from[0]) * i) / steps,
        from[1] + ((to[1] - from[1]) * i) / steps,
      );
      await sleep(16);
    }
    await page.mouse.up({ button });
    await sleep(350);
  }

  await drag([640, 360], [860, 360]);
  await snap('2_after_pan');
  stats.push('');

  await drag([640, 360], [640, 260], 'left');
  await snap('3_after_tilt');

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