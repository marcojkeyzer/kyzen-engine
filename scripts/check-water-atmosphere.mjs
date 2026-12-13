import assert from 'node:assert/strict';

export async function checkWaterAtmosphere(page) {
  const result = await page.evaluate(() => {
    const { renderer, terrain, cam } = window.__kyzen;
    const { settings } = terrain;
    const saved = settings.snapshot(), pose = cam.getPose();
    const width = renderer.viewport.x, height = renderer.viewport.y;
    const gpu = renderer.renderer, gl = gpu.getContext(), clouds = renderer.clouds;
    const savedPhase = clouds.uniforms.uCloudTravel.value.clone();
    const elapsed = renderer.elapsed;
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const shot = () => {
      frame();
      const a = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, a);
      return a;
    };
    const different = (a, b, tolerance = 5) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > tolerance) ++count;
      }
      return count;
    };
    try {
      renderer.resize(384, 252);
      settings.apply({ forestEnabled: 0, autoRenderScale: 0, renderScale: 100, distantRenderScale: 40, terrainSeed: 3,
        waterEnabled: 1, waterOcean: 1, waterRivers: 0, waterLakes: 0, waterWaves: 0, waterFoam: 0,
        waterLevel: 12, waterLandScale: 94, waterIslandSpacing: 7.2, cloudsEnabled: 0, airborneParticles: 0,
        sunShadows: 0, sunShafts: 0, fogDensity: 0, waterSsr: 0, mountainHeight: 0, terrainAmplitude: 0 });
      cam.setView({ position: [0, 19, 18], target: [0, 13, -26] });
      const player = renderer.camera.position.clone().set(0, 17, -28);
      renderer.updatePlayer(player, 5, 4, 10, true, false);
      frame();
      const skyOnly = shot();
      settings.apply({ waterSsr: 1, waterSsrSteps: 40, waterSsrReach: 200, waterSsrStrength: 100 });
      frame();
      const reflected = shot();
      const reflectionPixels = different(skyOnly.subarray(0, 384 * 126 * 4), reflected.subarray(0, 384 * 126 * 4), 12);
      settings.set('waterSsrReach', 20, false);
      const shortReach = shot();
      settings.set('waterSsrReach', 50000, false);
      const longReach = shot();
      const reachChanges = different(shortReach, longReach, 12);
      const maxReach = settings.get('waterSsrReach');
      const beforeResize = renderer.reflections.target;
      renderer.resize(360, 232);
      frame();
      const resized = renderer.reflections.target !== beforeResize && renderer.reflections.target.depthTexture.image.width === 360;
      settings.set('waterSsrStrength', 0, false);
      frame();
      const skipped = renderer.reflections.target === undefined;
      renderer.updatePlayer(player, 5, 4, 10, false, false);

      // Wind and wave displacement can be isolated at a fixed view/time.
      renderer.updateAtmosphere(0, elapsed + 10);
      settings.apply({ waterWaves: 1, waterWaveRelief: 0, waterSsr: 0 });
      const flat = shot();
      settings.set('waterWaveRelief', 0.62, false);
      const displaced = shot();
      renderer.updateAtmosphere(0, elapsed + 11);
      const animated = shot();
      const reliefPixels = different(flat, displaced), animatedPixels = different(displaced, animated);
      settings.set('waterWaveRelief', 20, false);
      const highSwells = different(animated, shot()), maxWave = settings.get('waterWaveRelief');

      settings.apply({ waterWaves: 0, waterWakeStrength: 150 });
      const phase = 0.15678757429122925, angle = phase * 2 * Math.PI, radius = 2098.196454734802;
      const coast = (1 + 0.04 * Math.sin(angle) + 0.038 * Math.sin(0.8 * angle)) * (0.71 + 0.29 * phase);
      const q = coast * radius + 20;
      const x = 3600.9176845550533 + q * Math.cos(angle), z = 3809.458285331726 + q * Math.sin(angle);
      cam.setView({ position: [x + 8, 16, z + 7], target: [x, 12, z] });
      const beforeWake = shot();
      renderer.updateAtmosphere(0, elapsed + 13);
      renderer.updatePlayer(player.set(x, 12.1, z), 1.6, 0.32, 1.8, false, false, true);
      renderer.updateAtmosphere(0, elapsed + 13.57);
      const wake = shot();
      settings.set('waterWakeStrength', 0, false);
      const disabledWake = shot();
      const wakePixels = different(beforeWake, wake), quietWater = different(beforeWake, disabledWake);

      settings.apply({ waterEnabled: 0, biomesEnabled: 0, windSpeed: 0, cloudWindInfluence: 100,
        cloudCoverage: 0.67, cloudDensity: 1.14, cloudScale: 1100, cloudBase: 1300, cloudThickness: 780 });
      cam.setView({ position: [1500, 60, 0], target: [1500, 2800, -1300] });
      const clear = shot();
      settings.set('cloudsEnabled', 1, false);
      clouds.uniforms.uCloudTravel.value.set(0, 0);
      frame();
      const cloudy = shot();
      renderer.updateAtmosphere(16, elapsed + 31);
      const stationary = shot();
      settings.apply({ windSpeed: 12, windDirection: 90 });
      renderer.updateAtmosphere(20, elapsed + 51);
      const windBlown = shot();
      const cloudPixels = different(clear, cloudy), stationaryPixels = different(cloudy, stationary), windPixels = different(stationary, windBlown);
      const [windX, windZ] = clouds.uniforms.uCloudTravel.value.toArray();
      const volumeSize = [clouds.target.width, clouds.target.height];
      return { reflectionPixels, reachChanges, maxReach, resized, skipped, reliefPixels, animatedPixels, highSwells, maxWave, wakePixels, quietWater,
        cloudPixels, stationaryPixels, windPixels, windX, windZ, volumeSize, glError: gl.getError() };
    } finally {
      const p = renderer.camera.position;
      renderer.updatePlayer(p, 1.6, 0.32, 1.8, false, false);
      clouds.uniforms.uCloudTravel.value.copy(savedPhase);
      renderer.updateAtmosphere(0, elapsed);
      settings.apply(saved);
      cam.setPose(pose);
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.reflectionPixels > 100 && result.reachChanges > 100 && result.maxReach === 50000 && result.resized && result.skipped,
    `Expected reflected geometry, adjustable reach through 50 km, and optional resize-safe capture: ${report}`);
  assert.ok(result.reliefPixels > 100 && result.animatedPixels > 100 && result.highSwells > 1000 && result.maxWave === 20 &&
    result.wakePixels > 60 && result.quietWater === 0,
    `Expected animated relief and switchable player wakes: ${report}`);
  assert.ok(result.cloudPixels > 1000 && result.stationaryPixels === 0 && result.windPixels > 300 && result.windX > 0.15 &&
    Math.abs(result.windZ) < 0.001, `Expected wind-advected volumetric clouds: ${report}`);
  assert.deepEqual(result.volumeSize, [180, 116]);
  assert.equal(result.glError, 0, report);
  return report;
}
