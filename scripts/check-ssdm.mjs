import assert from 'node:assert/strict';

export async function checkTerrainTiling(page) {
  const result = await page.evaluate(() => {
    const { renderer: { camera }, terrain } = window.__kyzen;
    const { lodMeshes, queuedBands, settings } = terrain;
    // Check actual merged chunk footprints on the smallest chunk grid, not
    // the rectangles used to build them. Each world cell must be drawn once.
    const inspect = () => {
      const unit = lodMeshes[0].lod.edge;
      const chunks = lodMeshes.flatMap(({ mesh, lod }) => {
        const pos = mesh.geometry.attributes.position;
        const chunks = [];
        for (let i = 0; i < (pos?.count ?? 0); i += (lod.cells + 1) ** 2) {
          chunks.push({ x: pos.getX(i) / unit, z: pos.getZ(i) / unit, size: lod.edge / unit });
        }
        return chunks;
      });
      const minX = Math.min(...chunks.map(({ x }) => x));
      const minZ = Math.min(...chunks.map(({ z }) => z));
      const width = Math.max(...chunks.map(({ x, size }) => x + size)) - minX;
      const rows = Math.max(...chunks.map(({ z, size }) => z + size)) - minZ;
      const counts = new Uint8Array(width * rows);
      for (const { x, z, size } of chunks) {
        for (let row = z; row < z + size; row++) {
          for (let col = x; col < x + size; col++) counts[(row - minZ) * width + col - minX]++;
        }
      }
      let gaps = 0, overlaps = 0;
      for (const count of counts) {
        if (count === 0) gaps++;
        if (count > 1) overlaps++;
      }
      return { chunks: chunks.length, gaps, overlaps };
    };
    // Finish any layout prepared by the preceding survey before testing the
    // shifted range request, otherwise we would measure the old plan again.
    for (let i = 0; i < lodMeshes.length && queuedBands.size; i++) terrain.update(camera);
    const before = inspect();
    const oldGeometries = lodMeshes.map(({ mesh }) => mesh.geometry);
    settings.set('terrainRange', 0.25);
    camera.position.set(-96, 20, 160);
    terrain.update(camera);
    const stagedOnly = queuedBands.size > 0 && lodMeshes.every(({ mesh }, i) => mesh.geometry === oldGeometries[i]);
    for (let i = 0; i < lodMeshes.length && queuedBands.size; i++) terrain.update(camera);
    const committed = queuedBands.size === 0 && terrain.range === 0.25 &&
      terrain.snapX === -96 && terrain.snapZ === 160 && lodMeshes.some(({ mesh }, i) => mesh.geometry !== oldGeometries[i]);
    return { before, after: inspect(), stagedOnly, committed };
  });
  const report = JSON.stringify(result);
  assert.ok(result.stagedOnly && result.committed, `A terrain rebuild must publish together: ${report}`);
  for (const layout of [result.before, result.after]) {
    assert.ok(layout.chunks > 0 && layout.gaps === 0 && layout.overlaps === 0,
      `Terrain bands must tile without gaps or overlaps: ${report}`);
  }
  return report;
}

