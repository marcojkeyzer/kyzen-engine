import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';
const s = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(2500);
const b = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist','--window-size=1280,800'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 800 });
p.on('pageerror', (e) => console.log('[pageerror]', e.message));
await p.goto('http://localhost:4173/', { waitUntil: 'networkidle0', timeout: 30000 });
await p.waitForSelector('canvas', { timeout: 15000 });
await p.click('.kyzen-btn');
await sleep(2000);
const setSlider = async (lbl, val) => {
  await p.evaluate((l, v) => {
    const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
    const row = rows.find((r) => r.querySelector('span').textContent.includes(l));
    const input = row.querySelector('input');
    input.value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, lbl, val);
  await sleep(1500);
};
const greenRatio = async () => p.evaluate(() => {
  const c = document.querySelector('canvas');
  const W = 320, H = 200;
  const x = document.createElement('canvas'); x.width = W; x.height = H;
  const cx = x.getContext('2d');
  cx.drawImage(c, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  let green = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i+1] > d[i] + 12 && d[i+1] > d[i+2] + 12) green++;
    n++;
  }
  return +(green / n).toFixed(3);
});
await setSlider('Grass coverage', 0);
console.log('coverage 0.00 -> green ratio', await greenRatio());
await setSlider('Grass coverage', 0.5);
console.log('coverage 0.50 -> green ratio', await greenRatio());
await setSlider('Grass coverage', 1.0);
console.log('coverage 1.00 -> green ratio', await greenRatio());
await p.screenshot({ path: 'scripts/shots/review_cov100.png' });
await b.close(); s.kill();
