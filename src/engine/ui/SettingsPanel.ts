import type { Settings } from '../settings/Settings';

/**
 * Minimal dependency-free DOM settings panel (D5).
 * Binds a slider per setting definition; writes through to the Settings store.
 */
export class SettingsPanel {
  readonly el: HTMLElement;

  constructor(private readonly settings: Settings) {
    this.el = document.createElement('div');
    this.el.className = 'kyzen-settings';

    const header = document.createElement('div');
    header.className = 'kyzen-settings-header';
    header.textContent = '⚙ Kyzen Settings';
    header.addEventListener('click', () => this.el.classList.toggle('collapsed'));
    this.el.appendChild(header);

    const body = document.createElement('div');
    body.className = 'kyzen-settings-body';
    for (const def of settings.defs) {
      body.appendChild(this.buildSlider(def.key, def.label));
    }
    this.el.appendChild(body);
  }

  private buildSlider(key: string, label: string): HTMLElement {
    const def = this.settings.defs.find((d) => d.key === key)!;

    const row = document.createElement('label');
    row.className = 'kyzen-settings-row';

    const name = document.createElement('span');
    name.textContent = label;
    row.appendChild(name);

    const valueLabel = document.createElement('span');
    valueLabel.className = 'kyzen-settings-value';
    valueLabel.textContent = def.value.toFixed(def.step < 1 ? 2 : 0);
    row.appendChild(valueLabel);

    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(def.min);
    input.max = String(def.max);
    input.step = String(def.step);
    input.value = String(def.value);
    input.addEventListener('input', () => {
      this.settings.set(key, Number(input.value));
      valueLabel.textContent = Number(input.value).toFixed(def.step < 1 ? 2 : 0);
    });
    row.appendChild(input);

    return row;
  }
}