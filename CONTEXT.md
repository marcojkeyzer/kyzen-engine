# Kyzen Engine — Session Context

## Current task

Curate reproducible scene presets and screenshots. Continue SSDM visual checks
across coarse terrain bands before M3 tiled classification.

## Status

- M1/M1.5 terrain tiling and M2/M2.1 displaced-grid SSDM: done (D1 and D3).
- SSDM stability and ridge extension: implemented and checked in Chromium/SwiftShader.
- Grass detail stays fixed at range; M3 tiled classification is pending.
- Camera persistence across reloads: done.

## Recently done

- Added scene presets with matching camera and settings, including a snowy mountain
  overlook. `npm run screenshots` uses the UI actions to regenerate the gallery.
- Replaced independently chosen LOD rings with exact nested chunk tiling, stitched
  edge heights, and atomic layout swaps. The old seam-skirt control is obsolete.
- Grass eligibility comes from the broad terrain material mask, not the coarse face
  normal, so distant facets and LOD seams don't suppress otherwise valid grass.
- Added olive/green and dry thatch, soil and rock variation, leaf grain on the
  raised grass, and warm sunlight with cooler ambient lighting.
- Removed grass footprint and distance blending. The same world-space blade
  height, lean, coverage, and grain apply near and far; fog is separate.
- Chromium playtest: changing foliage density moved 275 silhouette pixels at
  180 m in the magnified fixture, confirming real distant blade geometry. The
  2.5 km ridge and coarse-facet checks passed; no shader errors or stationary drift.

## Next step

1. Fly low across LOD boundaries in a hardware-accelerated browser; review palette
   and grain near the ground and watch for remaining height pops at transitions.
2. Profile and classify empty tiles using capture alpha/depth. Skip displacement
   without pulling active tiles' shared edges out of the screen.

## Blockers

- Hardware GPU appearance and frame time not measured this session; SwiftShader is slow.

## Notes

- A screen-grid heightfield is still a continuous shell, not individual cutout blades.
  Close ups at tall settings can still read as tufts or show faceting. Fixed-scale
  detail may shimmer in motion at range. Wind and temporal AA are not implemented.
- `scripts/check-ssdm.mjs` is the automated depth/ridge probe; `scripts/ridgecheck.mjs`
  and `scripts/shot_close_default.mjs` are manual diagnostics.
