import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBlobUploadHandler, MAX_BLOB_UPLOAD_BYTES } from '../server/deepgram-upload.js';
import { toTranscript } from '../server/deepgram-result.js';

const token = 'unit-test-storage-signing-key';
const origin = 'https://duowen.example';
const input = { contentType: 'audio/wav', size: 1024 ** 3 };
const providerPayload = { metadata: { request_id: 'provider-1', duration: 90 }, results: { channels: [{ alternatives: [{ transcript: 'A real result.', words: [{ start: 0, end: 2, word: 'A real result.', speaker: 0 }] }] }] } };

function fixture() {
  const objects = new Map(), calls = [], hooks = {};
  const blob = {
    async generateClientTokenFromReadWriteToken(options) { calls.push(['authorize', options]); return 'test-client-token'; },
    async issueSignedToken(options) { calls.push(['sign', options]); return { delegationToken: 'test-delegation', clientSigningToken: 'test-signing' }; },
    async presignUrl(signed, options) { calls.push(['presign', options]); return { presignedUrl: 'https://blob.example/recording?private-get-test=1' }; },
    async put(path, body, options) {
      calls.push(['put', path, options]);
      if (hooks.beforePut) await hooks.beforePut(path);
      if (options.allowOverwrite === false && objects.has(path)) throw new Error('Already exists');
      objects.set(path, { body: String(body), size: Buffer.byteLength(String(body)), contentType: options.contentType || 'text/plain' });
      return { pathname: path };
    },
    async head(path) { if (hooks.head) await hooks.head(path); return objects.get(path) || null; },
    async get(path) {
      calls.push(['get', path]);
      if (hooks.get) await hooks.get(path);
      const value = objects.get(path);
      return value ? { statusCode: 200, blob: value, stream: new Response(value.body).body } : null;
    },
    async del(paths) {
      for (const path of Array.isArray(paths) ? paths : [paths]) {
        calls.push(['delete', path]);
        if (hooks.del) await hooks.del(path);
        objects.delete(path);
      }
    },
    async list() { return { blobs: [...objects.keys()].map(pathname => ({ pathname })), hasMore: false }; },
  };
  const handler = createBlobUploadHandler(blob);
  const request = () => new Request(origin + '/api/deepgram', { method: 'POST' });
  const act = (action, options = {}) => handler.handle(action, request(), { token, ...options });
  async function authorized(fields = input) {
    const response = await act({ action: 'authorize', ...fields });
    assert.equal(response.status, 200);
    const grant = await response.json();
    objects.set(grant.pathname, { size: fields.size, contentType: fields.contentType, body: 'not a gigabyte; file transfer is mocked' });
    return grant;
  }
  let callbackUrl, submissions = 0;
  const start = async (audioUrl, callback) => { submissions++; callbackUrl = callback; assert.equal(audioUrl, 'https://blob.example/recording?private-get-test=1'); return { requestId: 'provider-1' }; };
  const status = grant => handler.status(new Request(origin + '/api/deepgram?job=1', { headers: { Authorization: 'Bearer ' + grant.capability } }), { token });
  const callback = payload => handler.callback(new Request(callbackUrl, { method: 'POST', body: JSON.stringify(payload) }), { token, normalize: toTranscript });
  return { handler, objects, calls, hooks, act, authorized, start, status, callback, callbackUrl: () => callbackUrl, submissions: () => submissions };
}

test('1 GiB is accepted exactly, larger files are refused, and the grant covers a slow upload', async () => {
  const f = fixture();
  assert.equal(MAX_BLOB_UPLOAD_BYTES, 1024 ** 3);
  const grant = await f.authorized();
  const authorization = f.calls.find(([action]) => action === 'authorize')[1];
  assert.equal(authorization.maximumSizeInBytes, 1024 ** 3);
  assert.ok(authorization.validUntil - Date.now() > 70 * 60 * 1000);
  assert.equal(authorization.allowOverwrite, false);
  assert.deepEqual(grant.job, { id: JSON.parse(Buffer.from(grant.capability.split('.')[0], 'base64url')).id, accessToken: grant.capability, engine: 'deepgram' });
  for (const size of [1024 ** 3 + 1, 4 * 1024 ** 2, -1, 2.5]) assert.equal((await f.act({ action: 'authorize', contentType: 'audio/wav', size })).status, 413);
});

test('async start uses an exact-path private GET URL and never reads the audio through the server', async () => {
  const f = fixture(), grant = await f.authorized();
  const response = await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).status, 'processing');
  assert.equal(f.calls.some(([action, path]) => action === 'get' && path === grant.pathname), false);
  const signing = f.calls.find(([action]) => action === 'sign')[1];
  assert.equal(signing.pathname, grant.pathname);
  assert.deepEqual(signing.operations, ['get']);
  assert.ok(signing.validUntil - Date.now() <= 30 * 60 * 1000);
  assert.equal(f.calls.find(([action]) => action === 'presign')[1].access, 'private');
  const callbackCapability = new URL(f.callbackUrl()).searchParams.get('capability');
  assert.notEqual(callbackCapability, grant.capability);
  assert.equal(new URL(f.callbackUrl()).pathname, '/api/deepgram-callback');
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal(f.submissions(), 1);
});

