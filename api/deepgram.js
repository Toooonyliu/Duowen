import { toTranscript } from '../server/deepgram-result.js';
import { createBlobUploadHandler, MAX_BLOB_UPLOAD_BYTES, MAX_DIRECT_UPLOAD_BYTES, mediaType } from '../server/deepgram-upload.js';

const REQUEST_TIMEOUT_MS = 50_000;
const BLOB_REQUEST_TIMEOUT_MS = 250_000;
const MAX_ACTION_BYTES = 4096;
const LISTEN_URL = 'https://api.deepgram.com/v1/listen?' + new URLSearchParams({
  model: 'nova-3',
  language: 'multi',
  diarize_model: 'latest',
  smart_format: 'true',
  utterances: 'true',
  mip_opt_out: 'true',
});
const NO_STORE = { 'Cache-Control': 'no-store' };
const uploads = createBlobUploadHandler();

function errorResponse(status, code, error, headers) {
  return Response.json({ code, error }, { status, headers: { ...NO_STORE, ...headers } });
}

async function readRequestBody(request, maximumBytes) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();

  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}


function providerError(status) {
  if (status === 429) return errorResponse(429, 'PROVIDER_BUSY', 'The transcription service is busy. Please try again shortly.');
  if (status === 402) return errorResponse(503, 'PROVIDER_CREDITS_EXHAUSTED', 'The transcription service is out of credits.');
  if (status === 401 || status === 403) return errorResponse(503, 'PROVIDER_UNAVAILABLE', 'The transcription service is unavailable.');
  if (status === 413) return errorResponse(413, 'FILE_TOO_LARGE', 'The transcription service could not accept a file of this size.');
  if (status === 400 || status === 415 || status === 422) {
    return errorResponse(422, 'INVALID_MEDIA', 'The recording could not be read. Try MP3, M4A, WAV or an MP4 with audio.');
  }
  return errorResponse(502, 'PROVIDER_ERROR', 'The transcription service could not process this recording.');
}

async function transcribeRecording(recording, contentType, signal, apiKey, size) {
  const deadline = AbortSignal.timeout(size ? BLOB_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  try {
    const headers = { Authorization: `Token ${apiKey}`, 'Content-Type': contentType, Accept: 'application/json' };
    if (size) headers['Content-Length'] = String(size);
    const response = await fetch(LISTEN_URL, {
      method: 'POST',
      headers,
      body: recording,
      ...(size ? { duplex: 'half' } : {}),
      redirect: 'error',
      signal: AbortSignal.any([signal, deadline]),
    });
    if (!response.ok) return providerError(response.status);

    const transcript = toTranscript(await response.json());
    if (!transcript) return errorResponse(502, 'INVALID_RESULT', 'The transcription service returned an unreadable transcript.');
    if (!transcript.segments.length) return errorResponse(422, 'NO_SPEECH', 'No speech was detected. Try a recording with clear speech.');
    return Response.json(transcript, { headers: NO_STORE });
  } catch {
    if (deadline.aborted) return errorResponse(504, 'PROVIDER_TIMEOUT', 'Transcription took too long. Try a shorter recording.');
    return errorResponse(502, 'PROVIDER_ERROR', 'The transcription service could not complete this request.');
  }
}

async function submitRecording(audioUrl, callbackUrl, apiKey) {
  const url = new URL(LISTEN_URL);
  url.searchParams.set('callback', callbackUrl);
  url.searchParams.set('callback_method', 'post');
  // Words already carry speaker/timing data. Avoid duplicating them in utterances
  // so long recordings have smaller callbacks under Vercel's request-body limit.
  url.searchParams.set('utterances', 'false');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ url: audioUrl }),
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    const safe = await providerError(response.status).json();
    return { error: safe.error };
  }
  const payload = await response.json();
  if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('Missing request ID');
  return { requestId: payload.request_id };
}

export default {
  async fetch(request) {
    const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
    const token = process.env.BLOB_READ_WRITE_TOKEN?.trim();
    const cronSecret = process.env.CRON_SECRET?.trim();
    const blobConfigured = Boolean(token && cronSecret);
    const url = new URL(request.url);
    if (request.method === 'GET') {
      if (url.searchParams.get('job') === '1') return uploads.status(request, { token });
      if (url.searchParams.get('cleanup') === '1') return uploads.cleanup(request, { token, cronSecret });
      const maxUploadBytes = apiKey && blobConfigured ? MAX_BLOB_UPLOAD_BYTES : MAX_DIRECT_UPLOAD_BYTES;
      return Response.json({ configured: Boolean(apiKey), maxUploadBytes }, { status: apiKey ? 200 : 503, headers: NO_STORE });
    }
    if (request.method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Use POST to upload a recording.', { Allow: 'GET, POST' });

    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) {
      return errorResponse(403, 'ORIGIN_NOT_ALLOWED', 'Upload recordings directly from Duowen.');
    }

    const contentTypeHeader = request.headers.get('content-type') ?? '';
    if (contentTypeHeader.split(';')[0].trim().toLowerCase() === 'application/json') {
      if (!blobConfigured) return errorResponse(503, 'BLOB_NOT_CONFIGURED', 'Large file uploads are unavailable. Choose a recording under 4 MB.');
      let action;
      try {
        const body = await readRequestBody(request, MAX_ACTION_BYTES);
        if (!body) return errorResponse(413, 'UPLOAD_ACTION_TOO_LARGE', 'The upload action is too large.');
        action = JSON.parse(body.toString('utf8'));
      } catch {
        return errorResponse(400, 'INVALID_ACTION', 'The upload action could not be read.');
      }
      if (!apiKey && !['cancel', 'cancelJob'].includes(action?.action)) {
        return errorResponse(503, 'BACKEND_NOT_CONFIGURED', 'The transcription service is not connected yet.');
      }
      return uploads.handle(action, request, {
        token,
        start: (audioUrl, callbackUrl) => submitRecording(audioUrl, callbackUrl, apiKey),
        transcribe: (recording, contentType, signal, size) => transcribeRecording(recording, contentType, signal, apiKey, size),
      });
    }

    if (!apiKey) return errorResponse(503, 'BACKEND_NOT_CONFIGURED', 'The transcription service is not connected yet.');
    const contentType = mediaType(contentTypeHeader);
    if (!contentType) return errorResponse(415, 'UNSUPPORTED_MEDIA', 'Upload an audio or video file.');
    const tooLarge = () => errorResponse(413, 'FILE_TOO_LARGE', 'Direct uploads accept files up to 4 MB.');
    if (Number(request.headers.get('content-length')) > MAX_DIRECT_UPLOAD_BYTES) return tooLarge();
    let recording;
    try {
      recording = await readRequestBody(request, MAX_DIRECT_UPLOAD_BYTES);
    } catch {
      return errorResponse(400, 'UPLOAD_FAILED', 'The upload was interrupted. Please try again.');
    }
    if (!recording) return tooLarge();
    if (!recording.byteLength) return errorResponse(400, 'EMPTY_FILE', 'Choose a recording that contains audio.');

    return transcribeRecording(recording, contentType, request.signal, apiKey);
  },
};
