import { createBlobUploadHandler } from '../server/deepgram-upload.js';
import { toTranscript } from '../server/deepgram-result.js';

const uploads = createBlobUploadHandler();
export default {
  async fetch(request) {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
    return uploads.callback(request, { token: process.env.BLOB_READ_WRITE_TOKEN?.trim(), normalize: toTranscript });
  },
};
