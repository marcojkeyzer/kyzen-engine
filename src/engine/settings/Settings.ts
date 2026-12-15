/**
 * Typed settings store (D5).
 *
 * Every tunable parameter lives here. Backends read the same object every frame
 * (cheap), so UI changes take effect immediately with no plumbing. The SettingsPanel
 * binds controls to entries; anything else can also read/set them programmatically.
 */

import { PRESENTATION_MODES } from '../renderer/PresentationModes';
import { BIOMES, BIOME_CLIMATE_COUNT, BIOME_TABS, biomeSettingKey, cleanBiomeLabel, defaultBiomeRoster, parseBiomeRoster, type BiomeSlot } from './Biomes';
import { cleanTreeLabel, defaultTreeLabels, parseTreeLabels, LEAF_STYLES, STARTER_TREE_COUNT, TREE_RULE_FIELDS, TREE_SLOTS, treeDefaults, treeRuleKey, type TreeField, type TreeShape } from './TreeTypes';

export type SettingValue = number;

interface ParkedTree { name: string; values: Record<TreeField, number>; }
const LOCAL_TREE_RULES = new Set<TreeField>(['', 'MinHeight', 'MaxHeight', 'FavorElevation']);
export interface TreeProfile extends ParkedTree {
  assignments: { biome: number; slot: number }[];
  parked?: ParkedTree;
}

export const SETTING_TABS = ['Terrain', 'Water', 'Clouds', 'Wind', ...BIOME_TABS, 'Player', 'View'] as const;
export type SettingTab = typeof SETTING_TABS[number];

export interface SettingDef {
  key: string;
  tab: SettingTab;
  label: string;
  min: number;
  max: number;
  step: number;
  /** Optional intermediate values that split the slider track into equal-width segments. */
  sliderStops?: readonly number[];
  /** Render this 0/1 setting as a checkbox. */
  toggle?: boolean;
  /** Display a zero-based integer setting as a named choice. */
  choices?: readonly string[];
  color?: boolean;
  /** Expensive controls update on slider release rather than on every tick. */
  commitOnly?: boolean;
  biome?: number;
  value: SettingValue;
}

export class Settings {
  readonly defs: SettingDef[];
  private readonly map = new Map<string, SettingDef>();
  private roster = defaultBiomeRoster();
  private labels = defaultTreeLabels(BIOMES.length);
  private parkedTrees: ParkedTree[] = [];
  readonly onChange: () => void;
  revision = 0;

  private static readonly STORAGE_KEY = 'kyzen.engine.settings.v1';
  private static readonly BIOME_LIBRARY_KEY = 'kyzen.engine.biome-presets.v1';

  constructor(defs: SettingDef[], onChange: () => void) {
    this.defs = defs;
    this.onChange = onChange;
    for (const d of defs) this.map.set(d.key, d);
    for (const [key, value] of Object.entries(this.savedBiomePresets())) this.setSilent(key, value);
    this.labels = this.savedTreeLabels();
    try {
      const raw = localStorage.getItem(Settings.STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      this.roster = parseBiomeRoster(parsed?.biomeRoster) ?? this.roster;
      this.labels = parseTreeLabels(parsed?.treeLabels, BIOMES.length) ?? this.labels;
      this.parkedTrees = this.parseParkedTrees(parsed?.parkedTrees);
      const saved = this.parseSnapshot(parsed);
      if (saved) for (const [key, value] of Object.entries(saved)) this.setSilent(key, value);
      this.migrateTreeLeafRelief();
    } catch {
      /* ignore corrupt/unavailable storage */
    }
  }

  get biomes(): readonly BiomeSlot[] { return this.roster; }
  get treeLabels(): readonly (readonly string[])[] { return this.labels; }
  get unassignedTrees(): readonly ParkedTree[] { return this.parkedTrees; }

  /** The first bush-parity leaf pass used the old 2 m canopy relief and a
   * 16 texel/cell density. Persisted profiles from that build would still
   * show the disconnected extrusion style, so migrate only those exact legacy
   * values once; deliberate custom values are left alone. */
  private migrateTreeLeafRelief(): void {
    const key = 'kyzen.treeRelief.bushParity.v1';
    try {
      if (localStorage.getItem(key)) return;
      const legacy: Record<string, [number, number]> = {
        LeafRelief: [2, 0.78], ReliefDensity: [16, 11], ReliefShading: [1.55, 1.25],
      };
      const migrate = (values: Record<string, number>) => {
        for (const [name, value] of Object.entries(values)) {
          const field = name.slice(name.lastIndexOf('.') + 1);
          const replace = legacy[field];
          if (replace && value === replace[0]) values[name] = replace[1];
        }
      };
      const snap = this.snapshot();
      migrate(snap);
      for (const [name, value] of Object.entries(snap)) this.setSilent(name, value);
      for (const tree of this.parkedTrees) migrate(tree.values as Record<string, number>);
      localStorage.setItem(key, '1');
    } catch { /* storage may be unavailable */ }
  }

  private parseParkedTrees(raw: unknown): ParkedTree[] {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, BIOMES.length * TREE_SLOTS).flatMap((entry) => {
      if (!entry?.values || typeof entry.name !== 'string') return [];
      const values = treeDefaults();
      for (const field of TREE_RULE_FIELDS) {
        const value = entry.values[field];
        if (typeof value === 'number' && Number.isFinite(value)) values[field] = this.limitTreeField(field, value);
      }
      values.Enabled = 1;
      return [{ name: cleanTreeLabel(entry.name, STARTER_TREE_COUNT), values }];
    });
  }

  private limitTreeField(field: TreeField, value: number): number {
    const def = this.map.get(treeRuleKey(0, field));
    if (!def) return value;
    return Math.max(def.min, Math.min(def.max, def.color || def.choices || (def.commitOnly && def.step === 1) ? Math.round(value) : value));
  }

  /** Legacy snapshots encode profiles in biome slots. Group identical trees
   * across biomes without combining any independently customized profiles. */
  treeProfiles(): TreeProfile[] {
    const profiles: TreeProfile[] = [];
    const groups = new Map<string, TreeProfile[]>();
    this.roster.forEach(({ active }, biome) => {
      if (!active) return;
      for (let slot = 0; slot < TREE_SLOTS; ++slot) {
        if (!this.treeValue(biome, slot, 'Enabled')) continue;
        const name = this.labels[biome][slot];
        const values = Object.fromEntries(TREE_RULE_FIELDS.map(field => [field, this.treeValue(biome, slot, field)])) as ParkedTree['values'];
        const signature = JSON.stringify([name, ...TREE_RULE_FIELDS.filter(field => !LOCAL_TREE_RULES.has(field)).map(field => values[field])]);
        const group = groups.get(signature) ?? [];
        let profile = group.find(tree => !tree.assignments.some(ref => ref.biome === biome));
        if (!profile) {
          profile = { name, values, assignments: [] };
          group.push(profile);
          groups.set(signature, group);
          profiles.push(profile);
        }
        profile.assignments.push({ biome, slot });
      }
    });
    return [...profiles, ...this.parkedTrees.map(parked => ({ ...parked, assignments: [], parked }))];
  }