test('status and callback require their own capability; arbitrary paths and upload capabilities are rejected', async () => {
  const f = fixture(), grant = await f.authorized();
  assert.equal((await f.handler.status(new Request(origin + '/api/deepgram?job=1'), { token })).status, 403);
  assert.equal((await f.act({ action: 'start', capability: grant.capability + 'altered' }, { start: f.start })).status, 403);
  const wrong = new URL('/api/deepgram-callback', origin); wrong.searchParams.set('capability', grant.capability);
  assert.equal((await f.handler.callback(new Request(wrong, { method: 'POST', body: '{}' }), { token, normalize: toTranscript })).status, 403);
  assert.equal(f.submissions(), 0);
});

test('a callback stores normalized private text, deletes the recording, and tolerates provider retries', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal((await f.callback(providerPayload)).status, 204);
  const result = await (await f.status(grant)).json();
  assert.equal(result.status, 'completed');
  assert.equal(result.result.segments[0].text, 'A real result.');
  assert.equal(result.result.speakers[0].id, 'speaker-0');
  assert.equal(f.objects.has(grant.pathname), false);
  assert.equal((await f.callback(providerPayload)).status, 204);
  assert.equal(f.calls.filter(([action, path]) => action === 'put' && path.endsWith('/result')).length, 1);
  assert.ok(f.calls.filter(([action]) => action === 'put').every(([, , options]) => options.access === 'private'));
});

test('a callback for a different provider request cannot replace the result', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal((await f.callback({ ...providerPayload, metadata: { request_id: 'wrong-request' } })).status, 403);
  assert.equal((await (await f.status(grant)).json()).status, 'processing');
});

test('stop waiting wins over a callback, including cancellation during the result write', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  f.hooks.beforePut = async path => {
    if (!path.endsWith('/result')) return;
    f.hooks.beforePut = null;
    const response = await f.act({ action: 'cancelJob', capability: grant.capability });
    assert.deepEqual(await response.json(), { status: 'cancelled', stoppedWaiting: true });
  };
  assert.equal((await f.callback(providerPayload)).status, 204);
  assert.equal((await (await f.status(grant)).json()).status, 'cancelled');
  assert.equal([...f.objects.keys()].some(path => /\/(recording|result)$/.test(path)), false);
  assert.equal((await f.callback(providerPayload)).status, 204);
  assert.equal((await (await f.act({ action: 'start', capability: grant.capability }, { start: f.start })).json()).status, 'cancelled');
  assert.equal(f.submissions(), 1);
});

test('provider rejection is a failed job; uncertain submission is never retried automatically', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: async () => ({ error: 'The transcription service is out of credits.' }) });
  assert.equal((await (await f.status(grant)).json()).error, 'The transcription service is out of credits.');
  assert.equal(f.objects.has(grant.pathname), false);
  const g = fixture(), grant2 = await g.authorized(); let calls = 0;
  const interrupted = async () => { calls++; throw new Error('Response connection lost'); };
  await g.act({ action: 'start', capability: grant2.capability }, { start: interrupted });
  await g.act({ action: 'start', capability: grant2.capability }, { start: interrupted });
  assert.equal(calls, 1);
  assert.equal((await (await g.status(grant2)).json()).status, 'processing');
});

test('metadata mismatch never sends an unauthorized object to the speech service', async () => {
  const f = fixture(), grant = await f.authorized();
  f.objects.get(grant.pathname).size -= 1;
  assert.equal((await f.act({ action: 'start', capability: grant.capability }, { start: f.start })).status, 422);
  assert.equal(f.submissions(), 0);
});

test('failed input deletion is disclosed and cancellation still prevents result visibility', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  f.hooks.del = async () => { throw new Error('Storage unavailable'); };
  const result = await (await f.act({ action: 'cancelJob', capability: grant.capability })).json();
  assert.equal(result.cleanupPending, true);
  assert.equal((await (await f.status(grant)).json()).status, 'cancelled');
});

test('expiry makes stalled jobs fail and the sweep deletes only known expired job paths', async t => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31 * 60 * 1000);
  assert.equal((await (await f.status(grant)).json()).status, 'failed');
  t.mock.method(Date, 'now', () => now + 3 * 60 * 60 * 1000);
  assert.equal((await f.status(grant)).status, 403);
  const unrelated = grant.pathname.replace('/recording', '/keep-me');
  f.objects.set(unrelated, { body: 'unrelated' });
  f.objects.set('some-other-prefix/file', { body: 'unrelated' });
  const response = await f.handler.cleanup(new Request(origin + '/api/deepgram?cleanup=1', { headers: { Authorization: 'Bearer cron-test' } }), { token, cronSecret: 'cron-test' });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).deleted > 0);
  assert.deepEqual([...f.objects.keys()].sort(), [unrelated, 'some-other-prefix/file'].sort());
});

