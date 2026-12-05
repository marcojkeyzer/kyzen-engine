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
  await sleep(1200);
};
const grab = async () => p.evaluate(() => {
  const c = document.querySelector('canvas');
  const W = 160, H = 100;
  const x = document.createElement('canvas'); x.width = W; x.height = H;
  const cx = x.getContext('2d');
  cx.drawImage(c, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  let lum = 0, green = 0;
  for (let i = 0; i < d.length; i += 4) {
    lum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    if (d[i + 1] > d[i] + 10 && d[i + 1] > d[i + 2] + 10) green++;
  }
  return { lum: Math.round(lum / (d.length / 4)), green: +(green / (d.length / 4)).toFixed(2) };
});

const base = await grab();
console.log('baseline:', JSON.stringify(base), base.green > 0.3 ? '(grass visible)' : '(NO GRASS!)');

await setSlider('Sun elevation', 20);
const lowSun = await grab();
await setSlider('Sun elevation', 80);
const highSun = await grab();
console.log('sun low lum=', lowSun.lum, 'sun high lum=', highSun.lum, '->', highSun.lum > lowSun.lum + 5 ? 'SUN SLIDER WORKS' : 'SUN SLIDER WEAK');

await setSlider('Sun azimuth', 200);
await p.reload({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
await p.waitForSelector('canvas', { timeout: 15000 });
await sleep(2000);
const restored = await p.evaluate(() => {
  const rows = Array.from(document.querySelectorAll('.kyzen-settings-row'));
  const row = rows.find((r) => r.querySelector('span').textContent.includes('Sun azimuth'));
  return row ? row.querySelector('input').value : '?';
});
console.log('sun azimuth after reload:', restored, '->', restored === '200' ? 'PERSISTENCE WORKS' : 'PERSISTENCE FAILED');
await b.close(); s.kill();
