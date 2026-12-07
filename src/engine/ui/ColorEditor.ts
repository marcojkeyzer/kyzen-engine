export function createDialog(title: string): { dialog: HTMLDialogElement; form: HTMLFormElement } {
  const dialog = document.createElement('dialog');
  dialog.className = 'kyzen-dialog';
  dialog.setAttribute('aria-label', title);
  const form = document.createElement('form');
  const heading = document.createElement('h2');
  heading.textContent = title;
  form.append(heading);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  return { dialog, form };
}

export function dialogActions(dialog: HTMLDialogElement, submitLabel: string) {
  const actions = document.createElement('div');
  actions.className = 'kyzen-dialog-actions';
  const cancel = document.createElement('button');
  cancel.className = 'kyzen-preset';
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close());
  const submit = document.createElement('button');
  submit.className = 'kyzen-preset';
  submit.type = 'submit';
  submit.textContent = submitLabel;
  actions.append(cancel, submit);
  return { actions, submit };
}

type RGB = [number, number, number];

function rgbToHex(rgb: RGB): string {
  return `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

function wheelRGB(hue: number, saturation: number, brightness: number): RGB {
  const channel = (n: number) => {
    const k = (n + hue * 6) % 6;
    return Math.round(255 * brightness * (1 - saturation * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [channel(5), channel(3), channel(1)];
}

/** Apply live shader previews, but only persist when the picker is accepted. */
export function openColorEditor(swatch: HTMLInputElement, label: string, previewColor: (color: number) => void): void {
  const { dialog, form } = createDialog(label);
  dialog.dataset.colorEditor = swatch.name;
  const original = swatch.value;
  let committed = false;
  let hue = 0, saturation = 0, brightness = 1;

  const wheel = document.createElement('div');
  wheel.className = 'kyzen-color-wheel';
  wheel.tabIndex = 0;
  wheel.setAttribute('role', 'group');
  wheel.setAttribute('aria-label', 'Color wheel: left and right adjust hue; up and down adjust saturation');
  const marker = document.createElement('span');
  marker.setAttribute('aria-hidden', 'true');
  wheel.append(marker);
  const value = document.createElement('input');
  value.type = 'range';
  value.name = 'brightness';
  value.min = '0';
  value.max = '100';
  value.step = '0.1';
  const valueRow = document.createElement('label');
  valueRow.append('Brightness', value);

  const preview = document.createElement('div');
  preview.className = 'kyzen-color-preview';
  const hex = document.createElement('input');
  hex.name = 'hex';
  hex.maxLength = 7;
  hex.spellcheck = false;
  hex.autocomplete = 'off';
  hex.value = original;
  const hexRow = document.createElement('label');
  hexRow.append('Hex color', hex);
  const sample = document.createElement('div');
  sample.className = 'kyzen-color-sample';
  sample.append(hexRow, preview);

  const { actions, submit } = dialogActions(dialog, 'Apply color');
  const rgbDetails = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'RGB sliders';
  rgbDetails.append(summary);
  const channels = ['Red', 'Green', 'Blue'].map((name) => {
    const row = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '255';
    row.append(name, input);
    rgbDetails.append(row);
    return input;
  });

  const syncColor = (rgb: RGB) => {
    const color = rgbToHex(rgb);
    submit.disabled = false;
    preview.style.backgroundColor = color;
    channels.forEach((input, i) => { input.valueAsNumber = rgb[i]; });
    value.valueAsNumber = Math.round(brightness * 1000) / 10;
    wheel.style.setProperty('--wheel-brightness', String(brightness));
    const angle = hue * Math.PI * 2;
    marker.style.left = `${50 + 50 * saturation * Math.cos(angle)}%`;
    marker.style.top = `${50 + 50 * saturation * Math.sin(angle)}%`;
    if (swatch.value === color) return;
    swatch.value = color;
    previewColor(parseInt(color.slice(1), 16));
  };
  const syncHex = () => {
    const digits = hex.value.replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(digits)) {
      submit.disabled = true;
      return;
    }
    const rgb: RGB = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16)) as RGB;
    const [r, g, b] = rgb;
    const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
    brightness = max / 255;
    if (max) saturation = d / max;
    if (d) {
      const sector = max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d;
      hue = (sector / 6 + 1) % 1;
    }
    syncColor(rgb);
  };
  const syncWheel = () => {
    const rgb = wheelRGB(hue, saturation, brightness);
    hex.value = rgbToHex(rgb);
    syncColor(rgb);
  };
  value.addEventListener('input', () => { brightness = value.valueAsNumber / 100; syncWheel(); });
  for (const input of channels) input.addEventListener('input', () => {
    hex.value = rgbToHex(channels.map((channel) => channel.valueAsNumber) as RGB);
    syncHex();
  });
  hex.addEventListener('input', syncHex);

  const pickPoint = (event: PointerEvent) => {
    const bounds = wheel.getBoundingClientRect();
    const x = event.clientX - bounds.left - bounds.width / 2;
    const y = event.clientY - bounds.top - bounds.height / 2;
    const radius = Math.hypot(x, y);
    if (radius > 0) hue = (Math.atan2(y, x) / (2 * Math.PI) + 1) % 1;
    saturation = Math.min(1, radius / (bounds.width / 2));
    syncWheel();
  };
  wheel.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    wheel.setPointerCapture(event.pointerId);
    pickPoint(event);
  });
  wheel.addEventListener('pointermove', (event) => { if (wheel.hasPointerCapture(event.pointerId)) pickPoint(event); });
  wheel.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') hue = (hue + (event.key === 'ArrowLeft' ? -1 : 1) / 360 + 1) % 1;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') saturation = Math.max(0, Math.min(1, saturation + (event.key === 'ArrowUp' ? 0.02 : -0.02)));
    else return;
    event.preventDefault();
    syncWheel();
  });

  form.append(wheel, valueRow, sample, rgbDetails, actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    committed = true;
    swatch.dispatchEvent(new Event('input', { bubbles: true }));
    dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (committed || swatch.value === original) return;
    swatch.value = original;
    previewColor(parseInt(original.slice(1), 16));
  });
  syncHex();
  dialog.showModal();
}
