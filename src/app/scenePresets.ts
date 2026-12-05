import type { CameraView } from '../engine/camera/FreeCamera';
import { DEFAULT_SETTINGS } from '../engine/settings/Settings';

interface ScenePreset {
  id: string;
  label: string;
  view: CameraView;
  settings: Readonly<Record<string, number>>;
}

// Start each scene from defaults so its appearance doesn't depend on the
// previous preset or any manual slider changes. IDs match gallery filenames.
export const PRESET_DEFAULTS = Object.fromEntries(DEFAULT_SETTINGS().map(({ key, value }) => [key, value]));

export const SCENE_PRESETS: readonly ScenePreset[] = [
  {
    id: 'meadow-overview',
    label: 'Meadow overview',
    view: { position: [0, 20, 40], target: [0, 0, 0], speed: 16 },
    settings: { fogDensity: 0.0008 },
  },
  {
    id: 'grass-ground-level',
    label: 'Ground-level grass',
    view: { position: [6, 1.4, 20], target: [10, 0, 12], speed: 5 },
    settings: { grassDensity: 32 },
  },
  {
    id: 'tall-grass',
    label: 'Tall grass',
    view: { position: [6.8, 1.9, 19], target: [12, 0.8, 7], speed: 6 },
    settings: { grassAmount: 0.91, grassHeight: 1.05, grassDensity: 36, sunAzimuth: 110, sunElevation: 32 },
  },
  {
    id: 'mountain-overlook',
    label: 'Mountain overlook',
    view: { position: [-215, 145, 255], target: [0, 110, -470], speed: 32 },
    settings: {
      mountainHeight: 445, terrainAmplitude: 18, featureScale: 2.2,
      grassAmount: 0.78, fogDensity: 0.0004, sunAzimuth: 275, sunElevation: 34,
    },
  },
];
