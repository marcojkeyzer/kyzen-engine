// Close-up tall-grass analysis: verifies individual blades are present by
// measuring VERTICAL-edge density (blades are thin vertical slivers) vs the
// horizontal-gradient baseline, and prints a small ASCII zoom of a grass patch.
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';

const s = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(2500);
const b = await puppeteer.launch({ headless: true, args: [
  '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist', '--window-size=1280,800',
] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 800 });
p.on('pageerror', (e) => console.log('ERR', e.message));
await p.goto('http://localhost:4173/', { waitUntil: 'networkidle0', timeout: 30000 });
await p.waitForSelector('canvas', { timeout: 15000 });
await p.click('.kyzen-btn');
await sleep(2000);
await p.evaluate(() => {
  const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
  const set = (lbl, val) => {
    const row = rows.find((r) => r.querySelector('span').textContent.includes(lbl));
    const input = row.querySelector('input');
    input.value = String(val);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  set('Grass height', 1.1);
  set('Foliage density', 40);
});
await p.keyboard.down('w'); await sleep(700); await p.keyboard.up('w');
await sleep(2500);

const res = await p.evaluate(() => {
  const c = document.querySelector('canvas');
  // Analyze the lower-center grass patch at 2px resolution.
  const W = 200, H = 200;
  const x = document.createElement('canvas'); x.width = W; x.height = H;
  const cx = x.getContext('2d');
  cx.drawImage(c, c.width / 2 - W, c.height * 0.75 - H, W * 2, H * 2, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  const lum = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    lum[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  }
  // gradient magnitudes
  let vEdge = 0, hEdge = 0, n = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x2 = 1; x2 < W - 1; x2++) {
      const i = y * W + x2;
      const dx = Math.abs(lum[i + 1] - lum[i - 1]);
      const dy = Math.abs(lum[i + W] - lum[i - W]);
      if (dx > 18) vEdge++;
      if (dy > 18) hEdge++;
      n++;
    }
  }
  // ASCII zoom of the middle 48x24 patch
  const ZW = 48, ZH = 24;
  let ascii = '';
  for (let y = 0; y < ZH; y++) {
    let row = '';
    for (let x2 = 0; x2 < ZW; x2++) {
      const i = (Math.floor(H * 0.5) + y) * W + Math.floor(W * 0.5) + x2;
      const v = lum[i];
      row += v > 170 ? '#' : v > 130 ? '+' : v > 95 ? ':' : v > 60 ? '.' : ' ';
    }
    ascii += row + '\n';
  }
  return { vEdge, hEdge, n, ascii };
});
console.log(`vertical-edge pixels: ${res.vEdge}  horizontal-edge pixels: ${res.hEdge}  (blades should make v >> h baseline)`);
console.log('v/h ratio:', (res.vEdge / Math.max(1, res.hEdge)).toFixed(2));
console.log('\n48x24 ASCII zoom of grass patch (taller blades = vertical streaks):\n');
console.log(res.ascii);
await b.close(); s.kill();