test('cached clients can still use the original synchronous transcription action', async () => {
  const f = fixture(), grant = await f.authorized({ contentType: 'audio/wav', size: 20 * 1024 ** 2 });
  const response = await f.act({ action: 'transcribe', capability: grant.capability }, { transcribe: async (stream, type, signal, size) => {
    assert.equal(type, 'audio/wav'); assert.equal(size, 20 * 1024 ** 2);
    assert.ok(stream instanceof ReadableStream);
    return Response.json({ segments: [{ text: 'Legacy client result' }] });
  } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).segments[0].text, 'Legacy client result');
  assert.equal(f.objects.has(grant.pathname), false);
});

test('an oversized callback produces an actionable failure and cleans up the audio', async () => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  const response = await f.handler.callback(new Request(f.callbackUrl(), { method: 'POST', body: ' '.repeat(4 * 1024 ** 2 + 1) }), { token, normalize: toTranscript });
  assert.equal(response.status, 204);
  const status = await (await f.status(grant)).json();
  assert.equal(status.status, 'failed');
  assert.match(status.error, /Split this recording/);
  assert.equal(f.objects.has(grant.pathname), false);
});

test('completed results survive duplicate callbacks after the processing deadline', async t => {
  const f = fixture(), grant = await f.authorized();
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  await f.callback(providerPayload);
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 31 * 60 * 1000);
  assert.equal((await f.callback(providerPayload)).status, 204);
  assert.equal((await (await f.status(grant)).json()).status, 'completed');
});

test('submission metadata is atomic with its claim; a separate job-write failure cannot orphan it', async () => {
  const f = fixture(), grant = await f.authorized();
  f.hooks.beforePut = async path => { if (path.endsWith('/job')) throw new Error('Injected job-metadata write failure'); };
  const response = await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal(response.status, 202);
  assert.equal(f.calls.some(([operation, path]) => operation === 'put' && path.endsWith('/job')), false);
  const metadata = JSON.parse(f.objects.get(grant.pathname.replace('/recording', '/claim')).body);
  assert.equal(metadata.kind, 'async-job');
  assert.ok(metadata.deadline > metadata.startedAt);
  assert.equal((await f.status(grant)).status, 200);
  await f.act({ action: 'start', capability: grant.capability }, { start: f.start });
  assert.equal(f.submissions(), 1);
});

test('an atomic claim write failure leaves the upload safely retryable', async () => {
  const f = fixture(), grant = await f.authorized();
  f.hooks.beforePut = async path => {
    if (path.endsWith('/claim')) { f.hooks.beforePut = null; throw new Error('Injected claim storage outage'); }
  };
  assert.equal((await f.act({ action: 'start', capability: grant.capability }, { start: f.start })).status, 503);
  assert.equal(f.submissions(), 0);
  assert.equal((await f.status(grant)).status, 404);
  assert.equal((await f.act({ action: 'start', capability: grant.capability }, { start: f.start })).status, 202);
  assert.equal((await f.status(grant)).status, 200);
  assert.equal(f.submissions(), 1);
});

test('concurrent start requests share one atomic job and only one provider submission', async () => {
  const f = fixture(), grant = await f.authorized();
  let release, entered = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  f.hooks.beforePut = async path => {
    if (!path.endsWith('/claim')) return;
    if (++entered === 2) release();
    await barrier;
  };
  const responses = await Promise.all([
    f.act({ action: 'start', capability: grant.capability }, { start: f.start }),
    f.act({ action: 'start', capability: grant.capability }, { start: f.start }),
  ]);
  assert.deepEqual(responses.map(response => response.status), [202, 202]);
  assert.equal(f.submissions(), 1);
  assert.equal((await (await f.status(grant)).json()).status, 'processing');
});

test('a lost atomic-write acknowledgement retains a readable bounded job without duplicate submissions', async t => {
  const f = fixture(), grant = await f.authorized();
  f.hooks.beforePut = async path => {
    if (!path.endsWith('/claim')) return;
    f.hooks.beforePut = null;
    // The storage service committed the object, but its acknowledgement was lost.
    const startedAt = Date.now();
    const body = JSON.stringify({ kind: 'async-job', startedAt, deadline: startedAt + 30 * 60 * 1000 });
    f.objects.set(path, { body, size: body.length, contentType: 'application/json' });
    throw new Error('Lost storage acknowledgement');
  };
  assert.equal((await f.act({ action: 'start', capability: grant.capability }, { start: f.start })).status, 202);
  assert.equal((await (await f.status(grant)).json()).status, 'processing');
  assert.equal(f.submissions(), 0);
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 31 * 60 * 1000);
  assert.equal((await (await f.status(grant)).json()).status, 'failed');
  assert.equal(f.objects.has(grant.pathname), false);
});
