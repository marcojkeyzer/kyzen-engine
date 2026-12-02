import { Engine } from '../engine/Engine';
import { ThreeRenderer } from '../engine/renderer/three/ThreeRenderer';
import './style.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app not found');

const renderer = new ThreeRenderer(app);

// Keep the canvas sized to its container.
const resize = () => {
  const rect = app.getBoundingClientRect();
  renderer.resize(rect.width, rect.height);
};
window.addEventListener('resize', resize);

const engine = new Engine(renderer);
engine.start();

// Basic cleanup for HMR-friendly dev.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    engine.stop();
    renderer.dispose();
    window.removeEventListener('resize', resize);
  });
}