/**
 * The Aktar app connection against a stand-in for the app's local API on
 * 127.0.0.1, through Node's HTTP client, as the plugin sends it in Joplin.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AppBridge, appKindName } from '../src/bridge/bridge.ts';
import { nodeHttp } from '../src/nodeHttp.ts';
import { DestinationStore } from '../src/store/destinations.ts';
import { Uploads } from '../src/uploads.ts';
import { freePort, memoryBackend, startFakeApp } from './helpers.ts';

// A made-up token in the apps' format (hex).
const TOKEN = 'ab12'.repeat(8);
const http = nodeHttp;
const settings = () => ({ pathTemplate: '', removeLocation: true });

test('connecting adopts the app’s destinations and uploads go through it', async () => {
  const app = await startFakeApp(TOKEN);
  try {
    const backend = memoryBackend();
    const store = new DestinationStore(backend);
    const bridge = new AppBridge(backend, store, http);
    const state = await bridge.save(TOKEN, app.port);
    assert.equal(state.kind, 'connected');
    assert.deepEqual(
      store.all().map((d) => [d.id, d.preset, d.fromApp, d.appKind]),
      [['D1', 'cloudflareR2', true, undefined], ['D2', 'customS3', true, undefined], ['D3', 'customS3', true, 'http'], ['D4', 'customS3', true, 'webdav']],
    );
    assert.deepEqual(
      store.all().map((d) => appKindName(d.appKind, d.appProvider)),
      [null, null, 'Custom Uploader', 'Nextcloud'],
    );
    assert.equal(store.defaultDestination()?.id, 'D2', 'the app’s default');
    assert.equal(backend.secrets.get('app-token'), TOKEN);
    assert.equal(app.withOrigin, 0, 'requests look like a program’s, not a page’s');

    const uploads = new Uploads(store, bridge, settings, http);
    const destination = store.find('d1');
    assert.ok(destination && uploads.canUpload(destination));
    const data = new Uint8Array([1, 2, 3, 250]);
    const uploaded = await uploads.upload(data, 'Shot 1.png', destination, { notebook: 'n', note: 'p' });
    assert.equal(uploaded.viaApp, true);
    assert.equal(uploaded.url, 'https://shots.example.com/2026/11/Shot 1.png');
    assert.deepEqual(app.uploads.map((u) => [u.destinationId, u.filename, [...u.body]]), [['d1', 'Shot 1.png', [1, 2, 3, 250]]]);

    await bridge.disconnect();
    assert.equal(store.all().length, 0, 'the app’s destinations go with it');
    assert.equal(backend.secrets.has('app-token'), false);
  } finally {
    await app.close();
  }
});

test('an app that can’t prove it has the token never gets it', async () => {
  const app = await startFakeApp(TOKEN, { impostor: true });
  try {
    const backend = memoryBackend();
    const bridge = new AppBridge(backend, new DestinationStore(backend), http);
    const state = await bridge.save(TOKEN, app.port);
    assert.equal(state.kind, 'error');
    assert.match(bridge.describe(), /couldn't prove it's Aktar/);
    assert.equal(app.authorized, 0);
  } finally {
    await app.close();
  }
});

test('nothing listening means the app isn’t running', async () => {
  const backend = memoryBackend();
  const store = new DestinationStore(backend);
  const bridge = new AppBridge(backend, store, http);
  const state = await bridge.save(TOKEN, await freePort());
  assert.equal(state.kind, 'notRunning');
  // A destination used only through the app can't fall back to keys that aren't here.
  await store.upsert({ id: 'X', name: 'X', preset: 'minIO', endpoint: '', region: 'auto', bucket: 'b', publicBaseURL: 'https://x.example.com', objectPathTemplate: '{short}.{ext}', forcePathStyle: true, fromApp: true });
  const uploads = new Uploads(store, bridge, settings, http);
  await assert.rejects(uploads.upload(new Uint8Array([1]), 'a.txt', store.find('X')!, { notebook: '', note: '' }), /used through the Aktar app/);
});
