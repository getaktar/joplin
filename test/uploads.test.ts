import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AppBridge } from '../src/bridge/bridge.ts';
import type { DestinationConfig } from '../src/core/types.ts';
import type { HttpClient } from '../src/s3/client.ts';
import type { DestinationStore } from '../src/store/destinations.ts';
import { Uploads } from '../src/uploads.ts';

const destination: DestinationConfig = {
  id: 'D1',
  name: 'Test',
  preset: 'customS3',
  endpoint: 'http://127.0.0.1:9',
  region: 'us-east-1',
  bucket: 'b',
  publicBaseURL: 'https://files.example.com',
  objectPathTemplate: '{filename}.{ext}',
  forcePathStyle: true,
};
const context = { notebook: '', note: '' };
const store = { credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's' }), hasKeys: () => true } as unknown as DestinationStore;
const bridge = { state: { kind: 'off' }, knows: () => false, ensureFresh: async () => {} } as unknown as AppBridge;

test('files with one name sent at once keep their own keys, others go up side by side', async () => {
  const objects = new Map<string, number>();
  let running = 0;
  let most = 0;
  const http: HttpClient = async (request) => {
    const url = new URL(request.url);
    const key = decodeURIComponent(url.pathname.slice(3));
    // Slow enough for two that don't wait for each other to both find the name free.
    await new Promise((resolve) => setTimeout(resolve, 5));
    let text = '';
    if (request.method === 'GET') {
      const found = [...objects].filter(([name]) => name.startsWith(url.searchParams.get('prefix') ?? ''));
      text = `<ListBucketResult>${found.map(([name, size]) => `<Contents><Key>${name}</Key><Size>${size}</Size></Contents>`).join('')}</ListBucketResult>`;
    } else {
      assert.equal(request.method, 'PUT');
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      assert.ok(!objects.has(key), `${key} was written twice`);
      objects.set(key, (request.body as ArrayBuffer).byteLength);
    }
    return { status: 200, headers: {}, text, arrayBuffer: new ArrayBuffer(0) };
  };
  const uploads = new Uploads(store, bridge, () => ({ pathTemplate: '', removeLocation: false }), http);
  const names = ['a.txt', 'a.txt', 'b.txt', 'a.txt', 'c.txt'];
  const done = await Promise.all(names.map((name, index) => uploads.upload(new Uint8Array(index + 1), name, destination, context)));
  assert.equal(new Set(done.map((file) => file.key)).size, names.length);
  assert.deepEqual(done.map((file) => objects.get(file.key)), [1, 2, 3, 4, 5], 'each link leads to its own file');
  assert.equal(done[0]!.key, 'a.txt', 'the first asked for gets the plain name');
  assert.equal(most, 3);
});
