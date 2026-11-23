import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { parseAst } from 'rollup/parseAst';

// Exercise the real browser orchestration while replacing only the external
// Blob SDK/network. The 1 GiB fixture describes size; it never allocates 1 GiB.
const clientSource = await readFile(new URL('../src/transcription-client.js', import.meta.url), 'utf8');
const sdkBoundary = "await import('@vercel/blob/client')";
assert.ok(clientSource.includes(sdkBoundary));
const isolatedClient = clientSource.replace(sdkBoundary, '({ put: (...args) => globalThis.__testBlobPut(...args) })');
const { transcribeFile, resumeTranscription, cancelTranscriptionJob, checkDeepgramAvailability, getTranscriptionMode } =
  await import('data:text/javascript;base64,' + Buffer.from(isolatedClient).toString('base64'));
const originalFetch = globalThis.fetch;
const GiB = 1024 ** 3;
const capability = 'test-deepgram-capability';
const job = { id: 'large-recording-job', accessToken: capability, engine: 'deepgram' };
const transcript = { segments: [{ start: 0, end: 3, text: 'Returned by the service.', speakerId: 'speaker-0' }], speakers: [{ id: 'speaker-0', name: 'Speaker 1' }], duration: 3 };
let trace, uploads, polls, behavior, maxUploadBytes, startAttempts;
const file = size => ({ size, type: 'video/mp4', name: 'large-video.mp4', arrayBuffer() { throw new Error('The client must not buffer the whole recording.'); } });

beforeEach(() => {
  trace = []; uploads = []; polls = 0; startAttempts = 0; behavior = 'complete'; maxUploadBytes = GiB;
  globalThis.window = { __DUOWEN_CONFIG__: { transcriptionProvider: 'deepgram', transcriptionPollMs: 500 } };
  globalThis.__testBlobPut = async (pathname, recording, options) => {
    uploads.push({ pathname, recording, options });
    options.onUploadProgress({ percentage: 42 });
    if (behavior === 'abort-upload') {
      await new Promise((resolve, reject) => {
        if (options.abortSignal.aborted) reject(options.abortSignal.reason);
        else options.abortSignal.addEventListener('abort', () => reject(options.abortSignal.reason), { once: true });
      });
    }
    return { pathname };
  };
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    trace.push({ url, method: options.method || 'GET', authorization: new Headers(options.headers).get('Authorization'), body });
    if (url === '/api/deepgram' && !body) return Response.json({ configured: true, maxUploadBytes });
    if (body?.action === 'authorize') return Response.json({ pathname: 'test/recording', clientToken: 'file-scoped-client-token', capability, job });
    if (body?.action === 'start') {
      startAttempts++;
      if (behavior === 'lost-start' && startAttempts === 1) throw new TypeError('Lost acknowledgement');
      return Response.json({ status: 'processing', job }, { status: 202 });
    }
    if (body?.action === 'cancel') return new Response(null, { status: 204 });
    if (body?.action === 'cancelJob') return Response.json({ status: 'cancelled', stoppedWaiting: true });
    if (url === '/api/deepgram?job=1') {
      polls++;
      if (behavior === 'cancelled') return Response.json({ status: 'cancelled' });
      if (behavior === 'retry-poll' && polls === 1) return Response.json({ error: 'Temporarily unavailable' }, { status: 503 });
      if (behavior === 'pending' || polls === 1) return Response.json({ status: 'processing' });
      return Response.json({ status: 'completed', result: transcript });
    }
    throw new Error('Unexpected request ' + url);
  };
});
after(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.window;
  delete globalThis.__testBlobPut;
});

test('the full 1 GiB boundary uses private multipart upload and authenticated GET polling', async () => {
  await checkDeepgramAvailability();
  assert.equal(getTranscriptionMode().maxUploadBytes, GiB);
  const events = [];
  const recording = file(GiB);
  const result = await transcribeFile(recording, { onProgress: event => events.push(event) });
  assert.equal(result.engine, 'deepgram');
  assert.equal(result.segments[0].text, transcript.segments[0].text);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].recording, recording);
  assert.equal(uploads[0].options.access, 'private');
  assert.equal(uploads[0].options.multipart, true);
  assert.equal(trace.find(item => item.body?.action === 'authorize').body.size, GiB);
  assert.equal(trace.filter(item => item.method === 'POST').length, 2, 'polling must not exhaust the POST rate limit');
  assert.ok(trace.filter(item => item.url.includes('?job')).every(item => item.authorization === 'Bearer ' + capability));
  assert.ok(trace.every(item => !item.url.includes(capability)));
  assert.ok(events.some(event => event.stage === 'uploading' && event.percent === 42));
  assert.ok(events.some(event => event.job?.engine === 'deepgram' && event.job.accessToken === capability));
});

test('one byte over 1 GiB is rejected before authorization or reading the file', async () => {
  await checkDeepgramAvailability();
  await assert.rejects(transcribeFile(file(GiB + 1)), { code: 'FILE_TOO_LARGE', message: 'This version supports files up to 1 GiB.' });
  assert.equal(uploads.length, 0);
  assert.equal(trace.filter(item => item.method === 'POST').length, 0);
});

