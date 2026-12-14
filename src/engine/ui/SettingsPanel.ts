import { BIOMES, BIOME_TABS } from '../settings/Biomes';
import { TREE_RELIEF_FIELDS, TREE_RULE_FIELDS, TREE_SLOTS, treeRuleKey, type TreeField } from '../settings/TreeTypes';
import type { SettingDef, Settings } from '../settings/Settings';
import { createDialog, dialogActions, openColorEditor } from './ColorEditor';

type ControlWrite = (value: number, persist?: boolean) => void;

interface PresetAction {
  id: string;
  label: string;
  apply(): void;
}

interface CustomPresetActions {
  hasSaved(): boolean;
  save(): boolean;
  load(): boolean;
}

interface SceneLibraryActions {
  list(): string[];
  add(name: string): string | null;
  save(name: string): boolean;
  load(name: string): boolean;
  remove(name: string): boolean;
}

/** Small inline minus/plus icons for the collapse button. */
const MINUS_ICON =
  '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const TYPE_CONTROLS = new Set(Array.from({ length: TREE_SLOTS }, (_, slot) => TREE_RULE_FIELDS.map((field) => treeRuleKey(slot, field))).flat());
const SUN_CONTROLS = new Set(['sunAzimuth', 'sunElevation', 'sunShadows', 'sunShadowQuality', 'sunShadowStrength',
  'sunShadowRange', 'sunShadowTrees', 'sunShadowTerrain', 'sunShafts']);
const PLUS_ICON =
  '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8M6 2v8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

/**
 * Settings panel (D5). Collapsible via a header [–]/[+] button. Holds the
 * controls hint (moved here so it doesn't overlay the toolbar) and an FPS
 * readout updated each frame through setFps().
 */
export class SettingsPanel {
  readonly el: HTMLElement;

  private readonly body: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly fpsValue: HTMLSpanElement;
  private readonly speedValue: HTMLSpanElement;
  private readonly syncControls = new Map<string, () => void>();
  private readonly tabRoot = document.createElement('div');
  private activeTabId = 'terrain';
  private treePanel?: HTMLElement;
  private rosterSignature = '';

  constructor(private readonly settings: Settings, presets: readonly PresetAction[] = [], custom?: CustomPresetActions,
              library?: SceneLibraryActions) {
    this.el = document.createElement('div');
    this.el.className = 'kyzen-settings';

    const header = document.createElement('div');
    header.className = 'kyzen-settings-header';

    const title = document.createElement('span');
    title.textContent = '⚙ Kyzen';
    header.appendChild(title);

    this.toggle = document.createElement('button');
    this.toggle.className = 'kyzen-settings-toggle';
    this.toggle.innerHTML = MINUS_ICON;
    this.toggle.setAttribute('aria-label', 'Collapse panel');
    this.toggle.addEventListener('click', () => this.toggleCollapsed());
    header.appendChild(this.toggle);

    this.el.appendChild(header);

    this.body = document.createElement('div');
    this.body.className = 'kyzen-settings-body';

    // FPS + fly speed readout.
    const statsRow = document.createElement('div');
    statsRow.className = 'kyzen-stats-row';

    const fpsLabel = document.createElement('span');
    fpsLabel.textContent = 'FPS';
    this.fpsValue = document.createElement('span');
    this.fpsValue.className = 'kyzen-stat';
    this.fpsValue.textContent = '—';
    statsRow.appendChild(fpsLabel);
    statsRow.appendChild(this.fpsValue);

    const speedLabel = document.createElement('span');
    speedLabel.textContent = 'Speed';
    this.speedValue = document.createElement('span');
    this.speedValue.className = 'kyzen-stat';
    this.speedValue.textContent = '—';
    statsRow.appendChild(speedLabel);
    statsRow.appendChild(this.speedValue);

    this.body.appendChild(statsRow);

    // Controls hint (moved out of the bottom-left so it doesn't overlay UI).
    const hint = document.createElement('div');
    hint.className = 'kyzen-hint';
    hint.innerHTML =
      '<b>Controls:</b> Drag to look · WASD move · F fly/walk · T third person · Shift sprint · Space jump/up · Ctrl fly down · Scroll fly speed';
    this.body.appendChild(hint);

    if (presets.length) this.body.appendChild(this.buildPresets(presets));
    if (custom) this.body.appendChild(this.buildCustomPreset(custom));
    if (library) this.body.appendChild(this.buildSceneLibrary(library));
    this.tabRoot.className = 'kyzen-tab-root';
    this.body.append(this.tabRoot);
    this.buildTabs();
    this.el.appendChild(this.body);
  }

