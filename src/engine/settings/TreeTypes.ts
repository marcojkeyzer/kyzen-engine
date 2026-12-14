// Keep the first three prefixes stable for older scenes. These are initially
// populated profiles, not generator modes.
const STARTER_TREES = [
  { key: 'Broadleaf', label: 'Broadleaf', weight: 80, height: 1, width: 1, branches: 5, bend: 1,
    start: 0.43, taper: 0.30, rise: 0.16, fullness: 1, stretch: 0.58, leaves: 0, foliage: 0x406734, bark: 0x685542 },
  { key: 'Pine', label: 'Pine', weight: 12, height: 1.18, width: 0.74, branches: 9, bend: 0,
    start: 0.22, taper: 0.88, rise: -0.06, fullness: 1.15, stretch: 0.68, leaves: 3, foliage: 0x38543a, bark: 0x5d4e42 },
  { key: 'Birch', label: 'Birch', weight: 8, height: 1.09, width: 0.88, branches: 5, bend: 1,
    start: 0.44, taper: 0.32, rise: 0.17, fullness: 0.9, stretch: 0.93, leaves: 0, foliage: 0x5b793b, bark: 0xb5a895 },
] as const;
export const STARTER_TREE_COUNT = STARTER_TREES.length;

// 8 biomes × 6 profiles × 5 views fits the WebGL2 minimum of 256 array layers.
export const TREE_SLOTS = 6;
export const LEAF_STYLES = ['Lobed', 'Rounded', 'Pointed', 'Needles', 'Fan', 'Bare'] as const;
export const TREE_RELIEF_FIELDS = ['LeafRelief', 'BarkRelief', 'ReliefDensity', 'ReliefShading'] as const;
export const TREE_RULE_FIELDS = ['', 'Enabled', 'MinHeight', 'MaxHeight', 'FavorElevation', 'HeightScale', 'CrownScale',
  'Branches', 'Bend', 'Leaves', 'Thickness', 'Seed', 'BranchStart', 'CrownTaper', 'BranchRise',
  'FoliageSize', 'FoliageStretch', 'FoliageColor', 'BarkColor', ...TREE_RELIEF_FIELDS] as const;
export type TreeField = typeof TREE_RULE_FIELDS[number];

export function treeRuleKey(slot: number, field: TreeField | 'Template'): string {
  if (slot === 1 && field === 'FavorElevation') return 'treePineElevation';
  return `tree${STARTER_TREES[slot]?.key ?? `Custom${slot - STARTER_TREE_COUNT + 1}`}${field}`;
}

export function treeDefaults(starter = 0): Record<TreeField, number> {
  const type = STARTER_TREES[starter] ?? STARTER_TREES[0];
  return { '': type.weight, Enabled: 1, MinHeight: -100, MaxHeight: 6000, FavorElevation: 0,
    HeightScale: type.height, CrownScale: type.width, Branches: type.branches, Bend: type.bend, Leaves: type.leaves,
    Thickness: 1, Seed: 7385 + starter * 41, BranchStart: type.start, CrownTaper: type.taper, BranchRise: type.rise,
    FoliageSize: type.fullness, FoliageStretch: type.stretch, FoliageColor: type.foliage, BarkColor: type.bark,
    LeafRelief: 0.78, BarkRelief: 0.07, ReliefDensity: 11, ReliefShading: 1.25 };
}

export interface TreeShape {
  branches: number;
  bend: number;
  leaves: number;
  thickness: number;
  seed: number;
  branchStart: number;
  crownTaper: number;
  branchRise: number;
  foliageSize: number;
  foliageStretch: number;
  foliageColor: number;
  barkColor: number;
}

export function defaultTreeLabels(biomeCount: number): string[][] {
  return Array.from({ length: biomeCount }, () => Array.from({ length: TREE_SLOTS }, (_, slot) => cleanTreeLabel('', slot)));
}

export function cleanTreeLabel(value: unknown, slot: number): string {
  return (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 40) : '') || STARTER_TREES[slot]?.label || 'Custom tree';
}

export function parseTreeLabels(value: unknown, biomeCount: number): string[][] | undefined {
  if (!Array.isArray(value)) return;
  return Array.from({ length: biomeCount }, (_, i) => Array.from({ length: TREE_SLOTS }, (_, j) => cleanTreeLabel(value[i]?.[j], j)));
}
