import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { t } from '../src/core/i18n.ts';
import { setLanguage } from '../src/locales/language.ts';
import { TR } from '../src/locales/tr.ts';

function sources(dir: string, pattern = /\.ts$/): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name), pattern) : pattern.test(entry.name) ? [join(dir, entry.name)] : [],
  );
}

/** Every string passed to t() or plural() in the source. */
function keys(): string[] {
  const found = new Set<string>();
  const pattern = /\b(?:t|plural)\(\s*(?:[^'"()]*?,\s*)?'((?:[^'\\]|\\.)*)'(?:\s*,\s*'((?:[^'\\]|\\.)*)')?/g;
  for (const file of sources('src')) {
    for (const match of readFileSync(file, 'utf8').matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
      if (match[2]) found.add(match[2]);
    }
  }
  return [...found];
}

test('every string has a Turkish translation', () => {
  const missing = keys().filter((key) => !(key in TR));
  assert.deepEqual(missing, []);
});

test('translations keep their placeholders', () => {
  for (const [key, value] of Object.entries(TR)) {
    const placeholders = (text: string) => [...text.matchAll(/\{[a-zA-Z0-9]+\}/g)].map((m) => m[0]).sort();
    assert.deepEqual(placeholders(value), placeholders(key), key);
  }
});

test('the language follows the app, English otherwise', () => {
  setLanguage('tr_TR');
  assert.equal(t('Uploading {0}…', 'a.png'), 'a.png yükleniyor…');
  setLanguage('de');
  assert.equal(t('Uploading {0}…', 'a.png'), 'Uploading a.png…');
  setLanguage('');
});

test('no em or en dashes anywhere', () => {
  const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
  const files = [...sources('src', /\.(ts|html|json|css)$/), ...sources('test'), ...sources('scripts', /\.m?js$/), 'README.md', 'CHANGELOG.md', 'package.json'].filter((f) => existsSync(f));
  for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), DASHES, file);
});
