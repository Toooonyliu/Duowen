import assert from 'node:assert/strict';
import { test } from 'node:test';
import api from '../api/deepgram.js';
import callback from '../api/deepgram-callback.js';

async function withEnvironment(values, action) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    return await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('health advertises 1 GiB only when provider, private storage, and cleanup are configured', async () => {
  await withEnvironment({ DEEPGRAM_API_KEY: 'test-only', BLOB_READ_WRITE_TOKEN: 'test-only', CRON_SECRET: 'test-only' }, async () => {
    let response = await api.fetch(new Request('https://duowen.example/api/deepgram'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { configured: true, maxUploadBytes: 1024 ** 3 });
    delete process.env.BLOB_READ_WRITE_TOKEN;
    response = await api.fetch(new Request('https://duowen.example/api/deepgram'));
    assert.deepEqual(await response.json(), { configured: true, maxUploadBytes: 4 * 1024 ** 2 });
    delete process.env.DEEPGRAM_API_KEY;
    assert.equal((await api.fetch(new Request('https://duowen.example/api/deepgram'))).status, 503);
  });
});

test('job GET uses bearer auth and the callback endpoint rejects missing/wrong-purpose authorization', async () => {
  await withEnvironment({ BLOB_READ_WRITE_TOKEN: 'test-only' }, async () => {
    assert.equal((await api.fetch(new Request('https://duowen.example/api/deepgram?job=1&capability=not-a-header'))).status, 403);
    assert.equal((await callback.fetch(new Request('https://duowen.example/api/deepgram-callback'))).status, 405);
    const response = await callback.fetch(new Request('https://duowen.example/api/deepgram-callback', { method: 'POST', body: '{}' }));
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
});
