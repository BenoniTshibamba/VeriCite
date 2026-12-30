# VeriCite

**Answers your sources can defend.**

VeriCite is a real, runnable full-stack GenAI SaaS workspace: teams upload the documents they trust, ask questions in plain language, and receive answers whose claims are checked against numbered passages from their own library before the answer is displayed. This is not a landing-page mock. Accounts, sessions, documents, vector chunks, research threads, citations, verification reports, usage metering and API keys are persisted and enforced by the server.

<p align="center"><strong>Build with love and caffeine by BB24</strong></p>

## What works today

| Area | Implementation |
| --- | --- |
| Accounts & sessions | Email registration and login, scrypt password hashing, opaque 256-bit session tokens stored as hashes, HttpOnly SameSite cookies, logout and expiry |
| Source library | Paste text, upload `.txt` / `.md` / `.csv`, or import a public web page; safe HTML-to-text extraction; paragraph-aware chunking; delete sources |
| Retrieval | Gemini embeddings stored as vectors with cosine similarity plus a lexical relevance signal; graceful lexical fallback if embeddings are unavailable |
| AI research | Live Google Gemini generation; prompt constrained to retrieved sources; inline `[1]` citations mapped to evidence cards |
| Citation verification | Draft is buffered, split into claims, and every cited passage is checked before display. The checker must return `supported`, `partial` or `unsupported` plus a verbatim quote that is deterministically verified against the passage. Unsupported claims are removed; if none survive, VeriCite refuses instead of showing the draft |
| Evaluation | Fixed 45-question Northstar benchmark (35 answerable, 10 unanswerable) with citation precision, citation recall, refusal accuracy and answer-rate gates |
| Persistence | Research threads, user/assistant messages and each answer's source list survive refresh and sign-out |
| Usage & plans | Monthly question allowance, source and API-key limits enforced server-side; usage dashboard and resets |
| Developer API | Create a `vc_live_…` key shown once, list prefixes, revoke instantly; bearer-authenticated `POST /api/v1/research` |
| Security | Parameterised SQL, SSRF blocks on private URL targets, request size limits, login rate limiting, CSP and hardening headers, output escaping, generic server errors |

## Five-minute quick start

Requires **Node.js 22.5 or newer**. There are no npm runtime dependencies to install.

```bash
cp .env.example .env
# Open .env and add your GEMINI_API_KEY from https://aistudio.google.com/apikey
npm start
```

Open <http://localhost:8787>, create an account, add a source, and ask a question.

Run the automated API suite:

```bash
npm test
```

Run the live Northstar evaluation when `GEMINI_API_KEY` is configured:

```bash
npm run eval
```

The live answer path requires `GEMINI_API_KEY`. Without it, accounts and document management still work and the UI clearly reports `AI setup needed`; research calls are refused with HTTP 503 rather than faking an answer.

### Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | — | Required for live answers and semantic embeddings |
| `GEMINI_CHAT_MODEL` | `gemini-2.5-flash` | Generation model |
| `GEMINI_VERIFY_MODEL` | falls back to `GEMINI_CHAT_MODEL` | Claim-level citation checker model |
| `GEMINI_EMBED_MODEL` | `gemini-embedding-001` | Embedding model |
| `PORT` | `8787` | HTTP port |
| `VERICITE_DB` | `./data/vericite.db` | SQLite database path |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `EVAL_DELAY_MS` | `3000` | Delay between cases in `npm run eval` to stay within Gemini rate limits |

### Docker

```bash
cp .env.example .env   # add GEMINI_API_KEY
docker compose up --build
```

The named volume persists `/app/data`. Put the app behind an HTTPS reverse proxy in production and set `COOKIE_SECURE=true`.

## Architecture