  addTreeProfile(source?: TreeProfile): string | null {
    if (this.parkedTrees.length >= BIOMES.length * TREE_SLOTS) return null;
    const names = new Set(this.treeProfiles().map(tree => tree.name));
    const base = source ? `${source.name.slice(0, 29)} copy` : 'New tree';
    let name = base;
    for (let n = 2; names.has(name); ++n) name = `${base} ${n}`;
    const values = source ? { ...source.values } : { ...treeDefaults(), '': 15 };
    this.parkedTrees.push({ name, values });
    this.save();
    return name;
  }

  nameTreeProfile(profile: TreeProfile, raw: string): string {
    const others = this.treeProfiles().filter(other => !(profile.parked ? other.parked === profile.parked :
      profile.assignments.some(ref => other.assignments.some(next => ref.biome === next.biome && ref.slot === next.slot))));
    const base = cleanTreeLabel(raw, STARTER_TREE_COUNT);
    let name = base;
    for (let n = 2; others.some(other => other.name === name); ++n) name = `${base.slice(0, 34)} ${n}`;
    profile.name = name;
    if (profile.parked) profile.parked.name = name;
    for (const { biome, slot } of profile.assignments) this.labels[biome][slot] = name;
    this.save();
    return name;
  }

  setTreeProfileField(profile: TreeProfile, field: TreeField, raw: number, persist = true): number {
    const value = this.limitTreeField(field, raw);
    profile.values[field] = value;
    for (const { biome, slot } of profile.assignments) this.setSilent(biomeSettingKey(biome, treeRuleKey(slot, field)), value);
    this.revision++;
    this.onChange();
    if (persist) this.save();
    return value;
  }

