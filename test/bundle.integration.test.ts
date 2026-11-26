/**
 * The built plugin (dist/index.js, as it goes into the .jpl) run against a
 * stand-in for Joplin's plugin API: what it registers, and what the
 * Markdown editor's messages do, with uploads to a throwaway MinIO when the
 * `minio` binary is installed. Builds dist/ first when it's missing.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { bytesToBase64 } from '../src/base64.ts';
import { marker } from '../src/links.ts';
import { S3Client } from '../src/s3/client.ts';
import { nodeHttp } from '../src/nodeHttp.ts';
import { startMinio } from './helpers.ts';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'dist');
const hasMinio = spawnSync('which', ['minio']).status === 0;

interface Recorded {
  settings: Map<string, unknown>;
  secure: Set<string>;
  commands: string[];
  contentScripts: { type: string; id: string; path: string }[];
  onMessage: ((message: unknown) => Promise<unknown>) | null;
  menus: string[][];
  toasts: { message: string; type?: string }[];
  resources: { props: Record<string, unknown>; bytes: number[] }[];
  notes: Map<string, { id: string; title: string; parent_id: string; body: string }>;
  clipboard: string;
  selected: string;
}

function fakeJoplin(dataDir: string, seed: Record<string, unknown>): { api: unknown; rec: Recorded; start: () => Promise<void> } {
  const rec: Recorded = {
    settings: new Map(Object.entries(seed)),
    secure: new Set(),
    commands: [],
    contentScripts: [],
    onMessage: null,
    menus: [],
    toasts: [],
    resources: [],
    notes: new Map([
      ['n1', { id: 'n1', title: 'Plan', parent_id: 'f2', body: '' }],
      ['n2', { id: 'n2', title: 'Other', parent_id: 'f1', body: '' }],
    ]),
    clipboard: '',
    selected: 'n1',
  };
  const folders: Record<string, { title: string; parent_id: string }> = { f1: { title: 'Work', parent_id: '' }, f2: { title: 'Projects', parent_id: 'f1' } };
  let onStart: (() => Promise<void>) | null = null;
  const api = {
    plugins: {
      register: (script: { onStart: () => Promise<void> }) => void (onStart = script.onStart),
      dataDir: async () => dataDir,
    },
    settings: {
      globalValue: async (key: string) => (key === 'locale' ? 'en_GB' : null),
      registerSection: async () => undefined,
      registerSettings: async (items: Record<string, { value: unknown; secure?: boolean }>) => {
        for (const [key, item] of Object.entries(items)) {
          if (!rec.settings.has(key)) rec.settings.set(key, item.value);
          if (item.secure) rec.secure.add(key);
        }
      },
      value: async (key: string) => rec.settings.get(key),
      values: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, rec.settings.get(k)])),
      setValue: async (key: string, value: unknown) => void rec.settings.set(key, value),
      onChange: async () => undefined,
    },
    contentScripts: {
      register: async (type: string, id: string, path: string) => void rec.contentScripts.push({ type, id, path }),
      onMessage: async (_id: string, callback: (message: unknown) => Promise<unknown>) => void (rec.onMessage = callback),
    },
    commands: {
      register: async (command: { name: string }) => void rec.commands.push(command.name),
      execute: async () => undefined,
    },
    views: {
      menus: { create: async (_id: string, _label: string, items: { commandName: string }[]) => void rec.menus.push(items.map((i) => i.commandName)) },
      toolbarButtons: { create: async () => undefined },
      dialogs: {
        showToast: async (toast: { message: string; type?: string }) => void rec.toasts.push(toast),
        showMessageBox: async () => 0,
        create: async (id: string) => id,
        setHtml: async () => '',
        setButtons: async () => [],
        setFitToContent: async () => true,
        open: async () => ({ id: 'cancel' }),
        showOpenDialog: async () => null,
      },
    },
    workspace: { selectedNote: async () => rec.notes.get(rec.selected) ?? null },
    data: {
      get: async (path: string[]) => {
        if (path[0] === 'folders') return folders[path[1]!] ?? Promise.reject(new Error('no folder'));
        if (path[0] === 'notes') return rec.notes.get(path[1]!) ?? Promise.reject(new Error('no note'));
        throw new Error(`unexpected get ${path.join('/')}`);
      },
      post: async (path: string[], _query: unknown, props: Record<string, unknown>, files: { path: string }[]) => {
        assert.deepEqual(path, ['resources']);
        rec.resources.push({ props, bytes: [...readFileSync(files[0]!.path)] });
        return { id: `r${rec.resources.length}` };
      },
      put: async (path: string[], _query: unknown, props: { body: string }) => {
        const note = rec.notes.get(path[1]!);
        if (note) note.body = props.body;
      },
    },
    clipboard: { readText: async () => '', writeText: async (text: string) => void (rec.clipboard = text) },
  };
  return {
    api,
    rec,
    start: async () => {
      assert.ok(onStart, 'the plugin registered');
      await onStart();
    },
  };
}

/** Loads dist/index.js the way Joplin does: a script with `joplin` and Node's `require` as globals. */
function load(api: unknown): void {
  const code = readFileSync(join(dist, 'index.js'), 'utf8');
  const g = globalThis as Record<string, unknown>;
  g.joplin = api;
  g.require = createRequire(join(dist, 'index.js'));
  try {
    new Function(code)();
  } finally {
    delete g.joplin;
  }
}

