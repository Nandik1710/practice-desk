# MongoDB collections and processing contract

[Practice Desk](../HLD/architecture.md) uses a local replica set. P02 provisions the collections, BSON validators and indexes in [contract version 1](../shared/collections.json). Node installs the contract and Python loads the same file. Application IDs are ObjectIds. Memberships and firm ownership use the string ID returned by Better Auth. The adapter stores its own user references as ObjectIds. System dates are UTC and page numbers are 1-based. Digital extraction stages private pages. P06 stages OCR evidence. P07 publishes verified revisions. Chat retrieves evidence from Ready documents in the authorised workspace and returns page citations.

## P01 health contract

Express on port 3000 and the Python service on port 8000 expose the following unauthenticated, non-cacheable GET routes. Responses omit connection details. Express serves the compiled frontend at the root path.

| Route | HTTP status | JSON body | Condition |
| --- | --- | --- | --- |
| /health | 200 | `{"status":"alive"}` | Process can answer HTTP |
| /ready | 200 | `{"status":"ready"}` | MongoDB reports a replica set name and writable primary |
| /ready | 503 | `{"status":"unavailable"}` | Database unavailable or unsuitable |

The CI suite checks transactions against its own temporary replica set. Express applies validators and indexes on its first successful database connection, including when triggered by readiness. Subsequent checks reuse the initialization result. Initialization failure leaves the API unavailable and can be retried.

## P02 HTTP contract

All paths below start with `/api`. Send JSON and an allowed Origin on writes. Session cookies are HTTP-only, secure on HTTPS and backed by the database. Authentication routes allow 30 requests per minute per IP in this single-process deployment. Successful auth writes return `{ "ok": true }`. Errors use `{ "error": "…" }`. Missing sessions return 401, denied management operations return 403 and inaccessible practice or client IDs return 404.

| Method and path | Input or result |
| --- | --- |
| POST /auth/signup | name, practiceName, email, password. Returns 201. Rejects supplied firm IDs and roles |
| POST /auth/login | email, password. Returns 200 |
| POST /auth/logout | Empty JSON object. Invalidates the current session |
| GET /session | Current user and active firms with per-firm roles |
| GET /firms/:firmId/clients | Accessible client IDs and names only |
| POST /firms/:firmId/clients | Manager supplies name. Returns 201 and creates a zero-version workspace index in the same transaction |
| GET /firms/:firmId/clients/:clientId | Accessible client ID, name, firmId and createdAt |
| GET /firms/:firmId/members | Managers see active members, names, emails, membership IDs, roles and assignments |
| PUT /firms/:firmId/members/:memberId/clients | Managers supply clientIds to replace the member's assignments. An empty array revokes all. Rejects duplicates, foreign clients, manager targets and multiple clients for a client user |

Better Auth creates the account before the firm transaction. A unique ownerUserId and the stored practiceName allow the next login to finish interrupted provisioning. A user's firm name confers no access to another practice of the same name. Demo membership creation is limited to the local seed script. The local database has no authentication. Separate restricted database users are required for hosting.

## Collection ownership

Scope means both firmId and clientId. Include these keys on every client-owned record. Check the scope of every parent reference on writes and reads. MongoDB does not enforce foreign keys. Node controls identities, assignments and user-facing access. Give Python a separate restricted account without access to auth, membership or chat collections. Use Better Auth's MongoDB collections for users, accounts, sessions and verification.