  /** Update the FPS readout (call once per frame). */
  setFps(fps: number): void {
    this.fpsValue.textContent = fps.toFixed(0);
  }

  /** Update the fly-speed readout (call when speed changes). */
  setSpeed(speed: number): void {
    this.speedValue.textContent = speed.toFixed(0);
  }

  refreshSetting(key: string): void { this.syncControls.get(key)?.(); }

  private toggleCollapsed(): void {
    const collapsed = this.el.classList.toggle('collapsed');
    this.toggle.innerHTML = collapsed ? PLUS_ICON : MINUS_ICON;
    this.toggle.setAttribute('aria-label', collapsed ? 'Expand panel' : 'Collapse panel');
  }

  private buildPresets(presets: readonly PresetAction[]): HTMLElement {
    const group = document.createElement('fieldset');
    group.className = 'kyzen-presets';
    const legend = document.createElement('legend');
    legend.textContent = 'Scene presets';
    group.appendChild(legend);
    for (const preset of presets) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kyzen-preset';
      button.dataset.viewPreset = preset.id;
      button.textContent = preset.label;
      button.addEventListener('click', () => {
        preset.apply();
        this.syncSettings();
      });
      group.appendChild(button);
    }
    return group;
  }

  private buildSunControls(): HTMLElement {
    const group = document.createElement('fieldset');
    group.className = 'kyzen-presets';
    const legend = document.createElement('legend');
    legend.textContent = 'Sun position';
    group.append(legend);
    for (const { name, azimuth, elevation } of [
      { name: 'Sunrise', azimuth: 90, elevation: 7 },
      { name: 'Midday', azimuth: 180, elevation: 65 },
      { name: 'Sunset', azimuth: 270, elevation: 7 },
      { name: 'Dusk', azimuth: 270, elevation: -5 },
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kyzen-preset';
      button.dataset.sunPreset = name.toLowerCase();
      button.textContent = name;
      button.addEventListener('click', () => {
        this.settings.set('sunAzimuth', azimuth);
        this.settings.set('sunElevation', elevation);
        this.refreshSetting('sunAzimuth');
        this.refreshSetting('sunElevation');
      });
      group.append(button);
    }
    const controls = document.createElement('div');
    controls.className = 'kyzen-sun-controls';
    for (const def of this.settings.defs) {
      if (SUN_CONTROLS.has(def.key)) controls.append(this.buildControl(def));
    }
    group.append(controls);
    return group;
  }

  private buildCustomPreset(custom: CustomPresetActions): HTMLElement {
    const group = document.createElement('fieldset');
    group.className = 'kyzen-presets';
    const legend = document.createElement('legend');
    legend.textContent = 'Custom preset';

    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'kyzen-preset';
    save.dataset.customPreset = 'save';
    save.textContent = 'Save';
    save.setAttribute('aria-label', 'Save custom preset');
    save.title = 'Save current settings and camera, replacing the previous custom preset';

    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'kyzen-preset';
    load.dataset.customPreset = 'load';
    load.textContent = 'Load';
    load.setAttribute('aria-label', 'Load custom preset');
    load.title = 'Restore saved settings and camera';
    load.disabled = !custom.hasSaved();

    const status = document.createElement('div');
    status.className = 'kyzen-preset-status';
    status.setAttribute('role', 'status');
    status.textContent = load.disabled ? 'No custom preset saved.' : 'Custom preset ready.';
    save.addEventListener('click', () => {
      if (custom.save()) {
        load.disabled = false;
        status.textContent = 'Custom preset saved.';
      } else {
        status.textContent = 'Could not save: browser storage is unavailable.';
      }
    });
    load.addEventListener('click', () => {
      if (custom.load()) {
        this.syncSettings();
        status.textContent = 'Custom preset loaded.';
      } else {
        load.disabled = true;
        status.textContent = 'Custom preset is unavailable.';
      }
    });

    group.append(legend, save, load, status);
    return group;
  }

  private buildSceneLibrary(library: SceneLibraryActions): HTMLElement {
    const group = document.createElement('details');
    group.className = 'kyzen-scene-library';
    group.dataset.sceneLibrary = '';
    const heading = document.createElement('summary');
    heading.textContent = 'Manage named scene presets';
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Named scene');
    const status = document.createElement('div');
    status.className = 'kyzen-preset-status';
    status.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'kyzen-biome-actions';
    const button = (action: string, label: string, run: () => void) => {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'kyzen-preset';
      control.dataset.sceneAction = action;
      control.textContent = label;
      control.addEventListener('click', run);
      actions.append(control);
      return control;
    };
    const refresh = (preferred = select.value) => {
      const names = library.list();
      select.replaceChildren(...names.map((name) => new Option(name)));
      if (names.includes(preferred)) select.value = preferred;
      if (!names.length) select.add(new Option('No saved scenes', ''));
      select.disabled = save.disabled = load.disabled = remove.disabled = !names.length;
    };
    button('add', 'Add', () => {
      const { dialog, form } = createDialog('Add scene preset');
      dialog.dataset.sceneEditor = '';
      const name = document.createElement('input');
      name.name = 'sceneName';
      name.maxLength = 40;
      name.required = true;
      const row = document.createElement('label');
      row.append('Scene name', name);
      const error = document.createElement('span');
      error.setAttribute('role', 'status');
      form.append(row, error, dialogActions(dialog, 'Save new scene').actions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const saved = library.add(name.value);
        if (!saved) { error.textContent = 'Use a unique name and make sure browser storage is available.'; return; }
        dialog.close();
        refresh(saved);
        status.textContent = 'Scene added.';
      });
      dialog.showModal();
    });
    const save = button('save', 'Save', () => { status.textContent = library.save(select.value) ? 'Scene updated.' : 'Could not save scene.'; });
    const load = button('load', 'Load', () => {
      if (library.load(select.value)) {
        this.syncSettings();
        status.textContent = 'Scene loaded.';
      } else status.textContent = 'Could not load scene.';
    });
    const remove = button('remove', 'Remove', () => {
      if (library.remove(select.value)) {
        refresh();
        status.textContent = 'Scene removed.';
      } else status.textContent = 'Could not remove scene.';
    });
    group.append(heading, select, actions, status);
    refresh();
    return group;
  }

  private syncSettings(): void {
    if (this.rosterSignature !== JSON.stringify(this.settings.biomes)) this.buildTabs();
    else {
      for (const sync of this.syncControls.values()) sync();
      this.refreshTreePanel();
    }
  }

  private buildTabs(preferredId = this.activeTabId): void {
    this.syncControls.clear();
    this.rosterSignature = JSON.stringify(this.settings.biomes);
    const list = document.createElement('div');
    list.className = 'kyzen-tabs';
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', 'Settings categories');
    const items = [
      { id: 'terrain', name: 'Terrain', biome: -1 },
      { id: 'water', name: 'Water', biome: -1 },
      { id: 'clouds', name: 'Clouds', biome: -1 },
      { id: 'trees', name: 'Trees', biome: -1 },
      ...this.settings.biomes.flatMap(({ active, label }, biome) => active ? [{ id: `biome-${BIOMES[biome].id}`, name: label, biome }] : []),
      { id: 'player', name: 'Player', biome: -1 },
      { id: 'view', name: 'View', biome: -1 },
    ];
    const groups = items.map(({ id, name, biome }) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = `kyzen-tab-${id}`;
      tab.dataset.settingsTab = name;
      tab.textContent = name;
      tab.setAttribute('role', 'tab');
      const panel = document.createElement('section');
      panel.id = `kyzen-panel-${id}`;
      panel.className = 'kyzen-tab-panel';
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      tab.setAttribute('aria-controls', panel.id);
      if (biome >= 0) this.buildBiome(panel, biome);
      else if (id === 'trees') {
        this.treePanel = panel;
        this.refreshTreePanel();
      } else {
        if (id === 'clouds') {
          const note = document.createElement('p');
          note.className = 'kyzen-biome-description';
          note.textContent = `Clouds drift with the prevailing wind from ${this.settings.biomes[this.settings.fallbackBiome].label}.`;
          panel.append(note);
        }
        if (name === 'View') panel.appendChild(this.buildSunControls());
        for (const def of this.settings.defs) {
          if (def.tab === name && def.biome === undefined && !SUN_CONTROLS.has(def.key)) panel.appendChild(this.buildControl(def));
        }
      }
      list.appendChild(tab);
      return { tab, panel };
    });
    const select = (index: number) => {
      this.activeTabId = items[index].id;
      groups.forEach(({ tab, panel }, i) => {
        const active = i === index;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        panel.hidden = !active;
      });
    };
    groups.forEach(({ tab }, i) => {
      tab.addEventListener('click', () => select(i));
      tab.addEventListener('keydown', (event) => {
        const count = groups.length;
        const next = event.key === 'ArrowLeft' ? (i + count - 1) % count
          : event.key === 'ArrowRight' ? (i + 1) % count
          : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        event.stopPropagation(); // stays in the tabs, doesn't steer the camera
        select(next);
        groups[next].tab.focus();
      });
    });
    select(Math.max(0, items.findIndex(({ id }) => id === preferredId)));
    const add = document.createElement('button');
    add.className = 'kyzen-preset';
    add.type = 'button';
    add.dataset.addBiome = '';
    add.textContent = '+ Add biome';
    add.disabled = !this.settings.canAddBiome;
    add.title = add.disabled ? `Maximum of ${BIOMES.length} active biomes` : 'Create a biome using an existing profile as a template';
    add.addEventListener('click', () => this.openAddBiome(items.find(({ id }) => id === this.activeTabId)?.biome ?? -1));
    this.tabRoot.replaceChildren(list, add, ...groups.map(({ panel }) => panel));
  }

  private openAddBiome(template: number): void {
    const { dialog, form } = createDialog('Add biome');
    dialog.dataset.biomeEditor = '';
    const name = document.createElement('input');
    name.name = 'biomeName';
    name.maxLength = 32;
    name.placeholder = 'Custom biome name';
    const nameRow = document.createElement('label');
    nameRow.append('Name', name);
    const source = document.createElement('select');
    source.name = 'biomeTemplate';
    this.settings.biomes.forEach(({ active, label }, i) => { if (active) source.add(new Option(label, String(i))); });
    source.value = String(template >= 0 ? template : this.settings.fallbackBiome);
    const sourceRow = document.createElement('label');
    sourceRow.append('Copy settings and climate from', source);
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    form.append(nameRow, sourceRow, status, dialogActions(dialog, 'Add biome').actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const slot = this.settings.addBiome(name.value, Number(source.value));
      if (slot === null) {
        status.textContent = 'Choose a unique biome name and an available slot.';
        return;
      }
      dialog.close();
      this.buildTabs(`biome-${BIOMES[slot].id}`);
      this.tabRoot.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
    dialog.showModal();
  }

  private buildBiome(panel: HTMLElement, biome: number): void {
    const definition = BIOMES[biome];
    const description = document.createElement('p');
    description.className = 'kyzen-biome-description';
    description.textContent = BIOMES[this.settings.biomes[biome].climate].description;
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'kyzen-preset';
    save.dataset.saveBiome = definition.id;
    save.textContent = 'Save biome preset';
    const status = document.createElement('span');
    status.className = 'kyzen-preset-status';
    status.setAttribute('role', 'status');
    save.addEventListener('click', () => {
      status.textContent = this.settings.saveBiomePreset(biome) ? 'Saved as the biome default.' : 'Could not save biome preset.';
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'kyzen-preset';
    remove.dataset.removeBiome = definition.id;
    remove.textContent = 'Remove biome';
    remove.disabled = !this.settings.canRemoveBiome;
    remove.title = remove.disabled ? 'At least one biome is required' : 'Remove this biome from the world';
    remove.addEventListener('click', () => {
      if (!this.settings.removeBiome(biome)) return;
      this.buildTabs(`biome-${BIOMES[this.settings.fallbackBiome].id}`);
      this.tabRoot.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
    const actions = document.createElement('div');
    actions.className = 'kyzen-biome-actions';
    actions.append(save, remove);
    panel.append(description, actions, status);
    for (const tab of BIOME_TABS) {
      const section = document.createElement('details');
      section.className = 'kyzen-biome-section';
      section.dataset.biomeSection = tab;
      section.open = tab === 'Grass';
      const heading = document.createElement('summary');
      heading.textContent = tab === 'Trees' ? 'Forest' : tab;
      section.append(heading);
      const controls = this.settings.defs.filter((def) => def.tab === tab && def.biome === biome &&
        (tab !== 'Trees' || !TYPE_CONTROLS.has(def.key.replace(/^.*\./, ''))));
      const copySection = this.biomeCopyButton(biome, heading.textContent, controls, status, 'Copy section…');
      copySection.classList.add('kyzen-copy-section');
      copySection.dataset.copyBiomeSection = tab;
      section.append(copySection);
      for (const def of controls) {
        const row = document.createElement('div');
        row.className = 'kyzen-biome-setting';
        const copy = this.biomeCopyButton(biome, def.label, [def], status, 'Copy');
        copy.dataset.copyBiomeSetting = def.key;
        row.append(this.buildControl(def), copy);
        section.append(row);
      }
      panel.append(section);
    }
  }

  private refreshTreePanel(focusName?: string, focusBiome?: number): void {
    const panel = this.treePanel;
    if (!panel) return;
    const expanded = new Set(Array.from(panel.querySelectorAll<HTMLDetailsElement>('details[data-tree-profile][open]'), row => row.dataset.treeProfile));
    const note = document.createElement('p');
    note.className = 'kyzen-biome-description';
    note.textContent = `Choose where each tree spawns. A biome supports up to ${TREE_SLOTS} profiles. Unchecked trees are kept in the library.`;
    const button = (text: string) => {
      const el = document.createElement('button');
      el.type = 'button'; el.className = 'kyzen-preset'; el.textContent = text;
      return el;
    };
    const add = button('+ Add tree');
    add.dataset.addTree = '';
    add.addEventListener('click', () => {
      const name = this.settings.addTreeProfile();
      if (name) this.refreshTreePanel(name);
    });
    panel.replaceChildren(note, add);
    const fieldOrder: TreeField[] = ['HeightScale', 'CrownScale', 'Thickness', 'Branches', 'BranchStart', 'CrownTaper', 'BranchRise', 'Bend',
      'Leaves', 'FoliageSize', 'FoliageStretch', 'FoliageColor', 'BarkColor', 'Seed', '', 'MinHeight', 'MaxHeight', 'FavorElevation'];
    for (const profile of this.settings.treeProfiles()) {
      const row = document.createElement('details');
      row.className = 'kyzen-biome-section';
      row.dataset.treeProfile = profile.name;
      row.open = expanded.has(profile.name) || profile.name === focusName;
      const title = document.createElement('summary');
      title.textContent = profile.name;
      const name = document.createElement('input');
      name.maxLength = 40; name.value = profile.name; name.dataset.treeName = '';
      name.addEventListener('change', () => {
        name.value = title.textContent = this.settings.nameTreeProfile(profile, name.value);
        row.dataset.treeProfile = profile.name;
      });
      const nameRow = document.createElement('label');
      nameRow.className = 'kyzen-tree-actions';
      nameRow.append('Name', name);
      const checklist = document.createElement('fieldset');
      checklist.className = 'kyzen-biome-targets';
      const legend = document.createElement('legend');
      legend.textContent = 'Spawns in';
      checklist.append(legend);
      let focus: HTMLElement = name;
      this.settings.biomes.forEach(({ active, label }, biome) => {
        if (!active) return;
        const item = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox'; check.dataset.treeBiome = String(biome);
        check.checked = profile.assignments.some(ref => ref.biome === biome);
        check.disabled = !check.checked && !this.settings.hasTreeRoom(biome);
        check.addEventListener('change', () => {
          this.settings.assignTreeProfile(profile, biome, check.checked);
          this.refreshTreePanel(profile.name, biome);
        });
        if (biome === focusBiome) focus = check;
        item.append(check, check.disabled ? `${label} (full)` : label);
        checklist.append(item);
      });
      row.append(title, nameRow, checklist);
      const control = (field: TreeField) => {
        const key = treeRuleKey(0, field);
        const def = this.settings.defs.find(def => def.key === key)!;
        const copy = { ...def, value: profile.values[field] };
        const el = this.buildControl(copy, (value, persist) => { copy.value = this.settings.setTreeProfileField(profile, field, value, persist); });
        el.dataset.treeField = field;
        return el;
      };
      row.append(...fieldOrder.map(control));
      const relief = document.createElement('details');
      relief.className = 'kyzen-biome-section';
      relief.dataset.treeRelief = '';
      const reliefTitle = document.createElement('summary');
      reliefTitle.textContent = 'SSDM texture';
      relief.append(reliefTitle, ...TREE_RELIEF_FIELDS.map(control));
      const actions = document.createElement('div');
      actions.className = 'kyzen-tree-actions';
      const randomize = button('Randomize');
      randomize.dataset.randomizeTree = '';
      randomize.title = 'Randomize this tree shape, colour and seed';
      randomize.addEventListener('click', () => {
        this.settings.randomizeTreeProfile(profile);
        this.refreshTreePanel(profile.name, focusBiome);
      });
      const copy = button('Duplicate tree');
      copy.dataset.duplicateTree = '';
      copy.addEventListener('click', () => {
        const newName = this.settings.addTreeProfile(profile);
        if (newName) this.refreshTreePanel(newName);
      });
      const remove = button('− Remove tree');
      remove.dataset.removeTree = '';
      remove.addEventListener('click', () => {
        this.settings.removeTreeProfile(profile);
        this.refreshTreePanel();
        panel.querySelector<HTMLButtonElement>('[data-add-tree]')?.focus();
      });
      actions.append(randomize, copy, remove);
      row.append(relief, actions);
      panel.append(row);
      if (profile.name === focusName) focus.focus();
    }
  }

  private biomeCopyButton(source: number, label: string, controls: readonly SettingDef[], status: HTMLElement, text: string, includeTreeProfiles = false): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'kyzen-preset';
    button.textContent = text;
    button.setAttribute('aria-label', `Copy ${label} to other biomes`);
    button.setAttribute('aria-haspopup', 'dialog');
    button.disabled = !this.settings.canRemoveBiome;
    button.title = button.disabled ? 'Add another biome to copy settings' : 'Copy to other biomes';
    button.addEventListener('click', () => this.openBiomeCopy(source, label, status,
      (selected) => this.settings.copyBiomeSettings(source, selected, controls.map(({ key }) => key), includeTreeProfiles),
      includeTreeProfiles ? 'This replaces the target tree profiles.' : ''));
    return button;
  }

  private openBiomeCopy(source: number, label: string, status: HTMLElement, copy: (selected: number[]) => number,
                        description: string, isFull: (slot: number) => boolean = () => false): void {
    const { dialog, form } = createDialog(`Copy ${label} to other biomes`);
    dialog.dataset.biomeCopy = '';
    const hint = document.createElement('p');
    hint.className = 'kyzen-biome-description';
    hint.textContent = [`Copy from ${this.settings.biomes[source].label}.`, description,
      "To update a target's default, save its biome preset afterward."].filter(Boolean).join(' ');
    const group = document.createElement('fieldset');
    group.className = 'kyzen-biome-targets';
    const legend = document.createElement('legend');
    legend.textContent = 'Target biomes';
    const checkbox = (text: string) => {
      const row = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      row.append(input, text);
      group.append(row);
      return input;
    };
    group.append(legend);
    const all = checkbox('Select all');
    all.dataset.copyAllBiomes = '';
    const targets = this.settings.biomes.flatMap(({ label: name, active }, slot) => {
      if (!active || slot === source) return [];
      const full = isFull(slot);
      const input = checkbox(full ? `${name} (full)` : name);
      input.disabled = full;
      input.dataset.copyTargetBiome = String(slot);
      return full ? [] : [{ slot, input }];
    });
    const { actions, submit } = dialogActions(dialog, 'Copy');
    const sync = () => {
      const checked = targets.filter(({ input }) => input.checked).length;
      all.checked = checked === targets.length;
      all.indeterminate = checked > 0 && checked < targets.length;
      submit.disabled = checked === 0;
    };
    all.addEventListener('change', () => {
      for (const { input } of targets) input.checked = all.checked;
      sync();
    });
    for (const { input } of targets) input.addEventListener('change', sync);
    form.append(hint, group, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const selected = targets.filter(({ input }) => input.checked).map(({ slot }) => slot);
      if (!selected.length) return;
      const copied = copy(selected);
      if (copied) {
        this.syncSettings();
        status.textContent = `Copied ${label} to ${copied} ${copied === 1 ? 'biome' : 'biomes'}.`;
      }
      dialog.close();
    });
    sync();
    dialog.showModal();
  }

  private buildControl(def: SettingDef, localWrite?: ControlWrite): HTMLElement {
    const write: ControlWrite = localWrite ?? ((value, persist) => this.settings.set(def.key, value, persist));
    if (def.toggle) return this.buildSpecialInput(def, 'checkbox', write, !localWrite);
    if (def.color) return this.buildSpecialInput(def, 'color', write, !localWrite);
    if (def.choices) {
      const row = document.createElement('label');
      row.className = 'kyzen-settings-row';
      const name = document.createElement('span');
      name.textContent = def.label;
      const input = document.createElement('select');
      input.name = def.key;
      def.choices.forEach((choice, i) => input.add(new Option(choice, String(i))));
      const sync = () => { input.value = String(def.value); };
      if (!localWrite) this.syncControls.set(def.key, sync);
      sync();
      input.addEventListener('change', () => write(Number(input.value)));
      row.append(name, input);
      return row;
    }
    return this.buildSlider(def, write, !localWrite);
  }

  private buildSpecialInput(def: SettingDef, type: 'checkbox' | 'color', write: ControlWrite, track: boolean): HTMLElement {
    const row = document.createElement('label');
    row.className = 'kyzen-settings-row';
    const name = document.createElement('span');
    name.textContent = def.label;
    const input = document.createElement('input');
    input.type = type;
    input.name = def.key;
    if (type === 'color') {
      input.setAttribute('aria-haspopup', 'dialog');
      input.addEventListener('click', (event) => {
        event.preventDefault();
        openColorEditor(input, def.label, (color) => { if (!def.commitOnly) write(color, false); });
      });
    }
    const sync = () => {
      if (type === 'checkbox') input.checked = def.value === 1;
      else input.value = `#${def.value.toString(16).padStart(6, '0')}`;
    };
    if (track) this.syncControls.set(def.key, sync);
    sync();
    input.addEventListener(type === 'color' ? 'input' : 'change', () => {
      write(type === 'checkbox' ? Number(input.checked) : Number.parseInt(input.value.slice(1), 16));
    });
    row.append(name, input);
    return row;
  }

  private buildSlider(def: SettingDef, write: ControlWrite, track: boolean): HTMLElement {
    const { key, label } = def;

    const row = document.createElement('label');
    row.className = 'kyzen-settings-row';

    const name = document.createElement('span');
    name.textContent = label;
    row.appendChild(name);

    const valueLabel = document.createElement('span');
    valueLabel.className = 'kyzen-settings-value';
    const decimals = String(def.step).includes('.')
      ? String(def.step).split('.')[1].length
      : 0;
    row.appendChild(valueLabel);

    const input = document.createElement('input');
    input.type = 'range';
    input.name = key;
    const stops = def.sliderStops ? [def.min, ...def.sliderStops, def.max] : null;
    const ticksPerSegment = 200;
    input.min = stops ? '0' : String(def.min);
    input.max = stops ? String((stops.length - 1) * ticksPerSegment) : String(def.max);
    input.step = stops ? '1' : String(def.step);
    const sync = () => {
      const text = def.value.toFixed(decimals);
      if (stops) {
        const segment = stops.findIndex((end, i) => i > 0 && def.value <= end) - 1;
        const fraction = (def.value - stops[segment]) / (stops[segment + 1] - stops[segment]);
        input.valueAsNumber = Math.round((segment + fraction) * ticksPerSegment);
        input.setAttribute('aria-valuetext', text);
      } else {
        input.valueAsNumber = def.value;
      }
      valueLabel.textContent = text;
    };
    if (track) this.syncControls.set(key, sync);
    sync();
    if (def.commitOnly) input.addEventListener('input', () => { valueLabel.textContent = input.valueAsNumber.toFixed(decimals); });
    input.addEventListener(def.commitOnly ? 'change' : 'input', () => {
      let value = input.valueAsNumber;
      if (stops) {
        const position = value / ticksPerSegment;
        const segment = Math.min(Math.floor(position), stops.length - 2);
        value = Number((stops[segment] + (stops[segment + 1] - stops[segment]) * (position - segment)).toFixed(decimals));
      }
      write(value);
      sync();
    });
    row.appendChild(input);

    return row;
  }
}