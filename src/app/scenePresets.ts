import type { CameraPose, CameraView, FreeCamera } from '../engine/camera/FreeCamera';
import { DEFAULT_SETTINGS, type Settings } from '../engine/settings/Settings';

interface ScenePreset {
  id: string;
  label: string;
  view: CameraView;
  settings: Readonly<Record<string, number>>;
}

// Start each scene from defaults so its appearance doesn't depend on the
// previous preset or any manual slider changes. IDs match gallery filenames.
export const PRESET_DEFAULTS = Object.fromEntries(DEFAULT_SETTINGS().map(({ key, value }) => [key, value]));

const CUSTOM_PRESET_KEY = 'kyzen.engine.custom-preset.v1';

function isCameraPose(value: unknown): value is CameraPose {
  if (!value || typeof value !== 'object') return false;
  const pose = value as Partial<CameraPose>;
  return Array.isArray(pose.pos) && pose.pos.length === 3 && pose.pos.every(Number.isFinite) &&
    Number.isFinite(pose.yaw) && Number.isFinite(pose.pitch) && Number.isFinite(pose.speed);
}

export function createCustomPreset(settings: Settings, camera: FreeCamera) {
  const read = () => {
    try {
      const raw = localStorage.getItem(CUSTOM_PRESET_KEY);
      if (!raw) return null;
      const saved = JSON.parse(raw) as { settings?: unknown; camera?: unknown } | null;
      const values = settings.parseSnapshot(saved?.settings);
      return values && isCameraPose(saved?.camera) ? { values, pose: saved.camera } : null;
    } catch {
      return null;
    }
  };
  return {
    hasSaved: () => read() !== null,
    save(): boolean {
      try {
        // One write ties the view to the settings, separate from live saves.
        localStorage.setItem(CUSTOM_PRESET_KEY, JSON.stringify({ settings: settings.snapshot(), camera: camera.getPose() }));
        return true;
      } catch {
        return false;
      }
    },
    load(): boolean {
      const saved = read();
      if (!saved) return false;
      settings.apply(saved.values);
      camera.setPose(saved.pose);
      return true;
    },
  };
}

export const SCENE_PRESETS: readonly ScenePreset[] = [
  {
    id: 'meadow-overview',
    label: 'Meadow overview',
    view: { position: [0, 20, 40], target: [0, 0, 0], speed: 16 },
    settings: { mountainHeight: 0, fogDensity: 0.0008 },
  },
  {
    id: 'grass-ground-level',
    label: 'Ground-level grass',
    view: { position: [6, 1.4, 20], target: [10, 0, 12], speed: 5 },
    settings: { mountainHeight: 0, grassDensity: 32 },
  },
  {
    id: 'tall-grass',
    label: 'Tall grass',
    view: { position: [6.8, 1.9, 19], target: [12, 0.8, 7], speed: 6 },
    settings: {
      mountainHeight: 0, grassAmount: 0.91, grassHeight: 1.05, grassDensity: 36,
      sunAzimuth: 110, sunElevation: 32, windSpeed: 7,
    },
  },
  {
    id: 'mountain-overlook',
    label: 'Mountain overlook',
    view: { position: [-215, 145, 255], target: [0, 110, -470], speed: 32 },
    settings: {
      terrainSeed: 3, mountainHeight: 670, mountainScale: 700, mountainDensity: 0.69,
      terrainAmplitude: 18, featureScale: 2.2, snowLine: 330, snowHeight: 0.34,
      grassAmount: 0.78, fogDensity: 0.0003, sunAzimuth: 275, sunElevation: 34,
    },
  },
];
