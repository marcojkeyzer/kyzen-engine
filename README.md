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

You should see a box on a grid; drag to orbit.

## Project layout

```
src/
  engine/
    core/            # renderer-agnostic systems (Clock, GameLoop)
    renderer/        # Renderer interface + backends (three/…)
    Engine.ts        # engine facade (loop + renderer)
  app/
    main.ts          # bootstrap: creates renderer + engine, handles resize
```

## Roadmap

- [ ] ECS (entities / components / systems)
- [ ] Fixed-timestep loop + interpolation
- [ ] Input (keyboard / mouse / gamepad)
- [ ] GLTF asset loading
- [ ] WebGPU renderer backend
- [ ] Batching / instancing performance passes

MIT License.