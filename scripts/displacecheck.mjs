// Verifies per-pixel displacement: same camera, grassAmount 0 vs 1, diff the
// frames. Real blade geometry displaces MANY pixels; a color-only shader would
// barely change anything.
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

const grab = async (label) => {
  // low-ish close camera
  await p.evaluate((lbl) => {
    const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
    const set = (name, val) => {
      const row = rows.find((r) => r.querySelector('span').textContent.includes(name));
      const input = row.querySelector('input');
      input.value = String(val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    if (lbl === 'on') { set('Grass coverage', 0.95); set('Grass height', 1.2); set('Foliage density', 40); }
    else { set('Grass coverage', 0); }
  }, label);
  await sleep(2000);
  return p.evaluate(() => {
    const c = document.querySelector('canvas');
    const W = 320, H = 200;
    const x = document.createElement('canvas'); x.width = W; x.height = H;
    const cx = x.getContext('2d');
    cx.drawImage(c, 0, 0, W, H);
    return Array.from(cx.getImageData(0, 0, W, H).data);
  });
};

const off = await grab('off');
const on = await grab('on');

let changed = 0, n = 0, maxDiff = 0;
for (let i = 0; i < off.length; i += 4) {
  const d = Math.abs(off[i] - on[i]) + Math.abs(off[i + 1] - on[i + 1]) + Math.abs(off[i + 2] - on[i + 2]);
  if (d > 30) changed++;
  maxDiff = Math.max(maxDiff, d);
  n++;
}
console.log(`pixels changed (>30 RGB diff): ${changed} of ${n} (${(100 * changed / n).toFixed(1)}%)  maxDiff=${maxDiff}`);
console.log(changed / n > 0.15
  ? '=> displacement is producing visible geometry changes'
  : '=> WARNING: little change — displacement may not be rendering');
await b.close(); s.kill();