| Collection | Content | Index or rule |
| --- | --- | --- |
| firms | Name, ownerUserId and creation time | Unique ownerUserId. Owner membership created with firm |
| memberships | firmId, userId, role, active, assignedClientIds | Unique firmId + userId. Validate assigned clients belong to the firm |
| clients | firmId, name, pdfCount | Index firmId and name. Reserve capacity atomically |
| workspaceIndexes | Scope, version | Unique scope. Increment on publication or removal |
| documents | Scope, jobId, filename, MIME, size, sha256, uploadedBy, state, createdAt. Publication adds activeRevision and pageCount | Unique scope + sha256. Index scope + state and scope + descending _id |
| originals | Scope, documentId, BSON binary content | Unique scope + documentId. Keep bytes out of list queries |
| jobs | Scope, documentId, revision, stage, status, attempts, nextRunAt, leaseUntil, token, errorCode | Unique scope + documentId. Reuse job on retry. Index status + nextRunAt and status + leaseUntil |
| pages | Scope, documentId, revision, pageNo, version, width, height, transcription, layout, fields, rows, warnings, method, ocrRegions, totals | Unique scope + documentId + revision + pageNo |
| chunks | Scope, documentId, revision, pageNo, ordinal, heading, passage, context, roles, identifiers, anchors | Unique scope + documentId + revision + pageNo + ordinal. Separate scope + identifiers lookup and compound text index |
| conversations | Scope, userId, optional documentId | Index scope + userId |
| messages | Scope, userId, conversationId, role, body, citations, version, mode, cache, createdAt | Index scope + conversationId + createdAt |
| retrievalLocks | Scope, writes | One document per workspace serialises cache insertion and eviction |
| retrievalCache | Scope, keyDigest, version, evidenceIds, expiresAt | Unique scope + keyDigest. TTL on expiresAt |
| storageBudget | Reserved original bytes across demo | Single counter updated transactionally on admission and removal |

Use arrays for reading order, cells, word boxes and annotations. Store monetary values as Decimal128 and expose decimal strings in JSON. Preserve missing values as null, separate from zero. Keep raw strings and individual tax rows. Each row, field and warning carries an anchor with document ID, page number and original-page region or verifiable quotation. Citations also reference the exact revision and chunk. Keep historical evidence for authorised citation access.

## Access contract

- Registration creates a fresh practice and owner membership. Only an owner or admin may create clients and assign users in that firm. Accountants require an explicit assignment. Client-role members may upload and chat in their single assigned client and view permitted evidence. Deny management and bulk export to client users.
- Check the session and active membership on every operation. Resolve the requested client in the selected firm, then apply scope in the database query itself. Restrict conversations to their author. Check access before serving cached results, job status, exports, originals or citations. Return 404 for inaccessible objects. Clear conversation state and cancel stale requests on a workspace switch.
- Python derives scope from the claimed job and verifies document and original ownership before processing. It never accepts a user-supplied file path or remote URL.

## P03 upload API

All routes below are relative to `/api/firms/:firmId/clients/:clientId/documents`. Send the session cookie. Reads and uploads require active client access. The response is non-cacheable. An inaccessible client, foreign document ID or mismatched parent returns 404.

| Method and suffix | Request and result |
| --- | --- |
| POST `?filename=<encoded name>` | Allowed Origin and one uncompressed `application/octet-stream` body. New files return 202 with a document summary and `duplicate: false`. Existing bytes return 200 with the original summary and `duplicate: true` |
| GET collection, optional `?before=<id>` | Returns `{documents, next, pdfCount, limits}`. Up to 50 summaries ordered by descending ObjectId. Pass next as before for older rows. Null next ends the list |
| GET `/:documentId` | Returns the current document summary |
| GET `/:documentId/original` | Returns the unchanged binary with the validated media type, attachment filename and nosniff header. Checks the metadata and original in the same scope |

A summary contains `documentId`, `jobId`, `filename`, `size` in bytes, `mime`, `createdAt` in ISO UTC and `state`. IDs are 24-character hex strings. The initial state is Queued. The client polls the current page every five seconds while it includes Queued or Processing records. A batch uses two independent transfers at most. Each returns its own result.

The limits object reports `fileBytes`, `pdfPages`, `pdfCount`, `imagePixels` and `budgetMiB`. The deployment-wide budget defaults to 150 MiB and reads `ORIGINAL_BUDGET_MIB`. The counter uses `storageBudget._id = "originals"`. Its use is private to the service. New jobs have revision 1, stage extraction, status Queued, attempts 0 and nextRunAt equal to createdAt. Admission uses a snapshot transaction and majority write concern. No external service participates in admission.

