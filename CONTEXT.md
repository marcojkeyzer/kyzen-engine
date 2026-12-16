# Kyzen Engine — Session Context

## Current task

Make a **full standalone rebuild of Kyzen** the primary development goal. Target maximum
real rendered performance on desktop, Linux first, using a separate C++20/Vulkan 1.3
executable. Keep the existing browser app runnable and its presets intact. See
[Architecture D8 and the roadmap](ARCHITECTURE.md#d8--standalone-native-first-browser-version-preserved).

## Status

- **N0 done:** `make -C native -j` builds `native/build/kyzen-native`. The native build
  is a terrain flyover and benchmark, not yet a replacement for the browser app.
- **N1 in progress:** Native runs the default dry browser elevation and mountain formulas,
  four built-in biome regions, camera-centered stitched LOD, and full-resolution distant
  rendering. Terrain LOD (0–100) replaces the old Detail tier. The default radius is 48
  cells (97² local grid); LOD 70+ uses 64 cells (129²), and LOD 75+ uses a 0.5 m nearest
  step. Both grids geomorph to their parents at ring boundaries. Height is a
  camera-independent fixed world-space field: the eye and LOD level are not displacement
  inputs, and a fixed world band limit fades unresolved octaves to their mean. Stitched
  ring seams and coarse-ring triangle spacing remain the remaining approximation. No full
  terrain snapshot is stored or sampled. `check-world` confirms the field itself is exactly
  camera-independent (0 height or gradient mismatches across eyes, seeds, and ocean
  settings) and measures the rendered mesh residual: on its movement transect, sampled
  heights changed by under 1.6 cm for a 1 m eye move, about 15 cm for 10 m, and up to
  about 17.3 m dry / 29.9 m ocean/coast after 1 km. Those are fixture extrema from
  coarse-ring interpolation and stitched-edge geomorph, not a whole-surface bound.
- **N2 in progress:** terrain/vegetation shading mixes procedural variation with embedded
  CC0 photograph-based grass, litter, rock, bark, fir-needle and broadleaf maps. Cliffs use
  metric triplanar rock scans, and close clearings/grove floors add filtered gravel,
  leaf-mould and bark-twig surface albedo/relief rather than scattered debris geometry.
  Three GPU-planted grass tiers keep geometry to about 47 m, then footprint-filtered meadow
  material continues ground cover to the horizon. Native forest LODs use near 3D trees,
  depth-correct individual impostors, fixed-size photo-cutout branch sprays, regular 40 m
  multi-view grove cards reaching 1.56–3.44 km depending on projection, a dedicated 100 m
  broad-grove tier over the raised canopy to 4–6 km, and that canopy/forest shell to the
  10 km horizon. Both grove atlas layers are baked from the native near-tree shell; their
  placement samples the morphed terrain triangles, never a full terrain snapshot. Close trees
  append 72 independent leaf/needle quads after the existing 24 middle-tier branch sprays, plus
  one visible low-poly bark tube per spray frame bent to the same support pose, from roughly
  24–44 m with no CPU skeleton or per-leaf upload. New articulated understory shrubs and
  saplings share that near-tree mesh and draw, with four stable shape bands, a 5.5 m
  lattice, a stable 43–55 m drop-out, and no separate draw. Distant card color is an
  approximate mixed palette, not an exact species label per card. Also default
  coast/seabed/ocean and analytic sky with clouds, including above-cloud cloud-top
  compositing. Signed weather drives world-anchored rain/snow particles, direct session
  wetness/damp sheen, and a settled-cover blend on terrain, crowns, branch/leaf cards,
  tree cards, and grass. A small near subset of precipitation samples an approximate
  ground/group-crown top surface for tiny impacts, not per-leaf collision. Separate
  altitude snow uses one shared biome snowline and ±20 m band on terrain and vegetation.
  Session-only footstep stamps add snow shading relief/tone (not mesh displacement) and
  recent rainy ripples/droplets; low grass and shrub/leaf tips push away with a damped
  rebound while roots stay planted. Rivers/lakes, browser tree presets, and biome fog are
  pending.
- **N3 started:** Tab / Engine Settings opens native live controls including terrain
  material quality, grass cover, forest density, cloud coverage, weather (rain/clear/snow),
  actual vertical FOV (50–150°, default 100), linked haze, and the earlier world/view
  controls. F toggles walking/free flight; scrolling changes the flight base speed in
  adaptive steps up to the 2,000 m/s maximum, and Space jumps while walking. Walking uses
  an asynchronous GPU probe of the actual terrain triangles; trunk/object collision and
  swimming are pending. Session-only; no preset import or persistence.
- The browser app (`npm run dev`) remains the feature and visual reference. It retains
  its toolbar, saved scenes, global Wind tab, horizon controls, and Depth LSR/frame gen.

## Recently done

- The FOV control is now a true vertical 50–150° angle, default 100. Legacy recipes
  composed at 60° use `--set fov 60`; `check-render` pins old fixtures the same way.
  Haze is one linked control: 20 keeps the old near/distant profile and 0 clears both,
  leaving visibility exactly one with no separate near fog.
- The clipmap now uses 48-cell (97²) and 64-cell (129²) radii. Terrain height stays a
  stable world field; `check-world` measures the remaining rendered mesh motion instead
  of assuming zero (see N1).
- Weather gains approximate top-surface interception for a deterministic near subset of
  rain/snow particles, tiny ground/group-crown impacts, and a damp ground sheen. A
  session-only walking contact archive drives snow footprint shading relief/tone (not
  mesh displacement) and recent rainy footstep ripples/droplets. Low grass and
  shrub/tree-leaf tips push away from steps with a damped rebound; roots stay planted.
  This is not per-leaf collision.
- New articulated understory shrubs/saplings share the near-tree mesh and draw. They use
  a 5.5 m lattice, four stable shape/species bands, a 43–55 m fade, and stable
  wind/contact articulation with no separate draw, CPU skeleton, or per-leaf collision.
- No new hardware benchmark was run for these features; captures and fixtures are not
  desktop-throughput measurements.
- Walking jump, adaptive wheel speed capped at a 2,000 m/s base, and above-cloud cloud-top
  compositing are implemented in the native input and render paths.
- Weather is a signed live slider (-100 rain, 0 clear, +100 snow). The current value drives
  falling world-anchored particles, damp ground sheen, and the procedural settled-snow
  blend on terrain, crown shells, branch/leaf cards, tree cards, and grass. Falling and
  settled cover do not accumulate or persist between runs; returning the slider to zero
  removes the weather-driven cover and wetness while leaving the separate altitude snow
  intact. Cold-altitude snow uses the shared biome snowline and stable ±20 m band on
  terrain and every vegetation layer, so crowns, sprays, leaves, tree/grove cards, the
  canopy, and grass frost at the elevation of the ground beneath them even at weather 0.
  Wind, clouds, grass, and forest remain independent controls.
- Close trees add 72 independent leaf/needle quads on procedural bowed-branch pivots from
  roughly 24–44 m, three per existing middle-tier branch-spray frame. They share the wind
  field but use no CPU skeleton, per-leaf instance upload, contacts, or collision response.
  Each of the 24 spray frames also carries a visible low-poly bark branch tube rooted on the
  trunk and bent to the same deformed support pose, so bark follows its spray instead of
  sliding; it uses the same 24–44 m fade/material gate and adds no draw.
- Grass now has a third geometry tier to about 47 m, then filtered meadow shading to the
  horizon instead of grass sprites. Close crowns use fixed-size photo-cutout branch sprays,
  regular 40 m grove cards extend 1.56–3.44 km by projection, and a dedicated 100 m
  broad-grove tier with its own many-smaller-crown atlas crossfades over the raised canopy
  from roughly 4–6 km; the canopy continues to 10 km. Distant card color is approximate,
  not an exact species per card.
- Terrain displacement is now a fixed world-space field, not a camera-distance-filtered
  one. The eye and Terrain LOD are not height inputs; the remaining LOD approximation is
  the stitched ring seam plus coarse-ring triangle spacing, with no full terrain snapshot.
- Relief cliffs use metric triplanar photographic rock scans weighted by the stable smooth
  world normal. Close clearings and grove floors add filtered gravel, leaf-mould and
  bark-twig scans as surface albedo/relief, not scattered debris instances or another pass.
  Both grove tiers root on the same morphed terrain triangles as the terrain draw, never a
  stored terrain snapshot.
- Desktop presentation was exercised on the RTX 2060; benchmark figures remain scoped to
  their driver, resolution, and configuration and are not matched full-scene comparisons.
- Use `make -C native check-render` to exercise Vulkan with lavapipe and no display or
  input permissions: fixed cameras, image readback, HUD, live settings, actual vertical FOV
  (default 100, explicit min/max, and the legacy 60° lock), materials, grass, clouds and
  cloud-top compositing, animated coast, near-tree leaves and branch sprays, deterministic
  snow-footprint and rainy-splash fixtures, individual tree and grove LODs, and a canopy
  fixture bracketing the 10 km cutoff. Weather fixtures check fixed-time deterministic rain
  and snow, snowflake motion with wind/cloud/grass/forest disabled, positive-weather ground
  whitening by brightness counts, and crown/grass snow samples that are not isolated
  foliage-only measurements. `--capture`, `--footsteps`, and `--menu-action` exercise the
  renderer and settings without initializing GLFW. Do not rely on injected desktop input.
- `make -C native check` covers 48/64-cell clipmap seams, settings/FOV/weather/contact
  staging, and shared tree, leaf, spray, and bark-branch topology.
  `node native/tools/check-world.mjs` checks dry and ocean-only GLSL fixtures (seeds 0 and
  27, same WebGL2 backend), fixed-field camera independence, measured rendered clipmap
  residual/motion, and the linked haze control. These are not a cross-driver visual comparison.
- Native `--headless --benchmark` reuses the Vulkan scene path without present/readback;
  `--profile` times individual GPU intervals. Forest performance work includes indexed
  near crowns, earlier candidate rejection, per-tree haze, and stitched terrain shadow
  interpolation. Benchmarks are scoped to their driver and configuration.
- The browser production build still passes independently. Native controls and test
  commands are documented in [native/README.md](native/README.md).

## Next step

1. **Finish N1:** compare Vulkan and browser terrain renders for seeds 0 and 27 along
   the native benchmark path. Match terrain LOD, materials and horizon behavior, and
   quantify any differences caused by the driver-sensitive browser sine hash.
2. Record a matched terrain-only baseline at the same output resolution, quality, and
   camera path, with frame gen off. Extend ocean-only support to rivers and lakes
   (including inland reach geometry and carving), then browser tree assets and profiles,
   tighter forest LOD transitions, richer ground cover, cast terrain shadows,
   atmosphere refinements, SSDM, movement, persistent settings/presets,
   and presentation. Re-profile the new quality defaults on desktop hardware before making claims.

## Blockers

- No blocker for the first Linux terrain port. No matched full-scene benchmark or native
  preset import exists yet. Do not infer a full-app speedup from the prototype numbers.

## Notes

- Keep native work under `native/`; avoid altering browser behavior or save storage
  to accommodate the port. Browser-only optimization work is deferred unless needed
  for a parity reference or regression fix.
- Compare CPU/GPU median and tail frame time and real render cadence first. Measure
  presentation latency and generated cadence separately once Depth LSR is ported.
- Weather is direct and session-only, not a persisted accumulation: falling precipitation,
  dampness, settled cover, footstep stamps, and rainy splashes all follow the live session
  state. Do not describe a capture as saved weather or footstep history. Weather impacts
  are sampled approximate top-surface interception, not per-leaf collision; snow footsteps
  are shading relief/tone, not terrain mesh displacement.
- Terrain height is world-fixed. Do not describe it as distance-filtered displacement:
  only stitched ring seams and coarse-ring triangle spacing approximate that field. Do not
  describe terrain or grove placement as using snapshots; both sample live procedural
  fields/triangles. Do not claim zero rendered clipmap motion: quote the `check-world`
  fixture extrema as diagnostics, not whole-surface bounds. `check-render` still brackets
  the regular grove ring and 10 km canopy, not the 100 m broad-grove tier in isolation.
- FOV is a true vertical angle. Use `--set fov 60` for recipes composed before the control.
  Haze is one linked control; do not describe an independent near fog or claim haze 0
  leaves a near layer.
- No hardware benchmark was run for the recent FOV, clipmap-radius, weather-impact,
  footstep, or understory changes. Do not turn fixture captures into FPS or speedup claims.