let minio: Awaited<ReturnType<typeof startMinio>> = null;
let dataDir = '';

before(async () => {
  if (!existsSync(join(dist, 'index.js')) || !existsSync(join(dist, 'contentScripts', 'codeMirror.js'))) {
    execFileSync(process.execPath, [join(root, 'scripts', 'dist.mjs')], { cwd: root, stdio: 'ignore' });
  }
  dataDir = mkdtempSync(join(tmpdir(), 'aktar-joplin-'));
  minio = await startMinio();
});

after(async () => {
  await minio?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const destination = (endpoint: string) => ({
  id: 'TEST',
  name: 'Test',
  preset: 'minIO',
  endpoint,
  region: 'us-east-1',
  bucket: 'notes',
  publicBaseURL: `${endpoint}/notes`,
  objectPathTemplate: '{short}.{ext}',
  forcePathStyle: true,
});

test('the bundle needs nothing but Node’s own modules', () => {
  const code = readFileSync(join(dist, 'index.js'), 'utf8');
  // Minified, `require("x")` goes through esbuild's shim under a short name; only Node's modules are left to it.
  const shim = /([\w$]+)=\(?\w*=>typeof require<"u"\?require/.exec(code)?.[1];
  assert.ok(shim, 'the require shim is there');
  const required = new Set([...code.matchAll(new RegExp(`\\b${shim.replace('$', '\\$')}\\("([^"]+)"\\)`, 'g'))].map((m) => m[1]));
  assert.deepEqual([...required].sort(), ['node:fs', 'node:http', 'node:https', 'node:os', 'node:path']);
  const script = readFileSync(join(dist, 'contentScripts', 'codeMirror.js'), 'utf8');
  assert.doesNotMatch(script, /typeof require/, 'the content script requires nothing');
});

test('it registers its commands, menu, content script and settings, keys as secure settings', async () => {
  const joplin = fakeJoplin(dataDir, { destinations: JSON.stringify([destination('http://127.0.0.1:9')]), secure_keys_test: JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }) });
  load(joplin.api);
  await joplin.start();
  const { rec } = joplin;
  assert.deepEqual(rec.commands, ['aktar.uploadFile', 'aktar.chooseDestination', 'aktar.addFromTransfer', 'aktar.addManually', 'aktar.removeDestination', 'aktar.connectApp', 'aktar.disconnectApp']);
  assert.deepEqual(rec.menus, [rec.commands]);
  assert.deepEqual(rec.contentScripts, [{ type: 'codeMirrorPlugin', id: 'aktar-codemirror', path: './contentScripts/codeMirror.js' }]);
  assert.ok(existsSync(join(dist, 'contentScripts', 'codeMirror.js')));
  assert.ok(rec.secure.has('secure_keys_test'), 'destination keys are a secure setting');
  assert.ok(rec.secure.has('secure_app_token'), 'so is the app token');
  assert.ok(!rec.secure.has('destinations') && !String(rec.settings.get('destinations')).includes('secretAccessKey'));
  assert.deepEqual(await rec.onMessage?.({ type: 'status' }), { ready: true, paste: true, drop: true, language: 'en_GB' });
});

test('the content script loads as CommonJS and leaves the legacy editor alone', () => {
  const exports: { default?: (context: unknown) => { plugin: (control: unknown) => void } } = {};
  new Function('exports', readFileSync(join(dist, 'contentScripts', 'codeMirror.js'), 'utf8'))(exports);
  assert.equal(typeof exports.default, 'function');
  const script = exports.default!({ contentScriptId: 'aktar-codemirror', postMessage: async () => null });
  assert.equal(typeof script.plugin, 'function');
  assert.doesNotThrow(() => script.plugin({}));
});

test('a pasted file goes to the bucket; when it can’t, it’s attached to the note instead', { skip: !hasMinio && 'minio is not installed' }, async () => {
  const endpoint = minio!.endpoint;
  const joplin = fakeJoplin(dataDir, {
    destinations: JSON.stringify([destination(endpoint)]),
    defaultDestinationId: 'TEST',
    secure_keys_test: JSON.stringify({ accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' }),
    pathTemplate: 'joplin/{notebook}/{short}.{ext}',
  });
  load(joplin.api);
  await joplin.start();
  const { rec } = joplin;
  const send = rec.onMessage!;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  const reply = (await send({ type: 'upload', id: '0a1b2c3d', filename: 'Shot.png', data: bytesToBase64(png) })) as { ok: boolean; text: string };
  assert.equal(reply.ok, true);
  const url = /^!\[Shot\]\((.+)\)$/.exec(reply.text)?.[1];
  assert.ok(url?.startsWith(`${endpoint}/notes/joplin/Work/Projects/`), reply.text);
  const client = new S3Client(destination(endpoint) as never, { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' }, nodeHttp);
  assert.deepEqual([...new Uint8Array((await client.download(url!.slice(`${endpoint}/notes/`.length)))!)], [...png]);

  // Wrong keys: nothing is lost, the file becomes an ordinary attachment.
  rec.settings.set('secure_keys_test', JSON.stringify({ accessKeyId: 'minioadmin', secretAccessKey: 'wrong' }));
  const failed = (await send({ type: 'upload', id: '1a1b2c3d', filename: 'Shot.png', data: bytesToBase64(png) })) as { ok: boolean; text: string };
  assert.equal(failed.ok, false);
  assert.equal(failed.text, '![Shot](:/r1)');
  assert.deepEqual(rec.resources, [{ props: { title: 'Shot.png', filename: 'Shot.png' }, bytes: [...png] }]);
  assert.match(rec.toasts.at(-1)?.message ?? '', /attached to the note instead/);
  assert.deepEqual(rec.toasts.at(-1)?.type, 'error');
});

test('a marker left behind in a note the editor moved away from is still replaced', async () => {
  const joplin = fakeJoplin(dataDir, {});
  load(joplin.api);
  await joplin.start();
  const { rec } = joplin;
  const send = rec.onMessage!;
  // No destination: the upload fails, and the file is attached instead.
  const reply = (await send({ type: 'upload', id: '2a1b2c3d', filename: 'a.txt', data: bytesToBase64(new TextEncoder().encode('hi')) })) as { text: string };
  assert.equal(reply.text, '[a.txt](:/r1)');
  rec.notes.get('n1')!.body = `x ${marker('2a1b2c3d', 'Uploading a.txt…')} y`;
  rec.selected = 'n2';
  await send({ type: 'gone', id: '2a1b2c3d', filename: 'a.txt', text: reply.text, uploaded: false });
  assert.equal(rec.notes.get('n1')!.body, 'x [a.txt](:/r1) y');

  // Deleted by the user in the open note: an uploaded link goes to the clipboard.
  await send({ type: 'gone', id: '3a1b2c3d', filename: 'b.png', text: '![b](https://f.example.com/b.png)', uploaded: true });
  assert.equal(rec.clipboard, '![b](https://f.example.com/b.png)');
});
