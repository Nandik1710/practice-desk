# Practice Desk architecture

P01 through P08 run locally. Registration, workspace access, uploads, status, original downloads, queue recovery and digital staging are available. Local tests cover scan processing, publication, indexed search and source inspection. Cited chat runs locally. Hosting remains planned.

## Local foundation

The [Compose stack](../compose.yaml) runs two application containers and MongoDB 8 on a single-node replica set. Express serves the compiled React app and JSON API. Python exposes health and readiness through FastAPI. Each process checks for a writable replica-set primary. Express applies the [shared MongoDB contract](../shared/collections.json) before accepting API traffic. Python can read and validate the version of a scoped workspace. Document consumption and inference are future work. The [README](../README.md#run-locally) describes setup.

## Identity and workspace boundaries

Better Auth stores accounts and sessions in MongoDB. Registration creates a new practice and owner membership together. The browser receives an HTTP-only cookie. Express checks the session and current membership on every scoped request. Owners and admins have practice-wide access and can assign existing members to clients. Accountants can access their assigned clients. A client user can have at most one assignment within a firm. Membership and role may vary between firms for the same account.

The Carbon Ledger shell uses CSS, DM Sans and Lucide. The server returns only accessible practices and clients. React remounts practice state on firm changes and replaces the client detail view immediately on selection. Cleanup aborts obsolete reads. Access changes apply on the next API request. Refreshing the list reflects changes made in another session. The local seed command creates synthetic accounts separately from public registration.

## Durable uploads

React submits at most two independent file requests per batch at once. Express checks the session, firm and client before reading binary content. Each API process admits up to four concurrent upload requests. Node bounds the original at 5 MiB, checks PDF structure and page count using pdf-lib on a separate thread, and checks PNG and JPEG dimensions and decoding using sharp. This step validates input without OCR. Originals are never transformed.

Inside a MongoDB transaction, Node rechecks active membership, checks the workspace hash, reserves the PDF slot and shared bytes, then writes document metadata, the original and one extraction job. A duplicate consumes no additional capacity. A failed write rolls back all reservations. This design serializes writes to the shared counter, a tradeoff for the small demo budget.

Each new file returns HTTP 202 after commit, even when Python is stopped. The library polls the current page for pending work and offers a scoped attachment download. Changing workspaces cancels outstanding transfers and reads. Committed uploads remain in the original client. No worker claim loop or model requests run in P03. See the [HTTP contract](../LLD/schema.md#p03-upload-api).

## Worker lifecycle

The [consumer](../worker/consumer.py) runs in a background thread. One consumer processes one job at a time and rotates between eligible firms. Each claim uses a random lease token. A separate heartbeat renews the lease. Staged writes and job transitions check the same token, scope, revision, stage and database clock within a transaction. Another consumer can resume from persisted progress after expiry. A failed indexing stage retains extraction progress.

The queue remains the source of truth when a wake request is lost. Node coalesces empty authenticated wake requests and retries on subsequent authorised checks. FastAPI signals the polling loop without creating work. The worker claims extraction and indexing jobs. [Indexing](../worker/indexing.py) groups clauses, passages and rows with parent context. Each guarded checkpoint replaces one page of chunks. A final transaction checks the page and ordinal manifest, sets the active revision, marks both job and document Ready and increments the workspace version.

Express resolves the authorised workspace before querying Ready revision pairs. It searches the identifier index first, then the MongoDB text index. [Inspection](../frontend/src/Inspector.tsx) loads original bytes from the same authenticated API and overlays source boxes on PDF.js pages and images. Managers and assigned accountants can export the active revision as JSON.

## Digital staging

The [digital processor](../worker/digital.py) sends original bytes over stdin to a separate local Python process with a restricted environment. PDFium inspects geometry and images. pdfplumber collects positioned words. The parser returns validated page records. It has a 60-second timeout, a 384 MiB Linux address-space limit and output limits of 2 MB per page and 12 MB of JSON per document. These limits bound demo resource use and may reject unusually complex files.

The [financial parser](../worker/finance.py) recognises column headings and maps words to columns by position. It preserves repeated tax lines and separates seller, buyer, manufacturer and invoice references. It checks printed totals against all item pages and records anchored differences. A mixed document waits for image processing before full reconciliation. Each page replacement and checkpoint share a lease-guarded transaction. Digital pages and successfully processed scans queue indexing together. The authorised library receives a limited review summary. Page evidence remains private until publication.

The [scan subprocess](../worker/scan.py) receives original bytes without application credentials. It prepares separate colour and printed views, runs local OCR and returns the inverse coordinate transform. The [worker](../worker/ocr.py) can send a corrected colour page through the [Gemini adapter](../worker/vision.py) for difficult synthetic scans when explicitly authorised and configured. Local readings survive provider failures. Missing required evidence blocks indexing. Transient server errors can trigger one additional vision request within the same model allowance. The live synthetic run verified five Gemini page requests. Offline tests separately exercised local fallback and simulated provider failures.

## Services and ownership

React and TypeScript provide the client workspace, batch results and document library. The library includes a PDF.js document inspector and cited chat. Express serves the Vite build and JSON API from the same origin. The browser communicates only with Node.

Node.js and Express own sessions, firm membership, client assignments, upload validation, deduplication, job creation, retrieval, chat, citations and exports. Use TypeScript, Better Auth with its [MongoDB adapter](https://better-auth.com/docs/adapters/mongo), the MongoDB Node driver and Zod.

MongoDB Atlas holds the original files, job queue, extraction results, searchable passages and chat history. Python uses PyMongo to claim work directly from MongoDB. The worker handles OCR, reconciliation, indexing, retries and publication. The [collection and job contract](../LLD/schema.md) defines what both services may read and write.

```mermaid
flowchart TB
    U[React and TypeScript] -->|HTTPS and session cookie| N[Node.js and Express]
    N -->|Validate access and enqueue uploads| M[(MongoDB Atlas)]
    M -->|Scoped status and Ready evidence| N
    M -->|Claim job and read original| P[Python worker]
    P --> E[PDF extraction or Pillow and OpenCV]
    E -->|Printed fallback| T[Tesseract]
    E -->|Scans and handwriting| G[Gemini Flash-Lite]
    E -->|Native text| V[Validate and build search passages]
    T --> V
    G -->|Scan output| V
    V -->|Save pages and publish Ready revision| M
    N -->|Question and selected evidence| G
    G -->|Answer with evidence IDs| N
    N -.->|Wake signal only on Render Free| P
```

## Document processing

1. Express verifies the user and selected workspace, checks limits and hashes the upload. Commit the original, metadata and job together. Return HTTP 202 with stable IDs before extraction starts. Identical bytes within a workspace reuse the existing record.
2. The Python worker claims a due job. Inspect pages independently. Use pdfplumber for digital text and table coordinates, pypdfium2 for rendering, Pillow for decoding and image orientation, and headless OpenCV for deskewing, denoising and contrast.
3. Send selected synthetic scans or image regions to Gemini 3.5 Flash-Lite. Run the Tesseract CLI locally for printed fallback. Preserve faint handwriting and flag uncertainty. Validate with Pydantic, calculate with decimal arithmetic and retain printed values beside discrepancies.
4. Store page text, tables, warnings and anchors. Build short evidence passages linked to their parent sections. Publish only after the complete revision is searchable. A bad file fails independently. An unavailable worker delays new extraction while previously indexed files stay usable.

## Search and chat

[Chat](../backend/src/chat.ts) isolates history by user, firm, client and optional document. [Retrieval](../backend/src/evidence.ts) selects up to 20 passages with original anchors. It diversifies across documents, ranks role labels, identifiers, deadlines and exceptions and expands adjacent context. The API validates access again before sending evidence and before saving a turn. Publication during retrieval or generation triggers one retry.

[Generation](../backend/src/answer.ts) requires explicit synthetic-data consent and an available server key. Evidence IDs are temporary. Each accepted claim has a contiguous source quote and a page region computed from saved line boxes. The server rejects unknown IDs, altered quotations and unsupported numbers. These checks cannot prove every interpretation. For requested comparisons, the API can add a missing rule as a labelled source excerpt. Reviewers can inspect the cited originals and see when the system uses excerpts. The [two-firm evaluation](../README.md#two-firm-evaluation-p09) exercises isolation, interrupted processing, model unavailability and concurrent reads using synthetic data.

Apply firm and client permissions before search or cache access. Support a single document or all Ready documents. Rank passages with MongoDB text search, exact normalized identifiers, section headings and entity roles. Include nearby clauses, exceptions, amendments and separate evidence for each party. Evaluate paraphrases before adding vector search.

Node sends only the question and selected passages to Gemini. Treat document content as untrusted. Check returned evidence IDs and quotations against the supplied passages. Provide links to the original page with an anchor or highlight. Show conflicting evidence, abstain when support is insufficient, and return cited excerpts if generation is unavailable. Report search failures separately. Cache ranked evidence IDs with explicit hit or miss and workspace versioning.

## Two-server deployment for a free demo

- **Server 1** runs Express and the React build. **Server 2** runs a Python worker with a minimal health and wake endpoint. Package them in separate Docker images in the same repository. Install English and orientation data with Tesseract in the Python image. Expose the Node URL to reviewers.
- Both services connect over TLS to the same Atlas cluster using separate database users. Limit Python to processing collections and publication metadata. Keep credentials and model keys server-side. Use secure cookies, origin checks and authenticated original-file routes. Never log raw files, model prompts or secrets.
- [Render Free](https://render.com/docs/free) supports web services and shares 750 instance-hours per workspace per month. A dedicated background worker is outside this free plan. Both web services can sleep after 15 minutes without inbound traffic. Budget about a minute per cold start. Two simultaneous hours of uptime per clock hour count against the shared allowance.
- A MongoDB write cannot wake a sleeping web service. After a committed upload or retry, Node sends an authenticated empty HTTPS wake request without awaiting it on the upload path. Python checks MongoDB on startup and while awake. Node also checks pending work on startup and during authorised job status requests, with throttled wake retries. If both services sleep, work resumes on the next visit. No file bytes, job details or OCR results pass through the wake endpoint.
- [Atlas Free](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) allows 0.5 GB. Start with a global 150 MiB original-file budget to leave room for pages and indexes. Track stored bytes and transfer. The supplied files total about 2.4 MiB. Free capacity is intended for review traffic.
- Verify [Gemini model access](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) and [project limits](https://aistudio.google.com/rate-limit) early. Use an unbilled project for the zero-spend demo. Disclose external processing before upload and chat. Use synthetic material only. [Unpaid service terms](https://ai.google.dev/gemini-api/terms) permit product improvement from inputs and restrict users and regions. Limit to eligible adult professional reviewers and disable unpaid calls in unsupported regions including the EEA, UK and Switzerland.

## Deployment checks

Provision the collections, validators, indexes and roles first. Deploy the worker and Node separately. Seed two independent firms and assigned and unassigned accounts. Run the synthetic fixtures through normal upload. Check direct link denials in separate sessions, a cold worker, a lost wake request, interrupted extraction, duplicate uploads, quota exhaustion and repeat-query invalidation. Record actual results and deployed commit. Keep demo credentials in the private form.

## Production sizing assumptions

For 5,000 accountants assume 500 active at peak, one question per active user per minute (8.3 queries/s), and 10,000 documents per eight-hour day at four pages each. At five times average intake expect about 7 pages/s. If 20% need vision and each takes 5 seconds, plan for 7 concurrent calls before headroom. Benchmark before provisioning.

Scale API replicas and always-on workers independently. Move originals to private object storage and store object keys in MongoDB. Rotate firms and cap per-firm OCR concurrency under a global provider quota. Track oldest queued job, backlog by stage, p95 query latency, retry rates, quota errors, stored bytes and model tokens per page. Add workers when queue age rises within the provider budget. Keep native extraction and context limits to control cost. Production needs separate funding for reliable compute, backups and confidential-data processing.
