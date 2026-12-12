import assert from 'node:assert/strict';

export async function checkForest(page) {
  const result = await page.evaluate(() => {
    const { cam, renderer, terrain, forest } = window.__kyzen;
    const { settings } = terrain;
    const pose = cam.getPose(), original = settings.snapshot(), roster = settings.biomes;
    const { width, height } = renderer.domElement;
    const gridVisible = renderer.foliage.grid.visible;
    const gl = renderer.renderer.getContext();
    const w = 480, h = 300;
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const pixels = () => {
      frame();
      const data = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    };
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 3) count++;
      }
      return count;
    };
    const move = (x, z) => {
      cam.setView({ position: [x, 440, z], target: [x + 90, 100, z - 210], speed: 28 });
      frame();
    };
    const roots = () => {
      const { target } = forest.cache;
      const data = new Uint8Array(target.width * target.height * 4);
      renderer.renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, data);
      const positions = [], slots = [];
      let far = 0, high = 0;
      for (const [kind, batch] of forest.batches.entries()) for (let i = 0; i < batch.count; i++) {
        const id = batch.fade.array[i * batch.fade.itemSize + 2];
        if (!data[4 * id + 3]) continue;
        const x = batch.trees.array[4 * i] + forest.origin.x;
        const z = batch.trees.array[4 * i + 1] + forest.origin.y;
        positions.push(`${kind}:${x}:${z}:${data.subarray(4 * id, 4 * id + 4)}`);
        slots.push(id);
        if (Math.hypot(x - forest.eye.x, z - forest.eye.z) > 1600) far++;
        const height = (data[4 * id] * 65536 + data[4 * id + 1] * 256 + data[4 * id + 2]) / 1024 - 8192;
        if (height > 700) high++;
      }
      return { positions: positions.sort(), slots: slots.sort((a, b) => a - b), far, high };
    };
    try {
      renderer.resize(w, h);
      renderer.foliage.grid.visible = false;
      document.querySelector('[data-view-preset="jungle-overlook"]').click();
      settings.set('airborneParticles', 0, false);
      settings.set('forestEnabled', 1, false);
      settings.set('sunShadows', 0, false);
      move(1984, 2560);
      const before = roots();
      for (const [x, z] of [[2112, 2560], [2752, 2720], [4224, 2864], [3264, 2752], [2112, 2560]]) move(x, z);
      move(1984, 2560);
      const after = roots();
      const ring = terrain.elevationRevision;
      move(2002, 2560); // Cross a terrain snap boundary but not a forest one.
      const updatedGround = terrain.elevationRevision > ring && forest.cacheElevationRevision === terrain.elevationRevision;
      const hasDensitySlider = !!document.querySelector('input[name="forestHorizonDensity"]');
      const density = Object.fromEntries(settings.defs.filter(({ key }) => /(^|\.)forestDensity$/.test(key)).map(({ key }) => [key, 0.35]));
      settings.apply(density);
      frame();
      const thinnedFar = roots().far;
      settings.apply({ biomesEnabled: 0, forestDensity: 1, forestTreeline: 5500, forestMaxSlope: 75,
        rockSlope: 90, snowCoverage: 0, mountainHeight: 2600, terrainAmplitude: 160, terrainRange: 0.25, alpineRock: 0 });
      frame();
      const highForest = roots().high;
      settings.set('alpineRock', 1, false);
      frame();
      const alpineForest = roots().high;
      const mips = Math.min(...forest.cards.map((card) => card.mipmaps.length));
      const distinctViews = forest.cards.length === 5 && forest.cards[0].image.data.some((v, i) => v !== forest.cards[1].image.data[i]);
      const distinctOverhead = forest.cards[4].image.data.some((v, i) => v !== forest.cards[0].image.data[i]);
      const fits = forest.batches.every(({ count, trees, fade }) => count <= trees.count && count <= fade.count);

      document.querySelector('[data-view-preset="jungle-ground"]').click();
      settings.set('airborneParticles', 0, false);
      document.querySelector('[data-sun-preset="sunset"]').click();
      const sunset = [settings.get('sunAzimuth'), settings.get('sunElevation')];
      cam.setView({ position: [-15, 11.4, 49], target: [-115, 23, 49] });
      settings.set('sunShadows', 0, false);
      settings.set('sunShafts', 0, false);
      const unshadowed = pixels();
      settings.set('sunShadows', 1, false);
      const shaded = pixels();
      const shadowKey = renderer.sunlight.near.key;
      settings.set('sunShafts', 1, false);
      const shafts = pixels();
      const cachedShadow = shadowKey === renderer.sunlight.near.key;
      const balancedSize = renderer.sunlight.near.target.width;
      settings.apply({ sunShadowQuality: 0, sunShadowRange: 150, sunShadowTerrain: 0, sunShadowTrees: 0, sunShadowStrength: 50 });
      frame();
      const economy = { size: renderer.sunlight.near.target.width, reach: renderer.sunlight.near.camera.right,
        filtered: renderer.sunlight.uniforms.uShadowFiltered.value, far: renderer.sunlight.uniforms.uShadowFarEnabled.value,
        strength: renderer.sunlight.uniforms.uShadowStrength.value };
      return { before: before.positions.length, sameRoots: before.positions.join() === after.positions.join(),
        recycledSlots: before.slots.join() !== after.slots.join(), updatedGround,
        far: after.far, thinnedFar, hasDensitySlider, highForest, alpineForest, mips, distinctViews, distinctOverhead, fits, sunset,
        cachedShadow, balancedSize, economy,
        shadowPixels: changed(unshadowed, shaded), shaftPixels: changed(shaded, shafts) };
    } finally {
      settings.apply(original, roster);
      cam.setPose(pose);
      renderer.foliage.grid.visible = gridVisible;
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.before > 1000 && result.sameRoots && result.recycledSlots && result.updatedGround,
    `Expected path-independent trees after recycling root slots and shifting terrain rings: ${report}`);
  assert.ok(result.far > 100 && result.thinnedFar > 0 && result.thinnedFar < result.far && !result.hasDensitySlider &&
    result.mips > 1 && result.distinctViews && result.distinctOverhead && result.fits,
    `Expected distant mipmapped tree impostors to follow biome planting density: ${report}`);
  assert.ok(result.highForest > 100 && result.alpineForest < result.highForest,
    `Expected high terrain to keep biome planting unless alpine rock is enabled: ${report}`);
  assert.ok(result.cachedShadow && result.economy.size < result.balancedSize, `Expected cheaper and reusable shadow maps: ${report}`);
  assert.deepEqual(result.economy, { size: 512, reach: 150, filtered: false, far: false, strength: 0.5 });
  assert.deepEqual(result.sunset, [270, 7]);
  assert.ok(result.shadowPixels > 100 && result.shaftPixels > 100, `Expected shadow and light-shaft contributions: ${report}`);
  return report;
}