```mermaid
flowchart LR
  U[Web app or API client] --> GW[Node HTTP API<br/>routing, body limits, security headers]
  GW --> AUTH[Session and API-key auth<br/>scrypt, hashed tokens]
  GW --> DOCS[Source ingestion<br/>text, Markdown, CSV, URLs]
  GW --> RES[Research service<br/>quota + thread state]
  DOCS --> CHUNK[Chunker]
  CHUNK --> EMB[ Gemini embeddings]
  EMB --> DB[(SQLite WAL<br/>users, documents, chunks, vectors)]
  RES --> RET[Hybrid retriever<br/>cosine + lexical]
  RET --> DB
  RES --> LLM[Gemini draft<br/>buffered, never shown raw]
  LLM --> VERIFY[Claim-level verifier<br/>entailment + verbatim quote check]
  VERIFY -->|supported claims only| SSE[SSE verified answer]
  VERIFY -->|nothing supported| REFUSE[Standard refusal]
  RES --> USAGE[(Usage ledger)]
  GW --> KEYS[API keys<br/>SHA-256 hashes only]
```

The request path mirrors a typical GenAI SaaS architecture: client → API gateway/auth → business services → retrieval → buffered draft → citation verification gate → persistence → streamed UI. The gate is fail-closed: a missing verifier, malformed checker response, out-of-range citation or fabricated evidence quote blocks the answer. The raw draft is never emitted to the browser. The single-node distribution deliberately embeds storage to stay dependency-free: SQLite in WAL mode with vector blobs inside the database. At multi-instance scale, swap the storage adapter for PostgreSQL + pgvector and a shared rate-limit cache such as Redis; the service boundaries and API contract stay the same.

### Project layout

```text
vericite/
├── server.mjs              # entry point + graceful shutdown
├── src/
│   ├── app.mjs             # HTTP router, auth, services, SSE
│   ├── pipeline.mjs        # buffered draft → verification → final answer
│   ├── verification.mjs    # claim extraction, quote audit, fail-closed pruning
│   ├── eval.mjs            # Northstar benchmark runner + metrics
│   ├── ai.mjs              # Gemini generation, verifier + embeddings
│   ├── db.mjs              # schema + SQLite lifecycle
│   ├── ingest.mjs          # chunking + safe URL extraction
│   ├── retrieval.mjs       # hybrid ranking
│   ├── security.mjs        # scrypt, tokens, validation
│   └── config.mjs          # env + plan entitlements
├── public/                 # responsive SPA: HTML/CSS/JS, local fonts
├── eval/northstar.v1.json  # 45 fixed cases + five gold passages
├── scripts/eval.mjs        # npm run eval
├── test/api.test.mjs       # end-to-end API tests
├── test/verification.test.mjs
├── test/eval.test.mjs
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## API

All session routes use the `vc_session` cookie set at sign-up/login.

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | public | Liveness and AI configuration state |
| `POST` | `/api/auth/register` | public | Create user + workspace + session |
| `POST` | `/api/auth/login` | public | Start session |
| `POST` | `/api/auth/logout` | session | Revoke session |
| `GET` | `/api/auth/me` | session | Current profile, workspace, usage, AI status |
| `GET` | `/api/documents` | session | List indexed sources |
| `POST` | `/api/documents` | session | Add `{ title, content, sourceType }` |
| `POST` | `/api/documents/url` | session | Fetch and index `{ url, title? }` |
| `DELETE` | `/api/documents/:id` | session | Remove source and chunks |
| `POST` | `/api/research/stream` | session | SSE: `meta`, `verifying`, `delta` (verified answer only), `done`, `error` |
| `GET` | `/api/threads` | session | Recent research threads |
| `GET` | `/api/threads/:id` | session | Messages with saved sources |
| `DELETE` | `/api/threads/:id` | session | Delete a thread |
| `GET` | `/api/usage` | session | Usage and limits |
| `GET` / `POST` | `/api/keys` | session | List or create API keys |
| `DELETE` | `/api/keys/:id` | session | Revoke a key |
| `POST` | `/api/v1/research` | API key | Non-streaming grounded answer for integrations |

### Public API example

Generate a key in **API keys**, then:

```bash
curl -X POST http://localhost:8787/api/v1/research \
  -H "Authorization: Bearer vc_live_your_key" \
  -H "Content-Type: application/json" \
  -d '{"question":"What are the three biggest risks in the launch plan?"}'
