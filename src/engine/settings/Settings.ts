/**
 * Typed settings store (D5).
 *
 * Every tunable parameter lives here. Backends read the same object every frame
 * (cheap), so UI changes take effect immediately with no plumbing. The SettingsPanel
 * binds controls to entries; anything else can also read/set them programmatically.
 */

export type SettingValue = number;

export const SETTING_TABS = ['Terrain', 'Grass', 'Snow', 'Stone', 'Dirt', 'Wind', 'View'] as const;
export type SettingTab = typeof SETTING_TABS[number];

export interface SettingDef {
  key: string;
  tab: SettingTab;
  label: string;
  min: number;
  max: number;
  step: number;
  value: SettingValue;
}

export class Settings {
  readonly defs: SettingDef[];
  private readonly map = new Map<string, SettingDef>();
  readonly onChange: () => void;

  private static readonly STORAGE_KEY = 'kyzen.engine.settings.v1';

  constructor(defs: SettingDef[], onChange: () => void) {
    this.defs = defs;
    this.onChange = onChange;
    for (const d of defs) this.map.set(d.key, d);
    try {
      const raw = localStorage.getItem(Settings.STORAGE_KEY);
      const saved = raw ? this.parseSnapshot(JSON.parse(raw)) : null;
      if (saved) for (const [key, value] of Object.entries(saved)) this.setSilent(key, value);
    } catch {
      /* ignore corrupt/unavailable storage */
    }
  }

  snapshot(): Record<string, SettingValue> {
    return Object.fromEntries(this.defs.map(({ key, value }) => [key, value]));
  }

  /** Accept known numeric settings only, so snapshots may outlive UI changes. */
  parseSnapshot(parsed: unknown): Record<string, SettingValue> | null {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const stored = parsed as Record<string, unknown>;
    const values: Record<string, SettingValue> = {};
    for (const { key } of this.defs) {
      const value = stored[key];
      if (typeof value === 'number' && Number.isFinite(value)) values[key] = value;
    }
    return Object.keys(values).length ? values : null;
  }

  private setSilent(key: string, value: number): void {
    const def = this.map.get(key);
    if (!def) return;
    def.value = Math.min(def.max, Math.max(def.min, value));
  }

  private save(): void {
    try {
      localStorage.setItem(Settings.STORAGE_KEY, JSON.stringify(this.snapshot()));
    } catch {
      /* storage may be unavailable */
    }
  }

  /** Read the current value of a setting. */
  get(key: string, fallback = 0): number {
    return this.map.get(key)?.value ?? fallback;
  }

  /** Set a value (clamped to its range), notify subscribers, and persist. */
  set(key: string, value: number): void {
    const def = this.map.get(key);
    if (!def) return;
    def.value = Math.min(def.max, Math.max(def.min, value));
    this.onChange();
    this.save();
  }

  /** Apply a group of values with one notification and persistence write. */
  apply(values: Readonly<Record<string, SettingValue>>): void {
    for (const [key, value] of Object.entries(values)) this.setSilent(key, value);
    this.onChange();
    this.save();
  }

  /** Refresh a control's displayed value (call when programmatically set). */
  refresh(): void {
    this.onChange();
  }
}

