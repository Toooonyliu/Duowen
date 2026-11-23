# Deepgram large uploads

Updated November 22, 2026. Requested file range: 500 MiB–1 GiB. This change is prepared on `claude/tender-wozniak-a6q7cj`; production approval and live end-to-end verification are still pending.

## Request flow

- Up to 4 MiB: retain the existing direct `/api/deepgram` request.
- Above 4 MiB through exactly 1 GiB: authorize a size/type-bound private Blob upload, then upload directly from the browser using multipart transfer. The browser allows up to 60 minutes for uploading; keep the page open during this step.
- After uploading, persist the job capability and engine in the browser. An idempotent `start` action checks object metadata, records job ownership, and submits an exact-file signed private GET URL to Deepgram Nova-3. The Vercel function does not proxy the audio bytes.
- Deepgram delivers the result to the separate `/api/deepgram-callback` endpoint. Its capability is signed for callback use only. Polling uses GET `/api/deepgram?job=1` with the client capability in the Authorization header, never in a navigation URL.
- Refresh during processing reconnects to the saved job. A lost submission acknowledgement must not create a second billable provider request. An ambiguous provider response keeps waiting for its callback.

The callback route is separate from the existing six-POSTs-per-ten-minutes firewall rule on `/api/deepgram`. Keep the upload rule in place. The callback authenticates before reading/storing its body.

## Bounds and retention

- Upload/job capabilities expire two hours after authorization. Processing has a 30-minute server deadline; the signed audio URL ends at that deadline or capability expiry, whichever is sooner.
- Stopping waiting writes a cancellation tombstone, removes retained audio/results where possible, and ignores late callbacks. It does **not** promise to cancel processing or charges at Deepgram after acceptance.
- Completed/failed callbacks delete the input audio best-effort. Results remain available through the original capability expiry. The daily cleanup sweep removes only known expired paths under `duowen-transcription/v1/`, with a ten-minute grace. Failed deletion may therefore retain data until the next successful sweep; do not describe two hours as a guaranteed physical-deletion deadline.
- Async requests omit duplicate utterance data while retaining word timestamps and speakers. The application bounds callback bodies/results to 4 MiB; Vercel also has a 4.5 MB function request limit. An application-detected oversized callback gives a split-recording error. A callback rejected by the platform cannot reach that handler and eventually times out. File-size support is not a promise of unlimited recording duration.
- Browser storage quotas and the provider's own processing limits still apply. No plan upgrade or billing setting was changed.

## Deployment requirements

1. Obtain Tony's explicit production approval; do not merge or push main or open a PR.
2. Export the reviewed branch cleanly for deployment. Include `VITE_TRANSCRIPTION_PROVIDER=deepgram` in the build environment every time; it is not saved in the Vercel project settings.
3. Existing production secrets are `DEEPGRAM_API_KEY`, `BLOB_READ_WRITE_TOKEN`, and `CRON_SECRET`. Verify their presence without reading plaintext. Include `api/deepgram-callback.js` in the deployment; its configured maximum duration is 60 seconds.
4. Verify health reports `configured: true` and `maxUploadBytes: 1073741824` after release.
5. With authorized test media, verify private upload → accepted job → callback → transcript, refresh recovery, timestamp/speaker rendering, stop waiting, and cleanup. Then test a real file in the requested 500 MiB–1 GiB range. Do not use private user recordings without their authorization or commit test media.

Preview deployments currently lack the production-only Deepgram/cron secrets and are protected by Vercel SSO. Do not remove protection or copy secret values merely to obtain a preview test.

## Verification before deployment

- `npm ci` and `VITE_TRANSCRIPTION_PROVIDER=deepgram npm run build` passed. Build retains the existing large-chunk warning.
- `node --test tests/*.test.mjs`: 56 passed. Covers 1 GiB boundaries with simulated file sizes, multipart configuration, resume, cancellation races, callback authentication, idempotence, cleanup, and existing exports/WhisperX behavior. Fault tests cover atomic claim/job persistence and concurrent starts. These are not live 1 GiB transfers.
- Actual existing production storage: authorized, privately uploaded a 5 MiB synthetic disposable object using multipart, then successfully cleaned it up. No transcription was requested and no private media was used.
- Local upload UI with mocked health checked at 1280 px and 390 px: 1 GiB label, no horizontal overflow, no console warnings/errors. The browser automation failed while selecting a sparse 1 GiB + 1 byte test file; UI rejection of that real-size fixture is not verified. Automated client/server boundary checks passed.
- Still unverified: real signed-URL retrieval by Deepgram, live callback completion, refresh during a live async job, and a complete 500 MiB–1 GiB transcription. Production has not been updated by this change.

## Provider references

- [Deepgram prerecorded limits](https://developers.deepgram.com/docs/pre-recorded-audio)
- [Deepgram callbacks](https://developers.deepgram.com/docs/callback)
- [Vercel Blob multipart usage](https://vercel.com/docs/vercel-blob/usage-and-pricing)
- [Vercel signed Blob URLs](https://vercel.com/docs/vercel-blob/vercel-signed-urls)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
