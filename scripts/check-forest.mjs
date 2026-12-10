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
    const capture = (target, enabled) => {
      settings.set('forestEnabled', Number(enabled), false);
      terrain.update(renderer.camera);
      renderer.render();
      const pixels = new Uint8Array(w * h * 4);
      if (target) renderer.renderer.readRenderTargetPixels(renderer.foliage.fbo, 0, 0, w, h, pixels);
      else gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    };
    const change = (before, after) => {
      let pixels = 0;
      for (let i = 0; i < before.length; i += 4) {
        if (Math.abs(before[i] - after[i]) > 3 || Math.abs(before[i+1] - after[i+1]) > 3 ||
          Math.abs(before[i+2] - after[i+2]) > 3) pixels++;
      }
      return pixels;
    };
    const tintMagnitude = (bare, wooded) => {
      let difference = 0;
      for (let i = 0; i < bare.length; i += 4) {
        for (let channel = 0; channel < 3; channel++) difference += Math.abs(bare[i + channel] - wooded[i + channel]);
      }
      return difference;
    };
    try {
      renderer.resize(w, h);
      renderer.foliage.grid.visible = false;
      document.querySelector('[data-view-preset="jungle-ground"]').click();
      settings.set('airborneParticles', 0, false);
      // Warm both the resized targets and the lazily baked forest programs.
      capture(false, true);
      capture(false, true);
      const bare = capture(false, false), withTrees = capture(false, true);
      const ground = forest.stats;
      const available = forest.tiles.reduce((sum, t) => sum + t.trees.length / 5, 0);
      const shadedCapture = capture(true, true);
      forest.group.visible = false;
      const captureDiff = change(shadedCapture, capture(true, true));
      forest.group.visible = true;
      capture(false, false);
      const deterministic = change(withTrees, capture(false, true));
      const mipLevels = Math.min(...forest.cards.map((card) => card.mipmaps.length));
      const cardViews = forest.cards.length;
      const variedViews = forest.cards[0].image.data.some((value, i) => value !== forest.cards[1].image.data[i]);
      const [meshBatch, cardBatch] = forest.batches;
      const roots = new Map();
      for (let i = 0; i < meshBatch.count; i++) {
        roots.set(`${meshBatch.trees.array[i*4]}:${meshBatch.trees.array[i*4+1]}`, meshBatch.fade.array[i*meshBatch.fade.itemSize+1]);
      }
      let matchedFades = 0;
      for (let i = 0; i < cardBatch.count; i++) {
        const end = roots.get(`${cardBatch.trees.array[i*4]}:${cardBatch.trees.array[i*4+1]}`);
        if (end > 0 && end < 1 && end === cardBatch.fade.array[i*cardBatch.fade.itemSize]) matchedFades++;
      }
      const buffers = forest.batches.map(({ trees }) => trees);
      document.querySelector('[data-view-preset="jungle-overlook"]').click();
      settings.set('airborneParticles', 0, false);
      const overviewDiff = change(capture(false, false), capture(false, true));
      const overview = forest.stats;
      const withoutTint = capture(true, false), withTint = capture(true, true);
      const horizonTint = change(withoutTint, withTint);
      const baselineTint = tintMagnitude(withoutTint, withTint);
      const horizonStats = [0, 50, 200].map((value) => {
        settings.set('forestHorizonDensity', value, false);
        const tint = tintMagnitude(withoutTint, capture(true, true));
        return { ...forest.stats, tint };
      });
      settings.set('forestHorizonDensity', 100, false);
      const reused = forest.batches.every(({ trees }, i) => trees === buffers[i]);
      const fits = forest.batches.every(({ count, trees, fade }) => count <= trees.count && count <= fade.count);
      const accepted = () => {
        capture(false, true);
        const { target } = forest.cache;
        const pixels = new Uint8Array(target.width * target.height * 4);
        renderer.renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels);
        const byBiome = Array(8).fill(0);
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) byBiome[pixels[i] - 1]++;
        return byBiome;
      };
      settings.apply({ biomeScale: 120, biomesEnabled: 1, forestMaxSlope: 75, forestDensity: 1, forestTreeline: 1800,
        'wetland.forestMaxSlope': 75, 'wetland.forestDensity': 1, 'wetland.forestTreeline': 1800 },
        roster.map((slot, i) => ({ ...slot, active: i === 0 || i === 2 })));
      const regional = accepted();
      settings.set('wetland.forestDensity', 0, false);
      const noWetland = accepted();
      settings.set('biomesEnabled', 0, false);
      const steep = accepted();
      settings.set('forestMaxSlope', 0, false);
      const flat = accepted();
      return { ground, overview, available, groundDiff: change(bare, withTrees), captureDiff, deterministic,
        mipLevels, cardViews, variedViews, matchedFades, overviewDiff, horizonTint, baselineTint, horizonStats, reused, fits, regional, noWetland, steep, flat };
    } finally {
      forest.group.visible = true;
      settings.apply(original, roster);
      cam.setPose(pose);
      renderer.foliage.grid.visible = gridVisible;
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.ground.mesh > 0 && result.ground.cards > 0 && result.ground.horizon > 0, `Expected all tree LODs: ${report}`);
  assert.ok(result.ground.mesh + result.ground.cards + result.ground.horizon < result.available, `Expected tile culling: ${report}`);
  assert.ok(result.mipLevels > 1 && result.cardViews === 4 && result.variedViews && result.reused && result.fits,
    `Expected four distinct mipmapped angles and reusable instance buffers: ${report}`);
  assert.ok(result.matchedFades > 0, `Mesh and card dither must share a transition on the same roots: ${report}`);
  assert.ok(result.groundDiff > 1000 && result.overviewDiff > 1000, `Forest should appear from both viewpoints: ${report}`);
  assert.ok(result.captureDiff === 0 && result.deterministic === 0, `Tree geometry must not enter the terrain capture or reshuffle: ${report}`);
  assert.ok(result.horizonTint > 100, `Distant terrain should carry wooded coverage: ${report}`);
  const [zero, half, double] = result.horizonStats;
  assert.ok(zero.horizon === 0 && half.horizon > 0 && half.horizon < result.overview.horizon && double.horizon > result.overview.horizon,
    `Distant density should thin, disable, or add horizon trees: ${report}`);
  assert.ok(result.horizonStats.every((s) => s.mesh === result.overview.mesh && s.cards === result.overview.cards),
    `Distant density must not change near trees: ${report}`);
  assert.ok(zero.tint === 0 && half.tint > 0 && half.tint < result.baselineTint && double.tint > result.baselineTint,
    `Canopy shading must follow the underlying planting rate: ${report}`);
  assert.ok(result.regional[0] > 100 && result.regional[2] > 100 && result.noWetland[2] === 0 && result.noWetland[0] === result.regional[0],
    `Disabling Wetland trees should leave Meadow roots unchanged: ${report}`);
  assert.ok(result.steep[0] > 100 && result.flat[0] < result.steep[0] / 2,
    `Maximum slope should reject roots on the raised terrain: ${report}`);
  return report;
}
