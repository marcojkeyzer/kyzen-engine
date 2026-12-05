/**
 * Typed settings store (D5).
 *
 * Every tunable parameter lives here. Backends read the same object every frame
 * (cheap), so UI changes take effect immediately with no plumbing. The SettingsPanel
 * binds controls to entries; anything else can also read/set them programmatically.
 */

export type SettingValue = number;

export interface SettingDef {
  key: string;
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
    this.load();
  }

  /** Restore previously saved values (survive reloads). */
  private load(): void {
    try {
      const raw = localStorage.getItem(Settings.STORAGE_KEY);
      if (!raw) return;
      const stored = JSON.parse(raw) as Record<string, number>;
      for (const d of this.defs) {
        if (typeof stored[d.key] === 'number') this.setSilent(d.key, stored[d.key]);
      }
    } catch {
      /* ignore corrupt/unavailable storage */
    }
  }

  private setSilent(key: string, value: number): void {
    const def = this.map.get(key);
    if (!def) return;
    def.value = Math.min(def.max, Math.max(def.min, value));
  }

  private save(): void {
    try {
      const o: Record<string, number> = {};
      for (const d of this.defs) o[d.key] = d.value;
      localStorage.setItem(Settings.STORAGE_KEY, JSON.stringify(o));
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
  { key: 'terrainAmplitude', label: 'Terrain height', min: 0, max: 40, step: 0.5, value: 7 },
  { key: 'mountainHeight', label: 'Mountain height', min: 0, max: 600, step: 5, value: 0 },
  { key: 'featureScale', label: 'Feature scale', min: 0.5, max: 6, step: 0.1, value: 1.6 },
  { key: 'detailAmount', label: 'Detail roughness', min: 0, max: 2, step: 0.05, value: 0.9 },
  { key: 'terrainRange', label: 'Render range', min: 0.25, max: 4, step: 0.25, value: 1 },
  { key: 'grassAmount', label: 'Grass coverage', min: 0, max: 1, step: 0.01, value: 0.85 },
  { key: 'grassDensity', label: 'Foliage density', min: 2, max: 80, step: 1, value: 24 },
  { key: 'grassHeight', label: 'Grass height', min: 0, max: 1.5, step: 0.05, value: 0.35 },
  { key: 'bumpStrength', label: 'Foliage bump', min: 0, max: 3, step: 0.1, value: 1.1 },
  // Fog = render distance. Lower default so grass stays visible much further
  // (still fully fogged by ~2km; raise the slider for a shorter vista).
  { key: 'fogDensity', label: 'Fog (render distance)', min: 0.0002, max: 0.02, step: 0.0001, value: 0.0012 },
  // Screen-space displacement grid (SSDM per-pixel pass, M2/3).
  // Finer grid = finer blades and less crawl, at a cost in vertices.
  { key: 'gridCell', label: 'Screen grid (px)', min: 1, max: 8, step: 1, value: 2 },
  // Sun direction (drives terrain + foliage lighting; persisted like all above).
  // 0-720 = two full turns so the sun can sweep all the way around twice.
  { key: 'sunAzimuth', label: 'Sun azimuth', min: 0, max: 720, step: 5, value: 35 },
  { key: 'sunElevation', label: 'Sun elevation', min: 0, max: 90, step: 1, value: 55 },
];