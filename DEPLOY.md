# Practice Desk release guide

[Local setup](#run-locally-in-powershell) · [Tests](#test-options) · [Hosting](#deploy-with-mongodb-atlas-and-render)

## Run locally in PowerShell

1. Install Git, Docker Desktop with Linux containers, and Node.js 22.13 or later. Start Docker Desktop.
2. Run the following in a new directory. Existing workspace users can start with npm ci in the project root.

```powershell
git clone https://github.com/Nandik1710/practice-desk.git
cd practice-desk
npm ci
npm run setup
docker compose up --build -d --wait
npm run smoke
npm run seed
```

3. Open http://127.0.0.1:3000. Sign in with the owner account from the private .local/demo-accounts.json file. The cedarOwner account opens the second practice. Alternatively create a practice and a new client.
4. For optional handwriting and generated answers, set GEMINI_API_KEY in the ignored .env and run `docker compose up -d --wait`. Use only synthetic documents and opt in for upload and chat separately. Local text extraction and cited excerpts work without a key.
5. Upload the supplied folders into the matching client libraries. Use separate Juniper Transit, Meridian Venue Works and Cedar Fulfilment workspaces. Put the recovery files in another client. Wait for Ready, select Inspect, check a row and warning, then use Export JSON as staff.
6. Ask who supplied the timber and open the source. Ask Cedar about the remedy deadline for delayed temperature-controlled shipments. Check page 13 against the standard rule. Select only the notice and ask again. Repeat a question to see a retrieval cache hit.
7. Use `docker compose stop` to pause and `docker compose up -d --wait` to resume. Original files live in the MongoDB volume.

## Test options

Use `npm run smoke` for a quick check. Expect four HTTP 200 responses and a served React bundle. The commands below are independent options. Use the supplied folder containing 01_Juniper_Transit as DESK_FIXTURES. Leave both live flags unset for local-only runs.

```powershell
npm run build
npm test
npm run ci
npm run test:evaluation
$env:DESK_FIXTURES = 'C:\path\to\UBI_SDE_Dense_Demo_Fixtures'
npm run test:chat
```

With Chrome and Python 3.12 installed, run the browser checks from the same terminal.

```powershell
py -3.12 -m venv worker/.venv
worker/.venv/Scripts/python.exe -m pip install --require-hashes -r worker/requirements.lock
$env:DESK_PYTHON = (Resolve-Path worker/.venv/Scripts/python.exe).Path
npm run test:browser
```

For live OCR set DESK_LIVE_VISION to 1 before running npm run ci with fixtures. For generated chat set DESK_LIVE_CHAT to 1 before npm run test:chat. Both use provider quota. Close that PowerShell session afterwards. See [evaluation results](README.md#two-firm-evaluation).

## Deploy with MongoDB Atlas and Render

1. In [Atlas](https://cloud.mongodb.com/) create a free cluster if available. Create separate database users for web and worker scoped to practice_desk. Give web readWrite and dbAdmin on that database for schema creation and collMod. Give worker readWrite there. Copy each driver's SRV connection string, URL-encode password characters and put /practice_desk before the query string.
2. In [Render](https://dashboard.render.com/) connect the GitHub repository. Create two Docker **Web Services** in the same region on the free plan if offered. Both build from the repository root. Set the web Dockerfile path to ./Dockerfile and the worker path to ./worker/Dockerfile. Use /ready as the health check. Both processes read PORT. Record each assigned HTTPS URL.
3. Allow both services' outbound IP ranges in Atlas Network Access. Keep the demo database isolated. Generate two independent secrets locally by running this command twice and save the results privately.

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

4. Set these values in Render's environment settings. Use the same wake secret on both services.

| Variable | Web | Worker |
| --- | --- | --- |
| MONGODB_URI | Web SRV URI | Worker SRV URI |
| WORKER_WAKE_SECRET | First secret | First secret |
| BETTER_AUTH_SECRET | Second secret | Omit |
| APP_ORIGIN | Exact public web URL without trailing slash | Omit |
| WORKER_WAKE_URL | Worker HTTPS URL followed by /wake | Omit |
| GEMINI_API_KEY | Optional chat key | Optional vision key |
| GEMINI_MODEL | gemini-3.5-flash-lite | gemini-3.5-flash-lite |
| CHAT_CALLS_PER_MINUTE | 6 or 0 to disable | Omit |
| VISION_PAGE_LIMIT | Omit | 4 or 0 to disable |

5. Deploy web first to initialise collections, then worker. Check both /health and /ready endpoints. Confirm the two deployment commit IDs match `git rev-parse HEAD`. Check the GitHub Actions run for that commit.
6. Open the web URL in a private window. Create a fresh reviewer practice, create clients and upload synthetic files through the library as above. Repeat for the second practice. The seed command targets local MongoDB only. Keep reviewer credentials in the private submission form.
7. After inactivity revisit the demo. Upload a synthetic scan, wait for Ready, ask a question and follow its citation. Check the public repository in a signed-out window. Record the repository, tested SHA and public web URL together.
8. If jobs stall, refresh the library to trigger a wake, check both readiness endpoints, Atlas network rules, database names and wake secret. Check the worker logs for memory or startup errors. Restart the worker and allow its two-minute lease to expire. Retry failed jobs from the library. Roll back both services to the same last verified commit if necessary.

Free service capacity, sleep behaviour and AI quota depend on the account. Use synthetic data only. Review OCR warnings and source quotations before relying on a result.
