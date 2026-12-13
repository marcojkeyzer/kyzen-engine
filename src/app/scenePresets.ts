import type { CameraPose, CameraView, FreeCamera } from '../engine/camera/FreeCamera';
import { BIOMES, defaultBiomeRoster, parseBiomeRoster } from '../engine/settings/Biomes';
import { DEFAULT_SETTINGS, type Settings } from '../engine/settings/Settings';
import { defaultTreeLabels } from '../engine/settings/TreeTypes';
import { TREES3_PRESET } from './trees3Preset';

interface ScenePreset {
  id: string;
  label: string;
  view: CameraView;
  settings: Readonly<Record<string, number>>;
}

// Start each scene from defaults so its appearance doesn't depend on the
// previous preset or any manual slider changes. IDs match gallery filenames.
const PRESET_DEFAULTS = Object.fromEntries(DEFAULT_SETTINGS().map(({ key, value }) => [key, value]));

const CUSTOM_PRESET_KEY = 'kyzen.engine.custom-preset.v1';
const NAMED_SCENES_KEY = 'kyzen.engine.named-scenes.v1';

function isCameraPose(value: unknown): value is CameraPose {
  if (!value || typeof value !== 'object') return false;
  const pose = value as Partial<CameraPose>;
  return Array.isArray(pose.pos) && pose.pos.length === 3 && pose.pos.every(Number.isFinite) &&
    Number.isFinite(pose.yaw) && Number.isFinite(pose.pitch) && Number.isFinite(pose.speed);
}

function captureScene(settings: Settings, camera: FreeCamera) {
  return { settings: settings.snapshot(), camera: camera.getPose(), biomeRoster: settings.biomes,
    treeLabels: settings.treeLabels, parkedTrees: settings.unassignedTrees };
}

function decodeScene(settings: Settings, saved: unknown) {
  if (!saved || typeof saved !== 'object') return null;
  const scene = saved as { settings?: unknown; camera?: unknown; biomeRoster?: unknown; treeLabels?: unknown; parkedTrees?: unknown };
  const values = settings.parseSnapshot(scene.settings);
  return values && isCameraPose(scene.camera) ? { values, pose: scene.camera, roster: parseBiomeRoster(scene.biomeRoster),
    treeLabels: scene.treeLabels, parkedTrees: scene.parkedTrees ?? [] } : null;
}

function applyScene(settings: Settings, camera: FreeCamera, scene: NonNullable<ReturnType<typeof decodeScene>>): void {
  settings.apply({ ...PRESET_DEFAULTS, ...settings.savedBiomePresets(), ...scene.values }, scene.roster,
    scene.treeLabels ?? settings.savedTreeLabels(), scene.parkedTrees);
  camera.setPose(scene.pose);
}

export function createCustomPreset(settings: Settings, camera: FreeCamera) {
  const read = () => {
    try { return decodeScene(settings, JSON.parse(localStorage.getItem(CUSTOM_PRESET_KEY) ?? 'null')); }
    catch { return null; }
  };
  return {
    hasSaved: () => read() !== null,
    save(): boolean {
      try {
        // One write ties the view to the settings, separate from live saves.
        localStorage.setItem(CUSTOM_PRESET_KEY, JSON.stringify(captureScene(settings, camera)));
        return true;
      } catch {
        return false;
      }
    },
    load(): boolean {
      const saved = read();
      if (!saved) return false;
      // Old slots may predate some controls. Restore their defaults rather
      // than inheriting unrelated values from the currently active scene.
      applyScene(settings, camera, saved);
      return true;
    },
  };
}

export function createSceneLibrary(settings: Settings, camera: FreeCamera) {
  type Entry = { name: string; snapshot: unknown };
  const read = (): Entry[] => {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(NAMED_SCENES_KEY) ?? '[]');
      return Array.isArray(raw) ? raw.filter((entry) => entry && typeof entry.name === 'string') : [];
    } catch { return []; }
  };
  const write = (entries: Entry[]): boolean => {
    try { localStorage.setItem(NAMED_SCENES_KEY, JSON.stringify(entries)); return true; }
    catch { return false; }
  };
  return {
    list: () => read().map(({ name }) => name),
    add(name: string): string | null {
      const entries = read();
      const cleaned = name.trim().replace(/\s+/g, ' ').slice(0, 40);
      if (!cleaned || entries.some((entry) => entry.name.toLowerCase() === cleaned.toLowerCase())) return null;
      entries.push({ name: cleaned, snapshot: captureScene(settings, camera) });
      return write(entries) ? cleaned : null;
    },
    save(name: string): boolean {
      const entries = read();
      const index = entries.findIndex((entry) => entry.name === name);
      if (index < 0) return false;
      entries[index] = { name, snapshot: captureScene(settings, camera) };
      return write(entries);
    },
    load(name: string): boolean {
      const scene = decodeScene(settings, read().find((entry) => entry.name === name)?.snapshot);
      if (!scene) return false;
      applyScene(settings, camera, scene);
      return true;
    },
    remove(name: string): boolean {
      const entries = read();
      const remaining = entries.filter((entry) => entry.name !== name);
      return remaining.length < entries.length && write(remaining);
    },
  };
}

