# Kyzen Engine — Session Context

## Current task

Review the seeded mountain ranges and four-material SSDM in motion on real GPU
hardware. Keep the existing low-poly tile stitching and fixed-scale grass.

## Status

- M1/M1.5 terrain tiling and M2/M2.1 displaced-grid SSDM: done (D1 and D3).
- Seeded terrain, separate material displacement, grass wind, and tabbed controls:
  implemented and checked in Chromium/SwiftShader.
- Grass detail stays fixed at range; M3 tiled classification is pending.
- Camera persistence across reloads: done.

## Recently done

- Added one browser-local Custom preset slot that saves settings and camera pose
  together. The playtest verifies both restore after reopening and switching scenes.
- Replaced the one-off peaks with seeded, warped range belts, ridges, and valley
  incision. The existing stitched tile heights sample the same continuous field.
- SSDM capture now has separate grass/snow/stone/dirt masks. All four materials
  have depth-writing relief; only grass follows the analytic gust and bend model.
- Added Terrain, Grass, Snow, Stone, Dirt, Wind, and View tabs. Tall Grass turns
  wind on; `npm run screenshots` freezes time and uses the normal preset actions.
- Chromium verifies peaks in multiple world regions, seed changes, snow masks,
  mixed LOD tiling, and that snow/stone/dirt remain pixel- and depth-stable in wind.

## Next step

1. Fly low across LOD boundaries in a hardware-accelerated browser; review palette
   and grain near the ground and watch for remaining height pops at transitions.
2. Profile and classify empty tiles using the material attachment and depth.
   Skip displacement without pulling active tiles' shared edges out of the screen.

## Blockers

- Hardware GPU appearance and frame time not measured this session; SwiftShader is slow.

## Notes

- A screen-grid heightfield is still a continuous shell, not individual cutout blades.
  Close ups at tall settings can still read as tufts or show faceting. Fixed-scale
  detail may shimmer in motion at range. Temporal AA is not implemented.
- `scripts/check-ssdm.mjs` is the automated depth/ridge probe; `scripts/ridgecheck.mjs`
  and `scripts/shot_close_default.mjs` are manual diagnostics.
