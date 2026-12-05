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
await sleep(2500);
// foliage OFF (blit still composites the terrain)
await p.evaluate(() => { window.__kyzen.renderer.foliage.grid.visible = false; });
await sleep(2000);
await p.screenshot({ path: 'scripts/shots/horizon_terrain_only.png' });
await b.close(); s.kill();
console.log('done');
