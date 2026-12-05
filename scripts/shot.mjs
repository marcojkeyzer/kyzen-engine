import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const output = fileURLToPath(new URL('../screenshots/', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const port = '4174';
const url = `http://127.0.0.1:${port}/`;
const server = spawn(process.execPath, [
  join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', port, '--strictPort',
], { cwd: root, stdio: 'ignore' });
let browser;

async function waitForPreview() {
  for (let i = 0; i < 40; i++) {
    if (server.exitCode !== null) throw new Error(`Vite preview exited (${server.exitCode})`);
    const response = await fetch(url, { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (response?.ok) return;
    await sleep(250);
  }
  throw new Error(`Vite preview did not start at ${url}. Run npm run screenshots.`);
}

try {
  await waitForPreview();
  mkdirSync(output, { recursive: true });
  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('[data-view-preset]');
  // Fixed simulation time, including scenes with an active wind preset.
  await page.evaluate(() => window.__kyzen.renderer.foliage.freezeWindAt(2.5));
  const presets = await page.$$eval('[data-view-preset]', (buttons) => buttons.map((button) => button.dataset.viewPreset));
  await page.addStyleTag({ content: '.kyzen-toolbar, .kyzen-settings { visibility: hidden !important; }' });
  for (const id of presets) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid preset ID: ${id}`);
    // Activate the real UI action; camera locations and settings are never
    // duplicated in the capture script. The panel is hidden for clean shots.
    await page.$eval(`[data-view-preset="${id}"]`, (button) => button.click());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => {
      const { queuedBands, lodMeshes } = window.__kyzen.terrain;
      return queuedBands.size === 0 && !!lodMeshes[0].mesh.geometry.attributes.position;
    });
    if (errors.length) throw new Error(errors.join('\n'));
    await page.screenshot({ path: join(output, `${id}.webp`), type: 'webp', quality: 92 });
    console.log(`Saved screenshots/${id}.webp`);
  }
} finally {
  try {
    await browser?.close();
  } finally {
    server.kill();
  }
}
