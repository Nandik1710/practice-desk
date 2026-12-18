# Practice Desk

[Open Practice Desk](https://practice-desk-1710.onrender.com) · [Architecture](HLD/architecture.md) · [API and schema](LLD/schema.md)

Practice Desk helps accounting teams inspect client documents and check answers against the original page. Render Free can take a minute or longer to wake. Keep the library open while uploads process. Use only synthetic documents.

## Reviewer walkthrough

Use the private demo credentials in two separate browser sessions. Signing up creates an empty, isolated practice.

1. In **Practice Desk Demo**, open **Juniper Transit** and ask who supplied the steel. Open the invoice citation. Switch to **Meridian Venue Works** and distinguish the steel supplier from the manufacturer. Verify the registration separately.
2. In **Cedar Advisory**, open **Cedar Fulfilment** and ask about a delayed temperature-controlled shipment. Compare the agreement on page 13 with the notice. Select just the notice and check whether it establishes a deadline.
3. In **Pine Studio** in the first practice, inspect the scanned invoice. Compare the printed 3,250.00 to the line sum of 3,240.00. Ask for the quantity of receipt rolls and open the source.
4. Try **OCR and Recovery** for uploads. Upload a duplicate, try a damaged PDF and query a Ready document during processing. Repeating a standalone question with the same scope and version should show a retrieval cache hit.

Chat returns excerpts by default. Opt in separately for Gemini chat and for vision during upload. Review generated claims against the linked page.

Start with the [run, test and deployment guide](DEPLOY.md). See the [two-firm evaluation](#two-firm-evaluation-p09) for reviewer scenarios and measured results.

## Project guide

| Start here | What it contains |
| --- | --- |
| [Release guide](DEPLOY.md) | Setup, reviewer walkthrough, deployment and recovery |
| [HLD](HLD/architecture.md) | Service boundaries, deployment, cost and scaling assumptions |
| [LLD](LLD/schema.md) | MongoDB collections, access checks, job lifecycle and upload-to-search sequence |

## Workflow

1. A practice owner creates client workspaces and assigns accountants. A client user can upload and ask questions only within their own workspace.
2. Express verifies access, checks file limits and queues each new upload in MongoDB. The user receives a stable ID immediately.
3. A Python worker extracts pages, checks invoice arithmetic and indexes evidence. Previously published documents remain searchable while new work runs.
4. Reviewers can inspect transcriptions, line items, discrepancies and source locations, or export the structured result as JSON.
5. Chat searches one document or all Ready documents in the selected workspace. Answers link to evidence, explain competing passages and acknowledge missing support.

## Stack

| Layer | Choice |
| --- | --- |
| Web interface | React, TypeScript, Vite, CSS, DM Sans and Lucide. PDF.js for inspection |
| Application API | Node.js, Express, Better Auth, MongoDB Node driver, Zod, pdf-lib and sharp |
| Persistence | MongoDB Atlas for metadata, bounded original files, jobs, evidence and chat |
| Processing | Python, PyMongo, Pydantic, pdfplumber, PDFium, Pillow, OpenCV and Tesseract |
| AI | Gemini 3.5 Flash-Lite for difficult scans and grounded responses, subject to access and quota |
| Hosting | Two Docker services on Render. Express serves the frontend. Python consumes MongoDB jobs |

## Run locally

Use Node.js 22.13+ with npm and Docker with Linux containers and Compose v2 or newer. Start Docker first. Run these commands from the repository root. In Windows PowerShell, use `npm.cmd` if script execution is restricted.

```sh
npm run setup
docker compose up --build -d --wait
npm run smoke
```

Open [Practice Desk](http://127.0.0.1:3000). Choose **Create a practice** to register a separate owner account. Enter your name, practice name, email and a password of 10–128 characters. Use **New client** to add a workspace. **Team access** assigns existing members. A fresh practice has only its owner. Invitations and email verification are outside this milestone.

The status indicator checks the Express connection to MongoDB. Check again reruns the probe. The smoke command also checks Python. Stop the stack with `docker compose down`. The named database volume survives this command.

Setup generates independent random values for `BETTER_AUTH_SECRET` and `WORKER_WAKE_SECRET` in ignored `.env`. Run setup again after upgrading from P03 to append a missing wake secret. Existing assignments are preserved. If configuring by hand, follow [.env.example](.env.example) and supply at least 32 random characters for each secret. Set `APP_ORIGIN` to the exact HTTPS origin for any hosted instance. Compose uses its own local MongoDB URL and binds ports to loopback. Native processes use `MONGODB_URI` from the root .env. The local database uses no authentication and is suitable only for isolated development. No cloud keys are needed.

| Service | Liveness | Readiness |
| --- | --- | --- |
| Express | [health](http://127.0.0.1:3000/health) | [ready](http://127.0.0.1:3000/ready) |
| Python | [health](http://127.0.0.1:8000/health) | [ready](http://127.0.0.1:8000/ready) |

Liveness returns 200 when the process responds. Readiness returns 200 for a writable replica-set primary and 503 while unavailable. MongoDB runs on port 27180 locally. If a port is in use, set WEB_PORT, WORKER_PORT or MONGO_PORT in the shell before running Compose and the smoke command. Adjust the native database URI when changing MONGO_PORT.

## Local demo accounts

With the local stack running, use `npm ci` followed by `npm run seed` in the project root. The command creates random logins in the Git-ignored file `.local/demo-accounts.json`. Keep this file private. Repeating the command with that file preserves existing assignments. Only synthetic names and workspaces are seeded.

| Account key | Access |
| --- | --- |
| owner, admin | Manage clients and assignments at Shah & Co. |
| accountant | Switch between Juniper Transit and Meridian Venue Works |
| unassigned | Shah & Co. member with no client access initially |
| client | Juniper Transit only |
| cedarOwner | Manage Mehta Advisory and Cedar Fulfilment |
| auditor | Switch between Meridian at Shah & Co. and Cedar at Mehta Advisory |

Use separate browser profiles or private windows to compare sessions. Reopen or refresh the client list after another user changes access. The API checks every new request against current permissions.

## Upload and review originals

Select a client. Drop files onto **Documents** or use **Choose files**. Use synthetic material only. The browser sends two files at a time to Express. Remain in the workspace until the batch finishes. Switching clients cancels pending transfers. Already committed files remain in their original workspace. A failed transfer can be submitted again safely.

| Limit | Behaviour |
| --- | --- |
| 5 MiB per file | Larger files are rejected independently |
| PDF, up to 50 pages | The server checks file structure and page count. Damaged or protected PDFs can be rejected |
| PNG or JPEG, up to 20 megapixels | The server checks the image type, dimensions and decoding |
| 50 PDFs per client | Images do not consume PDF slots. Existing duplicates still resolve when full |
| 150 MiB shared original storage | Set `ORIGINAL_BUDGET_MIB` in .env to change the deployment budget. Recreate the web container after changing it |

Each file receives its own result. A duplicate points to the existing document in that client, even if the filename changed. Changed bytes create another document. The library shows the upload time, size, short ID, status and a download button for the exact original. Use **Older** and **Newer** for libraries over 50 files. While a visible page contains queued or processing work, it refreshes every five seconds. Use **Refresh documents** to check for changes after an error or another user's upload.

Originals, jobs and staged pages persist in the local MongoDB volume. External scan processing is opt-in. See the [upload API and error codes](LLD/schema.md#p03-upload-api).

## Digital extraction

After upgrading, run `docker compose up --build -d --wait` to install the locked Python dependencies. Upload a selectable invoice. The worker reads positioned words using pdfplumber, inspects pages using PDFium and checks row amounts, taxes, charges and printed totals with decimal arithmetic. Completed extraction queues indexing. The document becomes **Ready** after publication. The library shows methods, review flags and available printed, calculated and difference amounts.

The extractor uses English labels and column positions. It preserves text and positions for layouts without a recognised invoice table. It can miss wrapped, right-aligned or unfamiliar columns. It assumes decimal points and uses two-place half-up rounding for row checks. Missing values remain null. A discrepancy retains both the source amount and calculation.

To repeat T17–T20, set `DESK_FIXTURES` to the supplied synthetic fixture directory and run `npm run ci`. The [digital checks](scripts/digital.mjs) submit test documents through Express, wait for the real worker and verify the saved BSON with Zod. Without that directory, CI runs the generated unfamiliar invoice and skips the supplied-file assertions. Use only the supplied synthetic directory for this option.

## Scan extraction (P06)

The worker image includes Tesseract with English and orientation data, Pillow and headless OpenCV. Native installs also need the Tesseract executable on PATH with eng and osd language data. Local OCR can misread columns, faint digits and handwriting. When high-confidence printed rows have complete numeric cells, the optional vision pass reads just annotations from the corrected page. It cannot replace those printed totals. Check flagged values against the original. An unreadable required page blocks indexing.

For optional vision, add `GEMINI_API_KEY` to the ignored root `.env` using an eligible unbilled project. The default `GEMINI_MODEL` is `gemini-3.5-flash-lite`. Confirm model availability and free quota for your account. Recreate services with `docker compose up --build -d --wait` when ready to verify. The worker can send a corrected full colour page to Google only with explicit synthetic-file consent for that upload or failed retry. The checkbox resets after a batch. Duplicate uploads retain the existing job. Old jobs default to local processing. Free-tier inputs may be used for product improvement. Keep real client data out of this demo.

`VISION_PAGE_LIMIT` defaults to four attempted calls across a job's lifetime, including retries. Set it to zero to stop vision requests. The worker records model, attempts, last outcome and provider-reported token totals. Live synthetic verification used five calls and 23,615 reported tokens. See the evaluation below.

For later verification use `npm run ci` with `DESK_FIXTURES` pointing to the supplied synthetic directory. Offline checks include failure simulations and local scans. To explicitly send difficult pages from the timber, recovery and Cedar scan fixtures to Google, also set `$env:DESK_LIVE_VISION='1'` for that run. Clear it afterwards with `Remove-Item Env:DESK_LIVE_VISION`. Live checks require the key and available quota.

## Search and inspection (P07)

Open a client library and search Ready documents by text or an exact reference. Select a result to jump to its source, or choose **Inspect** for a Ready file. Use Previous, Next and Zoom in to review original pages. Select a field, row or warning to highlight the evidence. Open Transcription to see the extracted text. The reconciliation section shows printed minus calculated amounts.

Assigned accountants and practice managers can use **Export JSON** for the complete active revision. Client users can inspect their permitted pages. Search returns at most 30 matches. OCR regions can be approximate and the English text index uses stemming. Review the original before relying on a number.

To include the real indexing and inspection checks in the browser suite, install the native worker dependencies below, build the app, start the local MongoDB replica set and set `$env:DESK_PYTHON=(Resolve-Path worker/.venv/Scripts/python.exe).Path` before `npm run test:browser`. The suite uses a disposable database and generated invoices.

## Evidence-backed chat (P08)

Open **Ask your documents** in a client library. Choose all Ready documents or one file. Each selection has its own private history. Select a quotation to open the original with the cited region highlighted. Check OCR warnings in the inspector, particularly on identifiers. For ambiguous GSTIN prefixes, the worker compares two numeric OCR passes and records the original reading for review.

The default mode shows local excerpts. Enable Gemini in the chat only for synthetic questions and documents. This sends the question, a relevant previously authorised question for follow-ups, and selected text and headings to Google. The Express service reads the same server-side key and model settings as the OCR worker. Set `CHAT_CALLS_PER_MINUTE` to zero to disable chat generation. The default is six per API process. Unavailable or unverifiable generation falls back to labelled source excerpts. Unpaid inputs may be used for product improvement.

A cache hit reuses ranked evidence IDs for up to ten minutes. It can still make a new generation request. Publication invalidates earlier results. The UI loads the latest 20 question and answer pairs per selection.

For the seven-file scenario suite, run the local Compose stack with its default ports, build the backend, set `DESK_FIXTURES` to the supplied synthetic root and run `npm run test:chat`. The suite creates a temporary database and runs extraction and publication through the worker container. Keep `DESK_LIVE_CHAT` and `DESK_LIVE_VISION` unset for offline checks. Set either to `1` only to authorise that type of provider call. The browser suite with `DESK_PYTHON` also tests chat citations and publication during a conversation.

## Worker and recovery

FastAPI checks MongoDB on startup and polls at intervals of one to 30 seconds. Express sends an authenticated empty POST to the worker after upload or retry and checks for pending work on startup and authorised status reads. Compose uses the internal worker address. Native development defaults to `http://127.0.0.1:8000/wake`. Set `WORKER_WAKE_URL` to the worker's HTTPS /wake endpoint for hosting and configure the same private wake secret on both services. The endpoint does not accept files, job IDs or user information.

The library shows the active stage. For a failed job, **Retry** queues the same stage and keeps checkpoints. Subsequent manual retries require a 60-second cooldown. A queued document has no retry button. Digital extraction replays safely by replacing pages at the same revision and page number.

Run `npm run ci` for the isolated worker tests against a real MongoDB replica set. The [recovery script](scripts/recovery.py) exercises competing consumers, an interrupted subprocess, expired tokens, delayed retries, fair scheduling, test-only publication and wake authentication. It runs in a separate test database. No local demo documents are processed. The browser suite separately injects a failed job and a lost wake response to test the UI and delivery retries.

## Two-firm evaluation (P09)

Run `npm ci` once, then `npm run test:evaluation` from the repository root with Docker Desktop running. The [evaluation script](scripts/evaluate.mjs) builds an isolated Compose project on dynamic loopback ports. It uses random accounts, generated two-page invoices and an empty provider key. It removes its own containers and volume on exit. No demo credentials or downloaded fixtures are required.

| Scenario | What the script verifies |
| --- | --- |
| Unfamiliar layout | Page two has rate before quantity. Three units at 2.25 give 6.75 and a printed 6.76 produces a 0.01 difference. |
| Deep links | An unassigned colleague and another firm cannot replay original, status, inspection, export, citation, search, history or cached chat requests. |
| Concurrent intake | A corrupt PDF receives 422 while a valid invoice enters the queue and the other firm can query existing evidence. |
| Worker recovery | A short-lived consumer stages one file per firm. The restarted worker retains those pages and publishes all six batch documents. |
| Model outage | A missing provider key yields labelled excerpts with page citations. Every citation belongs to the requested file. |
| Privacy | Captured service logs are checked for generated credentials, cookies, question text and a unique invoice marker. |

Queue wait runs from job creation to first observed claim. Processing runs from that observation to Ready, including any indexing wait.

### P09 results on 18 December 2026

Run `npm run test:evaluation` after `npm ci` with Docker running. Use `npm run test:browser` with the local app built, Chrome, DESK_PYTHON pointing to the worker virtual environment executable and DESK_FIXTURES set to the supplied synthetic directory for the browser checks.

| Input | Expected | Observed |
| --- | --- | --- |
| Generated invoice PX-381, rate before quantity on page 2 | 3 units at 2.25 versus 6.76 printed | Parsed quantity 3 and difference 0.01 |
| Warm a chat cache and replay eight protected requests as unassigned staff and another firm's owner | No restricted data | 16 HTTP 404 responses with only an error. Browser deep links also denied |
| Upload truncated PDF and DX-892 concurrently with another firm's query | Reject only the damaged bytes | 422 and 202, one valid file persisted and a cache hit for the other firm |
| Queue three two-page invoices per firm. Complete two extraction steps before restarting the service | Retain staged pages and publish once | Four page IDs retained. Six Ready. Both workspace versions reached four including the initial invoices |
| Request generation without a provider key during recovery | Return scoped excerpts | All 24 requests returned labelled fallback and cited the requested file and page |
| At 1280×812 and 375×812, Tab to Ask, submit, inject 503, retry, open source and press Escape | Keep input and restore focus | First run lost focus. Native dialog close fixed it. Both widths passed in the 11-test rerun |
| Scan web, worker and database logs for credentials, cookies, prompt and invoice marker | No matches | Zero exact marker matches in captured service logs |

| Docker measurement | Samples | Median | p95 |
| --- | ---: | ---: | ---: |
| Queue wait | 6 | 8.292 s | 11.162 s |
| First observed claim to Ready | 6 | 3.153 s | 10.328 s |
| Creation to Ready | 6 | 12.606 s | 12.860 s |
| Cited fallback chat | 24 | 53 ms | 98 ms |

Peak queue 6. Oldest observed waiting extraction 11.053 seconds. Maximum chat latency 101 ms. Job polling every 100 ms adds sampling error. These small samples include the worker outage and indexing wait. They cannot predict hosted throughput or live model latency.

## Tests and CI

Run `npm run ci` from the root with Docker running. This is the [GitHub Actions job](.github/workflows/ci.yml) entry point. It builds both Docker images, runs unit checks in the builds, verifies both services with MongoDB offline and online, fetches the compiled frontend and tests a real commit and rollback. It uses an isolated Compose project on dynamic ports and removes its temporary containers and volumes on exit. For a fresh dependency build use `docker compose build --no-cache` after setup.

CI also checks validators, uniqueness, registration, session invalidation, assignment changes, direct cross-firm denials and a Python read of a Node-created workspace. It then stops the isolated worker, uploads generated files, races duplicates and the last PDF slot, checks storage rollback with a 6 MiB test budget and restarts Express to verify persistence.

For browser coverage, run `npm ci`, `npm run build` and `npm run test:browser` with Chrome installed and the local MongoDB container running. The separate Playwright suite uses an isolated Express listener with readiness stubbed, real sessions and a temporary database. One test delays a real client response. To include the supplied synthetic folders, set `DESK_FIXTURES` to the local directory containing 01_Juniper_Transit through 04_OCR_And_Recovery before running the browser suite. This optional check saves desktop and mobile screenshots under ignored .local/.

For native development install Python 3.12 as well. The commands below use PowerShell. On Linux or macOS substitute `python3.12` and `worker/.venv/bin/python` for the corresponding Python executables.

```powershell
npm run setup
npm ci
npm run build
npm test
python -m venv worker/.venv
worker/.venv/Scripts/python.exe -m pip install --require-hashes -r worker/requirements.lock
cd worker
.venv/Scripts/python.exe -m unittest discover -s tests -v
cd ..
docker compose up -d --wait mongo
```

With only MongoDB running in Compose, launch `npm start` and `worker/.venv/Scripts/python.exe worker/main.py` in separate terminals from the root. Run `npm run smoke` in a third terminal. The web and API packages share the npm workspace lock. Python's hashed lock is generated from [requirements.in](worker/requirements.in) using the uv command in its header.

## External services

Both Render services use the Free instance type. Atlas uses a Free cluster. The Gemini project was checked in AI Studio on 18 December 2026 and showed Free tier. Credentials are server-side. The hosted chat limit is two calls per minute per process. A document shares its vision allowance across pages and retries. Free quota and sleep can delay processing or leave only local excerpts available.

Hosted checks with synthetic inputs verified signup, login, scan processing, an anchored Gemini response and byte-for-byte original download. The initial handwritten timber PNG exhausted its extraction retries on the shared CPU. Reproduce with the recovery folder’s handwritten page and enable vision. The worker now bounds orientation separately and preserves a corrected image for consented vision when text recognition times out. Review the transcription, numeric fields and warnings before relying on handwriting. A future improvement is to resume multi-page OCR from a verified page checkpoint so a late failure consumes less quota.

## Implementation and tool disclosure

OpenAI Codex assisted with implementation, review, testing, documentation and deployment. The stack above lists the application libraries and external model. Docker Compose, GitHub Actions and Playwright support verification. Render hosts the application and worker, MongoDB Atlas stores demo data and Google Gemini processes opted-in synthetic content. No model key, demo password or company fixture is required to run the offline evaluation.
