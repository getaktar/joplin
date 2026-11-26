import joplin from 'api';

import { escapeHTML } from '../core/html.ts';

export const esc = escapeHTML;

/** One field of a dialog form. */
export interface FieldSpec {
  name: string;
  label: string;
  value?: string;
  type?: 'text' | 'password' | 'number' | 'textarea' | 'select' | 'radio';
  options?: { value: string; label: string; hint?: string }[];
  placeholder?: string;
  hint?: string;
  error?: string;
}

const STYLE = `<style>
  .aktar { font-family: inherit; min-width: 420px; max-width: 560px; }
  .aktar h2 { margin: 0 0 8px; font-size: 1.15em; }
  .aktar p { margin: 6px 0; }
  .aktar .hint { opacity: 0.75; font-size: 0.92em; }
  .aktar .message { padding: 6px 8px; border-radius: 4px; background: rgba(127,127,127,0.12); }
  .aktar .message.error, .aktar .error { color: #d32f2f; }
  .aktar label.field { display: flex; flex-direction: column; gap: 3px; margin: 10px 0; }
  .aktar label.field > span.label { font-weight: 600; }
  .aktar input[type=text], .aktar input[type=password], .aktar input[type=number], .aktar textarea, .aktar select { width: 100%; box-sizing: border-box; padding: 5px 7px; font: inherit; }
  .aktar textarea { font-family: monospace; }
  .aktar .option { display: flex; gap: 6px; align-items: baseline; margin: 4px 0; }
</style>`;

function fieldHtml(field: FieldSpec): string {
  const value = esc(field.value ?? '');
  const name = esc(field.name);
  const placeholder = field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : '';
  let control: string;
  switch (field.type ?? 'text') {
    case 'textarea':
      control = `<textarea name="${name}" rows="3" spellcheck="false"${placeholder}>${value}</textarea>`;
      break;
    case 'select':
      control = `<select name="${name}">${(field.options ?? [])
        .map((o) => `<option value="${esc(o.value)}"${o.value === field.value ? ' selected' : ''}>${esc(o.label)}</option>`)
        .join('')}</select>`;
      break;
    case 'radio':
      return `<div class="field"><p><strong>${esc(field.label)}</strong></p>${(field.options ?? [])
        .map(
          (o) =>
            `<label class="option"><input type="radio" name="${name}" value="${esc(o.value)}"${o.value === field.value ? ' checked' : ''}> <span>${esc(o.label)}${
              o.hint ? ` <span class="hint">${esc(o.hint)}</span>` : ''
            }</span></label>`,
        )
        .join('')}</div>`;
    default:
      control = `<input type="${field.type ?? 'text'}" name="${name}" value="${value}" autocomplete="off" spellcheck="false"${placeholder}>`;
  }
  return `<label class="field"><span class="label">${esc(field.label)}</span>${control}${field.hint ? `<span class="hint">${esc(field.hint)}</span>` : ''}${
    field.error ? `<span class="error">${esc(field.error)}</span>` : ''
  }</label>`;
}

export interface FormSpec {
  title: string;
  intro?: string;
  message?: { text: string; kind: 'info' | 'error' } | null;
  fields: FieldSpec[];
  buttons: { id: string; title: string }[];
}

/** A dialog per purpose, made on first use (Joplin keeps dialogs for the plugin's lifetime). */
export class Dialogs {
  private readonly handles = new Map<string, string>();

  private async handle(id: string): Promise<string> {
    let handle = this.handles.get(id);
    if (!handle) {
      handle = await joplin.views.dialogs.create(`aktar-${id}`);
      this.handles.set(id, handle);
    }
    return handle;
  }

  /** Shows a form; resolves with the button pressed and the values, by field name. */
  async form(id: string, spec: FormSpec): Promise<{ button: string; values: Record<string, string> }> {
    const handle = await this.handle(id);
    const html = `${STYLE}<div class="aktar"><h2>${esc(spec.title)}</h2>${spec.intro ? `<p class="hint">${esc(spec.intro)}</p>` : ''}${
      spec.message ? `<p class="message ${spec.message.kind}">${esc(spec.message.text)}</p>` : ''
    }<form name="aktar">${spec.fields.map(fieldHtml).join('')}</form></div>`;
    await joplin.views.dialogs.setHtml(handle, html);
    await joplin.views.dialogs.setButtons(handle, spec.buttons);
    await joplin.views.dialogs.setFitToContent(handle, true).catch(() => undefined);
    const result = await joplin.views.dialogs.open(handle);
    const raw = (result.formData?.aktar ?? {}) as Record<string, unknown>;
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) values[key] = typeof value === 'string' ? value : String(value ?? '');
    return { button: String(result.id), values };
  }
}
