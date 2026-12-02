# Kyzen Engine

A cross-compatible 3D game engine. The goal: **one codebase, runs everywhere** —
desktop, mobile, and console browsers — while leaving the door open to native/WASM
performance when needed.

## Architecture philosophy

The core is **renderer-agnostic**. Engine systems (loop, clock, scene, future ECS/physics)
depend only on the small [`Renderer`](src/engine/renderer/Renderer.ts) interface, never on a
specific GPU API. That interface is what lets us swap backends:

- **Now:** Three.js (WebGL2) — works on essentially every device.
- **Later:** WebGPU backend (same interface), or drop hot systems into WASM (Rust/C++)
  for near-native performance.

Performance levers planned: instanced/dynamic batching, GPU-driven culling, fixed timestep
+ interpolation, and low draw-call overhead (WebGPU's strength).

## Getting started

```bash
npm install     # install dependencies
npm run dev     # start the dev server (opens http://localhost:5173)
```

Or build for production:

```bash
npm run build     # type-check + bundle to dist/
npm run preview   # serve the production build
```

You should see procedurally generated rolling terrain with grass, stretching to a fogged
horizon (nothing is distance-culled, and the LOD chunk grid is world-anchored so it stays
stable as you move). Use the **Settings** panel (top-right) to live-tweak terrain height,
feature scale, render range, foliage, and fog.

Controls: **drag to look**, **WASD/arrows** to move, **Space/Ctrl** up/down, **Shift** sprint,
and the **Reset camera** button (top-left).

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full architectural decisions log.

## Project layout

```
src/
  engine/
    core/            # renderer-agnostic systems (Clock, GameLoop)
    settings/        # typed settings store (D5)
    ui/              # dependency-free settings panel
    world/           # Terrain (procedural clipmap LOD, procedural texturing)
    renderer/        # Renderer interface + backends (three/…)
    Engine.ts        # engine facade (loop + renderer)
  app/
    main.ts          # bootstrap: renderer + settings + terrain + engine
```

## Roadmap

- [x] Procedural clipmap terrain (distance-based LOD, no culling) + procedural texturing + settings UI
- [ ] Screen-space foliage (SSDM-style) pass: coarse G-Buffer → world-anchored displacement
- [ ] Tiled foliage classification + distance-adaptive raymarch steps
- [ ] Seeded 3D SDF world (overhangs, caves) + destruction deltas
- [ ] WebGPU renderer backend behind the same `Renderer` interface
- [ ] Worker-thread / compute chunk generation

MIT License.