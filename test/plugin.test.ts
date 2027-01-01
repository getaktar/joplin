import assert from 'node:assert/strict';
import { test } from 'node:test';

import { base64ToBytes, bytesToBase64 } from '../src/base64.ts';
import { uploadIntoEditor, type MarkerEditor } from '../src/editor/flow.ts';
import { cliConfigPath } from '../src/bridge/cliConfig.ts';
import { isAppToken, validPort } from '../src/bridge/bridge.ts';
import { findMarker, marker, markdownLabel, markdownLink, markdownTarget, pastedName, replaceMarker } from '../src/links.ts';
import { addFromTransfer, checkDestination, manualDestination, transferErrorMessage } from '../src/setup.ts';
import { DestinationStore, secretName } from '../src/store/destinations.ts';
import { memoryBackend } from './helpers.ts';
import { openTransfer } from '../src/core/transfer.ts';
import { CODE, FULL } from './transferVectors.ts';

/** A note as one string, with a cursor at its end. */
function textEditor(initial = ''): MarkerEditor & { text: string } {
  const editor = {
    text: initial,
    insert: async (text: string) => void (editor.text += text),
    replace: async (id: string, text: string) => {
      const next = replaceMarker(editor.text, id, text);
      if (next === null) return false;
      editor.text = next;
      return true;
    },
  };
  return editor;
}

const file = (filename: string, content = 'x') => ({ filename, read: async () => new TextEncoder().encode(content) });

// MARK: Links

test('markdown links embed images and name other files', () => {
  assert.equal(markdownLink('https://f.example.com/a.png', 'Shot 1.png'), '![Shot 1](https://f.example.com/a.png)');
  assert.equal(markdownLink('https://f.example.com/r.pdf', 'report [v2].pdf'), '[report \\[v2\\].pdf](https://f.example.com/r.pdf)');
  assert.equal(markdownTarget('https://f.example.com/a b.png'), '<https://f.example.com/a b.png>');
  assert.equal(markdownLabel('two\nlines'), 'two lines');
});

test('pasted screenshots get a dated name, named files keep theirs', () => {
  const date = new Date(2026, 10, 26, 14, 30, 12);
  assert.equal(pastedName('image.png', 'image/png', date), 'Pasted image 2026-11-26 143012.png');
  assert.equal(pastedName('', 'image/jpeg', date), 'Pasted image 2026-11-26 143012.jpg');
  assert.equal(pastedName('blob', '', date), 'Pasted image 2026-11-26 143012.png');
  assert.equal(pastedName('diagram.png', 'image/png', date), 'diagram.png');
  assert.equal(pastedName('notes', 'text/plain', date), 'notes.txt');
});

test('markers are found by ID and keep the text around them', () => {
  const m = marker('0a1b2c3d', 'Uploading `x`.png…');
  assert.equal(m, '`Uploading x .png… [aktar:0a1b2c3d]`');
  const text = `before ${m} after`;
  assert.deepEqual(findMarker(text, '0a1b2c3d'), { start: 7, end: 7 + m.length });
  assert.equal(replaceMarker(text, '0a1b2c3d', '![x](u)'), 'before ![x](u) after');
  assert.equal(replaceMarker(text, 'ffffffff', 'y'), null);
  assert.equal(findMarker(text, '.*'), null, 'IDs are never patterns');
});

// MARK: Flow

test('pasted files become links in order, failures are kept and marked', async () => {
  const editor = textEditor('Note: ');
  const kept: string[] = [];
  const result = await uploadIntoEditor([file('a.png'), file('b.txt'), file('c.png')], editor, {
    upload: async (f) => {
      if (f.filename === 'a.png') assert.match(editor.text, /Uploading c\.png…/, 'every marker is in before the first upload');
      if (f.filename === 'b.txt') throw new Error('offline');
      return markdownLink(`https://f.example.com/${f.filename}`, f.filename);
    },
    failed: async (f, data) => {
      kept.push(`${f.filename}:${data?.byteLength}`);
      return marker(f.id, `Upload failed: ${f.filename}`);
    },
    gone: async () => assert.fail('no marker was deleted'),
  });
  assert.deepEqual(result, { uploaded: 2, failed: 1 });
  assert.deepEqual(kept, ['b.txt:1']);
  assert.match(editor.text, /^Note: !\[a\]\(https:\/\/f\.example\.com\/a\.png\)\n`Upload failed: b\.txt \[aktar:[0-9a-f]{8}\]`\n!\[c\]\(https:\/\/f\.example\.com\/c\.png\)$/);
});

test('a few files go up at once, and the note is changed one link at a time', async () => {
  // Reads, waits and writes back, as a real note does: changes that overlap would lose links.
  let text = '';
  const editor: MarkerEditor = {
    insert: async (added) => void (text += added),
    replace: async (id, link) => {
      const read = text;
      await new Promise((resolve) => setTimeout(resolve, 3));
      const next = replaceMarker(read, id, link);
      if (next !== null) text = next;
      return next !== null;
    },
  };
  let running = 0;
  let most = 0;
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
  const result = await uploadIntoEditor(names.map((name) => file(name)), editor, {
    upload: async (f) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return f.filename;
    },
    failed: async () => assert.fail('nothing failed'),
    gone: async () => assert.fail('no marker was deleted'),
  });
  assert.deepEqual(result, { uploaded: 6, failed: 0 });
  assert.equal(most, 3);
  assert.equal(text, names.join('\n'));
});

