import { setTranslator } from '../core/i18n.ts';
import { TR } from './tr.ts';

const TABLES: Record<string, Record<string, string>> = { tr: TR };

function fill(text: string, args: (string | number)[]): string {
  return args.length === 0
    ? text
    : text.replace(/\{(\d+)\}/g, (match, index: string) => {
        const value = args[Number(index)];
        return value === undefined ? match : String(value);
      });
}

/** Follows the app's language ("tr", "tr-TR", "en"...); English for anything without a table. */
export function setLanguage(code: string): void {
  const table = TABLES[code.toLowerCase().split(/[-_]/)[0] ?? ''] ?? {};
  setTranslator((key, ...args) => fill(table[key] ?? key, args));
}
