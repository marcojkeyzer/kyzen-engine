import assert from 'node:assert/strict';

export async function checkTreeProfiles(page) {
  const result = await page.evaluate(() => {
    const { cam, renderer, terrain, forest } = window.__kyzen;
    const { settings } = terrain;
    const original = settings.snapshot(), roster = settings.biomes.map((slot) => ({ ...slot }));
    const labels = settings.treeLabels.map((row) => [...row]);
    const pose = cam.getPose();
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const checkSizeLod = () => {
      // Draw the same planted root alone in each pass. Changing its profile
      // dimensions should switch representations without moving the camera.
      const gpu = renderer.renderer;
      const [near, cards] = forest.batches;
      const ground = forest.cache.target;
      const bytes = new Uint8Array(ground.width * ground.height * 4);
      gpu.readRenderTargetPixels(ground, 0, 0, ground.width, ground.height, bytes);
      const sizes = forest.uniforms.uTreeSize.value;
      const extents = forest.uniforms.uTreeMeshExtent.value;
      let index = 0;
      for (; index < near.count; index++) {
        const id = near.fade.array[index * 3 + 2];
        if (bytes[id * 4 + 3] > 0 && bytes[id * 4] < 129) break;
      }
      if (index === near.count) return false;
      const instance = near.trees.array.slice(index * 4, index * 4 + 4);
      const id = near.fade.array[index * 3 + 2];
      const tag = bytes[id * 4 + 3] - 1;
      const floor = (bytes[id * 4] * 65536 + bytes[id * 4 + 1] * 256 + bytes[id * 4 + 2]) / 1024 - 8192;
      const size = sizes[tag], originalSize = size.clone(), eye = forest.eye.clone();
      const { mesh: tree, capture } = forest.nearBatches[size.z], card = cards.mesh;
      const extent = extents[size.z];
      const [x, z, h, w] = instance;
      const height = h * extent.x;
      const distance = 40 * forest.uniforms.uTreeLodScale.value * Math.min(height * 2.5, w * extent.y * 2);
      const worldX = x + forest.origin.x, worldZ = z + forest.origin.y;
      const camera = renderer.camera.clone();
      camera.aspect = 16 / 9;
      camera.updateProjectionMatrix();
      camera.position.set(worldX + distance, floor + height * 0.65, worldZ);
      camera.lookAt(worldX, floor + height * 0.5, worldZ);
      camera.updateMatrixWorld(true);
      const target = ground.clone();
      target.setSize(192, 108);
      const prevTarget = gpu.getRenderTarget(), prevClear = gpu.getClearAlpha(), prevAuto = gpu.autoClear;
      const restore = [];
      const setFirst = (attribute, data) => {
        const original = attribute.array.slice(0, data.length);
        const write = (values) => {
          attribute.array.set(values);
          attribute.clearUpdateRanges();
          attribute.addUpdateRange(0, values.length);
          attribute.needsUpdate = true;
        };
        write(data);
        restore.push(() => write(original));
      };
      const draw = (mesh) => {
        gpu.clear(true, true, false);
        mesh.material.uniformsNeedUpdate = true;
        gpu.render(mesh, camera);
        const pixels = new Uint8Array(192 * 108 * 4);
        gpu.readRenderTargetPixels(target, 0, 0, 192, 108, pixels);
        return pixels.some((byte, j) => j % 4 === 3 && byte > 0);
      };
      try {
        forest.eye.copy(camera.position);
        for (const [mesh, batch] of [[tree, near], [card, cards]]) {
          const count = mesh.geometry.instanceCount, visible = mesh.visible;
          restore.push(() => { mesh.geometry.instanceCount = count; mesh.visible = visible; });
          mesh.geometry.instanceCount = 1;
          mesh.visible = true;
          setFirst(batch.trees, instance);
          setFirst(batch.fade, [0.5, 1, id]);
        }
        gpu.setRenderTarget(target);
        gpu.setClearAlpha(0);
        gpu.autoClear = false;
        size.x = size.y = 0.25;
        const small = draw(card) && !draw(tree);
        size.x = 2.5;
        const tall = draw(tree) && !draw(card);
        size.x = 0.25;
        size.y = 2;
        const wide = draw(tree) && !draw(card);
        // Use this same root as the only surface in the SSDM capture. With
        // no terrain or other plants, changed pixels must come from the tree.
        size.copy(originalSize);
        camera.position.set(worldX + 8, floor + height * 0.64, worldZ);
        camera.lookAt(worldX, floor + height * 0.55, worldZ);
        camera.updateMatrixWorld(true);
        forest.eye.copy(camera.position);
        const foliage = renderer.foliage;
        const profile = forest.reliefUniforms.uTreeRelief.value[tag];
        const savedProfile = profile.clone(), gridVisible = foliage.grid.visible, captureVisible = capture.visible;
        restore.push(() => { profile.copy(savedProfile); foliage.grid.visible = gridVisible; capture.visible = captureVisible; });
        foliage.grid.visible = capture.visible = true;
        const scene = new renderer.scene.constructor();
        const probe = { hasSsdmCapture: true, hasSsdmRelief: true, reliefUniforms: forest.reliefUniforms,
          renderCapture: () => gpu.render(capture, camera) };
        const shot = () => {
          foliage.renderToScreen(gpu, scene, camera, 0, probe);
          const gl = gpu.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
          const pixels = new Uint8Array(w * h * 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          return pixels;
        };
        profile.set(0, 0, 4, 2);
        const flat = shot();
        profile.set(0.65, 0.2, 4, 2);
        const rough = shot();
        let reliefPixels = 0;
        for (let j = 0; j < flat.length; j += 4) {
          if (Math.max(Math.abs(flat[j] - rough[j]), Math.abs(flat[j+1] - rough[j+1]), Math.abs(flat[j+2] - rough[j+2])) > 3) reliefPixels++;
        }
        return { sizeBasedLod: small && tall && wide, treeSsdm: reliefPixels > 30 };
      } finally {
        size.copy(originalSize);
        forest.eye.copy(eye);
        for (const fn of restore.reverse()) fn();
        gpu.setRenderTarget(prevTarget);
        gpu.setClearAlpha(prevClear);
        gpu.autoClear = prevAuto;
        target.dispose();
      }
    };
    try {
      document.querySelector('[data-view-preset="jungle-ground"]').click();
      if (!settings.biomes[0].active || !settings.biomes[1].active) throw new Error('Expected Meadow and Dry Steppe');
      settings.set('forestEnabled', 1, false);
      settings.set('sunShadows', 0, false);
      frame();
      const { sizeBasedLod = false, treeSsdm = false } = checkSizeLod() || {};
      const group = document.querySelector('[data-add-tree]').parentElement.parentElement;
      group.querySelector('[data-add-tree]').click();
      const tree = [...group.querySelectorAll('[data-tree-slot]')].find((row) => row.open && !row.hidden);
      const slot = Number(tree.dataset.treeSlot);
      const setControl = (field, value) => {
        const input = tree.querySelector(`[name$="${field}"]`);
        input.value = String(value);
        input.dispatchEvent(new Event(field.endsWith('Scale') ? 'input' : 'change'));
      };
      const name = tree.querySelector('[data-tree-name]');
      name.value = 'Bent fan oak';
      name.dispatchEvent(new Event('change'));
      const sizes = forest.uniforms.uTreeSize.value;
      const slotCount = sizes.length / settings.biomes.length;
      const layer = (tag) => sizes[tag].z;
      const asset = (tag) => [...forest.treeAssets.values()][layer(tag)];
      const frameSize = () => asset(slot).tree.index.count;
      frame();
      const oldCount = frameSize(), oldAtlas = forest.atlas, oldAsset = asset(slot);
      setControl('Branches', 11);
      setControl('Bend', 1.8);
      setControl('Leaves', 4);
      setControl('Thickness', 1.7);
      setControl('BranchStart', 0.28);
      setControl('CrownTaper', 0.8);
      setControl('HeightScale', 1.5);
      setControl('CrownScale', 1.25);
      frame();
      const rebaked = forest.atlas !== oldAtlas && asset(slot) !== oldAsset && frameSize() > oldCount;
      const dimensions = sizes[slot].toArray().slice(0, 2);
      const atlasBeforeRelief = forest.atlas;
      const leafRelief = tree.querySelector('[data-tree-relief] [name$="LeafRelief"]');
      leafRelief.value = '0.38';
      leafRelief.dispatchEvent(new Event('input'));
      frame();
      const reliefIsLive = forest.atlas === atlasBeforeRelief && forest.reliefUniforms.uTreeRelief.value[slot].x === 0.38;
      const previousTarget = settings.treeShape(1, 0);
      tree.querySelector('button[aria-haspopup="dialog"]').click();
      const dialog = document.querySelector('dialog[data-biome-copy][open]');
      dialog.querySelector('[data-copy-target-biome="1"]').click();
      dialog.querySelector('button[type="submit"]').click();
      frame();
      const copySlot = settings.treeLabels[1].indexOf('Bent fan oak');
      const copyShape = settings.treeShape(1, copySlot);
      const sharedBake = layer(slot) === layer(slotCount + copySlot);
      const copied = copySlot > 0 && copyShape.branches === 11 && copyShape.leaves === 4 && copyShape.bend === 1.8 &&
        copyShape.thickness === 1.7 && copyShape.branchStart === 0.28 && copyShape.crownTaper === 0.8 && settings.treeValue(1, copySlot, 'HeightScale') === 1.5 &&
        JSON.stringify(settings.treeShape(1, 0)) === JSON.stringify(previousTarget);
      const saved = JSON.parse(localStorage.getItem('kyzen.engine.settings.v1'));
      const persisted = saved.treeLabels[1][copySlot] === 'Bent fan oak' && saved['steppe.treeCustom1Branches'] === 11 && saved['steppe.treeCustom1LeafRelief'] === 0.38;
      tree.querySelector('.kyzen-tree-actions:last-child button:last-child').click();
      frame();
      const independent = !settings.treeValue(0, slot, 'Enabled') && settings.treeValue(1, copySlot, 'Enabled') === 1 && tree.hidden;
      const noInlineBiomeSelector = !tree.querySelector('select[aria-label*="biome"]');
      const migrated = settings.parseSnapshot({ treeCustom1Template: 1, treeCustom1HeightScale: 1.5, treeCustom1Leaves: 0 });
      const noTemplates = !tree.querySelector('[name$="Template"]') && !group.querySelector('select[aria-label*="template"]') &&
        migrated.treeCustom1HeightScale === 1.5 * 1.18 && migrated.treeCustom1Leaves === 3 && migrated.treeCustom1CrownTaper === 0.88;
      return { rebaked, dimensions, copied, sharedBake, persisted, independent, noInlineBiomeSelector, noTemplates, sizeBasedLod, treeSsdm, reliefIsLive };
    } finally {
      settings.apply(original, roster, labels);
      cam.setPose(pose);
      frame();
    }
  });
  assert.deepEqual(result, { rebaked: true, dimensions: [1.5, 1.25], copied: true, sharedBake: true,
    persisted: true, independent: true, noInlineBiomeSelector: true, noTemplates: true, sizeBasedLod: true, treeSsdm: true, reliefIsLive: true });
  return JSON.stringify(result);
}
