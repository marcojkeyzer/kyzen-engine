// Renders a close-up of tall grass and prints a vertical luminance strip of the
// center of the screen to detect horizontal "stacked layer" banding.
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

// low + tall grass close-up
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

const strip = await p.evaluate(() => {
  const c = document.querySelector('canvas');
  const W = 48, H = 96; // strip resolution
  const x = document.createElement('canvas'); x.width = W; x.height = H;
  const cx = x.getContext('2d');
  cx.drawImage(c, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  const rows = [];
  for (let y = 0; y < H; y++) {
    let lum = 0;
    for (let x2 = 0; x2 < W; x2++) {
      const i = (y * W + x2) * 4;
      lum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    }
    rows.push(Math.round(lum / W));
  }
  return rows;
});
// print as ASCII: '#' bright .. ' ' dark
const chars = ' .:-=+*#%@';
let out = '';
let plateaus = 0;
for (let y = 0; y < strip.length; y++) {
  const v = strip[y];
  const c = chars[Math.min(chars.length - 1, Math.floor((v / 255) * (chars.length - 1)))];
  // count quantized plateaus (rows with identical luminance to the one above)
  if (y > 0 && strip[y] === strip[y - 1]) plateaus++;
  out += `${String(y).padStart(2)} ${String(v).padStart(3)} ${c}\n`;
}
console.log(out);
console.log('identical-adjacent-row pairs (plateaus):', plateaus, 'of', strip.length - 1);
await b.close(); s.kill();