export async function checkSsdm(page) {
  // Odd sizes catch off-by-one capture/depth fetches.
  await page.setViewport({ width: 961, height: 601 });
  await page.waitForFunction(() => {
    const { domElement, foliage } = window.__kyzen.renderer;
    return domElement.width === 961 && domElement.height === 601 &&
      foliage.fbo.width === domElement.width && foliage.fbo.height === domElement.height;
  });
  const depth = await page.evaluate(() => {
    const { renderer: engine, terrain } = window.__kyzen;
    const { camera, scene, renderer, foliage } = engine;
    const { settings } = foliage;
    settings.apply({ terrainAmplitude: 7, mountainHeight: 0, grassAmount: 0.85, grassDensity: 24,
      snowHeight: 0, stoneHeight: 0, dirtHeight: 0, windSpeed: 0 });
    camera.position.set(6, 1.4, 20);
    camera.lookAt(10, 0, 12);
    terrain.update(camera);

    const { domElement: canvas } = renderer;
    const scratch = document.createElement('canvas');
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    const pixels = () => {
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };

    // Draw a marker at an offset from captured terrain. The screen depth
    // test decides whether it draws. This measures actual displacement depth,
    // not just a change in color or lighting with the height slider.
    const probe = foliage.blitQuad.clone();
    const source = probe.material;
    probe.material = new source.constructor({
      glslVersion: source.glslVersion,
      vertexShader: source.vertexShader,
      fragmentShader: `
        uniform highp sampler2D uDepth;
        uniform sampler2D uMasks;
        uniform float uOffset;
        uniform float uSurveyAltitude;
        uniform float uLogRange;
        out vec4 fragColor;
        void main(){
          float depth = texelFetch(uDepth, ivec2(gl_FragCoord.xy), 0).r;
          if (uSurveyAltitude > 0.0) {
            float elevation = uSurveyAltitude - (exp2(depth*uLogRange)-1.0);
            gl_FragDepth = 0.0;
            float snow = depth < 1.0 ? texelFetch(uMasks, ivec2(gl_FragCoord.xy), 0).g : 0.0;
            fragColor = vec4(step(200.0, elevation), snow, 0.0, 1.0);
            return;
          }
          if (depth >= 1.0) discard;
          gl_FragDepth = depth + uOffset;
          fragColor = vec4(1.0, 0.0, 1.0, 1.0);
        }
      `,
      depthWrite: false,
      uniforms: {
        uDepth: { value: foliage.fbo.depthTexture }, uMasks: { value: foliage.fbo.textures[1] }, uOffset: { value: 0 },
        uSurveyAltitude: { value: 0 }, uLogRange: { value: Math.log2(camera.far + 1) },
      },
    });
    // An isolated ridge 2.5 km away. A narrow FOV makes the default grass
    // height measurable in a small canvas even when the blade detail is gone.
    const ridgeScene = new scene.constructor();
    ridgeScene.background = scene.background;
    const ridge = foliage.blitQuad.clone();
    ridge.rotation.x = -Math.PI / 2;
    ridge.position.z = -2000;
    ridge.scale.set(50, 500, 1);
    ridge.material = new source.constructor({
      glslVersion: source.glslVersion,
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main(){
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform vec4 uWeights;
        layout(location = 0) out vec4 fragColor;
        layout(location = 1) out vec4 mask;
        void main(){
          #include <logdepthbuf_fragment>
          fragColor = vec4(0.14, 0.3, 0.05, 1.0);
          mask = uWeights;
        }
      `,
      uniforms: { uWeights: { value: [1, 0, 0, 0] } },
    });
    ridgeScene.add(ridge);
    const ridgeCamera = camera.clone();
    ridgeCamera.fov = 0.8;
    ridgeCamera.position.set(0, 5, 0);
    ridgeCamera.lookAt(0, 5, -1);
    ridgeCamera.updateProjectionMatrix();

    const prevAutoClear = renderer.autoClear;
    const render = (height, capture = scene, view = camera) => {
      settings.set('grassHeight', height);
      foliage.renderToScreen(renderer, capture, view);
    };
    const countMarker = (offset) => {
      probe.material.uniforms.uOffset.value = offset;
      renderer.autoClear = false;
      renderer.render(probe, camera);
      renderer.autoClear = prevAutoClear;
      const frame = pixels();
      let count = 0;
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i] === 255 && frame[i + 1] === 0 && frame[i + 2] === 255) count++;
      }
      return count;
    };
    try {
      render(0);
      const behind = countMarker(0.001);
      render(0);
      const flat = countMarker(-0.0005);
      render(0.1);
      const short = countMarker(-0.0005);
      render(1.2);
      const tall = countMarker(-0.0005);

      render(0, ridgeScene, ridgeCamera);
      const ridgeFlat = pixels();
      const distantFlat = countMarker(-0.0005);
      render(0.35, ridgeScene, ridgeCamera);
      const ridgeGrass = pixels();
      const distantGrass = countMarker(-0.0005);
      const isSky = (frame, x, y) => {
        const i = (y * canvas.width + x) * 4;
        return frame[i] === ridgeFlat[0] && frame[i + 1] === ridgeFlat[1] && frame[i + 2] === ridgeFlat[2];
      };
      const measureRidge = (bare, grass) => {
        const { width, height } = canvas;
        let ridgeColumns = 0, extendedColumns = 0, detachedPixels = 0, minRise = Infinity, maxRise = 0;
        const ridgePixels = new Uint8Array(width * height);
        const connected = [];
        // Omit the first/last grid cells, where viewport clipping may affect
        // reprojection independently of grass height.
        for (let x = 8; x < width - 8; x++) {
          let edge = 0;
          while (edge < height && isSky(bare, x, edge)) edge++;
          if (edge === 0 || edge === height) continue;
          ridgeColumns++;
          let top = edge;
          for (let y = 0; y < edge; y++) {
            if (isSky(grass, x, y)) continue;
            top = Math.min(top, y);
            const i = y * width + x;
            ridgePixels[i] = 1;
            detachedPixels++;
            if (y === edge - 1 && !isSky(grass, x, edge)) {
              ridgePixels[i] = 2;
              connected.push(i);
            }
          }
          if (top < edge) extendedColumns++;
          minRise = Math.min(minRise, edge - top);
          maxRise = Math.max(maxRise, edge - top);
        }
        // A thin blade may connect sideways instead of straight down. Count
        // only pixels with no 8-connected path back to the terrain.
        for (let j = 0; j < connected.length; j++) {
          const i = connected[j];
          detachedPixels--;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const neighbor = i + dy * width + dx;
              if (ridgePixels[neighbor] !== 1) continue;
              ridgePixels[neighbor] = 2;
              connected.push(neighbor);
            }
          }
        }
        return { ridgeColumns, extendedColumns, detachedPixels, minRise, maxRise };
      };
      const distantRidge = measureRidge(ridgeFlat, ridgeGrass);
      const maxExpectedRise = Math.ceil(0.35 * canvas.height * ridgeCamera.projectionMatrix.elements[5] / (2 * 2500)) + 1;

      // On a level ridge, changes in the silhouette measure blade geometry,
      // not the ground texture or shading.
      ridge.position.z = -140;
      ridge.scale.set(100, 40, 1);
      ridgeCamera.fov = 12;
      ridgeCamera.position.set(0, 7, 0);
      ridgeCamera.lookAt(0, 7, -1);
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const levelRidge = pixels();
      render(0.35, ridgeScene, ridgeCamera);
      const defaultBlades = pixels();
      const bladeRidge = measureRidge(levelRidge, defaultBlades);
      settings.set('grassDensity', 60);
      render(0.35, ridgeScene, ridgeCamera);
      const denseBlades = pixels();
      settings.set('grassDensity', 24);
      let densitySilhouetteChanges = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 8; x < canvas.width - 8; x++) {
          if (isSky(levelRidge, x, y) && isSky(defaultBlades, x, y) !== isSky(denseBlades, x, y)) densitySilhouetteChanges++;
        }
      }
      // At normal FOV, look at a flat grass patch entirely beyond the old
      // 48 m shading fade. Measure contrast only inside the same surface in
      // both frames, so a moving silhouette cannot satisfy this check.
      ridge.position.z = -220;
      ridge.scale.set(280, 140, 1); // surface spans 80–360 m from the camera
      ridgeCamera.fov = 60;
      ridgeCamera.position.set(0, 20, 0);
      ridgeCamera.lookAt(0, 20, -1);
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const bareCanopy = pixels();
      render(0.35, ridgeScene, ridgeCamera);
      const shadedCanopy = pixels();
      let canopyPixels = 0, canopyContrast = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          if (isSky(bareCanopy, x, y) || isSky(shadedCanopy, x, y)) continue;
          const green = (y * canvas.width + x) * 4 + 1;
          canopyPixels++;
          if (Math.abs(bareCanopy[green] - shadedCanopy[green]) >= 4) canopyContrast++;
        }
      }
      // A deliberately steep coarse triangle with a valid material mask.
      // Its geometric normal must not override the terrain's grass decision.
      ridge.rotation.x = -Math.PI * 0.05;
      ridge.position.z = -200;
      ridge.scale.set(60, 60, 1);
      ridgeCamera.position.set(0, 0, 0);
      ridgeCamera.lookAt(0, 0, -1);
      render(0, ridgeScene, ridgeCamera);
      const facetFlat = countMarker(-0.000002);
      render(0.35, ridgeScene, ridgeCamera);
      const facetGrass = countMarker(-0.000002);

      // Pure material fixtures. With wind running and grass enabled globally,
      // neither the depth nor pixels of a static surface should animate.
      ridge.rotation.x = -Math.PI / 2;
      ridge.position.z = -5;
      ridge.scale.set(7, 4, 1);
      ridgeCamera.position.set(0, 2.6, 0);
      ridgeCamera.lookAt(0, 0, -5);
      settings.set('windSpeed', 13);
      const staticMaterials = {};
      const changed = (a, b) => {
        let count = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2]) count++;
        }
        return count;
      };
      for (const [i, key] of ['snowHeight', 'stoneHeight', 'dirtHeight'].entries()) {
        ridge.material.uniforms.uWeights.value = [0, 0, 0, 0];
        ridge.material.uniforms.uWeights.value[i + 1] = 1;
        render(0.7, ridgeScene, ridgeCamera);
        const noRelief = countMarker(-0.0005);
        settings.set(key, 0.35);
        foliage.freezeWindAt(0);
        render(0.7, ridgeScene, ridgeCamera);
        const first = pixels();
        const relief = countMarker(-0.0005);
        foliage.freezeWindAt(3.7);
        render(0.7, ridgeScene, ridgeCamera);
        const second = pixels();
        staticMaterials[key] = { occluded: noRelief - relief, changed: changed(first, second),
          depthChange: countMarker(-0.0005) - relief };
        settings.set(key, 0);
      }
      ridge.material.uniforms.uWeights.value = [1, 0, 0, 0];
      foliage.freezeWindAt(0);
      render(0.7, ridgeScene, ridgeCamera);
      const wind1 = pixels();
      const depth1 = countMarker(-0.005);
      foliage.freezeWindAt(3.7);
      render(0.7, ridgeScene, ridgeCamera);
      const windMotion = changed(wind1, pixels());
      const windDepth = Math.abs(countMarker(-0.005) - depth1);

      // Inspect real captured depth from above. Peaks must be present in
      // several world regions and moving the seed must change the ranges.
      const survey = camera.clone();
      survey.fov = 85;
      survey.position.set(0, 2200, 0);
      survey.up.set(0, 0, -1);
      survey.lookAt(0, 0, 0);
      survey.updateProjectionMatrix();
      const surveyAt = (seed) => {
        settings.apply({ terrainSeed: seed, mountainHeight: 670, mountainScale: 700, mountainDensity: 0.69 });
        terrain.update(survey);
        render(0, scene, survey);
        probe.material.uniforms.uSurveyAltitude.value = survey.position.y;
        renderer.autoClear = false;
        renderer.render(probe, survey);
        renderer.autoClear = prevAutoClear;
        return pixels();
      };
      const a = surveyAt(3);
      const b = surveyAt(31);
      const regions = [0, 0, 0, 0];
      let alpineSnow = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const i = (y*canvas.width + x)*4;
          if (a[i] > 127) {
            regions[(x >= canvas.width / 2 ? 1 : 0) + (y >= canvas.height / 2 ? 2 : 0)]++;
            if (a[i+1] > 127) alpineSnow++;
          }
        }
      }
      const seededPeakChange = changed(a, b);
      return {
        behind, flat, short, tall, distantFlat, distantGrass, distantRidge, maxExpectedRise,
        bladeRidge, densitySilhouetteChanges, canopyPixels, canopyContrast, facetFlat, facetGrass,
        staticMaterials, windMotion, windDepth, regions, alpineSnow, seededPeakChange,
      };
    } finally {
      foliage.freezeWindAt(null);
      renderer.autoClear = prevAutoClear;
      probe.material.dispose();
      ridge.material.dispose();
    }
  });
  const result = JSON.stringify(depth);
  assert.equal(depth.behind, 0, `Blit must occlude the marker behind terrain: ${result}`);
  assert.ok(depth.flat > 1000, `Marker should draw in front of flat terrain: ${result}`);
  assert.ok(depth.flat - depth.short > 100, `Short grass should write nearer depth: ${result}`);
  assert.ok(depth.short - depth.tall > 100, `Tall grass should write nearer depth than short grass: ${result}`);
  assert.ok(depth.distantFlat - depth.distantGrass > 1000, `Grass must write displaced depth kilometers away: ${result}`);
  const { distantRidge, bladeRidge } = depth;
  assert.ok(distantRidge.ridgeColumns > 500, `The distant ridge fixture must be visible: ${result}`);
  assert.ok(distantRidge.extendedColumns > 0.95 * distantRidge.ridgeColumns, `Grass must visibly extend the distant ridge: ${result}`);
  assert.equal(distantRidge.detachedPixels, 0, `Grass must not create detached speckles above the ridge: ${result}`);
  assert.ok(distantRidge.maxRise <= depth.maxExpectedRise, `Default grass must not exceed its projected height at the ridge: ${result}`);
  assert.ok(bladeRidge.ridgeColumns > 500 && bladeRidge.minRise > 0 &&
    bladeRidge.maxRise - bladeRidge.minRise >= 2 && bladeRidge.detachedPixels === 0,
    `Distant blades must vary the ridge height without detached pixels: ${result}`);
  assert.ok(depth.densitySilhouetteChanges > 25, `Blade density must affect distant geometry, not just color: ${result}`);
  assert.ok(depth.canopyPixels > 10000 && depth.canopyContrast > 0.08 * depth.canopyPixels,
    `The distant grass canopy must retain visible contrast at normal FOV: ${result}`);
  assert.ok(depth.facetFlat - depth.facetGrass > 1000, `A coarse triangle must not suppress grass from the material mask: ${result}`);
  for (const [key, material] of Object.entries(depth.staticMaterials)) {
    assert.ok(material.occluded > 1000, `${key} must independently write displaced depth: ${result}`);
    assert.equal(material.changed, 0, `${key} should not move in the wind: ${result}`);
    assert.equal(material.depthChange, 0, `${key} depth must stay fixed in the wind: ${result}`);
  }
  assert.ok(depth.windMotion > 1000 && depth.windDepth > 100, `Wind must bend and change grass height: ${result}`);
  assert.ok(depth.regions.filter((count) => count > 1000).length >= 3 && depth.seededPeakChange > 10000,
    `Seeded mountains must occur in multiple world regions: ${result}`);
  assert.ok(depth.alpineSnow > 1000, `Procedural mountains must feed a snow mask to the SSDM pass: ${result}`);
  return result;
}
