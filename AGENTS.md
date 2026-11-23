# Prototype Instructions

## Large recording uploads (November 22, 2026)

- The requested Deepgram upload ceiling is 1 GiB per file. Keep browser validation, upload authorization, and the advertised server limit consistent.
- Large recordings upload directly to private Blob storage in parts; the server passes an exact-file, expiring read URL to Deepgram and receives an authenticated completion callback. Keep audio and callback capabilities out of logs, URL navigation, and source control.
- A Deepgram stop action stops waiting and cleans up retained data; it cannot promise cancellation of a request the provider already accepted. Preserve the engine on saved jobs so refresh/resume uses the correct backend.
- Before changing upload, callback, cleanup, or deployment behavior, read `deployment/deepgram-large-uploads.md` for the flow, release checks, and remaining live-verification requirements. Production deployment requires Tony’s explicit approval; include `VITE_TRANSCRIPTION_PROVIDER=deepgram` at build time.

## Product decisions

The user asked (2026-11) for the interaction and reading experience to follow the calm, low-friction feel of Wispr Flow. That direction now leads; `design/reference-library.png` and `design/visual-spec.json` describe the earlier mineral/petrol look and remain only as the source of the petrol accent. Current rules:

- **Frame:** on wide screens a cream canvas holds a left sidebar (Duowen, New transcript, Home, Library, recent recordings, About) and one white content sheet; below 960px the sidebar folds into a top bar. "New transcript" opens the file picker from any screen.
- **Surface:** warm near-black ink on cream and white, petrol only as the accent, one serif display voice (`--display`) for titles, pill buttons, ruled list rows instead of cards. No frosted glass, no icon-only primary actions.
- **Flow:** dropping or choosing a file starts transcription immediately with no confirmation dialog. One file opens straight into its recording; a batch lands in the Library. Home lists recent recordings under the dropzone.
- **Transcript:** reads like a document. The speaker is named once per turn with a stable per-speaker color; every paragraph keeps a quiet timestamp in the left gutter; body text is 17px/1.75 at a 66ch measure. Each sentence is clickable and plays from its exact timestamp. Copy, edit and change-speaker appear on paragraph hover or after tapping the paragraph; text is edited inline (Enter saves, Esc cancels), never in a modal, and every sentence keeps its own timing.
- **Listening:** the player is docked to the bottom of the viewport. While audio plays the spoken sentence is highlighted and kept in view; manual scrolling pauses following and shows "Back to current line". Space, ←/→ and / are the keyboard shortcuts.
- **Search:** find-in-transcript highlights matches in place with a count and Enter / Shift+Enter navigation. It never hides the surrounding conversation.
- **Waiting:** while a recording is transcribed, show one status line, one progress bar and a skeleton of the transcript to come. No multi-step stepper.
- **Tabs:** Notes appears only when a recording actually has notes; Ask stays available for every transcript. Do not show an empty Notes tab.
- **Scrubbing:** releasing the seek bar scrolls the transcript to that moment.
- **Empty by default:** a visitor's library starts empty. Never show the Studio Brainstorming sample, or any recording the visitor did not add, in the hosted app. The sample stays in `public/samples` only as a fixture for tests and the standalone export, and `.vercelignore` keeps it off the hosted site.
- **Audio stays:** uploaded audio is kept in the browser (IndexedDB) so playback works after a refresh. "Reconnect audio" is only a fallback when the browser no longer has the file.
- **Dialogs:** focus the field or the primary action, never the close button; open scrolled to the top; offer only actions that apply to the recording. Export shows PDF, Word and plain text first, other formats under "More formats".
- **Plain labels:** no internal jargon ("Local", "ASR draft", segment counts) on a visitor's own recordings. The Ask panel for uploads is described as passage search, not as written answers.
- **Projects:** recordings can be filed in a project (a folder for one context, such as a playtest round or a set of interviews). Projects appear on Home, in the sidebar, and as a "By project" grouping in the Library. Files added on a project page are filed in that project. Deleting a project never deletes its recordings.
- **Send to AI:** the reason people export is to give transcripts to an AI assistant, not to read files. A project (or one recording) can be packed into a single Markdown file written for an assistant: reading instructions, the user's task, an index, then every recording as `[mm:ss] Speaker: text`. The dialog copies the pack and opens Claude or ChatGPT in a new tab, or downloads the `.md`. There is no direct account connection; do not claim one.
- **One way in per screen:** Home's dropzone is the upload entry on Home, so the sidebar "New transcript" button is hidden there and shown on every other screen.
- **Adding to a project:** "Add recordings" on a project offers both uploading new files and picking recordings already in the Library. It goes straight to the file picker only when the Library has nothing else to offer.
- **Collaboration record:** `claude-session-log.md` logs every prompt and what was done in response. Never write a pasted secret into it.

Browser QA must include timestamp seeking, speaker correction, inline text editing, file upload and narrow screens.

The three main routes are Upload (default entry), Library (upload batches and processing/history), and a single recording's transcript detail. Use the user's selected Studio Brainstorming excerpt as the real bundled sample, with provenance and unverified local ASR clearly identified. New uploads use the real WhisperX backend; the frontend requires its public URL. Show genuine queued/processing/completed/failed states, and retain task ownership until remote cancellation is confirmed. The whole card's noninteractive area opens the recording. Subtitle import is optional. Cross-recording voice matching and model-backed notes/questions remain future work. Exports include real PDF, Markdown, TXT and Word DOCX, plus subtitle/JSON options.

For hosting changes, read `deployment/README.md` for the cost proposal and deployment sequence. The user selected WhisperX and requested a paid-cloud cost proposal; subscription approval remains required before creating paid infrastructure. Keep the existing public main deployment until the cloud endpoint has passed real upload, CORS, resume and cancellation checks.

The user has authorized the current app version in the public Toooonyliu/Duowen repository and a published GitHub Pages website. Preserve the existing private project backup separately. Keep tokens, environments, model caches, original long recordings, HR/interview recordings and generated local validation artifacts out of commits. Only the explicitly selected 90-second Studio Brainstorming excerpt is included in the public app; keep all other original recordings out of this repository. GitHub Pages must retain relative asset paths so /Duowen/ works.

Run the local server yourself and open the preview in the browser available to this environment. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

Build app UI in `src/`. Keep `.openai/hosting.json`, `worker/index.js`, `scripts/prepare-sites-build.mjs`, and `tests/sites-worker.test.mjs` intact so the same local prototype can be handed to Sites. Before a Sites handoff, run `npm run build` and `npm run test:sites`; the build must leave `dist/client/index.html`, `dist/server/index.js`, and `dist/.openai/hosting.json`.
