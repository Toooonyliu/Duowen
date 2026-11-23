import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { del, get, head, list, put, issueSignedToken, presignUrl } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';

export const MAX_DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_BLOB_UPLOAD_BYTES = 1024 ** 3;
const PREFIX = 'duowen-transcription/v1/';
const GRANT_LIFETIME_MS = 2 * 60 * 60 * 1000;
const CLEANUP_GRACE_MS = 10 * 60 * 1000;
const NO_STORE = { 'Cache-Control': 'no-store' };
const BLOB_SDK = { del, get, head, list, put, issueSignedToken, presignUrl, generateClientTokenFromReadWriteToken };
const JOB_LIFETIME_MS = 30 * 60 * 1000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;

export function mediaType(value) {
  if (typeof value !== 'string') return null;
  const type = value.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  return /^(?:(?:audio|video)\/[\w.+-]+|application\/(?:octet-stream|mp4|ogg))$/.test(type) ? type : null;
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: NO_STORE });
}

function failure(status, code, error) {
  return json({ code, error }, status);
}

function equal(left, right) {
  const actual = Buffer.from(left);
  const expected = Buffer.from(right);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function signature(payload, token, purpose = 'upload') {
  const signingKey = createHmac('sha256', token).update(`duowen-transcription/${purpose}-capability/v1`).digest();
  return createHmac('sha256', signingKey).update(payload).digest('base64url');
}

function grantPath({ expiresAt, id }) {
  return `${PREFIX}${expiresAt}-${id}`;
}

function verify(capability, token, purpose = 'upload') {
  if (!token || typeof capability !== 'string' || capability.length > 512) return null;
  const [payload, proof, extra] = capability.split('.');
  if (!payload || !proof || extra !== undefined || !equal(proof, signature(payload, token, purpose))) return null;

  try {
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() ||
        !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(grant.id) ||
        !Number.isSafeInteger(grant.size) || grant.size <= MAX_DIRECT_UPLOAD_BYTES || grant.size > MAX_BLOB_UPLOAD_BYTES ||
        mediaType(grant.contentType) !== grant.contentType) return null;
    return grant;
  } catch { return null; }
}

function expired(pathname, cutoff) {
  if (!pathname.startsWith(PREFIX)) return false;
  const match = /^(\d{13})-[\da-f-]{36}\/(?:recording|claim|job|accepted|result|cancelled)$/.exec(pathname.slice(PREFIX.length));
  return Boolean(match && Number(match[1]) <= cutoff);
}

async function readJsonStream(stream, limit) {
  const reader = stream?.getReader();
  if (!reader) throw new Error('Missing JSON body');
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); const error = new Error('JSON body too large'); error.code = 'BODY_TOO_LARGE'; throw error; }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally { reader.releaseLock(); }
}