  /** Randomize the visual shape of one profile without touching its name,
   * spawn assignments or planting elevation rules. */
  randomizeTreeProfile(profile: TreeProfile): void {
    const range = (min: number, max: number) => min + Math.random() * (max - min);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(Math.random() * values.length)];
    const foliage = [0x2f4f2a, 0x3a5b30, 0x466b32, 0x5b793b, 0x6a7f3a, 0x36563a, 0x4c6b32, 0x7b8a45];
    const bark = [0x3e3329, 0x4b3b2e, 0x574330, 0x685542, 0x6f5a48, 0x8a7b68];
    const values: [TreeField, number][] = [
      ['HeightScale', range(0.65, 1.65)],
      ['CrownScale', range(0.5, 1.4)],
      ['Thickness', range(0.65, 1.6)],
      ['Branches', Math.round(range(3, 11))],
      ['BranchStart', range(0.2, 0.62)],
      ['CrownTaper', range(0.08, 0.84)],
      ['BranchRise', range(-0.1, 0.18)],
      ['Bend', range(0.08, 1.65)],
      ['Leaves', Math.floor(range(0, LEAF_STYLES.length - 1))],
      ['FoliageSize', range(0.7, 1.35)],
      ['FoliageStretch', range(0.5, 1.12)],
      ['FoliageColor', pick(foliage)],
      ['BarkColor', pick(bark)],
      ['Seed', Math.floor(range(0, 10000))],
    ];
    // Apply the whole shape in one revision so live previews and high-res
    // card bakes run once instead of once per field.
    for (const [field, value] of values) {
      const clamped = this.limitTreeField(field, value);
      profile.values[field] = clamped;
      for (const { biome, slot } of profile.assignments) {
        this.setSilent(biomeSettingKey(biome, treeRuleKey(slot, field)), clamped);
      }
    }
    this.revision++;
    this.onChange();
    this.save();
  }

  assignTreeProfile(profile: TreeProfile, biome: number, enabled: boolean): boolean {
    const existing = profile.assignments.find(ref => ref.biome === biome);
    if (enabled) {
      if (existing) return true;
      const slot = this.freeTreeSlot(biome, profile.assignments[0]?.slot);
      if (slot < 0) return false;
      if (profile.parked) this.parkedTrees = this.parkedTrees.filter(tree => tree !== profile.parked);
      this.writeTree(biome, slot, profile.name, field => field === 'Enabled' ? 1 : profile.values[field]);
    } else if (existing) {
      if (profile.assignments.length === 1) this.parkedTrees.push({ name: profile.name, values: { ...profile.values } });
      this.set(biomeSettingKey(biome, treeRuleKey(existing.slot, 'Enabled')), 0);
    }
    return true;
  }

  removeTreeProfile(profile: TreeProfile): void {
    if (profile.parked) this.parkedTrees = this.parkedTrees.filter(tree => tree !== profile.parked);
    this.apply(Object.fromEntries(profile.assignments.map(({ biome, slot }) => [biomeSettingKey(biome, treeRuleKey(slot, 'Enabled')), 0])));
  }

  nameTree(biome: number, type: number, name: string): void {
    if (!this.roster[biome]?.active || !this.treeValue(biome, type, 'Enabled')) return;
    this.labels[biome][type] = cleanTreeLabel(name, type);
    this.save();
  }

  treeValue(biome: number, slot: number, field: TreeField): number {
    return this.get(biomeSettingKey(biome, treeRuleKey(slot, field)));
  }

  treeShape(biome: number, slot: number): TreeShape {
    const read = (field: TreeField) => this.treeValue(biome, slot, field);
    return { branches: read('Branches'), bend: read('Bend'), leaves: read('Leaves'), thickness: read('Thickness'), seed: read('Seed'),
      branchStart: read('BranchStart'), crownTaper: read('CrownTaper'), branchRise: read('BranchRise'), foliageSize: read('FoliageSize'),
      foliageStretch: read('FoliageStretch'), foliageColor: read('FoliageColor'), barkColor: read('BarkColor') };
  }

  hasTreeRoom(biome: number): boolean { return this.freeTreeSlot(biome) >= 0; }

  private freeTreeSlot(biome: number, preferred = -1): number {
    if (!this.roster[biome]?.active) return -1;
    if (preferred >= 0 && !this.treeValue(biome, preferred, 'Enabled')) return preferred;
    // Prefer custom slots so built-in scene mixes retain their original keys.
    for (let i = 0; i < TREE_SLOTS; i++) {
      const slot = (i + STARTER_TREE_COUNT) % TREE_SLOTS;
      if (!this.treeValue(biome, slot, 'Enabled')) return slot;
    }
    return -1;
  }

  private writeTree(biome: number, slot: number, label: string, read: (field: TreeField) => number): void {
    this.labels[biome][slot] = label;
    this.apply(Object.fromEntries(TREE_RULE_FIELDS.map((field) => [biomeSettingKey(biome, treeRuleKey(slot, field)), read(field)])));
  }

  addTree(biome: number): number | null {
    const slot = this.freeTreeSlot(biome);
    if (slot < 0) return null;
    const defaults = treeDefaults();
    const base = 'New tree';
    const names = this.labels[biome].filter((_, i) => this.treeValue(biome, i, 'Enabled'));
    let label: string = base;
    for (let n = 2; names.includes(label); n++) label = `${base} ${n}`;
    this.writeTree(biome, slot, label, (field) => field === '' ? 15 : defaults[field]);
    return slot;
  }

  copyTree(source: number, target: number, type: number): boolean {
    if (source === target || !this.roster[source]?.active || !this.treeValue(source, type, 'Enabled')) return false;
    const slot = this.freeTreeSlot(target, type);
    if (slot < 0) return false;
    this.writeTree(target, slot, this.labels[source][type], (field) => this.treeValue(source, type, field));
    return true;
  }

  get fallbackBiome(): number {
    const meadow = this.roster.findIndex(({ active, climate }) => active && climate === 0);
    return meadow >= 0 ? meadow : this.roster.findIndex(({ active }) => active);
  }

  get canAddBiome(): boolean { return this.roster.some(({ active }) => !active); }
  get canRemoveBiome(): boolean { return this.roster.filter(({ active }) => active).length > 1; }

  addBiome(name: string, template: number): number | null {
    const source = this.roster[template];
    if (!source?.active || !this.canAddBiome) return null;
    let slot = this.roster.findIndex(({ active }, i) => i >= BIOME_CLIMATE_COUNT && !active);
    if (slot < 0) slot = this.roster.findIndex(({ active }) => !active);
    const labels = new Set(['terrain', 'water', 'clouds', 'trees', 'player', 'view', ...this.roster.filter(({ active }) => active).map(({ label }) => label.toLowerCase())]);
    let label = cleanBiomeLabel(name);
    if (!label) {
      let n = 1;
      do { label = `Custom biome ${n++}`; } while (labels.has(label.toLowerCase()));
    }
    if (labels.has(label.toLowerCase())) return null;
    for (const def of this.defs) {
      if (def.biome !== slot) continue;
      const key = def.key.slice(def.key.indexOf('.') + 1);
      this.setSilent(def.key, this.get(biomeSettingKey(template, key), def.value));
    }
    this.roster[slot] = { active: true, label, climate: source.climate };
    this.labels[slot] = [...this.labels[template]];
    // A reused slot must not inherit the last occupant's saved preset.
    this.saveBiomePreset(slot);
    this.apply({});
    return slot;
  }

  removeBiome(slot: number): boolean {
    if (!this.canRemoveBiome || !this.roster[slot]?.active) return false;
    for (const tree of this.treeProfiles()) if (tree.assignments.length === 1 && tree.assignments[0].biome === slot) {
      this.parkedTrees.push({ name: tree.name, values: { ...tree.values } });
    }
    this.roster[slot] = { ...this.roster[slot], active: false };
    this.apply({});
    return true;
  }

  /** Copy selected live controls in one update, without replacing saved biome defaults. */
  copyBiomeSettings(source: number, targets: readonly number[], keys: readonly string[], includeTreeProfiles = false): number {
    if (!this.roster[source]?.active) return 0;
    const controls = keys.map((key) => this.map.get(key)).filter((def) => def?.biome === source);
    const values: Record<string, SettingValue> = {};
    let copied = 0;
    for (const slot of new Set(targets)) {
      if (slot === source || !this.roster[slot]?.active) continue;
      let matched = false;
      for (const def of controls) {
        if (!def) continue;
        const key = biomeSettingKey(slot, def.key.slice(def.key.indexOf('.') + 1));
        if (this.map.get(key)?.biome !== slot) continue;
        values[key] = def.value;
        matched = true;
      }
      if (matched) {
        if (includeTreeProfiles) this.labels[slot] = [...this.labels[source]];
        copied++;
      }
    }
    if (copied) this.apply(values);
    return copied;
  }

  snapshot(): Record<string, SettingValue> {
    return Object.fromEntries(this.defs.map(({ key, value }) => [key, value]));
  }

  /** Accept known numeric settings only, so snapshots may outlive UI changes. */
  parseSnapshot(parsed: unknown, migrate = true): Record<string, SettingValue> | null {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const stored = parsed as Record<string, unknown>;
    const values: Record<string, SettingValue> = {};
    for (const { key } of this.defs) {
      const value = stored[key];
      if (typeof value === 'number' && Number.isFinite(value)) values[key] = value;
    }
    // Convert old template-relative scales and implicit shape parameters into
    // ordinary controls. New snapshots have no Template keys at all.
    for (let biome = 0; biome < BIOMES.length; biome++) {
      for (let slot = 0; slot < TREE_SLOTS; slot++) {
        const key = (field: TreeField | 'Template') => biomeSettingKey(biome, treeRuleKey(slot, field));
        const template = stored[key('Template')];
        if (typeof template !== 'number' || !Number.isInteger(template) || template < 0 || template >= STARTER_TREE_COUNT) continue;
        const base = treeDefaults(template);
        for (const field of ['HeightScale', 'CrownScale'] as const) {
          values[key(field)] = (values[key(field)] ?? 1) * base[field];
        }
        for (const field of ['BranchStart', 'CrownTaper', 'BranchRise', 'FoliageSize', 'FoliageStretch', 'FoliageColor', 'BarkColor'] as const) {
          values[key(field)] ??= base[field];
        }
        if (!values[key('Leaves')]) values[key('Leaves')] = base.Leaves;
      }
    }
    // Older presets had both local and global boosts. Preserve the previous
    // combined grass boost when migrating to the single global control.
    const previousBoost = stored.grassDistantRelief ?? stored.distantRelief;
    if (migrate && typeof previousBoost === 'number' && Number.isFinite(previousBoost) && this.map.has('globalDistantRelief')) {
      values.globalDistantRelief = (values.globalDistantRelief ?? 0) + previousBoost;
    }
    if (migrate) {
      // Older scenes shared these controls across biomes. Keep their old
      // appearance only where the scene hasn't saved an explicit local value.
      for (const { key, tab, biome } of this.defs) {
        if (!biome || values[key] !== undefined || !['Snow', 'Stone', 'Dirt'].some((name) => name === tab)) continue;
        const shared = values[key.slice(key.indexOf('.') + 1)];
        if (shared !== undefined) values[key] = shared;
      }
    }
    return Object.keys(values).length ? values : null;
  }

  private setSilent(key: string, value: number): void {
    const def = this.map.get(key);
    if (!def || !Number.isFinite(value)) return;
    // A previous version allowed two complete turns of the sun slider.
    if (key === 'sunAzimuth' && value > 360) value %= 360;
    def.value = def.toggle ? Number(value >= 0.5) : Math.min(def.max, Math.max(def.min,
      def.color || def.choices || (def.commitOnly && def.step === 1) ? Math.round(value) : value));
  }

  savedBiomePresets(): Record<string, SettingValue> {
    try {
      const raw = localStorage.getItem(Settings.BIOME_LIBRARY_KEY);
      const saved = raw ? this.parseSnapshot(JSON.parse(raw), false) : null;
      return Object.fromEntries(Object.entries(saved ?? {}).filter(([key]) => this.map.get(key)?.biome !== undefined));
    } catch {
      return {};
    }
  }

  savedTreeLabels(): string[][] {
    try {
      const stored = JSON.parse(localStorage.getItem(Settings.BIOME_LIBRARY_KEY) ?? 'null');
      return parseTreeLabels(stored?.treeLabels, BIOMES.length) ?? defaultTreeLabels(BIOMES.length);
    } catch { return defaultTreeLabels(BIOMES.length); }
  }

  saveBiomePreset(biome: number): boolean {
    try {
      const selected = this.defs.filter((def) => def.biome === biome).map(({ key, value }) => [key, value]);
      if (!selected.length) return false;
      const treeLabels = this.savedTreeLabels();
      treeLabels[biome] = [...this.labels[biome]];
      localStorage.setItem(Settings.BIOME_LIBRARY_KEY, JSON.stringify({ ...this.savedBiomePresets(), ...Object.fromEntries(selected), treeLabels }));
      return true;
    } catch {
      return false;
    }
  }

  private save(): void {
    try {
      localStorage.setItem(Settings.STORAGE_KEY, JSON.stringify({ ...this.snapshot(), biomeRoster: this.roster, treeLabels: this.labels, parkedTrees: this.parkedTrees }));
    } catch {
      /* storage may be unavailable */
    }
  }

  /** Read the current value of a setting. */
  get(key: string, fallback = 0): number {
    return this.map.get(key)?.value ?? fallback;
  }

  /** Notify renderers immediately; transient previews can opt out of saving. */
  set(key: string, value: number, persist = true): void {
    if (!this.map.has(key)) return;
    this.setSilent(key, value);
    this.revision++;
    this.onChange();
    if (persist) this.save();
  }

  /** Apply a group of values with one notification and persistence write. */
  apply(values: Readonly<Record<string, SettingValue>>, roster?: unknown, treeLabels?: unknown, parkedTrees?: unknown): void {
    this.roster = parseBiomeRoster(roster) ?? this.roster;
    this.labels = parseTreeLabels(treeLabels, BIOMES.length) ?? this.labels;
    if (parkedTrees !== undefined) this.parkedTrees = this.parseParkedTrees(parkedTrees);
    for (const [key, value] of Object.entries(values)) this.setSilent(key, value);
    this.revision++;
    this.onChange();
    this.save();
  }

  /** Refresh a control's displayed value (call when programmatically set). */
  refresh(): void {
    this.onChange();
  }
}