test('availability preserves the server cap and fails closed when storage is not configured', async () => {
  maxUploadBytes = 4 * 1024 ** 2;
  await checkDeepgramAvailability();
  await assert.rejects(transcribeFile(file(101 * 1024 ** 2)), { code: 'FILE_TOO_LARGE' });
  assert.equal(trace.filter(item => item.method === 'POST').length, 0);
});

test('a lost start acknowledgement retries the same capability and does not upload twice', async () => {
  behavior = 'lost-start';
  await checkDeepgramAvailability();
  const result = await transcribeFile(file(500 * 1024 ** 2));
  assert.equal(result.segments.length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(startAttempts, 2);
  assert.ok(trace.filter(item => item.body?.action === 'start').every(item => item.body.capability === capability));
});

test('refresh resumes the Deepgram job without choosing a file or using the WhisperX endpoint', async () => {
  behavior = 'retry-poll';
  const result = await resumeTranscription(job);
  assert.equal(result.engine, 'deepgram');
  assert.equal(uploads.length, 0);
  assert.equal(trace.filter(item => item.body?.action === 'authorize').length, 0);
  assert.equal(startAttempts, 1);
  assert.equal(polls, 2);
  assert.ok(trace.every(item => item.url.startsWith('/api/deepgram')));
});

test('stopping a saved job is explicitly different from cancelling provider processing', async () => {
  assert.deepEqual(await cancelTranscriptionJob(job), { status: 'cancelled', stoppedWaiting: true });
  assert.equal(trace[0].body.action, 'cancelJob');
  assert.equal(trace[0].body.capability, capability);
  behavior = 'cancelled';
  await assert.rejects(resumeTranscription(job), { code: 'SERVER_CANCELLED', cancellationConfirmed: true, stoppedWaiting: true });
});

test('an upload abort cleans up the upload without starting the provider', async () => {
  behavior = 'abort-upload';
  await checkDeepgramAvailability();
  const controller = new AbortController();
  const pending = transcribeFile(file(GiB), { signal: controller.signal, onProgress: event => { if (event.stage === 'uploading') controller.abort(); } });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(startAttempts, 0);
  assert.equal(trace.filter(item => item.body?.action === 'cancel').length, 1);
});

test('a local processing deadline retains server work instead of claiming it was cancelled', async () => {
  behavior = 'pending';
  window.__DUOWEN_CONFIG__.transcriptionTimeoutMs = 1000;
  const events = [];
  await assert.rejects(resumeTranscription(job, { onProgress: event => events.push(event) }), { code: 'DEEPGRAM_WAIT_TIMEOUT' });
  assert.ok(events.some(event => event.job?.accessToken === capability));
  assert.equal(trace.filter(item => ['cancel', 'cancelJob'].includes(item.body?.action)).length, 0);
});

test('the UI persists Deepgram job routing and reports stopped waiting after confirmation', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const ast = parseAst(source);
  const allowed = new Set(['STORAGE_KEY','esc','uid','clone','icon','formatTime','state','localFiles','transcriptionQueue','transcriptionJobs','activeTranscription','activeStages','icons']);
  const functions = new Set(['transcriptionMode','isTranscribing','elapsedLabel','progressLabel','recordById','normalize','persist','queueTranscription','pumpTranscriptionQueue','cancelTranscription','confirmTranscriptionCancellation','cancellationRetention','cancellationActions']);
  const declarations = ast.body.filter(node => node.type === 'FunctionDeclaration' && functions.has(node.id.name) || node.type === 'VariableDeclaration' && node.declarations.some(declaration => allowed.has(declaration.id.name)));
  let persisted, pendingOptions;
  const context = vm.createContext({
    crypto: { randomUUID: () => 'browser-recording' }, AbortController,
    getTranscriptionMode: () => ({ configured: true, engine: 'deepgram', maxUploadBytes: GiB }),
    localStorage: { setItem: (key, value) => { persisted = JSON.parse(value); } },
    resumeTranscription: (saved, options) => { pendingOptions = options; options.onProgress({ stage: 'transcribing', job: saved }); return new Promise(() => {}); },
    cancelTranscriptionJob: async () => ({ status: 'cancelled', stoppedWaiting: true }),
    refreshTranscriptionViews() {}, notify() {},
    setInterval: () => 1, clearInterval() {},
  });
  vm.runInContext(declarations.map(node => source.slice(node.start, node.end)).join('\n'), context);
  const app = vm.runInContext('({state, queueTranscription, normalize, cancelTranscription, cancellationRetention, cancellationActions})', context);
  const recording = app.normalize({ id: 'r', source: 'local-upload', status: 'transcribing', segments: [], transcription: { engine: 'deepgram', job } }, 0);
  app.state.recordings = [recording];
  app.queueTranscription(recording, null, { resumeJob: job });
  assert.equal(recording.transcription.engine, 'deepgram');
  assert.equal(persisted.recordings[0].transcription.job.engine, 'deepgram');
  assert.match(app.cancellationRetention(recording), /refresh/);
  assert.match(app.cancellationRetention({ status: 'transcribing', transcription: { engine: 'deepgram' } }), /until the transcript is ready/);
  assert.doesNotMatch(app.cancellationRetention(recording), /until the transcript is ready/);
  assert.match(app.cancellationActions(recording), /Stop waiting/);
  await app.cancelTranscription(recording);
  assert.equal(recording.transcription.stoppedWaiting, true);
  assert.equal(recording.transcription.job, undefined);
  assert.equal(pendingOptions.signal.aborted, true);
});
