import type { SettingDef, Settings } from '../settings/Settings';

interface PresetAction {
  id: string;
  label: string;
  apply(): void;
}

/** Small inline minus/plus icons for the collapse button. */
const MINUS_ICON =
  '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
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
  private readonly syncSliders: (() => void)[] = [];

  constructor(private readonly settings: Settings, presets: readonly PresetAction[] = []) {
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
      '<b>Controls:</b> Drag to look · WASD fly · Space/Ctrl up/down · Shift sprint · Scroll = speed';
    this.body.appendChild(hint);

    if (presets.length) this.body.appendChild(this.buildPresets(presets));
    for (const def of settings.defs) {
      this.body.appendChild(this.buildSlider(def));
    }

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
        for (const sync of this.syncSliders) sync();
      });
      group.appendChild(button);
    }
    return group;
  }

  private buildSlider(def: SettingDef): HTMLElement {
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
    input.min = String(def.min);
    input.max = String(def.max);
    input.step = String(def.step);
    const sync = () => {
      input.valueAsNumber = def.value;
      valueLabel.textContent = def.value.toFixed(decimals);
    };
    this.syncSliders.push(sync);
    sync();
    input.addEventListener('input', () => {
      this.settings.set(key, input.valueAsNumber);
      sync();
    });
    row.appendChild(input);

    return row;
  }
}