export const MAX_FLY_SPEED = 100_000;
export const MAX_TERRAIN_RANGE = 4;
export const DEFAULT_FOG_DENSITY = 0.0006;
export const DEFAULT_HORIZON_HAZE = 20;
export const DEFAULT_AIRBORNE_PARTICLES = 0.85;
export const MAX_AIRBORNE_PARTICLES = 10;
export const MAX_BIOME_PARTICLE_DENSITY = 60;

function contactSettings(tab: SettingTab, prefix: string, amount: number, rebound: number): SettingDef[] {
  return [
    { key: `${prefix}Contact`, tab, label: 'Contact displacement', min: 0, max: 1, step: 0.005, value: amount },
    { key: `${prefix}Rebound`, tab, label: 'Contact rebound (1/s)', min: 0, max: 12, step: 0.001,
      sliderStops: [0.2, 2], value: rebound },
  ];
}

const baseSettings = (): SettingDef[] => [
  { key: 'terrainSeed', tab: 'Terrain', label: 'World seed', min: 0, max: 999, step: 1, value: 0 },
  { key: 'biomesEnabled', tab: 'Terrain', label: 'Procedural biomes', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'biomeScale', tab: 'Terrain', label: 'Biome region size (m)', min: 120, max: 32000, step: 10, sliderStops: [800, 4800], value: 340 },
  { key: 'terrainAmplitude', tab: 'Terrain', label: 'Terrain height', min: 0, max: 320, step: 0.5, sliderStops: [20, 80], value: 7 },
  { key: 'featureScale', tab: 'Terrain', label: 'Foothill scale', min: 0.5, max: 6, step: 0.1, value: 1.6 },
  { key: 'detailAmount', tab: 'Terrain', label: 'Ground roughness', min: 0, max: 2, step: 0.05, value: 0.9 },
  { key: 'mountainHeight', tab: 'Terrain', label: 'Mountain height (m)', min: 0, max: 3200, step: 5, sliderStops: [400, 1200], value: 420 },
  { key: 'mountainScale', tab: 'Terrain', label: 'Range scale (m)', min: 240, max: 2400, step: 20, value: 760 },
  { key: 'mountainDensity', tab: 'Terrain', label: 'Range coverage', min: 0, max: 1, step: 0.01, value: 0.58 },
  { key: 'ridgeSharpness', tab: 'Terrain', label: 'Ridge sharpness', min: 0.75, max: 4, step: 0.05, value: 1.85 },
  { key: 'terrainWarp', tab: 'Terrain', label: 'Range meander', min: 0, max: 1.6, step: 0.05, value: 0.70 },
  { key: 'valleyDepth', tab: 'Terrain', label: 'Valley incision', min: 0, max: 1, step: 0.05, value: 0.45 },
  { key: 'cragStrength', tab: 'Terrain', label: 'Crag roughness', min: 0, max: 0.6, step: 0.01, value: 0.18 },
  { key: 'terrainRange', tab: 'Terrain', label: 'Render range', min: 0.25, max: MAX_TERRAIN_RANGE, step: 0.25, value: 1 },
  { key: 'waterEnabled', tab: 'Water', label: 'Generate water & shorelines', min: 0, max: 1, step: 1, toggle: true, value: 0 },
  { key: 'waterOcean', tab: 'Water', label: 'Ocean', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'waterRivers', tab: 'Water', label: 'Rivers', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'waterLakes', tab: 'Water', label: 'Lakes', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'waterLevel', tab: 'Water', label: 'Sea level (m)', min: -80, max: 160, step: 1, value: 12 },
  { key: 'waterIslandSpacing', tab: 'Water', label: 'Island scale (km)', min: 3.5, max: 14, step: 0.1, value: 7.2 },
  { key: 'waterLandScale', tab: 'Water', label: 'Island fullness (%)', min: 45, max: 300, step: 1, value: 94 },
  { key: 'waterRiverWidth', tab: 'Water', label: 'River width (m)', min: 30, max: 340, step: 5, value: 130 },
  { key: 'waterLakeRadius', tab: 'Water', label: 'Lake width radius (m)', min: 100, max: 850, step: 10, value: 360 },
  { key: 'waterGrade', tab: 'Water', label: 'River grade (%)', min: 0, max: 1, step: 0.05, value: 0.4 },
  { key: 'waterBeachWidth', tab: 'Water', label: 'Beach sand width (m)', min: 0, max: 100, step: 1, value: 30 },
  { key: 'waterBankWidth', tab: 'Water', label: 'River sand width (m)', min: 0, max: 60, step: 1, value: 12 },
  { key: 'waterBeachSand', tab: 'Water', label: 'Beach sand color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xcbbb94 },
  { key: 'waterRiverSand', tab: 'Water', label: 'River sand color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xa9987c },
  { key: 'waterBeachRelief', tab: 'Water', label: 'Beach sand relief (m)', min: 0, max: 0.25, step: 0.005, value: 0.074 },
  { key: 'waterBeachGrain', tab: 'Water', label: 'Beach sand texture scale', min: 0.25, max: 5, step: 0.05, value: 1.0 },
  { key: 'waterRiverRelief', tab: 'Water', label: 'River sand relief (m)', min: 0, max: 0.25, step: 0.005, value: 0.045 },
  { key: 'waterRiverGrain', tab: 'Water', label: 'River sand texture scale', min: 0.25, max: 5, step: 0.05, value: 1.45 },
  { key: 'waterOceanColor', tab: 'Water', label: 'Ocean tint', min: 0, max: 0xffffff, step: 1, color: true, value: 0x206276 },
  { key: 'waterInlandColor', tab: 'Water', label: 'River & lake tint', min: 0, max: 0xffffff, step: 1, color: true, value: 0x375e55 },
  { key: 'waterClarity', tab: 'Water', label: 'Clarity', min: 0, max: 1, step: 0.01, value: 0.67 },
  { key: 'waterWaves', tab: 'Water', label: 'Wave strength', min: 0, max: 2, step: 0.02, value: 0.68 },
  { key: 'waterWaveRelief', tab: 'Water', label: 'Wave displacement (m)', min: 0, max: 20, step: 0.025, sliderStops: [1, 5], value: 0.24 },
  { key: 'waterWakeStrength', tab: 'Water', label: 'Player ripples (%)', min: 0, max: 200, step: 5, value: 100 },
  { key: 'waterFlow', tab: 'Water', label: 'Flow speed (m/s)', min: 0, max: 6, step: 0.1, value: 1.6 },
  { key: 'waterFoam', tab: 'Water', label: 'Shore foam', min: 0, max: 1, step: 0.02, value: 0.52 },
  { key: 'waterSsr', tab: 'Water', label: 'Screen-space reflections', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'waterSsrStrength', tab: 'Water', label: 'Reflection strength (%)', min: 0, max: 100, step: 1, value: 85 },
  { key: 'waterSsrReach', tab: 'Water', label: 'Reflection reach (m)', min: 20, max: 50000, step: 10, sliderStops: [1500, 10000], value: 480 },
  { key: 'waterSsrSteps', tab: 'Water', label: 'Reflection steps', min: 6, max: 40, step: 1, value: 18 },
  { key: 'cloudsEnabled', tab: 'Clouds', label: 'Volumetric clouds', min: 0, max: 1, step: 1, toggle: true, value: 1 },
  { key: 'cloudCoverage', tab: 'Clouds', label: 'Coverage', min: 0, max: 1, step: 0.01, value: 0.52 },
  { key: 'cloudDensity', tab: 'Clouds', label: 'Density', min: 0, max: 2, step: 0.02, value: 0.94 },
  { key: 'cloudBase', tab: 'Clouds', label: 'Cloud base (m)', min: 500, max: 6000, step: 25, value: 1675 },
  { key: 'cloudThickness', tab: 'Clouds', label: 'Thickness (m)', min: 180, max: 3600, step: 20, value: 880 },
  { key: 'cloudScale', tab: 'Clouds', label: 'Blob size (m)', min: 400, max: 4800, step: 50, value: 1550 },
  { key: 'cloudWindInfluence', tab: 'Clouds', label: 'Wind influence (%)', min: 0, max: 400, step: 5, value: 100 },
  { key: 'cloudSteps', tab: 'Clouds', label: 'Volume steps', min: 8, max: 30, step: 1, value: 16 },
  { key: 'forestEnabled', tab: 'Terrain', label: 'Forest', min: 0, max: 1, step: 1, toggle: true, value: 0 },
  { key: 'forestDetailDistance', tab: 'Terrain', label: 'Individual/mesh tree reach (m)', min: 400, max: 10000, step: 50, value: 1800 },
  { key: 'forestDensity', tab: 'Trees', label: 'Forest density', min: 0, max: 1, step: 0.01, value: 0.88 },
  ...Array.from({ length: TREE_SLOTS }, (_, slot) => {
    const defaults = treeDefaults(slot < STARTER_TREE_COUNT ? slot : 0);
    const control = (field: TreeField, label: string, min: number, max: number, step: number, extra?: Partial<SettingDef>): SettingDef =>
      ({ key: treeRuleKey(slot, field), tab: 'Trees', label, min, max, step, value: defaults[field], ...extra });
    return [
      control('', 'Mix weight', 0, 100, 1),
      control('Enabled', 'Present in biome', 0, 1, 1, { toggle: true, value: Number(slot < 2) }),
      control('MinHeight', 'Minimum elevation (m; −100 = off)', -100, 6000, 25),
      control('MaxHeight', 'Maximum elevation (m)', 0, 6000, 25),
      control('FavorElevation', 'Favor above (m; 0 = off)', 0, 6000, 25, { sliderStops: [650, 1800] }),
      control('HeightScale', 'Height multiplier', 0.25, 3, 0.01),
      control('CrownScale', 'Width multiplier', 0.25, 2, 0.01),
      control('Thickness', 'Trunk and branch thickness', 0.3, 2.5, 0.05, { commitOnly: true }),
      control('Branches', 'Branch count', 0, 12, 1, { commitOnly: true }),
      control('BranchStart', 'Lowest branch (fraction of height)', 0.15, 0.70, 0.01, { commitOnly: true }),
      control('CrownTaper', 'Crown taper toward the top', 0, 1, 0.01, { commitOnly: true }),
      control('BranchRise', 'Branch rise / droop', -0.15, 0.20, 0.01, { commitOnly: true }),
      control('Bend', 'Trunk and branch bend', 0, 2, 0.05, { commitOnly: true }),
      control('Leaves', 'Leaf style', 0, LEAF_STYLES.length - 1, 1, { choices: LEAF_STYLES }),
      control('FoliageSize', 'Foliage fullness', 0.25, 1.4, 0.01, { commitOnly: true }),
      control('FoliageStretch', 'Foliage vertical stretch', 0.25, 1.2, 0.01, { commitOnly: true }),
      control('FoliageColor', 'Foliage color', 0, 0xffffff, 1, { color: true, commitOnly: true }),
      control('BarkColor', 'Bark color', 0, 0xffffff, 1, { color: true, commitOnly: true }),
      control('Seed', 'Shape seed', 0, 9999, 1, { commitOnly: true }),
      control('LeafRelief', 'Leaf extrusion (m)', 0, 5, 0.02),
      control('BarkRelief', 'Bark relief (m)', 0, 0.25, 0.01),
      control('ReliefDensity', 'Texture density (cells/m)', 1, 30, 0.5),
      control('ReliefShading', 'Relief shading', 0, 2, 0.05),
    ];
  }).flat(),
  { key: 'bushAmount', tab: 'Bushes', label: 'Bush density', min: 0, max: 1, step: 0.01, value: 0.30 },
  { key: 'bushScale', tab: 'Bushes', label: 'Bush size', min: 0.35, max: 2.2, step: 0.05, value: 1 },
  { key: 'bushColor', tab: 'Bushes', label: 'Bush color', min: 0, max: 0xffffff, step: 1, color: true, value: 0x3f6035 },
  { key: 'bushMaxSlope', tab: 'Bushes', label: 'Maximum slope (°)', min: 0, max: 75, step: 1, value: 42 },
  { key: 'bushLeafRelief', tab: 'Bushes', label: 'SSDM leaf extrusion (m)', min: 0, max: 5, step: 0.02, value: 2.0 },
  { key: 'bushReliefDensity', tab: 'Bushes', label: 'SSDM texture density (cells/m)', min: 1, max: 30, step: 0.5, value: 4.5 },
  { key: 'bushReliefShading', tab: 'Bushes', label: 'SSDM shading', min: 0, max: 2, step: 0.05, value: 1.45 },
  { key: 'litterAmount', tab: 'Litter', label: 'Ground litter density', min: 0, max: 1, step: 0.01, value: 0.55 },
  { key: 'litterRocks', tab: 'Litter', label: 'Rocks', min: 0, max: 1, step: 0.01, value: 0.55 },
  { key: 'litterSticks', tab: 'Litter', label: 'Sticks', min: 0, max: 1, step: 0.01, value: 0.38 },
  { key: 'litterScale', tab: 'Litter', label: 'Litter size', min: 0.35, max: 2, step: 0.05, value: 0.85 },
  { key: 'litterRockColor', tab: 'Litter', label: 'Rock color', min: 0, max: 0xffffff, step: 1, color: true, value: 0x77746c },
  { key: 'litterStickColor', tab: 'Litter', label: 'Stick color', min: 0, max: 0xffffff, step: 1, color: true, value: 0x574330 },
  { key: 'forestFloor', tab: 'Trees', label: 'Minimum planting elevation (m)', min: -100, max: 6000, step: 25, sliderStops: [250, 1800], value: -100 },
  { key: 'forestTreeline', tab: 'Trees', label: 'Forest treeline (m)', min: 200, max: 6000, step: 25, sliderStops: [800, 1800], value: 650 },
  { key: 'forestMaxSlope', tab: 'Trees', label: 'Maximum planting slope (°)', min: 0, max: 75, step: 1, value: 37 },
  { key: 'grassTint', tab: 'Grass', label: 'Grass tint', min: 0, max: 0xffffff, step: 1, color: true, value: 0x758657 },
  { key: 'grassAmount', tab: 'Grass', label: 'Grass coverage', min: 0, max: 1, step: 0.01, value: 0.85 },
  { key: 'grassDensity', tab: 'Grass', label: 'Foliage density', min: 2, max: 80, step: 1, value: 24 },
  { key: 'grassHeight', tab: 'Grass', label: 'Grass height (m)', min: 0, max: 1.5, step: 0.05, value: 0.35 },
  { key: 'grassVariation', tab: 'Grass', label: 'Height variation', min: 0, max: 0.75, step: 0.01, value: 0.29 },
  { key: 'grassStiffness', tab: 'Grass', label: 'Stiffness', min: 0.2, max: 5, step: 0.05, value: 1 },
  ...contactSettings('Grass', 'grass', 0.85, 2.8),
  { key: 'bumpStrength', tab: 'Grass', label: 'Foliage bump', min: 0, max: 3, step: 0.1, value: 1.1 },
  { key: 'fescueAmount', tab: 'Fescue', label: 'Fescue density', min: 0, max: 1, step: 0.01, value: 0.5 },
  { key: 'fescueHeight', tab: 'Fescue', label: 'Fescue height (m)', min: 0, max: 1.5, step: 0.01, value: 0.58 },
  { key: 'fescueVariation', tab: 'Fescue', label: 'Height variation', min: 0, max: 0.75, step: 0.01, value: 0.35 },
  { key: 'fescueStiffness', tab: 'Fescue', label: 'Stiffness', min: 0.2, max: 5, step: 0.05, value: 1.35 },
  ...contactSettings('Fescue', 'fescue', 0.7, 3.5),
  { key: 'tallGrassAmount', tab: 'Tall Grass', label: 'Tall grass density', min: 0, max: 1, step: 0.01, value: 0.38 },
  { key: 'tallGrassHeight', tab: 'Tall Grass', label: 'Tall grass height (m)', min: 0, max: 3, step: 0.01, value: 1.45 },
  { key: 'tallGrassVariation', tab: 'Tall Grass', label: 'Height variation', min: 0, max: 0.75, step: 0.01, value: 0.32 },
  { key: 'tallGrassStiffness', tab: 'Tall Grass', label: 'Stiffness', min: 0.2, max: 5, step: 0.05, value: 0.7 },
  ...contactSettings('Tall Grass', 'tallGrass', 0.95, 1.5),
  { key: 'wildflowerAmount', tab: 'Wildflowers', label: 'Wildflower density', min: 0, max: 1, step: 0.01, value: 0.34 },
  { key: 'wildflowerHeight', tab: 'Wildflowers', label: 'Wildflower height (m)', min: 0, max: 1.8, step: 0.01, value: 0.72 },
  { key: 'wildflowerVariation', tab: 'Wildflowers', label: 'Height variation', min: 0, max: 0.75, step: 0.01, value: 0.32 },
  { key: 'wildflowerStiffness', tab: 'Wildflowers', label: 'Stiffness', min: 0.2, max: 5, step: 0.05, value: 2.4 },
  ...contactSettings('Wildflowers', 'wildflower', 0.7, 2.1),
  { key: 'mushroomAmount', tab: 'Mushrooms', label: 'Mushroom density', min: 0, max: 1, step: 0.01, value: 0.30 },
  { key: 'mushroomHeight', tab: 'Mushrooms', label: 'Mushroom height (m)', min: 0.05, max: 0.8, step: 0.01, value: 0.28 },
  { key: 'mushroomVariation', tab: 'Mushrooms', label: 'Height variation', min: 0, max: 0.75, step: 0.01, value: 0.30 },
  { key: 'mushroomCapColor', tab: 'Mushrooms', label: 'Cap color', min: 0, max: 0xffffff, step: 1, color: true, value: 0x9a5238 },
  { key: 'mushroomStemColor', tab: 'Mushrooms', label: 'Stem color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xd8c8a6 },
  { key: 'particleDensity', tab: 'Particles', label: 'Density', min: 0, max: MAX_BIOME_PARTICLE_DENSITY, step: 0.05, value: 1 },
  { key: 'particleSize', tab: 'Particles', label: 'Size', min: 0.25, max: 4, step: 0.05, value: 1 },
  { key: 'particleOpacity', tab: 'Particles', label: 'Opacity', min: 0, max: 1, step: 0.05, value: 0.65 },
  { key: 'particleDrift', tab: 'Particles', label: 'Drift speed', min: 0, max: 4, step: 0.05, value: 1 },
  { key: 'particleColor', tab: 'Particles', label: 'Color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xf8e5bb },
  { key: 'snowLine', tab: 'Snow', label: 'Snowline (m)', min: 0, max: 6000, step: 5, sliderStops: [350, 1300], value: 235 },
  { key: 'snowSpread', tab: 'Snow', label: 'Snowline variation (m)', min: 0, max: 180, step: 5, value: 45 },
  { key: 'snowSlope', tab: 'Snow', label: 'Maximum snow slope (°)', min: 20, max: 85, step: 1, value: 58 },
  { key: 'snowCoverage', tab: 'Snow', label: 'Snow coverage', min: 0, max: 1, step: 0.01, value: 1 },
  { key: 'snowHeight', tab: 'Snow', label: 'Snow relief (m)', min: 0, max: 2, step: 0.01, value: 0.24 },
  { key: 'snowDensity', tab: 'Snow', label: 'Drift frequency', min: 0.25, max: 12, step: 0.25, value: 2 },
  { key: 'snowContrast', tab: 'Snow', label: 'Snow relief contrast', min: 0, max: 2, step: 0.05, value: 0.85 },
  ...contactSettings('Snow', 'snow', 0.9, 0.35),
  { key: 'rockSlope', tab: 'Stone', label: 'Stone exposure slope (°)', min: 12, max: 90, step: 1, value: 33 },
  { key: 'stoneHeight', tab: 'Stone', label: 'Stone relief (m)', min: 0, max: 2, step: 0.01, value: 0.24 },
  { key: 'stoneDensity', tab: 'Stone', label: 'Fracture frequency', min: 0.25, max: 16, step: 0.25, value: 2.5 },
  { key: 'stoneContrast', tab: 'Stone', label: 'Stone relief contrast', min: 0, max: 2, step: 0.05, value: 1 },
  { key: 'dirtExposure', tab: 'Dirt', label: 'Bare soil patches', min: 0, max: 1, step: 0.01, value: 0.07 },
  { key: 'dirtHeight', tab: 'Dirt', label: 'Dirt relief (m)', min: 0, max: 0.6, step: 0.005, value: 0.06 },
  { key: 'dirtDensity', tab: 'Dirt', label: 'Aggregate frequency', min: 1, max: 65, step: 1, value: 12 },
  { key: 'dirtContrast', tab: 'Dirt', label: 'Dirt relief contrast', min: 0, max: 2, step: 0.05, value: 0.80 },
  ...contactSettings('Dirt', 'dirt', 0.75, 0.15),
  { key: 'windSpeed', tab: 'Wind', label: 'Wind speed (m/s)', min: 0, max: 28, step: 0.5, value: 0 },
  { key: 'windDirection', tab: 'Wind', label: 'Blows toward (°)', min: 0, max: 360, step: 1, value: 65 },
  { key: 'windGust', tab: 'Wind', label: 'Gust strength', min: 0, max: 1.5, step: 0.05, value: 0.75 },
  { key: 'windGustScale', tab: 'Wind', label: 'Gust length (m)', min: 2, max: 90, step: 1, value: 23 },
  { key: 'windTurbulence', tab: 'Wind', label: 'Turbulence', min: 0, max: 1, step: 0.05, value: 0.55 },
  { key: 'windShear', tab: 'Wind', label: 'Near-ground shelter', min: 0, max: 1, step: 0.05, value: 0.65 },
  { key: 'windStiffness', tab: 'Wind', label: 'Global stiffness multiplier', min: 0.25, max: 3, step: 0.05, value: 1 },
  { key: 'distantWind', tab: 'Wind', label: 'Distant wind emphasis', min: 0, max: 5, step: 0.05, value: 2 },
  { key: 'windFlutter', tab: 'Wind', label: 'Blade flutter', min: 0, max: 1, step: 0.05, value: 0.45 },
  { key: 'fogDensity', tab: 'View', label: 'Atmospheric haze', min: 0, max: 0.02, step: 0.000001,
    sliderStops: [0.0002, 0.002], value: DEFAULT_FOG_DENSITY },
  { key: 'horizonHaze', tab: 'View', label: 'Horizon haze (%)', min: 0, max: 100, step: 1, value: DEFAULT_HORIZON_HAZE },
  { key: 'globalFogColor', tab: 'View', label: 'Ocean / airborne fog color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xbcd2e6 },
  { key: 'fogColor', tab: 'Fog', label: 'Distance fog color', min: 0, max: 0xffffff, step: 1, color: true, value: 0xbcd2e6 },
  { key: 'fogStrength', tab: 'Fog', label: 'Distance fog strength (multiplier)', min: 0, max: 2, step: 0.01, value: 1 },
  { key: 'airborneParticles', tab: 'View', label: 'Airborne particles', min: 0, max: MAX_AIRBORNE_PARTICLES, step: 0.05, value: DEFAULT_AIRBORNE_PARTICLES },
  { key: 'walkSpeed', tab: 'Player', label: 'Walk speed (m/s)', min: 0.5, max: 32, step: 0.05, value: 3.6 },
  { key: 'flySpeed', tab: 'Player', label: 'Fly speed (m/s)', min: 1, max: MAX_FLY_SPEED, step: 1,
    sliderStops: [100, 2000, 20000], value: 16 },
  { key: 'jumpHeight', tab: 'Player', label: 'Jump height (m)', min: 0, max: 12, step: 0.05, value: 1.2 },
  { key: 'collisionRadius', tab: 'Player', label: 'Capsule radius (m)', min: 0.15, max: 2, step: 0.05, value: 0.35 },
  { key: 'collisionHeight', tab: 'Player', label: 'Capsule height (m)', min: 0.6, max: 5, step: 0.05, value: 1.8 },
  { key: 'cameraFov', tab: 'Player', label: 'Camera FOV (°)', min: 25, max: 125, step: 1, value: 60 },
  { key: 'thirdPerson', tab: 'Player', label: 'Third person (T)', min: 0, max: 1, step: 1, toggle: true, value: 0 },
  { key: 'playerDebug', tab: 'Player', label: 'Debug capsule', min: 0, max: 1, step: 1, toggle: true, value: 0 },
  { key: 'presentationMode', tab: 'View', label: 'Mode', min: 0, max: PRESENTATION_MODES.length - 1, step: 1, value: 2,
    choices: PRESENTATION_MODES.map(cadence => cadence === 0 ? 'Base unwarped' : cadence === 1 ? 'Warp only' : `${cadence}× frame gen + warp`) },
  { key: 'frameGenPrediction', tab: 'View', label: 'Frame gen prediction (%)', min: 0, max: 100, step: 1, value: 100 },
  { key: 'presentationOverscan', tab: 'View', label: 'Warp overscan (%)', min: 0, max: 25, step: 1, value: 20 },
  { key: 'presentationDrawAhead', tab: 'View', label: 'Draw-ahead (ms)', min: 0, max: 30, step: 1, value: 0 },
  { key: 'gridCell', tab: 'View', label: 'Screen grid (px)', min: 1, max: 8, step: 1, value: 1 },
  { key: 'renderScale', tab: 'View', label: 'Render resolution (%)', min: 50, max: 100, step: 5, value: 100 },
  { key: 'distantRenderScale', tab: 'View', label: 'Farthest render scale (%)', min: 40, max: 100, step: 5, value: 100 },
  { key: 'distantRenderStart', tab: 'View', label: 'Downscaling starts at (m)', min: 200, max: 6000, step: 100, value: 1000 },
  { key: 'distantRenderEnd', tab: 'View', label: 'Farthest scale reached at (m)', min: 400, max: 16000, step: 100, value: 6000 },
  { key: 'ssdmRange', tab: 'View', label: 'SSDM range (m; 0 = no fade)', min: 0, max: 3000, step: 25, value: 700 },
  { key: 'globalDistantRelief', tab: 'View', label: 'Global SSDM height boost', min: 0, max: 200, step: 0.05,
    sliderStops: [4, 20], value: 1 },
  { key: 'sunAzimuth', tab: 'View', label: 'Sun azimuth (° from north)', min: 0, max: 360, step: 1, value: 35 },
  { key: 'sunElevation', tab: 'View', label: 'Sun elevation (° above horizon)', min: -18, max: 90, step: 1, value: 55 },
  { key: 'sunShadows', tab: 'View', label: 'Sun shadows', min: 0, max: 1, step: 1, value: 1, toggle: true },
  { key: 'sunShadowQuality', tab: 'View', label: 'Shadow quality', min: 0, max: 2, step: 1, value: 1, choices: ['Economy', 'Balanced', 'High'] },
  { key: 'sunShadowStrength', tab: 'View', label: 'Shadow strength (%)', min: 0, max: 200, step: 5, value: 150 },
  { key: 'sunShadowRange', tab: 'View', label: 'Local shadow reach (m)', min: 100, max: 500, step: 5, value: 235 },
  { key: 'sunShadowTrees', tab: 'View', label: 'Trees cast shadows', min: 0, max: 1, step: 1, value: 1, toggle: true },
  { key: 'sunShadowTerrain', tab: 'View', label: 'Distant terrain shadows', min: 0, max: 1, step: 1, value: 1, toggle: true },
  { key: 'sunShafts', tab: 'View', label: 'Light shaft strength', min: 0, max: 2, step: 0.05, value: 0.7 },
];

/** Default world and per-biome settings. */
export const DEFAULT_SETTINGS = (): SettingDef[] => {
  const base = baseSettings();
  const scoped = base.filter((def) => BIOME_TABS.some((tab) => tab === def.tab));
  for (const def of scoped) def.biome = 0; // Keep legacy Meadow setting keys.
  return [...base, ...BIOMES.flatMap(({ settings }, biome) => biome === 0 ? [] : scoped.map((def) => ({
    ...def, biome, key: biomeSettingKey(biome, def.key), value: (settings as Readonly<Record<string, number>>)[def.key] ?? def.value,
  })))];
};