export function createBlobUploadHandler(blob = BLOB_SDK) {
  async function authorize({ contentType, size }, token) {
    const type = mediaType(contentType);
    if (!type) return failure(415, 'UNSUPPORTED_MEDIA', 'Upload an audio or video file.');
    if (!Number.isSafeInteger(size) || size <= MAX_DIRECT_UPLOAD_BYTES || size > MAX_BLOB_UPLOAD_BYTES) {
      return failure(413, 'FILE_TOO_LARGE', 'Direct storage uploads accept files above 4 MiB and up to 1 GiB.');
    }
    const grant = { id: randomUUID(), expiresAt: Date.now() + GRANT_LIFETIME_MS, size, contentType: type };
    const pathname = grantPath(grant) + '/recording';
    const clientToken = await blob.generateClientTokenFromReadWriteToken({
      token,
      pathname,
      maximumSizeInBytes: size,
      allowedContentTypes: [type],
      validUntil: grant.expiresAt,
      allowOverwrite: false,
      addRandomSuffix: false,
      cacheControlMaxAge: 60,
    });
    const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
    const capability = `${payload}.${signature(payload, token)}`;
    return json({ pathname, clientToken, capability, job: { id: grant.id, accessToken: capability, engine: 'deepgram' } });
  }

  async function claim(path, token, body = 'consumed') {
    const abortSignal = AbortSignal.timeout(7000);
    try {
      await blob.put(path, body, { access: 'private', token, allowOverwrite: false, addRandomSuffix: false, abortSignal });
      return true;
    } catch (error) {
      // Distinguish an existing claim from a storage failure without relying on error message text.
      const existing = await blob.head(path, { token, abortSignal: AbortSignal.timeout(4000) }).catch(() => null);
      if (existing) return false;
      throw error;
    }
  }

  async function removeRecording(path, token) {
    try {
      await blob.del(path, { token, abortSignal: AbortSignal.timeout(7000) });
      return true;
    } catch {
      // The scheduled sweep retries deletions, including when this invocation terminates early.
      console.warn('Duowen recording cleanup deferred to the scheduled sweep.');
      return false;
    }
  }

  async function handle(action, request, { token, transcribe, start }) {
    try {
      if (action?.action === 'authorize') return await authorize(action, token);
      if (!['transcribe', 'cancel', 'start', 'cancelJob'].includes(action?.action)) {
        return failure(400, 'INVALID_ACTION', 'Choose a supported upload action.');
      }
      const grant = verify(action.capability, token);
      if (!grant) return failure(403, 'UPLOAD_CAPABILITY_INVALID', 'This upload link is invalid or expired. Upload the file again.');

      const folder = grantPath(grant);
      const path = folder + '/recording';
      const claimPath = folder + '/claim';
      const alreadyUsed = () => failure(409, 'UPLOAD_ALREADY_USED', 'This upload has already been submitted or cancelled.');

      if (action.action === 'start') return await startJob(grant, action.capability, request, token, start);
      if (action.action === 'cancelJob') return await cancelJob(grant, token);

      if (action.action === 'cancel') {
        if (!await claim(claimPath, token)) return alreadyUsed();
        if (!await removeRecording(path, token)) return failure(503, 'CLEANUP_PENDING', 'The recording is scheduled for cleanup.');
        return new Response(null, { status: 204, headers: NO_STORE });
      }

      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(265_000)]);
      const stored = await blob.get(path, { access: 'private', token, useCache: false, abortSignal: signal });
      if (stored?.statusCode !== 200) return failure(404, 'UPLOAD_NOT_FOUND', 'No completed upload was found. Upload the file again.');

      let claimed = false;
      try {
        claimed = await claim(claimPath, token);
        if (!claimed) return alreadyUsed();
        if (stored.blob.size !== grant.size || mediaType(stored.blob.contentType) !== grant.contentType) {
          return failure(422, 'UPLOAD_MISMATCH', 'The uploaded recording does not match its authorization.');
        }
        return await transcribe(stored.stream, grant.contentType, signal, grant.size);
      } finally {
        if (!stored.stream.locked) await stored.stream.cancel().catch(() => {});
        if (claimed) await removeRecording(path, token);
      }
    } catch {
      return failure(503, 'STORAGE_UNAVAILABLE', 'Temporary upload storage is unavailable. Please try again.');
    }
  }

  async function objectHead(path, token) {
    try { return await blob.head(path, { token, abortSignal: AbortSignal.timeout(7000) }); }
    catch (error) { if (error?.name === 'BlobNotFoundError') return null; throw error; }
  }

  async function readJson(path, token) {
    const stored = await blob.get(path, { access: 'private', token, useCache: false, abortSignal: AbortSignal.timeout(7000) });
    if (!stored || stored.statusCode === 404) return null;
    if (stored.statusCode !== 200) throw new Error('Storage read failed');
    return readJsonStream(stored.stream, MAX_RESULT_BYTES);
  }

  async function writeOnce(path, value, token) {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > MAX_RESULT_BYTES) throw new Error('Result too large');
    try {
      await blob.put(path, body, { access: 'private', token, contentType: 'application/json',
        allowOverwrite: false, addRandomSuffix: false, cacheControlMaxAge: 60, abortSignal: AbortSignal.timeout(7000) });
      return true;
    } catch (error) {
      if (await objectHead(path, token)) return false;
      throw error;
    }
  }

  function jobResponse(grant, capability, state = { status: 'processing' }) {
    return json({ ...state, job: { id: grant.id, accessToken: capability, engine: 'deepgram' } }, 202);
  }

  async function readJob(folder, token) {
    // Metadata is part of the atomic claim, so a claimed upload always has a
    // readable status and deadline. Keep reading older /job objects as well.
    const previous = await readJson(folder + '/job', token);
    if (previous) return previous;
    try {
      const claimed = await readJson(folder + '/claim', token);
      return claimed?.kind === 'async-job' ? claimed : null;
    } catch (error) {
      // Legacy synchronous uploads use the non-JSON marker "consumed".
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async function jobState(grant, token) {
    const folder = grantPath(grant);
    if (await objectHead(folder + '/cancelled', token)) return { status: 'cancelled', stoppedWaiting: true };
    const job = await readJob(folder, token);
    if (!job) return null;
    const result = await readJson(folder + '/result', token);
    if (await objectHead(folder + '/cancelled', token)) return { status: 'cancelled', stoppedWaiting: true };
    if (result) return result;
    if (Date.now() >= job.deadline) {
      await removeRecording(folder + '/recording', token);
      return { status: 'failed', error: 'The transcription service did not return a result in time. Please try a shorter recording.' };
    }
    return { status: 'processing' };
  }

  async function startJob(grant, capability, request, token, start) {
    const folder = grantPath(grant);
    const existing = await jobState(grant, token);
    if (existing) return jobResponse(grant, capability, existing);
    if (typeof start !== 'function') return failure(503, 'BACKEND_NOT_CONFIGURED', 'The transcription service is not connected yet.');
    const stored = await objectHead(folder + '/recording', token);
    if (!stored) return failure(404, 'UPLOAD_NOT_FOUND', 'No completed upload was found. Upload the file again.');
    if (stored.size !== grant.size || mediaType(stored.contentType) !== grant.contentType) {
      return failure(422, 'UPLOAD_MISMATCH', 'The uploaded recording does not match its authorization.');
    }
    const callbackUrl = new URL('/api/deepgram-callback', request.url);
    if (!['http:', 'https:'].includes(callbackUrl.protocol)) return failure(400, 'INVALID_CALLBACK', 'The deployment address is invalid.');
    const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
    callbackUrl.searchParams.set('capability', `${payload}.${signature(payload, token, 'callback')}`);
    const deadline = Math.min(grant.expiresAt, Date.now() + JOB_LIFETIME_MS);
    // Exact-file read permission is sent only to Deepgram; no audio crosses the function.
    const signedToken = await blob.issueSignedToken({ token, pathname: folder + '/recording', operations: ['get'], validUntil: deadline, abortSignal: AbortSignal.timeout(10_000) });
    const { presignedUrl } = await blob.presignUrl(signedToken, { operation: 'get', pathname: folder + '/recording', access: 'private', useCache: false, validUntil: deadline });
    const job = JSON.stringify({ kind: 'async-job', startedAt: Date.now(), deadline });
    if (!await claim(folder + '/claim', token, job)) {
      const state = await jobState(grant, token);
      return state ? jobResponse(grant, capability, state) : failure(409, 'UPLOAD_ALREADY_USED', 'This upload is already being submitted or was cancelled. Check its status shortly.');
    }
    // A concurrent stop-waiting request must prevent a newly scheduled submission.
    if (await objectHead(folder + '/cancelled', token)) return jobResponse(grant, capability, { status: 'cancelled', stoppedWaiting: true });
    try {
      const accepted = await start(presignedUrl, callbackUrl.href);
      if (accepted?.error) {
        await writeOnce(folder + '/result', { status: 'failed', error: accepted.error }, token);
        await removeRecording(folder + '/recording', token);
      } else if (typeof accepted?.requestId === 'string') {
        await writeOnce(folder + '/accepted', { requestId: accepted.requestId }, token);
      }
      // An interrupted provider response is ambiguous. Keep ownership and wait for
      // its authenticated callback, rather than issuing a second billable request.
    } catch { /* The persisted deadline turns a missing callback into an actionable failure. */ }
    const state = await jobState(grant, token);
    if (state?.status === 'cancelled') await removeRecording(folder + '/result', token);
    return jobResponse(grant, capability, state || { status: 'processing' });
  }

  async function cancelJob(grant, token) {
    const folder = grantPath(grant);
    // This immutable tombstone always wins over result writes, including late callbacks.
    await writeOnce(folder + '/cancelled', { stoppedAt: Date.now() }, token);
    await claim(folder + '/claim', token);
    const inputRemoved = await removeRecording(folder + '/recording', token);
    const resultRemoved = await removeRecording(folder + '/result', token);
    return json({ status: 'cancelled', stoppedWaiting: true, ...(!inputRemoved || !resultRemoved ? { cleanupPending: true } : {}) });
  }

  async function status(request, { token }) {
    const authorization = request.headers.get('authorization') || '';
    const grant = verify(authorization.startsWith('Bearer ') ? authorization.slice(7) : null, token);
    if (!grant) return failure(403, 'UPLOAD_CAPABILITY_INVALID', 'This transcription link is invalid or expired. Upload the file again.');
    try {
      const state = await jobState(grant, token);
      return state ? json(state) : failure(404, 'JOB_NOT_FOUND', 'This transcription has not been submitted.');
    } catch { return failure(503, 'STORAGE_UNAVAILABLE', 'Transcription status is temporarily unavailable. Please try again.'); }
  }

  async function callback(request, { token, normalize }) {
    const grant = verify(new URL(request.url).searchParams.get('capability'), token, 'callback');
    if (!grant) return failure(403, 'CALLBACK_INVALID', 'Callback authorization is invalid or expired.');
    const folder = grantPath(grant);
    try {
      const job = await readJob(folder, token);
      if (!job) return failure(404, 'JOB_NOT_FOUND', 'No submitted transcription was found.');
      if (await objectHead(folder + '/cancelled', token)) {
        await removeRecording(folder + '/recording', token);
        await removeRecording(folder + '/result', token);
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      if (await objectHead(folder + '/result', token)) {
        await removeRecording(folder + '/recording', token);
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      if (Date.now() >= job.deadline) {
        await removeRecording(folder + '/recording', token);
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      let payload;
      try { payload = await readJsonStream(request.body, MAX_RESULT_BYTES); }
      catch (error) {
        if (error.code !== 'BODY_TOO_LARGE') return failure(400, 'INVALID_CALLBACK_BODY', 'The callback could not be read.');
        await writeOnce(folder + '/result', { status: 'failed', error: 'The transcript is too large to receive. Split this recording into shorter sessions and upload them separately.' }, token);
        if (await objectHead(folder + '/cancelled', token)) await removeRecording(folder + '/result', token);
        await removeRecording(folder + '/recording', token);
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      const accepted = await readJson(folder + '/accepted', token);
      const requestId = payload?.metadata?.request_id || payload?.request_id;
      if (accepted && accepted.requestId !== requestId) return failure(403, 'CALLBACK_MISMATCH', 'The callback does not match the submitted request.');
      let result;
      try {
        const transcript = normalize(payload);
        result = transcript?.segments?.length
          ? { status: 'completed', result: transcript }
          : { status: 'failed', error: transcript ? 'No speech was detected. Try a recording with clear speech.' : 'The recording could not be transcribed. Try MP3, M4A, WAV or an MP4 with audio.' };
      } catch { result = { status: 'failed', error: 'The transcription service returned an unreadable result.' }; }
      await writeOnce(folder + '/result', result, token);
      // Recheck after the write: cancellation may have raced with normalization/storage.
      if (await objectHead(folder + '/cancelled', token)) await removeRecording(folder + '/result', token);
      await removeRecording(folder + '/recording', token);
      return new Response(null, { status: 204, headers: NO_STORE });
    } catch { return failure(503, 'STORAGE_UNAVAILABLE', 'The result could not be stored yet. Retry the callback.'); }
  }

  async function cleanup(request, { token, cronSecret }) {
    if (!cronSecret || !equal(request.headers.get('authorization') ?? '', `Bearer ${cronSecret}`)) {
      return failure(401, 'UNAUTHORIZED', 'Cleanup authorization is required.');
    }
    if (!token) return failure(503, 'STORAGE_UNAVAILABLE', 'Temporary upload storage is unavailable.');

    const abortSignal = AbortSignal.timeout(260_000);
    const cutoff = Date.now() - CLEANUP_GRACE_MS;
    let cursor;
    let deleted = 0;
    try {
      do {
        const page = await blob.list({ prefix: PREFIX, cursor, limit: 250, token, abortSignal });
        const paths = page.blobs.map(item => item.pathname).filter(pathname => expired(pathname, cutoff));
        if (paths.length) {
          await blob.del(paths, { token, abortSignal });
          deleted += paths.length;
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return json({ deleted });
    } catch {
      return failure(503, 'CLEANUP_FAILED', 'The temporary storage sweep did not finish.');
    }
  }

  return { handle, cleanup, status, callback };
}