const JUNGLE_SETTINGS = {
  forestEnabled: 1, forestDensity: 0.95, forestTreeline: 725, forestMaxSlope: 42, terrainSeed: 3,
  'steppe.forestDensity': 0.6, 'steppe.forestTreeline': 680, 'steppe.forestMaxSlope': 38,
  'wetland.forestDensity': 1, 'wetland.forestTreeline': 720, 'wetland.forestMaxSlope': 36,
  'highland.forestDensity': 0.76, 'highland.forestTreeline': 755, 'highland.forestMaxSlope': 46,
  mountainHeight: 600, mountainScale: 710, mountainDensity: 0.69, terrainAmplitude: 10,
  fogDensity: 0.00034, gridCell: 2, sunAzimuth: 245, sunElevation: 39,
  snowLine: 1200, 'steppe.snowLine': 1200, 'wetland.snowLine': 1200, 'highland.snowLine': 1200,
  rockSlope: 60, 'steppe.rockSlope': 57, 'wetland.rockSlope': 60, 'highland.rockSlope': 53,
  grassHeight: 0.23, wildflowerAmount: 0.10, 'wetland.tallGrassHeight': 0.95,
  'wetland.wildflowerAmount': 0.16, globalDistantRelief: 0.48,
};

const SCENE_OVERRIDES: readonly ScenePreset[] = [
  {
    id: 'meadow-overview',
    label: 'Meadow overview',
    view: { position: [0, 20, 40], target: [0, 0, 0], speed: 16 },
    settings: { mountainHeight: 0, fogDensity: 0.0005 },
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
      mountainHeight: 0, grassAmount: 0.91, grassHeight: 0.3, grassDensity: 36,
      tallGrassAmount: 0.85, tallGrassHeight: 1.65, tallGrassVariation: 0.42,
      'wetland.tallGrassHeight': 1.96, 'wetland.tallGrassAmount': 0.93,
      sunAzimuth: 110, sunElevation: 32, windSpeed: 7,
    },
  },
  {
    id: 'jungle-overlook',
    label: 'Jungle overlook',
    view: { position: [-102, 560, 92], target: [-40, 320, -2400], speed: 28 },
    settings: { ...JUNGLE_SETTINGS, terrainRange: 0.25, terrainHorizonDistance: 10, fogDensity: 0.00008, horizonHaze: 20 },
  },
  {
    id: 'jungle-ground',
    label: 'Under the jungle canopy',
    view: { position: [-15, 11.4, 49], target: [-38, 12.9, 20], speed: 6 },
    settings: JUNGLE_SETTINGS,
  },
  {
    id: 'waterways',
    label: 'Waterways',
    view: { position: [6480, 1130, 2680], target: [2930, 35, 4190], speed: 115 },
    settings: {
      terrainSeed: 3, waterEnabled: 1, waterRiverWidth: 190, waterLakeRadius: 510,
      terrainRange: 0.5, terrainHorizonDistance: 18, mountainHeight: 335, mountainDensity: 0.59,
      forestEnabled: 1, forestDensity: 0.62, fogDensity: 0.000095, horizonHaze: 70,
      sunAzimuth: 299, sunElevation: 35,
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

const SCENE_PRESETS = [...SCENE_OVERRIDES, TREES3_PRESET];

export function createBuiltInSceneActions(settings: Settings, camera: FreeCamera) {
  return SCENE_PRESETS.map((scene) => ({
    id: scene.id,
    label: scene.label,
    apply: () => {
      if ('camera' in scene) {
        // This preset came from a complete snapshot with the default
        // roster and labels. Don't replace its profiles with local defaults.
        settings.apply({ ...PRESET_DEFAULTS, ...scene.settings }, defaultBiomeRoster(), defaultTreeLabels(BIOMES.length), []);
        camera.setPose(scene.camera);
      } else {
        settings.apply({ ...PRESET_DEFAULTS, flySpeed: scene.view.speed ?? 16, ...scene.settings,
          ...settings.savedBiomePresets() }, undefined, settings.savedTreeLabels(), []);
        camera.setView(scene.view);
      }
    },
  }));
}