/** Default world/settings UI parameters. */
export const DEFAULT_SETTINGS = (): SettingDef[] => [
  { key: 'terrainSeed', tab: 'Terrain', label: 'World seed', min: 0, max: 999, step: 1, value: 0 },
  { key: 'terrainAmplitude', tab: 'Terrain', label: 'Terrain height', min: 0, max: 60, step: 0.5, value: 7 },
  { key: 'featureScale', tab: 'Terrain', label: 'Foothill scale', min: 0.5, max: 6, step: 0.1, value: 1.6 },
  { key: 'detailAmount', tab: 'Terrain', label: 'Ground roughness', min: 0, max: 2, step: 0.05, value: 0.9 },
  { key: 'mountainHeight', tab: 'Terrain', label: 'Mountain height (m)', min: 0, max: 1600, step: 5, value: 420 },
  { key: 'mountainScale', tab: 'Terrain', label: 'Range scale (m)', min: 240, max: 2400, step: 20, value: 760 },
  { key: 'mountainDensity', tab: 'Terrain', label: 'Range coverage', min: 0, max: 1, step: 0.01, value: 0.58 },
  { key: 'ridgeSharpness', tab: 'Terrain', label: 'Ridge sharpness', min: 0.75, max: 4, step: 0.05, value: 1.85 },
  { key: 'terrainWarp', tab: 'Terrain', label: 'Range meander', min: 0, max: 1.6, step: 0.05, value: 0.70 },
  { key: 'valleyDepth', tab: 'Terrain', label: 'Valley incision', min: 0, max: 1, step: 0.05, value: 0.45 },
  { key: 'cragStrength', tab: 'Terrain', label: 'Crag roughness', min: 0, max: 0.6, step: 0.01, value: 0.18 },
  { key: 'terrainRange', tab: 'Terrain', label: 'Render range', min: 0.25, max: 4, step: 0.25, value: 1 },
  { key: 'grassAmount', tab: 'Grass', label: 'Grass coverage', min: 0, max: 1, step: 0.01, value: 0.85 },
  { key: 'grassDensity', tab: 'Grass', label: 'Foliage density', min: 2, max: 80, step: 1, value: 24 },
  { key: 'grassHeight', tab: 'Grass', label: 'Grass height (m)', min: 0, max: 1.5, step: 0.05, value: 0.35 },
  { key: 'bumpStrength', tab: 'Grass', label: 'Foliage bump', min: 0, max: 3, step: 0.1, value: 1.1 },
  { key: 'snowLine', tab: 'Snow', label: 'Snowline (m)', min: 0, max: 1300, step: 5, value: 235 },
  { key: 'snowSpread', tab: 'Snow', label: 'Snowline variation (m)', min: 0, max: 180, step: 5, value: 45 },
  { key: 'snowSlope', tab: 'Snow', label: 'Maximum snow slope (°)', min: 20, max: 85, step: 1, value: 58 },
  { key: 'snowCoverage', tab: 'Snow', label: 'Snow coverage', min: 0, max: 1, step: 0.01, value: 1 },
  { key: 'snowHeight', tab: 'Snow', label: 'Snow relief (m)', min: 0, max: 2, step: 0.01, value: 0.24 },
  { key: 'snowDensity', tab: 'Snow', label: 'Drift frequency', min: 0.25, max: 12, step: 0.25, value: 2 },
  { key: 'snowContrast', tab: 'Snow', label: 'Snow relief contrast', min: 0, max: 2, step: 0.05, value: 0.85 },
  { key: 'rockSlope', tab: 'Stone', label: 'Stone exposure slope (°)', min: 12, max: 68, step: 1, value: 33 },
  { key: 'stoneHeight', tab: 'Stone', label: 'Stone relief (m)', min: 0, max: 2, step: 0.01, value: 0.24 },
  { key: 'stoneDensity', tab: 'Stone', label: 'Fracture frequency', min: 0.25, max: 16, step: 0.25, value: 2.5 },
  { key: 'stoneContrast', tab: 'Stone', label: 'Stone relief contrast', min: 0, max: 2, step: 0.05, value: 1 },
  { key: 'dirtExposure', tab: 'Dirt', label: 'Bare soil patches', min: 0, max: 1, step: 0.01, value: 0.07 },
  { key: 'dirtHeight', tab: 'Dirt', label: 'Dirt relief (m)', min: 0, max: 0.6, step: 0.005, value: 0.06 },
  { key: 'dirtDensity', tab: 'Dirt', label: 'Aggregate frequency', min: 1, max: 65, step: 1, value: 12 },
  { key: 'dirtContrast', tab: 'Dirt', label: 'Dirt relief contrast', min: 0, max: 2, step: 0.05, value: 0.80 },
  { key: 'windSpeed', tab: 'Wind', label: 'Wind speed (m/s)', min: 0, max: 28, step: 0.5, value: 0 },
  { key: 'windDirection', tab: 'Wind', label: 'Blows toward (°)', min: 0, max: 360, step: 1, value: 65 },
  { key: 'windGust', tab: 'Wind', label: 'Gust strength', min: 0, max: 1.5, step: 0.05, value: 0.75 },
  { key: 'windGustScale', tab: 'Wind', label: 'Gust length (m)', min: 2, max: 90, step: 1, value: 23 },
  { key: 'windTurbulence', tab: 'Wind', label: 'Turbulence', min: 0, max: 1, step: 0.05, value: 0.55 },
  { key: 'windShear', tab: 'Wind', label: 'Near-ground shelter', min: 0, max: 1, step: 0.05, value: 0.65 },
  { key: 'windStiffness', tab: 'Wind', label: 'Grass stiffness', min: 0.25, max: 3, step: 0.05, value: 1 },
  { key: 'windFlutter', tab: 'Wind', label: 'Blade flutter', min: 0, max: 1, step: 0.05, value: 0.45 },
  { key: 'fogDensity', tab: 'View', label: 'Fog (render distance)', min: 0.0002, max: 0.02, step: 0.0001, value: 0.0012 },
  { key: 'gridCell', tab: 'View', label: 'Screen grid (px)', min: 1, max: 8, step: 1, value: 2 },
  { key: 'sunAzimuth', tab: 'View', label: 'Sun azimuth', min: 0, max: 720, step: 5, value: 35 },
  { key: 'sunElevation', tab: 'View', label: 'Sun elevation', min: 0, max: 90, step: 1, value: 55 },
];