| HTTP error | Reviewer-facing reason |
| --- | --- |
| 400 | Empty file or invalid filename. Use 1–200 characters without path separators or control characters |
| 401, 403, 404 | Missing session, invalid write origin or unavailable scope |
| 409 | PDF slots exhausted or shared storage budget full. A duplicate can still resolve |
| 413 | Original exceeds 5 MiB |
| 415 | Unsupported extension, content type or transport encoding |
| 422 | Signature mismatch, damaged or protected PDF, invalid image, or page or pixel limit exceeded |
| 429 | Four transfers are already active on this API process. Retry the file |

Error bodies use `{ "error": "…" }`. PDF validation examines the signature, end marker and page tree with a six-second parser timeout. It does not establish that every page will render or extract correctly. Images require a matching signature and successful decode. Server-side filenames are metadata only.

## Upload to search

Demo limits are 5 MiB per original, 50 pages per PDF, 50 PDFs per client plus PNG/JPEG, and 20 megapixels per input image. Upload batches as bounded individual requests. The file cap keeps each original below the [16 MiB BSON limit](https://www.mongodb.com/docs/manual/reference/limits/). Bound page output separately and report excessive input clearly.

```mermaid
sequenceDiagram
    participant U as Browser
    participant N as Express
    participant M as MongoDB Atlas
    participant P as Python worker
    U->>N: Upload in selected workspace
    N->>N: Check membership, assignment, size, type and SHA-256
    N->>M: Check scope and hash
    alt Identical file in same workspace
        M-->>N: Existing IDs and status
        N-->>U: Existing document with duplicate flag
    else New document
        N->>M: Commit capacity, original, metadata and job
        N-->>U: 202 with job and document IDs
        N--)P: Empty authenticated wake signal on Render Free
        P->>M: Atomically claim eligible job and read scoped original
        U->>N: Ask a question while extraction runs
        N->>M: Rank only scoped Ready revisions
        M-->>N: Matching evidence
        N-->>U: Answer with page citations
        P->>M: Checkpoint validated pages and stage chunks
        P->>M: Publish revision, finish job and increment version
        U->>N: Repeat question
        N->>M: Fetch new version and rerun retrieval
    end
```

Use a short [transaction](https://www.mongodb.com/docs/manual/core/transactions/) for admission. If a concurrent insert wins the unique hash race, roll back the losing transaction and read the winner. Changed bytes with the same filename create a new document. Identical bytes in another workspace are independent.

## Worker and recovery

P04 adds the following operations to the [upload API](#p03-upload-api).

| Operation | Behaviour |
| --- | --- |
| GET library or document | Summaries include stage (extraction by default) and an optional safe failure description. Pending records can trigger a throttled wake. Tokens and exception messages remain private |
| POST `/:documentId/retry` | Send an empty JSON object with session and allowed Origin. Returns 202 with a Queued summary. The job must match the authorised firm, client and document, be Failed and pass the one-minute manual cooldown. A competing or early retry returns 409, inaccessible scope returns 404 |
| Worker POST `/wake` | Bearer authentication using WORKER_WAKE_SECRET. Empty request returns 202. Missing or incorrect credentials return 401. Body or query parameters return 400. No database mutation |

Node limits wake attempts to one per process per 15 seconds. A failed request permits another attempt after three seconds. The request times out after five seconds. The worker checks immediately on startup and backs off between one and 30 seconds while idle.

The scheduler selects the next eligible firm in ObjectId order, wrapping after the last firm served by this consumer. Within a firm it sorts by nextRunAt then job ID. Attempts increment on each claim, including replacements. The third abandoned attempt becomes Failed. Progress is stored as positive integers under checkpoints.extraction and checkpoints.indexing. Each checkpoint transaction increments guardVersion to force a write conflict with concurrent claims. Processor callbacks must write scoped records with the supplied session. The worker claims both extraction and indexing jobs, including older jobs held for OCR.

Extraction success queues indexing with attempts reset. Transient errors use the longer of the stage delay and provider retry hint. Job errorCode is temporary, exhausted, interrupted or invalid. A manual retry sets lastRetryAt and nextRunAt, clears the lease and error, resets the current stage's attempts and preserves job ID, stage, revision and checkpoints. The job and document update together.

- Jobs move from Queued to Processing to Ready or Failed. Track extraction and indexing separately. Python claims one due job using a conditional findOneAndUpdate with a fresh token. In the same short transaction set the document Processing. Reclaim expired leases. Renew a 120-second lease every 30 seconds independently of OCR. A worker that loses its lease must stop writing.
- Upsert checkpoints by scope, document, revision and page or chunk ordinal. Guard each checkpoint transaction with a conditional write to the current unexpired job token. Replace a retried page's staged chunks to remove obsolete ordinals. Never hold a transaction across OCR or inference.
- Verify all expected pages and chunks before publication. In one guarded transaction set activeRevision and Ready, complete the job and increment workspaceIndexes.version. Staged chunks are excluded by filtering on the authorised Ready document and revision pairs before ranking. Indexing retries reuse completed extraction.
- Allow three attempts per stage with 10 and 60 second delays, honouring longer provider backoff. Count abandoned attempts. Fail permanent corrupt input immediately. Save the failed stage and a safe reason. An authorised manual retry resets the failed stage under a cooldown and reuses its original and valid checkpoints.
- On Render Free, a minimal Python web endpoint accepts only a server-authenticated empty wake signal over HTTPS. It acknowledges promptly and signals the existing worker loop. No job is created by this endpoint. Check MongoDB on process startup and during bounded polling with idle backoff. Coalesce wake requests and retry on pending status checks. A lost signal leaves the job durable. The worker needs no HTTP endpoint on an always-on host.

## P05 staged pages

The [Pydantic model](../worker/page_contract.py) and [Zod schema](../backend/src/page.ts) validate page version 1. The MongoDB envelope adds firmId, clientId, revision and _id. Convert documentId to its hex string and strip the envelope before validating in Node. Monetary and numeric cells store BSON Decimal128 and cross the JSON boundary as decimal strings. A missing value remains null. Raw text preserves commas, percent signs, original date spellings and credit signs.

- Layout is an ordered array of heading, text, header and row lines with word boxes. Page coordinates use a top-left origin, in PDF points or standalone image pixels. A box contains left, top, right and bottom. Anchors include documentId, pageNo, box and an exact quote in the transcription.
- Fields are keyed facts with raw, number and anchor. Rows contain keyed cells and a row anchor. Item quantities and units are separate. Register rows preserve the printed line, section, period, document number, rate, taxable amount, tax, gross and counterparty columns. Repeated headers and references survive page boundaries.
- Totals include items, charges, tax, calculatedTax, calculated, printed and difference. The difference is printed minus calculated. Arithmetic uses decimal operations and half-up rounding to cents on item and tax checks. Warnings retain the printed source. Reconciliation assumes one invoice with a final summary and additive charges on its summary page. Missing row amounts suppress the derived subtotal.
- Methods include digital, mixed, ocr_pending (internal), tesseract, gemini and unreadable. Image regions at least 1% of the page trigger scan processing. With no selectable text the entire page is required. Stage writes replace the same scoped revision and page number. The authenticated summary only includes review after extraction advances to indexing. It contains methods, warning count, fallback flag and available decimal strings for printed, calculated and difference (printed minus calculated).

## Scan preprocessing and OCR

Upload accepts an optional `vision=synthetic` query parameter. Manual retry accepts JSON `{"visionAllowed":true}`. Each defaults to false. The job stores visionAllowed, visionCalls, visionModel, visionLastStatus and visionTokens. Reserve a call under the active lease before sending. Automatic retries reuse consent and all retries share a four-call default, hard maximum eight. A 65-second network timeout and 1.5 MB response cap apply. HTTP 500, 502, 503 and 504 responses may retry once after two seconds if the same job still has budget. Each attempt reserves a call separately. Quota, timeout and remaining service failures disable further calls in that attempt. Without readable fallback these trigger delayed retries. Permanently unreadable extraction fails with error code `unreadable`.

Optional page.scan holds working dimensions, clockwise rotation, skew, inverse matrix, printedText, localStatus, visionStatus, model, tokens and needsReview. Apply the inverse matrix to all four corners and clip to original page bounds. Register cells preserve description, quantity, decision and remarks. Unclear marks retain region warnings. Keep conflicting printed local fields under a separate _local suffix and exclude these duplicates from arithmetic. The model receives the full corrected colour page. For a high-confidence printed table with detected ink and complete numeric cells, it transcribes annotations only. The worker retains local rows and totals and rejects model-supplied table rows in this mode. Unreadable numeric cells in fallback output receive anchored warnings. Validate line kinds, normalized box bounds, cell count and cell text against the transcription before accepting rows.

1. Preserve original bytes. Use Pillow pixel checks, EXIF transpose, alpha compositing and RGB conversion. Initially cap working images at four megapixels. Bound PDF rendering at source and keep an unthresholded colour view for handwriting.
2. Use headless OpenCV for orientation correction, deskewing and selective denoising. For sideways scans without EXIF, use Tesseract orientation detection when reliable. Otherwise compare rotated previews by printed word confidence and coverage. Threshold only a copy. Map coordinates back to the original page.
3. Use Gemini for difficult scans. For printed fallback run Tesseract with English TSV output, no shell, one thread and a 45-second per-pass timeout. Orientation has at most 24 seconds within an 85-second OCR budget. The parent stops the scan subprocess after 110 seconds. If orientation times out, retain the original orientation. If the first text pass times out, a consented job with remaining budget can still use the image for vision. Limit OpenCV to one thread. Process one page at a time. Reconstruct rows using coordinates. Preserve printed totals and report differences after accounting for taxes, credits and fees.
4. Flag uncertain handwriting with a source region. If a required page is unreadable, retain checkpoints and retry or fail extraction. Test a rotated image, quota exhaustion, forced timeout and concurrent search.

## P07 search and inspection

Paths below are relative to the authorised client documents route.

- GET `/search?q=...` accepts 1–160 characters. Scope plus active document and revision pairs restrict both indexes before the 30-result limit. Exact uppercased identifier tokens take precedence over MongoDB text score. A hit includes page, revision, filename, heading, passage and anchors.
- GET `/:documentId/inspection?page=1` returns a validated page, revision, MIME type, total page count and export capability. Inaccessible, unpublished and out-of-range records return 404.
- GET `/:documentId/inspection?export=json` returns all active pages in order with decimal strings, source regions and warnings. Managers and assigned accountants can download. Client-role requests return 403. Staff without assignment receive 404.
- Page numbers and chunk ordinals start at one. Each checkpoint replaces one scoped page's chunks in a transaction. The publication transaction verifies the expected page count and every (pageNo, ordinal) pair. A lost lease cancels publication. A replay rebuilds from staged pages without repeating OCR.

## P08 chat routes

Under the same documents path, GET `/chat` returns the Ready source list, generation availability, call limit and latest 40 messages. The optional documentId selects a separate conversation. POST `/chat` accepts a trimmed question of 1–700 characters, optional documentId and optional boolean external. The default is local excerpts. The API rate limit is 30 questions per authenticated user per minute. The independent generation cap defaults to six per process and a 30-second timeout.

The conversation ID is derived from firm, client, user and filter. Reads also match the authenticated scope. Follow-ups include the previous question when relevant. A local-only previous question is excluded from external requests. The API stores a pair of messages together after checking workspace version and authorisation. It retries once on version change, then returns 409. Retrieval failures return 503. Provider, quota and validation failures return labelled excerpts. When a requested deadline comparison omits a retrieved general rule, override or notice disclaimer, the API may append a labelled source excerpt with its own anchor. Insufficient support returns an abstention.

A citation carries chunkId, documentId, revision, filename, heading, one-based pageNo, source quote and a union of the quoted lines’ original boxes. Gemini receives only short request-local IDs, selected text and headings plus the question and eligible context. Selecting an active citation opens the existing viewer. Switching scope aborts pending requests.

## Retrieval and freshness

Use a compound text index with firmId and clientId as equality prefixes and heading and passage as text keys. Combine text scores with exact identifier and role matches. Restrict document and revision pairs to the authorised Ready set and optional document filter. Resolve section context and source anchors before answering.

Cache ranked chunk IDs for up to ten minutes and 100 entries per workspace. Include scope, user, normalized question, relevant conversation context, document filter, workspace version, ranking version and model in the digest. Check expiry explicitly and revalidate access and active revisions on hits. Recheck the version before returning an answer and rerun retrieval if publication intervened. Surface hits and misses to reviewers.
