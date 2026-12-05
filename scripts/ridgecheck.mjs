import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';
const s = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(2500);
const b = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist','--window-size=1280,800'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 800 });
await p.goto('http://localhost:4173/', { waitUntil: 'networkidle0', timeout: 30000 });
await p.waitForSelector('canvas', { timeout: 15000 });
await p.click('.kyzen-btn');
await sleep(2000);
await p.evaluate(() => {
  const cam = window.__kyzen.cam.camera;
  cam.position.set(6, 1.4, 20);
  cam.lookAt(10, 0, 12);
  cam.updateMatrixWorld();
});
await sleep(3000);
const measure = async (label) => {
  const s2 = await p.evaluate(() => {
    const c = document.querySelector('canvas');
    const W = 640, H = 400;
    const x = document.createElement('canvas'); x.width = W; x.height = H;
    const cx = x.getContext('2d');
    cx.drawImage(c, 0, 0, W, H);
    const d = cx.getImageData(0, 0, W, H).data;
    // sky-ish = light blue (r,g ~ 140-200+, b highest); scan rows 100..190 (horizon band)
    let speckles = 0, terrainPx = 0;
    for (let y = 100; y < 190; y++) {
      for (let x2 = 0; x2 < W; x2++) {
        const i = (y * W + x2) * 4;
        const R = d[i], G = d[i+1], B = d[i+2];
        const isSky = B > 150 && B > R + 10 && B > G + 10;
        // a speckle = sky-colored pixel that has terrain (non-sky) pixels above AND below it
        const above = ((y - 2) * W + x2) * 4;
        const below = ((y + 2) * W + x2) * 4;
        const aSky = d[above+2] > 150 && d[above+2] > d[above] + 10 && d[above+2] > d[above+1] + 10;
        const bSky = d[below+2] > 150 && d[below+2] > d[below] + 10 && d[below+2] > d[below+1] + 10;
        if (isSky && !aSky && !bSky) speckles++;
        if (!isSky) terrainPx++;
      }
    }
    return { speckles, terrainPx, ratio: +(speckles / Math.max(1, terrainPx)).toFixed(4) };
  });
  console.log(label, JSON.stringify(s2));
};
await measure('foliage ON :');
await p.evaluate(() => { window.__kyzen.renderer.foliage.grid.visible = false; });
await sleep(1500);
await measure('foliage OFF:');
await b.close(); s.kill();
