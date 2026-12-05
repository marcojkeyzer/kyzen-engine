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
p.on('console', (m) => console.log('[console]', m.type(), m.text().slice(0, 200)));
p.on('pageerror', (e) => console.log('[pageerror]', e.message));
await p.goto('http://localhost:4173/', { waitUntil: 'networkidle0', timeout: 30000 });
await p.waitForSelector('canvas', { timeout: 15000 });
await p.click('.kyzen-btn');
await sleep(2500);
// Disable the grid: only the blit pass should show (terrain + sky from FBO).
const info = await p.evaluate(() => {
  const r = window.__kyzen.renderer;
  const f = r.foliage;
  f.grid.visible = false;
  return { hasFoliage: !!f, hasBlit: !!f.blitQuad, gridVisible: f.grid.visible };
});
console.log('state:', JSON.stringify(info));
await sleep(1500);
const stats = await p.evaluate(() => {
  const c = document.querySelector('canvas');
  const W = 320, H = 200;
  const x = document.createElement('canvas'); x.width = W; x.height = H;
  const cx = x.getContext('2d');
  cx.drawImage(c, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  let sky = 0, n = 0, mean = [0, 0, 0];
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2];
    mean[0] += R; mean[1] += G; mean[2] += B;
    if (Math.abs(R - 188) < 40 && Math.abs(G - 210) < 40 && Math.abs(B - 230) < 40) sky++;
    n++;
  }
  return { mean: mean.map((v) => Math.round(v / n)), skyRatio: +(sky / n).toFixed(3), black: +(1 - (n - sky) / (n - 0)) };
});
console.log('blit-only stats:', JSON.stringify(stats));
await b.close(); s.kill();