test('a deleted marker hands the link over instead of losing it', async () => {
  const editor = textEditor();
  const handed: string[] = [];
  await uploadIntoEditor([file('a.png')], editor, {
    upload: async () => {
      editor.text = '';
      return '![a](u)';
    },
    failed: async () => assert.fail('nothing failed'),
    gone: async (_f, text, uploaded) => void handed.push(`${uploaded}:${text}`),
  });
  assert.deepEqual(handed, ['true:![a](u)']);
});

test('file bytes survive the trip to the plugin as base64', () => {
  const bytes = new Uint8Array(100_000).map((_, i) => (i * 13) & 0xff);
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  assert.equal(bytesToBase64(new Uint8Array([0, 255, 128])), 'AP+A');
});

// MARK: Destinations

test('destinations keep keys apart and know which have them', async () => {
  const backend = memoryBackend();
  const store = new DestinationStore(backend);
  const destination = await addFromTransfer(store, FULL, CODE);
  assert.equal(store.defaultDestination()?.id, destination.id);
  assert.equal(store.hasKeys(destination.id), true);
  assert.ok(!backend.plain.get('destinations')?.includes('example-secret'), 'no keys among the destinations');
  assert.ok(backend.secrets.get(secretName(destination.id))?.includes('example-secret'));

  const reloaded = new DestinationStore(backend);
  await reloaded.load();
  assert.equal(reloaded.hasKeys(destination.id.toLowerCase()), true);
  assert.equal((await reloaded.credentials(destination.id))?.accessKeyId, 'EXAMPLEACCESSKEYID000');

  await reloaded.remove(destination.id);
  assert.equal(reloaded.all().length, 0);
  assert.equal(reloaded.hasKeys(destination.id), false);
  assert.equal(backend.secrets.size, 0);
});

test('a wrong transfer code says so', async () => {
  const store = new DestinationStore(memoryBackend());
  await assert.rejects(addFromTransfer(store, FULL, 'K7P2QX9M4TRX'), (error) => transferErrorMessage(error).includes('doesn’t open this link'));
  assert.equal(store.all().length, 0);
  assert.ok(await openTransfer(FULL, CODE));
});

test('manual destinations: R2 from an account ID, errors per field', () => {
  const r2 = manualDestination(
    { preset: 'cloudflareR2', accountID: '0123456789abcdef0123456789abcdef', endpoint: '', region: '', bucket: ' shots ', publicBaseURL: 'https://files.example.com/', accessKeyId: 'AK', secretAccessKey: 'SK' },
    'ID1',
  );
  assert.ok('destination' in r2);
  assert.equal(r2.destination.endpoint, 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com');
  assert.equal(r2.destination.region, 'auto');
  assert.equal(r2.destination.bucket, 'shots');
  assert.equal(r2.destination.publicBaseURL, 'https://files.example.com');
  assert.deepEqual(r2.credentials, { accessKeyId: 'AK', secretAccessKey: 'SK' });

  const bad = manualDestination({ preset: 'minIO', accountID: '', endpoint: 'minio.local', region: '', bucket: '', publicBaseURL: 'x', accessKeyId: '', secretAccessKey: '' });
  assert.ok('errors' in bad);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['accessKeyId', 'bucket', 'endpoint', 'publicBaseURL', 'region', 'secretAccessKey']);
});

test('the test upload decides what saving asks', async () => {
  assert.deepEqual(await checkDestination(async () => ({ bucketReachable: true, writable: true, publicLink: { kind: 'reachable' } })), { kind: 'ok' });
  assert.equal((await checkDestination(async () => ({ bucketReachable: true, writable: false, publicLink: null }))).kind, 'notWritable');
  assert.equal((await checkDestination(async () => ({ bucketReachable: true, writable: true, publicLink: { kind: 'status', status: 403 } }))).kind, 'publicUnreachable');
  assert.equal((await checkDestination(async () => Promise.reject(new Error('nope')))).kind, 'failed');
});

// MARK: Aktar app

test('the CLI connection file, token format and port', () => {
  assert.equal(cliConfigPath('darwin', {}, '/Users/a'), '/Users/a/.config/aktar/cli.json');
  assert.equal(cliConfigPath('linux', { XDG_CONFIG_HOME: '/x' }, '/home/a'), '/x/aktar/cli.json');
  assert.equal(cliConfigPath('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a').endsWith('cli.json'), true);
  assert.equal(isAppToken('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isAppToken('not a token'), false);
  assert.equal(isAppToken('akt_' + 'Ab9_-'.repeat(8) + 'xyz'), true);
  assert.equal(isAppToken('akt_short'), false);
  assert.equal(validPort('47913'), 47913);
  assert.equal(validPort(70000), 47913);
});