```

Response:

```json
{
  "answer": "…grounded answer with [1] and [2] citations…",
  "sources": [
    { "number": 1, "documentId": 12, "passage": 2, "title": "Risk register", "excerpt": "…", "score": 0.81 }
  ],
  "verification": {
    "version": "claim-check-v1",
    "status": "verified",
    "totalClaims": 3, "keptClaims": 3, "removedClaims": 0,
    "citations": [{ "claimId": "c1", "number": 1, "verdict": "supported", "evidenceQuote": "…verbatim passage…" }]
  },
  "threadId": 7,
  "messageId": 19,
  "usage": { "questionsUsed": 4, "questionsLimit": 30 }
}
```

## Citation verification and evaluation

**Runtime gate.** VeriCite buffers the model draft, extracts sentence-level claims and their `[n]` markers, then asks a separate verification prompt (temperature 0) whether each cited passage supports its claim. The checker returns `supported`, `partial` or `unsupported` and an evidence quote. The server does not trust that verdict alone: the quote must match an exact contiguous substring of the cited passage after whitespace and typography normalization. Only `supported` pairs survive. Failed markers are stripped; a claim with no surviving citation is removed. If no claims survive, the user gets a refusal rather than an unverified answer. Verification metadata is stored with the message and shown in the UI with verified evidence quotes.

**Evaluation set.** `eval/northstar.v1.json` defines five synthetic company documents and 45 fixed questions: 35 answerable with a known document and expected fact, plus 10 questions the documents cannot answer. `npm run eval` runs the same pipeline into an in-memory workspace and writes `eval/results/latest.json` and `latest.md`.

| Metric | Definition | Default gate |
| --- | --- | ---: |
| Citation precision | Share of displayed citations whose source is the gold document and whose claim contains the expected fact | >= 95% |
| Citation recall | Share of displayed factual claims carrying a citation | >= 100% |
| Refusal accuracy | Share of unanswerable questions that end in a refusal | >= 90% |
| Answer rate | Share of answerable questions that receive a verified answer rather than a false refusal | >= 80% |

The run exits non-zero when any gate fails or a pipeline error occurs. Treat the dataset as versioned: add new cases rather than rewriting existing labels, so a score is comparable across prompt and model changes.

## Plans

| Plan | Price | Questions / month | Sources | File limit | Active API keys |
| --- | --- | --- | --- | --- | --- |
| Free | $0 | 30 | 20 | 1.5 MB | 2 |
| Pro | $24/month | 1,000 | 300 | 5 MB | 10 |

Entitlements live in `src/config.mjs` and are enforced server-side. This release intentionally does not include a payment checkout; plans are structured so a billing provider can be attached without changing usage enforcement.

## Production notes

- Put TLS in front of the app (Caddy, nginx, or a platform load balancer) and set `COOKIE_SECURE=true`.
- Back up the SQLite file/volume if running single-node; WAL mode is enabled.
- Treat `GEMINI_API_KEY` as a server secret. Never ship it to the browser.
- Current scope is one owner per workspace. Membership tables are already present for future team roles.
- PDF/DOCX parsing and per-workspace bring-your-own-key are natural next additions; unsupported formats are rejected explicitly rather than silently mangled.

## Tests

`npm test` covers:

- registration, session cookie, logout, failed login and duplicate email;
- ingestion, hybrid indexing and the buffered `verifying → delta → done` flow;
- claim extraction, unsupported-claim removal, partial-citation stripping and missing-citation removal;
- fabricated evidence quotes, invalid verdicts, out-of-range citations and missing-verifier fail-closed behaviour;
- persisted verification reports and source evidence quotes;
- public API key creation, use, rejection and revocation;
- evaluation metrics, gate failure and all 45 Northstar gold labels.

---

**Build with love and caffeine by BB24**
