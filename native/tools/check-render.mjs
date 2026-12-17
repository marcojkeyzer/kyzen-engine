// Real Vulkan integration test with no display server or hardware access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const icdDirs = ['/usr/share/vulkan/icd.d', '/usr/local/share/vulkan/icd.d', '/etc/vulkan/icd.d'];
const softwareICD = process.env.KYZEN_SOFTWARE_ICD ?? icdDirs.flatMap(dir => existsSync(dir) ? readdirSync(dir)
  .filter(name => name === 'lvp_icd.json' || name === `lvp_icd.${{x64: 'x86_64', arm64: 'aarch64'}[process.arch]}.json`)
  .map(name => join(dir, name)) : [])[0];
assert(softwareICD, 'Install Mesa lavapipe or set KYZEN_SOFTWARE_ICD to its ICD manifest');
const env = {...process.env, VK_DRIVER_FILES: softwareICD, VK_ICD_FILENAMES: softwareICD};
for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'VK_ADD_DRIVER_FILES', 'VK_LOADER_DRIVERS_SELECT', 'VK_LOADER_DRIVERS_DISABLE']) delete env[name];
const temp = mkdtempSync(join(tmpdir(), 'kyzen-render-'));
const app = fileURLToPath(new URL('../build/kyzen-native', import.meta.url));
const width = 400, height = 224;
// Per-capture timeouts, measured on lavapipe: non-forest captures finish in
// seconds (worst cold grass compile ~14 s), but a warm forest frame takes
// 30-35 s and the first forest capture pays ~134 s of cold LLVM JIT for the
// forest pipelines. The old flat 30 s budget therefore failed even warm
// forest frames. Give ordinary captures 60 s and the first forest capture
// 240 s (still a failure bound, not an expectation); later forest captures
// reuse the shader cache and land in the 60 s budget.
let firstForestCapturePending = true;
function renderCapture(name, fovArgs, args) {
  const path = join(temp, `${name}.ppm`);
  let forest = 0;
  const allArgs = [...fovArgs, ...args];
  for (let i = 0; i + 2 < allArgs.length; i++)
    if (allArgs[i] === '--set' && allArgs[i+1] === 'forest') forest = Number(allArgs[i+2]);
  const timeout = forest > 0 && firstForestCapturePending ? 240000 : 60000;
  execFileSync(app, ['--capture', path, '--width', String(width), '--height', String(height),
    '--set', 'forest', '0', ...fovArgs, ...args], {env, timeout});
  if (forest > 0) firstForestCapturePending = false;
  const file = readFileSync(path);
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`);
  assert(file.subarray(0, header.length).equals(header), 'unexpected PPM header');
  assert.equal(file.length, header.length + width * height * 3);
  return file.subarray(header.length);
}
// Historical fixtures were calibrated for the old 60-degree vertical field.
// The current default is a true 100-degree vertical angle, so pin those
// captures explicitly instead of silently changing their composition.
function capture(name, ...args) {
  return renderCapture(name, ['--set', 'fov', '60'], args);
}
function captureDefault(name, ...args) {
  return renderCapture(name, [], args);
}
function changed(a, b, inside = () => true) {
  let count = 0;
  for (let i = 0; i < a.length; i += 3) {
    const pixel = i / 3;
    if (inside(pixel % width, Math.floor(pixel / width)) &&
        (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2])) count++;
  }
  return count;
}
// Count pixels whose largest per-channel change reaches minDelta. The SSDM
// fixtures use this instead of any-difference counts so a pass that only
// wobbles values by driver rounding (+/-1) cannot satisfy them.
function changedBy(a, b, minDelta, inside = () => true) {
  let count = 0;
  for (let i = 0; i < a.length; i += 3) {
    const pixel = i / 3;
    if (inside(pixel % width, Math.floor(pixel / width)) &&
        Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) >= minDelta) count++;
  }
  return count;
}
// Difference-of-differences: pixels where the summed absolute effect of
// going base->effect in mode A differs from the same effect in mode B by at
// least minDelta. Used to separate displaced SSDM contact detail from the
// legacy shading-only trail, which changes overlapping pixels by less.
function effectDifference(baseA, effectA, baseB, effectB, minDelta, inside = () => true) {
  let count = 0;
  for (let i = 0; i < baseA.length; i += 3) {
    const pixel = i / 3;
    if (!inside(pixel % width, Math.floor(pixel / width))) continue;
    const a = Math.abs(effectA[i] - baseA[i]) + Math.abs(effectA[i+1] - baseA[i+1]) + Math.abs(effectA[i+2] - baseA[i+2]);
    const b = Math.abs(effectB[i] - baseB[i]) + Math.abs(effectB[i+1] - baseB[i+1]) + Math.abs(effectB[i+2] - baseB[i+2]);
    if (Math.abs(a - b) >= minDelta) count++;
  }
  return count;
}
function brighter(a, b, threshold = 90, inside = () => true) {
  let count = 0;
  for (let i = 0; i < a.length; i += 3) {
    const pixel = i / 3;
    if (inside(pixel % width, Math.floor(pixel / width)) &&
        b[i] + b[i+1] + b[i+2] > a[i] + a[i+1] + a[i+2] + threshold) count++;
  }
  return count;
}
try {
  const baseline = capture('terrain', '--seed', '27', '--phase', '.25');
  assert(baseline.equals(capture('repeat', '--seed', '27', '--phase', '.25')), 'capture is not deterministic');
  assert(changed(baseline, capture('moved', '--seed', '27', '--phase', '.75')) > 10000, 'scripted camera did not move');

  // FOV is a genuine vertical angle in degrees. The default 100 must match an
  // explicit 100, while the min/max endpoints visibly change the projection.
  // These bypass the legacy 60-degree fixture lock above.
  const fovView = ['--view','6','5','-34','.23','-.12',
    '--set','clouds','0','--set','grass','0','--set','forest','0','--set','materials','0'];
  const defaultFov = captureDefault('fov-default', ...fovView);
  assert(defaultFov.equals(capture('fov-explicit-default', ...fovView, '--set','fov','100')),
    'omitted FOV did not use the default 100-degree vertical view');
  const minFov = capture('fov-min', ...fovView, '--set','fov','50');
  const maxFov = capture('fov-max', ...fovView, '--set','fov','150');
  assert(changed(defaultFov, minFov) > 40000, 'FOV minimum did not change the projection');
  assert(changed(defaultFov, maxFov) > 40000, 'FOV maximum did not change the projection');
  assert(changed(minFov, maxFov) > 40000, 'FOV minimum and maximum produced the same projection');

  const overlay = capture('hud', '--seed', '27', '--phase', '.25', '--hud');
  assert(changed(baseline, overlay, (x, y) => x >= 12 && x < 290 && y >= 12 && y < 143) > 20000, 'HUD did not draw');
  assert.equal(changed(baseline, overlay, (x, y) => x < 12 || x >= 290 || y < 12 || y >= 143), 0, 'HUD changed the scene outside the panel');

  const menu = capture('settings', '--seed', '27', '--phase', '.25', '--settings-menu');
  assert(changed(baseline, menu, x => x > 190) > 15000, 'settings panel did not draw');
  assert.equal(changed(baseline, menu, x => x < 190), 0, 'settings panel changed unrelated pixels');
  const adjusted = capture('settings-seed', '--seed', '27', '--phase', '.25', '--settings-menu', '--menu-action', 'right');
  assert(changed(menu, adjusted, x => x < 190) > 3000, 'menu action did not change the world');
  assert(adjusted.equals(capture('settings-direct', '--seed', '28', '--phase', '.25', '--settings-menu')),
    'live menu and CLI config produced different worlds');
  const faceted = capture('faceted', '--seed', '27', '--phase', '.25', '--set', 'smoothness', '0');
  // The smoother rolling hills have fewer hard normal breaks than the old
  // jagged peaks. This A/B now measures ~7.3k changed ground pixels, so keep a
  // broad lower bound instead of the previous >10k.
  assert(changed(baseline, faceted, (_, y) => y > 120) > 7000, 'smooth lighting did not affect terrain');
  const dusk = capture('dusk', '--seed', '27', '--phase', '.25', '--set', 'sun', '-10');
  assert(dusk[0] < baseline[0] && changed(baseline, dusk, (_, y) => y < 32) > 10000,
    'sun setting did not update the sky');

  const terrain = ['--view', '6', '9', '-34', '.23', '-.43', '--set', 'clouds', '0', '--set', 'grass', '0'];
  const simple = capture('simple-materials', ...terrain, '--set', 'materials', '0');
  const textured = capture('textured-materials', ...terrain, '--set', 'materials', '1');
  const relief = capture('relief-materials', ...terrain, '--set', 'materials', '2');
  assert(changed(simple, textured, (_, y) => y > 125) > 14000, 'world-space materials did not render');
  assert(changed(textured, relief, (_, y) => y > 125) > 1000, 'fine terrain relief did not render');
  assert.equal(changed(textured, relief, (_, y) => y < 12), 0, 'terrain detail changed the upper sky');

  // Screen-space relief (SSDM) is a Relief-tier (materials=2) geometric
  // displacement layer behind its own toggle, defaulting on. A/B the same
  // fixtures with the toggle as the only change: nearby ground must move,
  // the sky and everything past the ~45 m relief fade must not, the
  // default must equal explicit-on, and Simple/Textured must ignore the
  // toggle entirely. Measured on lavapipe: terrain fixture ~9.1k changed
  // pixels below row 125 with rows above 112 untouched; grass meadow
  // ~34.6k changed / ~17.5k by >=8 levels below row 90 with rows above
  // 112 untouched. Bounds sit at roughly half the measured values.
  const ssdmOn = capture('ssdm-on', ...terrain, '--set', 'materials', '2', '--set', 'ssdm', '1');
  const ssdmOff = capture('ssdm-off', ...terrain, '--set', 'materials', '2', '--set', 'ssdm', '0');
  assert(relief.equals(ssdmOn), 'SSDM did not default to on at materials=2');
  assert(changed(ssdmOff, ssdmOn, (_, y) => y > 125) > 5000, 'SSDM relief did not displace nearby terrain');
  assert.equal(changed(ssdmOff, ssdmOn, (_, y) => y < 12), 0, 'SSDM relief changed the sky');
  assert.equal(changed(ssdmOff, ssdmOn, (_, y) => y < 112), 0, 'SSDM relief changed terrain beyond its range fade');
  for (const tier of ['0', '1']) {
    const tierOn = capture(`ssdm-tier${tier}-on`, ...terrain, '--set', 'materials', tier, '--set', 'ssdm', '1');
    const tierOff = capture(`ssdm-tier${tier}-off`, ...terrain, '--set', 'materials', tier, '--set', 'ssdm', '0');
    assert(tierOn.equals(tierOff), `SSDM toggle changed materials tier ${tier}`);
  }
  // The grass meadow puts the eye ~5 m over ground with wind frozen, so the
  // displaced carpet and blade interaction are large-signal here; require
  // >=8-level changes so sub-rounding wobble cannot pass.
  const ssdmMeadow = ['--view', '6', '5', '-34', '.23', '-.25', '--set', 'clouds', '0',
    '--set', 'grass', '100', '--set', 'materials', '2', '--set', 'wind', '0', '--time', '1'];
  const ssdmMeadowOn = capture('ssdm-meadow-on', ...ssdmMeadow, '--set', 'ssdm', '1');
  const ssdmMeadowOff = capture('ssdm-meadow-off', ...ssdmMeadow, '--set', 'ssdm', '0');
  assert(changedBy(ssdmMeadowOff, ssdmMeadowOn, 8, (_, y) => y > 90) > 8000,
    'SSDM relief did not visibly displace the nearby meadow');
  assert(changed(ssdmMeadowOff, ssdmMeadowOn, (_, y) => y > 90) > 25000,
    'SSDM relief barely touched the nearby meadow');
  assert.equal(changed(ssdmMeadowOff, ssdmMeadowOn, (_, y) => y < 112), 0,
    'SSDM relief changed the sky or out-of-range meadow');

  const meadow = ['--view', '6', '5', '-34', '.23', '-.25', '--set', 'clouds', '0'];
  const noGrass = capture('bare-meadow', ...meadow, '--set', 'grass', '0');
  const grass = capture('grass-meadow', ...meadow, '--set', 'grass', '100');
  const movingGrass = capture('wind-meadow', ...meadow, '--set', 'grass', '100', '--time', '1');
  assert(changed(noGrass, grass, (_, y) => y > 90) > 850, 'GPU ground cover did not draw');
  // The foreground ridge reaches row 30 at the right edge in this fixture, so
  // the old y < 40 band could include a grass silhouette. Rows above 30 stay
  // sky for every x and still isolate ground cover from the sky.
  assert.equal(changed(noGrass, grass, (_, y) => y < 30), 0, 'ground cover affected the sky');
  assert(changed(grass, movingGrass, (_, y) => y > 90) > 350, 'wind did not move the blades');

  // A dry, cloud-free view with both tree crowns and near grass isolates the
  // shared foliage wind. Wind=0 must freeze every layer, not just stop time.
  const foliage = ['--view','6','5','-34','.23','-.12','--set','clouds','0',
    '--set','grass','100','--set','forest','88'];
  const calm = capture('wind-calm', ...foliage, '--set','wind','0','--time','1');
  assert(calm.equals(capture('wind-calm-later', ...foliage, '--set','wind','0','--time','4.2')),
    'Wind=0 changed the tree or grass foliage between fixed times');
  const windy = capture('wind-strong', ...foliage, '--set','wind','100','--time','1');
  // The top rows are tree crowns above the horizon; the bottom rows are the
  // nearest blade tips. Both must respond at the same simulation time.
  // Reference conifers have narrower crown silhouettes than the old broadleaf
  // fixture, so the same wind A/B now changes ~0.5k pixels in the top band.
  assert(changed(calm, windy, (_, y) => y < 50) > 400,
    'Wind=100 did not move the above-horizon tree crowns');
  assert(changed(calm, windy, (_, y) => y >= 190) > 2000,
    'Wind=100 did not move the nearby foreground grass');

  // Weather is signed and session-only: -100 is rain, 0 is clear, and +100 is
  // snow. The same current slider value drives falling particles and settled
  // cover; neither accumulates or persists after the setting changes. Wind,
  // clouds, grass, and forest are off here so the only time-varying layer is
  // precipitation.
  const weatherView = ['--view','0','100','-100','.24','.32',
    '--set','clouds','0','--set','grass','0','--set','forest','0','--set','wind','0'];
  const weatherClear = capture('weather-clear', ...weatherView, '--time','1','--set','weather','0');
  const weatherRain = capture('weather-rain', ...weatherView, '--time','1','--set','weather','-100');
  assert(weatherRain.equals(capture('weather-rain-repeat', ...weatherView, '--time','1','--set','weather','-100')),
    'fixed-time rain changed between captures');
  assert(changed(weatherClear, weatherRain, (_, y) => y < 112) > 300,
    'negative weather did not draw rain');
  const weatherSnow = capture('weather-snow', ...weatherView, '--time','1','--set','weather','100');
  assert(weatherSnow.equals(capture('weather-snow-repeat', ...weatherView, '--time','1','--set','weather','100')),
    'fixed-time snow changed between captures');
  const weatherSnowLater = capture('weather-snow-later', ...weatherView, '--time','5','--set','weather','100');
  assert(changed(weatherSnow, weatherSnowLater, (_, y) => y < 112) > 300,
    'snowflakes were frozen with wind, clouds, grass, and forest disabled');

  // Face bare terrain from above with clouds, grass, and forest off. A large
  // brightness-count increase is the settled-snow blend, not another animated
  // layer. Falling flakes share the fixed-time frame, so this claims a broad
  // ground response rather than flake-free pixels.
  const groundWeather = ['--view','6','95','-34','.23','-.62',
    '--set','clouds','0','--set','grass','0','--set','forest','0','--set','wind','0'];
  const dryGroundWeather = capture('weather-dry-ground', ...groundWeather, '--time','1','--set','weather','0');
  const snowGroundWeather = capture('weather-snow-ground', ...groundWeather, '--time','1','--set','weather','100');
  assert(brighter(dryGroundWeather, snowGroundWeather, 90) > 60000,
    'positive weather did not whiten the ground');
  const rainGroundWeather = capture('weather-rain-ground', ...groundWeather, '--time','1','--set','weather','-100');
  assert(brighter(dryGroundWeather, rainGroundWeather, 90) < 2000,
    'negative weather whitened the ground like settled snow');

  // The canopy fixture sits above the crown line and pitches down, so the
  // upward-facing crown tops face the camera. Its band stays above the near
  // ground: the old side-on band depended on leaf orientation after snow became
  // strictly upward-facing. This is still a sample, not an isolated foliage
  // mask, because falling flakes can also land in the band.
  const weatherEdge = ['--view','26','20','-29','.75','-.55',
    '--set','clouds','0','--set','grass','0','--time','1'];
  const bareWeatherEdge = capture('weather-bare-crown', ...weatherEdge, '--set','forest','0');
  const clearWeatherEdge = capture('weather-clear-crown', ...weatherEdge, '--set','forest','88');
  const snowWeatherEdge = capture('weather-snow-crown', ...weatherEdge, '--set','forest','88','--set','weather','100');
  const crownBand = (_, y) => y >= 40 && y < 100;
  assert(changed(bareWeatherEdge, clearWeatherEdge, crownBand) > 12000,
    'the crown weather sample does not contain enough tree cover');
  assert(brighter(clearWeatherEdge, snowWeatherEdge, 60, crownBand) > 12000,
    'positive weather did not frost the sampled crown tops');

  const weatherMeadow = ['--view','6','5','-34','.23','-.25',
    '--set','clouds','0','--set','wind','0','--time','1'];
  const bareWeatherMeadow = capture('weather-bare-meadow', ...weatherMeadow, '--set','grass','0');
  const clearWeatherMeadow = capture('weather-clear-meadow', ...weatherMeadow, '--set','grass','100');
  const snowWeatherMeadow = capture('weather-snow-meadow', ...weatherMeadow,
    '--set','grass','100','--set','weather','100');
  const grassBand = (_, y) => y >= 100 && y < 150;
  assert(changed(bareWeatherMeadow, clearWeatherMeadow, grassBand) > 12000,
    'the grass weather sample does not contain enough planted blades');
  assert(brighter(clearWeatherMeadow, snowWeatherMeadow, 60, grassBand) > 12000,
    'positive weather did not frost the sampled grass band');

  // Footstep fixtures compare the same walking camera at the same explicit
  // weather and simulation time with and without --footsteps. The only changed
  // input is the seeded contact trail: snow gets pressed boot marks and recent
  // rain gets splash droplets. No automatic weather default is involved.
  const trailFloor = ['--walk','--view','288','2','-262','0','-.5',
    '--set','clouds','0','--set','grass','0','--set','forest','0',
    '--set','wind','0','--set','haze','0','--set','mountains','0',
    '--set','foothills','0','--time','1'];
  const snowyTrail = ['--set','weather','100'];
  // Explicit SSDM-on here: footsteps must be geometrically pressed into
  // the displaced snow, not just shaded into it. The SSDM-off pair keeps
  // the legacy shading-only trail as the control for the
  // difference-of-differences below (measured: displaced 1464 changed
  // pixels vs legacy 839; 196 pixels differ in effect by >=24 levels).
  const snowNoSteps = capture('snow-no-footsteps', ...trailFloor, ...snowyTrail,
    '--set', 'materials', '2', '--set', 'ssdm', '1');
  const snowSteps = capture('snow-footsteps', ...trailFloor, ...snowyTrail,
    '--set', 'materials', '2', '--set', 'ssdm', '1', '--footsteps');
  assert(snowSteps.equals(capture('snow-footsteps-repeat', ...trailFloor, ...snowyTrail,
    '--set', 'materials', '2', '--set', 'ssdm', '1', '--footsteps')),
    'fixed-time snowy footsteps changed between captures');
  assert(changed(snowNoSteps, snowSteps) > 600,
    'snowy footsteps did not press a visible mark into the flat ground');
  const snowLegacyNoSteps = capture('snow-legacy-no-footsteps', ...trailFloor, ...snowyTrail,
    '--set', 'materials', '2', '--set', 'ssdm', '0');
  const snowLegacySteps = capture('snow-legacy-footsteps', ...trailFloor, ...snowyTrail,
    '--set', 'materials', '2', '--set', 'ssdm', '0', '--footsteps');
  const displacedSteps = changed(snowNoSteps, snowSteps);
  const legacySteps = changed(snowLegacyNoSteps, snowLegacySteps);
  assert(displacedSteps > legacySteps + 300,
    'displaced snow footsteps changed no more pixels than the legacy shading-only trail');
  assert(effectDifference(snowNoSteps, snowSteps, snowLegacyNoSteps, snowLegacySteps, 24) > 100,
    'snow footsteps showed no displaced-vs-legacy difference-of-differences');

  const rainyTrail = ['--set','weather','-100'];
  const rainNoSteps = capture('rain-no-footsteps', ...trailFloor, ...rainyTrail);
  const rainSteps = capture('rain-footsteps', ...trailFloor, ...rainyTrail, '--footsteps');
  assert(rainSteps.equals(capture('rain-footsteps-repeat', ...trailFloor, ...rainyTrail, '--footsteps')),
    'fixed-time rain splashes changed between captures');
  assert(changed(rainNoSteps, rainSteps) > 60,
    'recent rainy footsteps did not produce visible splashes');

  const lookUp = ['--view', '0', '100', '-100', '.24', '.32'];
  const clear = capture('clouds-off', ...lookUp, '--set', 'clouds', '0');
  const cloudy = capture('clouds-on', ...lookUp, '--set', 'clouds', '71');
  const wind = capture('cloud-drift', ...lookUp, '--set', 'clouds', '71', '--time', '75');
  assert(changed(clear, cloudy, (_, y) => y < 105) > 15000, 'volumetric cloud coverage did not render');
  assert(changed(cloudy, wind, (_, y) => y < 105) > 10000, 'the cloud field did not move');

  const overhead = ['--view','430','3850','-2100','.32','-1.45','--set','grass','0'];
  const clearLand = capture('above-clouds-off', ...overhead, '--set','clouds','0');
  const cloudTops = capture('above-clouds-on', ...overhead, '--set','clouds','100');
  assert(brighter(clearLand,cloudTops) > 12000, 'downward view did not composite bright cloud tops over terrain');
  // Grass has its own wind animation and can cover the island and shoreline.
  // Disable it so the only time-varying layer in this fixture is the water.
  const shore = ['--view', '3050', '140', '1750', '0', '-.17', '--set', 'clouds', '0',
    '--set', 'grass', '0'];
  const dry = capture('coast-dry', ...shore);
  const wet = capture('coast-wet', ...shore, '--ocean');
  const waves = capture('coast-waves', ...shore, '--ocean', '--time', '2');
  assert(changed(dry, wet, (_, y) => y >= 140) > 20000, 'ocean did not cover the seabed');
  assert(changed(wet, waves, (_, y) => y >= 140) > 10000, 'ocean animation did not change the water');
  // The sea plane is at y=12, below the eye. Rays above its projected horizon
  // can never hit water, so those rows are sky or island interior for any
  // terrain silhouette. Use that geometric boundary instead of a fixed row.
  const seaHorizon = height / 2 * (1 + Math.tan(-0.17) / Math.tan(Math.PI / 6));
  assert.equal(changed(wet, waves, (_, y) => y < Math.floor(seaHorizon) - 1), 0,
    'water overdraw changed sky or island interior');
  const reflections = capture('reflections', ...shore, '--ocean', '--set', 'clouds', '80');
  assert(changed(wet, reflections, (_, y) => y >= 142) > 8000, 'cloud cover did not affect the water');

  // These inland fixtures use the current default vertical FOV (the validated
  // seed-0 views), not the legacy 60-degree fixture lock. The first A/B row
  // where the inland carve/water sheet appears is row 52 for the lake and row
  // 59 for the river. With the biome terrain profiles the carved distant
  // ridge at the right edge now reaches row 34 (lake) / row 56 (river), so
  // the sky-only isolation bands sit safely above those silhouettes; the
  // equality asserts themselves are unchanged.
  const inlandLake = ['--seed','0','--view','-450','60','-1150','3.14159','-0.54',
    '--set','clouds','0','--set','grass','0','--set','forest','0'];
  const lakeOff = captureDefault('inland-lake-off', ...inlandLake, '--set','inland','0');
  const lakeOn = captureDefault('inland-lake-on', ...inlandLake, '--set','inland','1');
  assert(changed(lakeOff, lakeOn, (_, y) => y >= 52) > 50000,
    'inland lake did not change the water-region pixels');
  assert.equal(changed(lakeOff, lakeOn, (_, y) => y < 30), 0,
    'inland lake changed the sky or upper terrain');
  assert(lakeOn.equals(captureDefault('inland-lake-repeat', ...inlandLake, '--set','inland','1')),
    'fixed-time inland lake changed between captures');

  const inlandRiver = ['--seed','0','--view','925','55','825','3.14159','-0.50',
    '--set','clouds','0','--set','grass','0','--set','forest','0'];
  const riverOff = captureDefault('inland-river-off', ...inlandRiver, '--set','inland','0');
  const riverOn = captureDefault('inland-river-on', ...inlandRiver, '--set','inland','1');
  assert(changed(riverOff, riverOn, (_, y) => y >= 59) > 50000,
    'inland river did not change the water-region pixels');
  assert.equal(changed(riverOff, riverOn, (_, y) => y < 52), 0,
    'inland river changed the sky or upper terrain');
  assert(riverOn.equals(captureDefault('inland-river-repeat', ...inlandRiver, '--set','inland','1')),
    'fixed-time inland river changed between captures');

  const edge = ['--view','6','5','-34','.23','-.12','--set','grass','0','--set','clouds','0'];
  const bareEdge = capture('no-forest', ...edge);
  const forest = capture('forest-edge', ...edge, '--set','forest','88');
  assert(changed(bareEdge, forest, (_, y) => y > 50 && y < 145) > 7000, 'tree meshes and impostors failed to cover the forest edge');
  assert(forest.equals(capture('forest-repeat', ...edge, '--set','forest','88')), 'forest changed at a fixed camera and time');

  // A close tree crop inside the leaf tier's roughly 24–44 m range exercises the
  // last near-detail tier: 72 independent leaf/needle quads appended after the
  // indexed shell and 24 middle-tier branch sprays. Each leaf pivots on a bowed
  // branch bone built in
  // the vertex shader from stable hashes; there is no CPU skeleton, per-leaf
  // instance upload, or collision. This is not a leaf-only isolation: shell
  // crowns, sprays, bark, and ground share the frame.
  const nearLeaves = ['--view','26','10','-29','.75','.17','--set','forest','95',
    '--set','clouds','0','--set','grass','0','--set','sun','32','--set','wind','0'];
  const leafDetail = capture('near-leaf-detail', ...nearLeaves, '--time','1','--set','materials','2');
  assert(leafDetail.equals(capture('near-leaf-repeat', ...nearLeaves, '--time','1','--set','materials','2')),
    'near-tree leaves changed at a fixed time and wind');
  // Simple materials remove the near-detail tier. This is a material control,
  // not an isolated count of leaf draws.
  const leafShell = capture('near-leaf-shell', ...nearLeaves, '--time','1','--set','materials','0');
  // The reference foliage keeps the same near-detail layering but exposes
  // fewer wide cards in this crop; the measured A/B is ~4.1k pixels.
  assert(changed(leafShell, leafDetail, (_, y) => y < 170) > 4000,
    'near-tree branch sprays and independent leaves did not render');
  const leafWind = capture('near-leaf-wind', ...nearLeaves, '--time','1','--set','materials','2','--set','wind','100');
  assert(changed(leafDetail, leafWind, (_, y) => y < 170) > 5000,
    'near-tree leaves and branch sprays did not respond to wind');

  // Look almost straight down at walking height with the sun at 5 deg, below
  // the crown-shadow cutoff. That isolates the continuous ground litter:
  // simple materials must not change with Forest Density at all, while relief
  // materials must clearly show the carpet.
  const floorView = ['--walk','--view','288','2','-262','0','-1.5',
    '--set','sun','5','--set','clouds','0','--set','grass','0','--set','haze','0',
    '--set','wind','0','--set','mountains','0','--set','foothills','0'];
  const simpleOpen = capture('simple-open-floor', ...floorView, '--set','materials','0');
  const simpleLitter = capture('simple-forest-floor', ...floorView,
    '--set','materials','0','--set','forest','95');
  assert(simpleOpen.equals(simpleLitter),
    'forest density changed simple materials in the close downward fixture');
  const openFloor = capture('open-floor', ...floorView, '--set','materials','2');
  const littered = capture('forest-litter', ...floorView,
    '--set','materials','2','--set','forest','95');
  assert(changed(openFloor, littered) > 20000,
    'forest litter did not cover the continuous ground under the grove');

  // At this pitch the middle rows intersect the flat ground about 320–415 m
  // out: outside mesh reach and beneath the raised-canopy handoff.
  const cardsView = ['--view','660','150','-2250','.61','-.4','--set','mountains','0',
    '--set','foothills','0','--set','clouds','0','--set','grass','0'];
  const noCards = capture('no-tree-cards', ...cardsView);
  const cards = capture('tree-cards', ...cardsView, '--set','forest','95');
  assert(changed(noCards, cards, (x,y) => x > 95 && x < 305 && y >= 101 && y < 122) > 700,
    'mid-range tree impostors did not draw');

  // The middle rows of this flat fixture hit ~1–1.2 km. Neither the
  // individual-tree cards nor the default horizon shell can reach them.
  const groveView = ['--view','660','250','-2250','.61','-.235','--set','mountains','0',
    '--set','foothills','0','--set','clouds','0','--set','grass','0','--set','haze','0'];
  const noGroves = capture('bare-grove-ring', ...groveView);
  const groves = capture('grove-atlas', ...groveView, '--set','forest','95');
  const canopyOnly = capture('grove-canopy-fallback', ...groveView, '--set','forest','95','--set','groves','0');
  const midBand = (x,y) => x >= 90 && x < 310 && y >= 100 && y < 125;
  assert(changed(noGroves,groves,midBand) > 2500, 'grouped crown impostors are missing at ~1.1 km');
  assert(changed(canopyOnly,groves,midBand) > 2200, 'distant crown toggle did not change the mid-distance representation');

  // Above the mesh/impostor altitude gate; look at a flat plane so we can
  // bracket the 10 km horizontal cutoff purely from camera projection.
  const horizon = ['--view','660','2300','-2250','.61','-.257','--set','mountains','0',
    '--set','foothills','0','--set','clouds','0','--set','grass','0','--set','haze','0'];
  const bareHorizon = capture('no-canopy', ...horizon);
  const canopy = capture('distant-canopy', ...horizon, '--set','forest','95');
  assert(changed(bareHorizon, canopy, (x,y) => x > 155 && x < 245 && y >= 113 && y < 128) > 300,
    'raised canopy is missing at roughly 7–9 km');
  assert.equal(changed(bareHorizon, canopy, (x,y) => x > 155 && x < 245 && y >= 86 && y < 99), 0,
    'canopy extended beyond 10 km');
  const flat = ['--set','foothills','0','--set','mountains','0','--set','clouds','0','--set','grass','0'];
  const foot = capture('walk-snap', ...flat, '--walk', '--view','6','95','-34','.23','-.12');
  const eye = capture('walk-eye-height', ...flat, '--view','6','1.7','-34','.23','-.12');
  assert(foot.equals(eye), 'ground probe did not snap the camera to walking eye height');
  // The fixed origin-aligned quadtree shifts its internal level numbering by
  // LOD tier, but root size, split decisions, and world spacing cancel. LOD is
  // now a level-numbering/performance choice, not a vertex morph, so both tiers
  // must produce the same terrain grid at the same camera.
  const lodView = ['--view','660','495','-2250','.61','-.31','--set','clouds','0','--set','grass','0'];
  const coarse = capture('coarse-lod', ...lodView, '--set','lod','15');
  const fine = capture('fine-lod', ...lodView, '--set','lod','90');
  assert(coarse.equals(fine), 'fixed chunk quadtree LOD tiers changed the terrain grid');
  const settled = capture('walk-dense-lod', ...flat, '--set','lod','90', '--walk','--view','6','95','-34','.23','-.12');
  const denseEye = capture('walk-dense-eye', ...flat, '--set','lod','90', '--view','6','1.7','-34','.23','-.12');
  assert(settled.equals(denseEye), 'walk probe did not follow the dense grid');
  const perfView = ['--headless','--benchmark','3','--profile','--width','96','--height','64',
    '--view','6','5','-34','.23','-.12','--set','clouds','0','--set','forest','0','--set','grass','0',
    '--set','materials','2'];
  const perf = execFileSync(app, [...perfView, '--set','ssdm','1'],
    {env, encoding: 'utf8', timeout: 30000});
  assert.match(perf,/3 frames, .*offscreen FPS \(no presentation or readback\)/);
  assert.match(perf,/Terrain: p50 .* p95 .* \(3 samples\)/);
  assert.match(perf,/Grove impostors: p50 .* p95 .* \(3 samples\)/);
  // The relief interval must exist and do real work when SSDM runs
  // (measured p50 ~0.66 ms on lavapipe vs ~0.09 ms with the pass off,
  // where the interval brackets no relief work). Comparing the two runs
  // pins the label to the SSDM pass instead of accepting any timing line.
  const reliefP50 = output => Number(/Screen-space relief: p50 ([0-9.]+) ms, p95 [0-9.]+ ms \(3 samples\)/.exec(output)?.[1]);
  assert.match(perf,/Screen-space relief: p50 .* p95 .* \(3 samples\)/);
  const perfOff = execFileSync(app, [...perfView, '--set','ssdm','0'],
    {env, encoding: 'utf8', timeout: 30000});
  assert.match(perfOff,/Screen-space relief: p50 .* p95 .* \(3 samples\)/);
  assert(reliefP50(perf) > reliefP50(perfOff),
    'Screen-space relief interval did not shrink when SSDM was disabled');
  console.log('Headless Vulkan: camera, HUD, weather, near leaves, vegetation, wind, forest floor, coast, inland water, 10 km range, walking, fixed terrain chunks, screen-space relief and profiler match');
} catch (error) {
  console.error(`Captures kept in ${temp}`);
  throw error;
}
rmSync(temp, {recursive: true, force: true});
