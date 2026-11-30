# DocuLex: project documentation

*State as of 30 Nov 2026, branch `feature/phase-2-decisions` at the docs commit after `08e23fc` (23 commits after `1ae102c`, not pushed yet). This file was put together from the code and from every Claude Code session on the project (23–30 Nov 2026). The fix pass of 28–30 Nov is summarised in [§2.12](#212-fix-pass-2830-nov-api-before-the-frontend); `/ask` citing decisions (§10 A2–A4, 30 Nov, `08e23fc`) in [§2.13](#213-ask-cites-decisions-10-a2a4-30-nov).*

DocuLex is a bilingual (French/English) API over OHADA business law. It has two parts:

- **v1, statutes Q&A:** it ingests the Uniform Acts, splits them article by article, and answers questions with citations that are checked against the text.
- **v2, case law:** a database of court decisions (CCJA first). Decisions are anonymised, reviewed by a person, linked to the articles they cite, and searchable.

Contents:

1. [Architecture](#1-architecture)
2. [What has been implemented](#2-what-has-been-implemented)
3. [Data model and migrations](#3-data-model-and-migrations)
4. [API routes](#4-api-routes)
5. [Background jobs](#5-background-jobs)
6. [Scripts](#6-scripts)
7. [Tests and CI](#7-tests-and-ci)
8. [Deployment](#8-deployment)
9. [Measured results](#9-measured-results)
10. [Still to do in code](#10-still-to-do-in-code)
11. [What fails today](#11-what-fails-today)
12. [What you need to do outside the code](#12-what-you-need-to-do-outside-the-code)
13. [Appendix: session history](#appendix-session-history)

---

## 1. Architecture

| Layer | Choice |
| --- | --- |
| Runtime | Node 22, TypeScript (CommonJS) |
| HTTP | Fastify 5, with `@fastify/cors` for one exact origin (`WEB_ORIGIN`). Requests go route file → controller → service. Zod 4 schemas on every route validate requests, check responses, and generate the OpenAPI docs at `/docs` (`src/utils/zod-fastify.ts`) |
| Database | Postgres 17 + pgvector 0.8.7, through Drizzle ORM. Vectors (HNSW, cosine), full-text (`tsvector`, `lexeme_stats`) and filters all live in one database |
| LLM | Vercel AI SDK. Answers: Claude (`claude-haiku-5-5`), then OpenAI, then Gemini, under one deadline for the whole chain (`src/services/llm.service.ts`, shared by every LLM caller). Embeddings: Gemini, 1536 dimensions |
| Jobs | pg-boss 12, with its queue in the same Postgres. Jobs are enqueued inside the transaction that creates their data (`fromDrizzle(tx)`) |
| Tests | Vitest + `fastify.inject`. The LLM and embeddings are always mocked. The Postgres suites run when `RUN_DB_TESTS=1` |
| CI/CD | GitLab CI: lint → typecheck → test (with a `pgvector/pgvector:pg17` service) → build image → deploy (switched off with `DEPLOY_ENABLED`) |
| Deploy target | Ubuntu VPS: Docker Compose, nginx in front, the image pulled from the GitLab registry |

Source layout:

```
src/
  app.ts, server.ts        app wiring (server.ts also starts the pg-boss workers)
  routes/ controllers/     HTTP layer; routes/schemas/schemas.ts = OpenAPI route schemas
  services/                business logic
    chunker.service.ts           statute chunker (article by article)
    decision-chunker.service.ts  decision chunker (section / moyen)
    search.service.ts            vector, keyword, hybrid search; searchableDocuments predicate
    ask.service.ts, answer.service.ts   /ask pipeline, prompt, quote verification
    ask-retrieval.service.ts     /ask: articles and decisions searched apart, the mix, numbered sources
    party-argument.ts            a party's grievance zones in a decision section
    translation.service.ts       the question in the other language (hybrid only)
    llm.service.ts               three-model fallback chain; one-shot call to the cheapest model
    decision-*.service.ts        decisions: ingest, extraction, review, search, reports
    anonymisation/               rules, LLM detection, mentions/placeholders, HMAC + leak check
    citations/                   act table, detector, grading, LLM linking, DB side
  jobs/                    queue.ts + one file per job
  middleware/requireRole.ts
  config/                  env.ts (Zod-validated), prices.ts
  db/                      schema.ts, client.ts
  scripts/                 evals, ingest, key management, migrations, benchmarks
public/                    index.html (demo + case-law search), review.html (reviewers)
deploy/                    compose, nginx, deploy/backup/restore scripts, runbook
drizzle/                   SQL migrations 0000–0020
eval/                      question sets, labels, results
test/                      Vitest suites (api/, services/, jobs/, scripts/, config/)
docs/                      data policy (FR), review-session checklist (FR), this file
```

---

## 2. What has been implemented

### 2.1 v1: statute ingestion and search

- **PDF ingest** (`POST /api/documents/upload`, admin): multipart upload with a 20 MB limit, the PDF checked by its magic bytes, text extracted page by page.
- **Article-by-article chunker** (`chunker.service.ts`, a pure function):
  - Finds article headings (`Article 1er`, `Art.2.-`, `12 bis`, `35-1`) only at the start of a line and only in sequence, so the table of contents and cross-references are skipped.
  - Tracks each article's page range.
  - Accepts a block of articles printed out of order (AUPSRVE 240…244 before 236…239; AUSCGIE 2014 485…493 before 477…484): a forward jump is kept only when the next run fills the gap exactly and the sequence resumes.
  - Cleans repeated headers and footers (including alternating ones), bullets, page numbers and NUL characters, and trims each page's blank edge lines so a page break is never a blank line.
  - A hyphen at a line end is decided by the document: kept if the Act writes `word-next` mid-line, joined if it writes `wordnext`, else kept only after a compound prefix (`non-`, `ex-`…).
  - Adds a line break after a `)` glued to the next text (`(GABON)Article 67`), added for the AUPSRVE PDF.
  - Builds a section path (`Livre > Titre > Chapitre`), embedded together with the text.
  - Splits articles over 800 tokens at sentence ends.
- **Embeddings**: Gemini, 1536 dimensions, HNSW index, queries ordered by distance so the index is used.
- **Search**:
  - Vector search (`searchByVector`) is what production uses.
  - Keyword search and hybrid search (RRF, with an IDF-like `lexeme_stats` filter) were built, measured, lost to vector-only, and stay behind a flag. Measured again on 30 Nov with the question translated (§2.13): lost again; in `/ask` behind `ASK_HYBRID`, off.
  - Since Weekend 12, `SET LOCAL hnsw.iterative_scan = relaxed_order` avoids empty results on filtered searches.
- **Acts** are identified by `documents.act_code` and `act_version`, which are required at upload since Weekend 13. Uploading a statute re-grades every decision citation.
- **Ingested locally** (all three re-ingested 28–30 Nov with the current chunker): AUDCG 2010 (FR, 307 articles), AUSCGIE 1997 (EN, 919 articles; Art. 705 is missing from the PDF itself), AUPSRVE 1998 (FR, 338 articles, the a-mla.org copy). The PDFs are in `eval/statutes/` (gitignored), with a second AUPSRVE copy (droit-afrique) kept for regression checks.

### 2.2 v1: `POST /api/ai/ask`

*The v1 pipeline. Since 30 Nov it also cites decisions: [§2.13](#213-ask-cites-decisions-10-a2a4-30-nov).*

1. **Layer 1:** if the top cosine similarity is below `MIN_SIMILARITY` (0.6), the API returns `found: false` with no LLM call.
2. The top 5 articles, de-duplicated, are rebuilt from all their parts and numbered as sources.
3. **Structured output:** Zod `LlmAnswer { found, answer, citations: [{ source, quote }], confidence }`. The question's language is passed to the model explicitly.
4. **Layer 2a:** the model can answer `found: false`.
5. **Layer 2b:** each citation must point to a source that was sent and quote at least 20 characters found verbatim in it. If no citation survives, the API returns `found: false` (`no_valid_citation`).
6. **Fallback:** Claude → OpenAI → Gemini under one 20 s deadline, at most 12 s per model; a model is skipped when less than 1 s is left.
7. **Logging:** every path writes one `queries` row: `stopped_at`, model, tokens, cost, latency, and `source` (`api`, or `eval` for the answer eval).
8. **Protection:** rate limit of 10/min/IP, question length 3–1000 characters.

`answerQuestion()` returns `{ response, trace }` for the eval scripts; `askQuestion()` is a thin wrapper around it.

### 2.3 v1: platform

- **Global error handler:** a 5xx never exposes SQL, params or stacks. Every error carries a `requestId` that matches the logs. Validation errors are 422 with `errors` by field.
- **Rate limits** (`@fastify/rate-limit`):

  | Scope | Limit |
  | --- | --- |
  | Global ceiling | 300/min/IP |
  | `/ask` | 10/min |
  | Public searches | 60/min |
  | Reports | 5/h/IP |
  | Decision uploads | 30/h per API key |

  `trustProxy` is set to the Docker gateway address.
- **Swagger** at `/docs`, generated from the Zod schemas, with examples (including `found: false`).
- **Demo page** at `/` (`public/index.html`):
  - question box;
  - citations you click to see the verified quote;
  - separate "not found", rate-limit and error states;
  - a case-law search by act + article, with a report form on each decision;
  - `textContent` only.
- `ON DELETE CASCADE` on `chunks.document_id`. Delete returns 404 or 422 correctly.

### 2.4 v2: API keys and roles (Weekend 8)

- `api_keys` table:
  - keys look like `dlx_…`, and only their SHA-256 is stored;
  - roles are admin > reviewer > contributor;
  - `revoked_at` and `last_used_at`.
- `requireRole(role, { allowLegacyAdmin })` runs in `onRequest`: 401 for an unknown or revoked key, 403 for a role that is too low. It runs before any body parsing or 422.
- The legacy `ADMIN_API_KEY` still works on the statute routes only.
- Scripts: `keys:create` (shows the key once) and `keys:revoke` (`--list`, `--label`, `--prefix`).

### 2.5 v2: decision upload and visibility (Weekend 8)

- `POST /api/decisions` (contributor):
  - takes a PDF **or** text, plus source fields, and stores a `draft`;
  - capped at 150 pages and 200 chunks;
  - no embedding at upload: the sections are embedded by `embed-decision` once anonymisation has run (see 2.7).
- **Decision chunker:** one chunk per section (`procedure`, `faits`, `competence`, `moyen-N`, `dispositif`).
  - Each ground of appeal (grievance plus the court's answer) stays in one chunk.
  - The **last** "PAR CES MOTIFS" is the dispositif.
  - The caption and costs are never chunked.
  - Markers exist for French and English, with a size-based fallback.
- **Visibility:** one predicate, `searchableDocuments`, is used inside every SQL read (vector, keyword, article parts, documents, `lexeme_stats`). A draft never reaches a search, a count or `topSimilarity`. A DB test proves it.

### 2.6 v2: metadata extraction (Weekend 9)

- The upload enqueues `extract-decision` in the same transaction.
- The LLM extracts court, country, chamber, case number, date, subject, `outcome` (an enum) and a 3-sentence headnote. Each field comes with a quote that is checked verbatim:
  - a date must match its quote (`10/05/2016` is 10 May);
  - every digit of the case number must be in its quote;
  - the CCJA never gets a country.

  A field that fails becomes null.
- The job is idempotent: it skips a decision that isn't `pending` and writes with `UPDATE … WHERE extraction_status='pending'`.
- AI never overwrites a person: columns are written `COALESCE(column, ai_value)`.
- Unusable output (`NoObjectGeneratedError`) from **any** model of the chain sends the decision to `needs_manual_entry` with no retry: the chain throws a `FallbackChainError` that keeps every attempt classified (`invalid_output` | `provider`), and `invalidOutputOf` finds it. Provider errors alone retry 3 times; then the dead-letter queue marks `needs_manual_entry`.
- `caption_text` is kept until publish or reject. A CHECK forbids a published decision with a caption.
- Eval: `decisions:evaluate-extraction` reports correct / missed / invented / wrong per field.

### 2.7 v2: anonymisation and human review (Weekend 10)

- **Detection** (`anonymise-decision` job):
  - rules (titles and markers, Unicode word boundaries, judges and companies excluded);
  - unioned with an LLM pass that returns **names, never offsets** (a name not found in the text is dropped);
  - derived surnames, every form searched everywhere, longest first;
  - stable placeholders per decision (X, Y, Z…).
- `name_mentions` stores the offsets of each placeholder, an HMAC (`ANONYMISATION_HMAC_KEY`, decision-scoped) and the clear name only until the mention is confirmed (enforced by a CHECK).
- The anonymisation job always enqueues `embed-decision` when it saves (LLM, rules-only and dead-letter paths, even with no name found), so every vector is computed once, on anonymised text. The job never writes a vector onto text that changed in the meantime.
- **Review flow:** `draft → in_review → published | rejected`. Any other transition is a 409. Since Weekend 14, `published → in_review` is allowed for takedowns.
  - `GET /api/decisions/:id` (reviewer): the full anonymised text, mentions with context, citations, open reports.
  - `PATCH /api/decisions/:id`: metadata, `confirm | not_a_person | reassign` per mention, `addMentions`, `citations` (`remove | correct | add`, see 2.12), status.
  - `POST /api/decisions/:id/publish` checks, in this order: not your own upload (403); the transition; detection done; every mention confirmed; court and date set; every chunk embedded; no hashed name left in any published field (leak check). Then it erases the caption and regrades the citations.
- Eval: `decisions:evaluate-anonymisation` (rules vs LLM vs both), with labels in the gitignored `eval/persons.local.json`.

### 2.8 v2: citation linking and the article page (Weekend 11)

- **Act table** (`citations/acts.ts`): codes, abbreviations, keywords, and versions with in-force dates.
- **Detector** (pure):
  - pass 1 finds the act mentions;
  - pass 2 parses article lists and ranges ("13 à 15", capped at 30; `35-1` is a sub-number, but `157-1)` with the `)` is article 157, item 1°; `alinéa` is discarded);
  - the act is attached in a fixed order: explicit → "même Acte" → "susvisé" → "en son article" → paragraph;
  - offsets are computed on a folded copy of the text with the same length.
- **Grading:** the version comes from a year hint or the decision date. The confidence is `high`, `medium` or `low`, with a stored `reason` (`article_not_found`, `version_not_ingested`, `unknown_act`, …).
- **LLM pass:** only for references with no act. The model picks from a closed `z.enum` and quotes the words that name the act; the quote is verified, and the act table must read the same act in it.
- `link-citations` job: enqueued by the anonymisation job, so the LLM only ever sees anonymised text.
- `decision_citations` stores `(act_code, act_version, article_ref)`, one row per mention. Readers must use `DISTINCT`.
- `GET /api/articles/:documentId/:articleRef`: the article (every part) plus the published decisions citing it with `high` or `medium` confidence, newest first.

### 2.9 v2: decision search (Weekend 12)

- `GET /api/decisions` (public):
  - filters: `q, court, country, year, subject, outcome, act+article(+version), page, limit ≤ 50`;
  - **without** `q`, newest first; **with** `q`, ranked by each decision's closest section, scored exactly after filtering;
  - a case number typed in `q` is pinned first;
  - `q` orders results but never removes one.
- `GET /api/search`: articles and decisions in one list, merged by raw cosine.
- `GET /api/stats`: counts by court, country and year (`GROUPING SETS`).
- Migration 0016 adds partial indexes `WHERE status='published'`.
- `decisions:ingest` bulk-loads a folder of PDFs. `decisions:bench-search` compares exact, HNSW, iterative and over-fetch (recall and Postgres execution time).

### 2.10 Weekend 13: data correctness and eval groundwork (partial)

- `documents:set-act` was run locally: AUDCG 2010 and AUSCGIE 1997. Act and version are now required at upload, and uploading a statute regrades the citations.
- AUPSRVE 1998 was ingested. Published decisions linked to an ingested article went from 2 to 13.
- The eval set grew to **62 questions**: 32 in-document, 10 out-of-document, and **20 case-law questions still marked `"draft": true`**.
  - New `case_law` category with `expected_case_numbers`.
  - `eval-retrieval --kinds`.
  - Results broken down by category × language.
- Baselines rerun (see [§9](#9-measured-results)).
- **Not implemented then:** `/ask` citing decisions, done on 30 Nov ([§2.13](#213-ask-cites-decisions-10-a2a4-30-nov)).

### 2.11 Weekend 14: takedown, security pass, review tooling

- `POST /api/decisions/:id/report` (public, 5/h/IP, body under 4 KB):
  - `personal_data` sends the decision back to `in_review` at once;
  - a breaker stops automatic takedowns after 5 per 24 h (advisory lock);
  - the answer is always `202 { reportId }`, and any non-published decision gets 404;
  - a `notify-report` job sends an ntfy-style POST to `NOTIFY_URL` (required in production), without the reporter's message or contact.
- Republishing or rejecting resolves the decision's open reports.
- `GET /api/decisions/queue` (reviewer): reported decisions first, with an `ownUpload` flag.
- `/review` page: a read-only reviewer view. Names are highlighted and citations listed.
- Authorization matrix test (124 cases): every route × every caller.
- Size caps on uploads; the upload rate limit counted per key; the global ceiling; the dead `update` route removed.
- Docs:
  - `docs/politique-donnees.md` (data policy, FR);
  - `docs/review-session.fr.md` (student checklist);
  - `eval/review-tally.csv` (empty tally sheet);
  - README v2 (Mermaid diagram, policy summary, v1 vs v2 tables).
- Claude Doc with the lawyer email and the LinkedIn posts: https://claude.ai/artifact/QoUWNkievtMtqNrJkbupJM

### 2.12 Fix pass (28–30 Nov): API before the frontend

One commit per item, each with a test that failed before it (except C26, a deletion). Phases: green CI and local setup, correctness, what the frontend needs, this documentation.

- **Chunker:** page edges trimmed before joining (A1); hyphens decided by the document (B20), which also restored compounds the old rule joined (`cidessus`, `dommagesintérêts`, `procèsverbal`, `fortyfive`: 13 AUDCG and 5 AUSCGIE articles changed, same counts); blocks printed out of order (A5: a-mla AUPSRVE 334 → 338, the other PDFs byte-identical).
- **LLM chain:** one deadline (B13) and every attempt's error kept and classified (B14). All three jobs use `invalidOutputOf`.
- **Decisions:** embeddings moved out of the upload request and enqueued only by anonymisation (B15 and its follow-up).
- **Public decision page** `GET /api/decisions/:id/public` (A11).
- **Reviewer citation actions** (A6): `remove` and `correct` keep the old row as `reviewer`/`low` with `removed_by_reviewer` / `corrected_by_reviewer`; `correct` and `add` write a `reviewer`/`high` row; `reviewed_by` + `reviewed_at`, required by a CHECK.
- **Detector:** `article 157-1)` is article 157, item 1° (A10). Avis 001/2015's `3-1`, `4-4` are real article numbers of the draft AUPC 2015, so they are left as they are; reviewers fix those links with the A6 actions.
- **`npm run decisions:redetect-citations`**: reruns linking after a detector fix, refused for a decision not anonymised yet. Run on Arrêt 101/2015: links high 13 / medium 2 / low 7 → 16 / 4 / 2, $0.00069.
- **Eval and logs:** the answer eval's `--out` keeps each answer and its detected language (B19); `queries.source` (B21).
- **Platform:** CORS for `WEB_ORIGIN` (`@fastify/cors`, approved); `TRUST_PROXY` confirmed with a second hop (nginx → Next.js → API), documented in `deploy/README.md`; the DB-test guard; `drizzle.config.ts` without `.env` (C23); Node 22 pinned everywhere (C24); `getQuery` removed (C26).
- **Guards added:** the authorization matrix fails when a registered route has no row; the public page is in the name-leak scan.
- **Not done, with the reason:** C25 (TypeScript in the image) did not reproduce: no lockfile in history marks it as production, and the image built on 28 Nov had none (358 MB, 97.6 MB of `node_modules`).

### 2.13 `/ask` cites decisions (§10 A2–A4, 30 Nov)

Planned on 27 Nov, written on 30 Nov in six steps, each measured before the next. Numbers in [§9](#9-measured-results).

- **Retrieval** (`ask-retrieval.service.ts`):
  - articles (20 chunks) and published decisions (40 sections) searched apart; one place per decision (`dedupeByDecision`);
  - mixed by `ASK_MIX`: `statutes` (v1, the code default), `ranked`, `quota` (3 + 2), `quota_floor` (decisions ≥ `ASK_DECISION_FLOOR`), `quota_margin` (decisions ≥ best article + `ASK_DECISION_MARGIN`). **Chosen: `quota_floor` 0.65**, set in both env examples;
  - a decision is chosen on its best section of any kind, then sent with its best quotable section (`bestQuotableSections`); none → dropped;
  - layer 1 reads the best source the strategy could send (`topSimilarityOf`): a decision below the floor can't let a question through.
- **Types:** `Source` = `ArticleSource | DecisionSource` (`kind`); `Citation` = article | decision on `type`, as in `GET /api/search`. A decision source carries `decisionType` (`arret | avis | ordonnance | autre`, from the case number) and `interprets[]`: the prompt's articles it applies (`decision_citations`, not `low`), matched on act + article whatever the version, with `sameVersion`.
- **Prompt:** `<source type="decision" court decision form date section>` with an "Applies: source 1 (article 864; the court applied the 2014 version, source 1 holds the 1997 text)" line. Rules: a decision is never the law, it is attributed with court and number; article first, then the court's reading; an avis "estime", only an arrêt "a jugé"; a party's argument is never the court's view; version gaps said.
- **Checks** (`checkCitation`, one reason per rejection, kept in the trace): `unknown_source`, `too_short`, `not_in_source`, then for a decision `not_quotable` (only `moyen-N`, `competence`, `recevabilite`, `dispositif`, `texte`) and `party_argument` (`party-argument.ts`: from a grievance opener to the first answer marker, fail-closed; validated on the 54 quotable sections of the published decisions: 18 with a zone, none left open).
- **Response:** `basis` (`statute | case_law | mixed`, null when not found), computed from the verified citations. Swagger has a third example (art. 864 + arrêt 191/2015).
- **Ohadata headnote:** a `sommaire` section (`ohadataHeadnoteEnd`: the id line, up to the reference line "CCJA, Ord. n° … : parties."; keywords only when there is none), never quotable. 11 stored decisions split in place by `decisions:split-headnotes` (run on 30 Nov), moving `name_mentions` offsets and headnote-only citations to the new chunk.
- **Translation and hybrid** (§10 A3): `translateQuestion` (cheapest priced model, one attempt, 3 s, failure logged and ignored, an unusable reply still costed) runs only with `ASK_HYBRID=true`, after layer 1. `fuseArticles`: RRF per article of the vector list and keyword lists on the question (its language) and the translation (the other); keyword-only articles get their exact cosine (`chunkSimilarities`). Measured: off.
- **`queries`** (migration 0020): `top_article`, `top_decision`, `translated_question`, `translation_model`; tokens and cost add both calls.
- **Evals:** `ask:evaluate-mix` (17 settings, threshold sweep), `ask:evaluate-hybrid`, `documents:evaluate-answers --mix` (case-law verdict on the decision, `attributesCaseLaw`, `avisAsJudgment`, noise). Results in `eval/results/2026-11-30-*`.
- **Tests:** 140 added (837 in 47 files), including a Postgres test where a draft at similarity 1.0 never reaches the prompt.

---

## 3. Data model and migrations

| Table | Purpose |
| --- | --- |
| `documents` | Statutes and decisions (`kind`), `act_code` + `act_version` for statutes (unique per language) |
| `chunks` | Text, `article_ref` (an article number, or a decision section: `sommaire`, `procedure`, `faits`, `moyen-N`, `dispositif`, `texte`…), `part`, `section_path`, pages, `embedding vector(1536)`, `content_tsv` |
| `lexeme_stats` | Materialized view: keyword document frequencies, searchable chunks only |
| `queries` | One row per `/ask`: stopped_at, `top_similarity` and its halves `top_article` / `top_decision`, `translated_question` + `translation_model` (hybrid only), the answering model, tokens and cost of every call, latency, `source` (`api` | `eval`; NULL for rows logged before migration 0018) |
| `api_keys` | Hashed keys, roles, revocation |
| `decisions` | Metadata, `status`, `extraction_status`, `anonymisation_status`, `caption_text`, contributor/reviewer. CHECKs: complete before publish, no self-review, no caption once published, detection done |
| `name_mentions` | Placeholder offsets, HMAC, clear name until confirmed |
| `decision_citations` | `(act_code, act_version, article_ref)`, raw text, section, `confidence`, `method`, `reason`, `reviewed_by` + `reviewed_at` (required for `method = reviewer`) |
| `decision_reports` | Takedown reports (reason, message, contact, `took_down`, resolution) |
| `pgboss.*` | Created by pg-boss on first start |

Migrations:

| Range | What they do |
| --- | --- |
| 0000 | `CREATE EXTENSION vector` |
| 0001–0009 | documents, chunks, tsvector, `lexeme_stats`, queries |
| 0010 | Cascade foreign key on `chunks` |
| 0011 | decisions, citations, api_keys |
| 0012 | `lexeme_stats` over searchable chunks only |
| 0013 | Extraction columns |
| 0014 | Anonymisation |
| 0015 | Citations v2 |
| 0016 | Search indexes |
| 0017 | Reports |
| 0018 | `queries.source` |
| 0019 | Citation reviewer audit (`reviewed_by`, `reviewed_at`, CHECK) |
| 0020 | `queries`: `top_article`, `top_decision`, `translated_question`, `translation_model` |

---

## 4. API routes

| Route | Auth | Notes |
| --- | --- | --- |
| `GET /api/health` | none | DB + LLM status |
| `POST /api/ai/ask` | none | 10/min/IP; articles and published decisions (`ASK_MIX`), typed citations, `basis` |
| `GET /api/documents`, `GET /api/documents/:id/show` | none | Unpublished decisions filtered out |
| `POST /api/documents/upload`, `DELETE /api/documents/:id/delete` | admin (or legacy key) | Act and version required |
| `GET /api/articles/:documentId/:articleRef` | none | Article + citing published decisions |
| `GET /api/decisions`, `GET /api/search`, `GET /api/stats` | none | 60/min on the embedding routes |
| `POST /api/decisions` | contributor | 30/h per key |
| `GET /api/decisions/queue` | reviewer | |
| `GET`, `PATCH /api/decisions/:id`, `POST /:id/publish` | reviewer | 403 on your own upload; PATCH also fixes citation links |
| `GET /api/decisions/:id/public` | none | A published decision: metadata, anonymised sections, high/medium links; 404 otherwise |
| `POST /api/decisions/:id/report` | none | 202, 5/h/IP |
| `/`, `/review`, `/docs` | none | Pages and Swagger |

---

## 5. Background jobs

| Job | Enqueued by | Retries / dead letter |
| --- | --- | --- |
| `extract-decision` | Upload transaction | 3, backoff; dead letter → `needs_manual_entry` |
| `anonymise-decision` | Upload transaction | Dead letter → rules only + `needs_manual_review` |
| `embed-decision` | `saveAnonymisation` transaction (always), and any later chunk text change | Writes only if the text is unchanged |
| `link-citations` | `saveAnonymisation` transaction | Rule links saved before the LLM call |
| `notify-report` | Report transaction | 7 retries, throws on a non-2xx |

The workers start in `server.ts` (not `app.ts`, so tests never start one) and in `decisions:ingest`.

---

## 6. Scripts

| Command | Purpose |
| --- | --- |
| `db:generate` / `db:migrate` | drizzle-kit generate / production migrator (`src/scripts/migrate.ts`) |
| `keys:create` / `keys:revoke` | API keys |
| `documents:set-act` | Declare a statute's act and version, then regrade citations |
| `documents:embed-missing` | Backfill embeddings |
| `documents:evaluate-retrieval` | Hit@5 (`--mode`, `--kinds`) |
| `documents:evaluate-answers` | Real `/ask` pipeline eval (paid); `--mix` to run another mix |
| `ask:evaluate-mix` | Mix strategies and the layer-1 sweep, retrieval only |
| `ask:evaluate-hybrid` | Vector vs hybrid, with the question translated (a few cents) |
| `decisions:split-headnotes` | One-off: the Ohadata headnote into its own `sommaire` chunk (`--apply`) |
| `decisions:ingest` | Bulk ingest (`--publish-unreviewed`: local only) |
| `decisions:evaluate-extraction` / `decisions:evaluate-anonymisation` | Extraction and anonymisation evals (paid) |
| `decisions:bench-search` | Filtered vector search benchmark |
| `decisions:redetect-citations` | Rerun citation linking (`--id`, `--case`, `--all`); refused before anonymisation; calls the LLM for act-less references |

---

## 7. Tests and CI

- **837 test cases** in 47 files. LLM and embeddings are always mocked.
- **Run them from PowerShell or `npm test`.** Under Git Bash, every suite fails to load. Open the project as `C:\…`, not `c:\…`.
- The Postgres suites need `RUN_DB_TESTS=1` and a separate, migrated `TEST_DATABASE_URL`, never the dev database. Without it (or with the dev database) the run now stops at once with one message.
- **Run of 30 Nov 2026**, against `doculex_test` migrated to 0020: 837 passed, 0 skipped, 0 failed. Lint and typecheck clean.
- **A flaky test, seen twice:** keyword-search tests in `search.test.ts` failed once on 28 Nov (3 tests) and once on 30 Nov (1 test, English stemming), each time passing on the next three full runs. Suspected cause, not checked: suites running in parallel refreshing `lexeme_stats`.
- **CI:** lint → typecheck → test (migrates an empty pgvector database, with `DATABASE_URL` set for that command only, then runs the whole suite) → `build_image` → `deploy_to_vps` (off until `DEPLOY_ENABLED=true`).

---

## 8. Deployment

Image-based deploy (option B, chosen 24 Nov):

1. CI builds a multi-stage image tagged with the commit SHA and pushes it to the GitLab registry.
2. `deploy/deploy.sh` on the VPS:
   - takes a lock;
   - pulls the image;
   - starts the database;
   - runs migrations with the **new** image;
   - starts the app and requires `"status":"ok"` from `/api/health`;
   - rolls back to the previous image automatically on failure, and keeps the last 3 images.
3. `deploy/docker-compose.prod.yml`:
   - its own `pgvector:pg17` with **no published port**;
   - the app on `127.0.0.1:5100`;
   - a fixed subnet (`TRUST_PROXY=172.28.50.1`);
   - memory limits and log rotation.
4. `deploy/db-init/01-init.sh` creates `doculex_app`, a non-superuser that owns the database.
5. Also in `deploy/`:
   - `nginx/doculex.conf`: 21 MB body limit, 90 s timeout;
   - `backup.sh`: nightly `pg_dump -Fc`, kept 7 days;
   - `restore-test.sh`: restore drill;
   - `README.md`: the runbook.

A second proxy hop (the future Next.js server) is documented in `deploy/README.md`: its fixed IP joins `TRUST_PROXY` only once its container exists. `WEB_ORIGIN` (CORS) goes in `app.env` when the frontend calls the API from the browser.

Tested locally: the full stack, backup and restore, the proxy IP. **Not tested:** the registry pull, SSH, the rollback path, nginx + certbot, and the CI deploy job.

---

## 9. Measured results

The 25 and 27 Nov numbers predate the 28–30 Nov re-ingest of the three Acts (AUPSRVE 334 → 338 articles; text corrections from B20). The 30 Nov ones were measured after it, and after the Ohadata headnotes were split off.

Statutes, 42 questions (25 Nov run, reproduced on 27 Nov):

| Metric | Result |
| --- | --- |
| Hit@5, vector only | 30/32 (hybrid 26/32) |
| Answered with a verified quote from the right article | 30/32 |
| Out-of-document refused | 10/10 (3 by the threshold, 7 by the LLM) |
| Answer in the question's language | 30/31 (#37 is unstable) |
| Latency | mean 2.9–3.1 s, p95 ≈ 6 s |
| Cost per question | ≈ $0.0004 (LLM tokens only, all Haiku) |

v2, 62 questions (27 Nov, with AUPSRVE):

| | Statutes only | Statutes + decisions in one ranked list |
| --- | --- | --- |
| Right decision in the top 5 (case law) | 0/20 | 18/20 |
| Expected article in the top 5 (case law) | 9/12 | 6/12 |
| In-document article in the top 5 | 30/32 | 29/32 |

`/ask` on 27 Nov: case law cites the decision in 0/20 answers; cost per question $0.00038.

**30 Nov, `/ask` with decisions** (62 questions; `eval/results/2026-11-30-*`).

Retrieval, articles and decisions searched apart then mixed (`ask:evaluate-mix`, select on all sections, send the best quotable one):

| Mix | Statutes: article in the 5 | Case law: decision (FR · EN) | Case law: article | Noise: statute · out-of-doc |
| --- | --- | --- | --- | --- |
| statutes (v1) | 31/32 | 0/20 | 10/12 | 0/32 · 0/10 |
| ranked | 31/32 | 18/20 (9 · 9) | 7/12 | 3/32 · 7/10 |
| quota 3+2 | 29/32 | 20/20 | 8/12 | 32/32 · 10/10 |
| **quota_floor 0.65 (chosen)** | 31/32 | 17/20 (10 · 7) | 9/12 | 3/32 · 2/10 |
| quota_floor 0.68 | 31/32 | 13/20 (10 · 3) | 9/12 | 2/32 · 0/10 |
| quota_margin +0.03 | 31/32 | 15/20 (8 · 7) | 9/12 | 0/32 · 0/10 |

`MIN_SIMILARITY` re-measured (statute refused · case law refused · out-of-doc passing): at 0.60, v1 1 · 5 · 6/10, quota_floor 0.65 1 · 1 · 6/10, quota_margin 1 · 0 · 6/10. Lowest answerable 0.595 (#17), highest out-of-doc 0.664 (#28): no cutoff separates them. **Kept at 0.60.**

Hybrid with the question translated (`ask:evaluate-hybrid`, 44 questions with an expected article; top 3 · top 5): vector only 37 · 41 (cross-language 15 · 18 / 20); hybrid + translation at keyword weight 0.25 / 0.5 / 1: 34 · 39, 33 · 37, 29 · 36 (cross-language 14 · 16, 14 · 16, 12 · 16). Translation 44/44 usable, p95 2.1 s, $0.00005 a question. **Hybrid stays off.**

Answers (`documents:evaluate-answers --mix`, real LLM, the step-3 prompt):

| | statutes (v1) | quota_margin +0.03 | **quota_floor 0.65 (chosen)** |
| --- | --- | --- | --- |
| Statutes answered with an expected article | 30/32 | 30/32 | 30/32 |
| Out-of-document refused | 10/10 (4 threshold, 6 LLM) | 10/10 | 10/10 |
| Case law cites the expected decision (FR · EN) | 0/20 | 12/20 (7 · 5) | **14/20 (9 · 5)** |
| Case law from the article only | 5 | 5 | 2 |
| Attribution (court and number named) | – | 12/12 | 14/14 |
| Avis called a judgment | – | 0/2 | 0/2 |
| Noise: statute answers citing a decision | 0/31 | 0/31 | 0/31 |
| Answer in the question's language | 36/36 | 48/48 | 47/47 |
| Mean · p95 latency | 3.1 · 6.8 s | 4.1 · 7.8 s | 4.3 · 8.6 s |
| Cost per LLM call | $0.00050 | $0.00064 | $0.00085 |

Read by hand (the 14 answers of the chosen mix): article first in all 5 citing both, every decision attributed, both avis worded as opinions, #43 states the version gap. #55: the model quoted the grievance twice, both dropped as `party_argument`, answer refused. The floor and the margin were tuned on the questions they are scored on (no held-out set).

The decision-search benchmark ran on a **synthetic** corpus. Over-fetch recall falls to 0.28–0.32 with selective filters, so the API filters first and scores exactly. The README records when to revisit that choice.

Extraction, anonymisation and linking accuracy: **not measured yet**. The review tally and the labels are empty.

---

## 10. Still to do in code

Priority order: things that block v2, then correctness, then clean-up. Items keep their numbers; done ones are struck through with their commit.

### A. Unblock and finish v2

1. ~~Fix the failing chunker test~~ (`6f117fc`). The header rule was fine; pages are now trimmed of blank edge lines before joining.
2. ~~**Weekend 13 core, `/ask` cites decisions.**~~ Done 30 Nov (`08e23fc`, results `4cc29fa`, [§2.13](#213-ask-cites-decisions-10-a2a4-30-nov)); mix `quota_floor` 0.65, `MIN_SIMILARITY` kept at 0.60. The plan was:
   - retrieval over both kinds, deduped **per decision** (not per section), with a mix strategy (`ranked`, `quota 3+2`, or `quota + floor`) measured with the eval;
   - `Source` and `Citation` become discriminated unions (`article | decision`), with `interprets[]` linking a decision to the articles in the prompt;
   - `verifyCitations` switches on the source type; `isPartyArgument` drops quotes taken from the party's grievance (before "Mais attendu");
   - new prompt rules: say "selon la CCJA…", an avis is not an arrêt, never present a decision as the law, give the article first and then the court's reading;
   - `basis` (`statute | case_law | mixed`) in the response schema;
   - **re-measure `MIN_SIMILARITY`**: 4 case-law questions score 0.568–0.599 against statutes only and 0.666–0.695 with decisions in the search;
   - tests: typed citations map correctly; a fake decision quote is dropped; an unpublished decision never reaches the prompt (DB test with similarity 1.0).
3. ~~**Query translation**, then re-measure hybrid on cross-language questions~~. Done 30 Nov (`08e23fc`): built behind `ASK_HYBRID`, hybrid lost again, stays off. The plan was:
   - translate after the threshold check, with the cheapest model and a ≈3 s timeout;
   - on failure, log it and carry on;
   - add `translated_question` to `queries`;
   - add both LLM calls into the cost.
4. ~~**Eval for v2 answers**~~. Done 30 Nov (`08e23fc`, results `4cc29fa`; `documents:evaluate-answers --mix`, §9). The plan was:
   - per-type and per-language report;
   - attribution rate (`attributesCaseLaw`);
   - noise rate (a decision cited on a statute question);
   - run on the 2 best mix settings.
5. ~~AUSCGIE 2014 (FR) can't be ingested~~ (`30ea8f4`): `selectHeadings` accepts a block printed out of order. Proven on the a-mla AUPSRVE (334 → 338). **Still needed:** an AUSCGIE 2014 PDF, to ingest it and check its count.
6. ~~Reviewers can't fix citation links~~ (`78a20d3`): `remove | correct | add`, audited.
7. **Write actions on `/review`.** Replaced by the Next.js reviewer area.
8. **Retention job** for `decision_reports.message`/`contact` and for questions in `queries`, once the lawyer gives retention periods.
9. **Act table gaps** (`citations/acts.ts`):
   - Traité OHADA (cited by 35 decisions) and Règlement de procédure CCJA (19) have `versions: []`, so their citations can't be linked;
   - AUPSRVE 2023 (in force 16 Feb 2024) is missing, which matters before ingesting post-2024 decisions;
   - AUPC and AUA dates are unverified.
10. ~~"article 3-1 / 4-4" as "article 3, item 1"~~ (`f65fc47`), **narrowed**: only `N-k)` with the `)` is article N, item k (Arrêt 101/2015, stored links fixed with `decisions:redetect-citations`, `a235d2c`). Avis 001/2015's `3-1`, `4-4` are real article numbers of the draft AUPC 2015, wrongly attached to AUDCG; they stay `low` for reviewers to remove or correct.
11. ~~A public decision detail route~~ (`8ce5b8a`): `GET /api/decisions/:id/public`.
12. **Keyword search on decisions:** measure it with `bench-search` once `eval/decision-search.json` is labelled (0 of 15 queries labelled), and keep it behind a flag until then.

### B. Correctness and robustness

13. ~~One deadline for the whole fallback chain~~ (`df6d31f`): 20 s for `/ask`, 12 s per model.
14. ~~The fallback chain reports only the last error~~ (`b0cdcaf`): `FallbackChainError`, `invalidOutputOf`.
15. ~~Embeddings inside the upload request~~ (`a615f13`, `47d7db8`): embedded by the job, enqueued only by anonymisation.
16. **Clear text reaches the providers before anonymisation:** extraction and the LLM name detection still do (the upload embeddings no longer do). The fix depends on the lawyer's answer.
17. **Leak check limits:**
    - it only knows names recorded as mentions, so a first name used alone in a headnote isn't caught;
    - a bare surname shared by two people goes to the first one.
18. **`generated_by` is one value per row**, so a row can be partly typed by a person and partly filled by AI. Per-field tracking would need a jsonb column.
19. ~~#37's answer not saved by the eval~~ (`8b48fe9`). **Still to do:** rerun the answer eval with `--out` and read #37's answer and detected language.
20. ~~Art. 141 stored as "ex-ploité"~~ (`e6039df`), AUDCG re-ingested on 30 Nov.
21. ~~Eval rows mixed with traffic in `queries`~~ (`4692baa`). Nothing reads `queries` for statistics yet.
22. **`findActiveKey` writes `last_used_at` on every authenticated request.** Fine at current traffic.

### C. Clean-up and documentation drift

23. ~~`drizzle.config.ts` fails without `.env`~~ (`8eee4e8`).
24. ~~Node version drift~~ (`1ad9f97`): `.nvmrc` 22, `engines` `>=22.12 <23`, a test keeps the pins in agreement. Consequence: `npm install` refuses to run on Node 25.
25. ~~`typescript` ships in the production image~~: **did not reproduce** (see 2.12). No change made.
26. ~~`getQuery` unused~~ (`43d70e8`).
27. **`src/config/prices.ts`:** `gpt-6-luna` and `gemini-3.8-flash` are copies of the Haiku price. You chose to update them before production.
28. ~~README drift~~ (this commit). Left as they are, on purpose: the placeholder domain (now commented out, not shown as live), the commented-out demo GIF, "Policy reviewed by: — (pending)" and the "—" accuracy table, until they are real.
29. **Citations aren't clickable to the PDF**: documents have no `sourceUrl`.

### D. Found during the fix pass (28–30 Nov)

30. **Section path of a displaced block:** AUPSRVE arts. 240–244 carry "Chapitre 2 - La saisie-revendication" from art. 235; arts. 236–239 lack their Titre, whose line is glued to the running header (`(GABON)valeurs mobilières`).
31. **The last article swallows a trailing index:** in a French AUSCGIE 1997 copy (not ingested), art. 920 held the alphabetical index (pp. 108–121).
32. **Two hyphens the document can't decide** (`inter-disant`, `inter-vient`, in the droit-afrique AUPSRVE copy, not ingested): the prefix rule keeps them.
33. **Flaky keyword-search tests** (seen twice, see §7): find the cause before CI trips on it.
34. **`docs/politique-donnees.md` line 33** says the search index is computed before anonymisation. Since B15 it isn't. The policy is with the lawyer: update it with them.
35. **Ordonnances can't be quoted from their reasoning:** an ordonnance has no moyens, so the president's "Attendu que…" sits in `procedure`, which is not quotable (it quotes the lower court in a judgment). Only the dispositif is sent; #60 is refused. Option: `procedure` quotable for `decisionType = ordonnance` only.
36. **The answer's own sentences are not checked**, only its quotes: #44 states what art. 188 says although its quote of art. 188 was rejected (`not_in_source`). A party's argument paraphrased without a quote would pass too.
37. **English case-law questions: 5/10** cite the decision under either mix (the decisions are French, ~0.05 lower similarity). #46's decision scores 0.638, under the floor.
38. **English grievance markers are untested** on real text: no English decision is published.
39. **No held-out set** for the mix, the floor and the cutoff; label new questions before tuning them again.
40. **The `sommaire` of a judgment** stays in the caption (never chunked), so the headnote's summary of the holding helps only ordonnances and avis find their decision.

---

## 11. What fails today

| What | Symptom | Cause / fix |
| --- | --- | --- |
| `npm install` on Node 25 | `EBADENGINE` | Intended (C24): install Node 22 (≥ 22.12). The 28 Nov dependency install used a portable Node 22 |
| Every Postgres suite locally, if `.env` is unchanged | The run stops: "RUN_DB_TESTS is set but TEST_DATABASE_URL is not" | Add `TEST_DATABASE_URL` to `.env` (§12 item 8); `doculex_test` exists and is migrated to 0020 |
| Docker Desktop not started | `ECONNREFUSED ::1:5433` from tests and scripts | Start Docker Desktop. Port 5433 worked on 28–30 Nov (the Windows-reserved range problem of 26 Nov did not recur) |
| Vitest under Git Bash or a `c:\` path | Every suite fails to load (`failed to find the runner`, `reading 'config'`) | Use PowerShell or `npm test` from `C:\…` |
| Uploading through Git Bash `curl` | Title stored as `proc�dures` (Windows code page) | Use Swagger or a UTF-8 client, especially in production |
| `/ask` without `ASK_MIX` in `.env` | Answers from articles only, as in v1 | The code default is `statutes`; set `ASK_MIX=quota_floor` and `ASK_DECISION_FLOOR=0.65` (as in the env examples) |
| Ordonnance questions in `/ask` | Refused (#60) | Their reasoning is in a non-quotable section, [§10 D35](#d-found-during-the-fix-pass-2830-nov) |
| Citations to Traité / RP CCJA | Never linkable | Act versions missing, [§10 A9](#a-unblock-and-finish-v2) |
| CI on the branch | Not run since `1ae102c` | The 23 commits are local; push to run it |

---

## 12. What you need to do outside the code

### Accounts, infrastructure, deployment

1. **Get the real domain** and point its A record at the VPS. Set up HTTPS (certbot with nginx). Replace `doculex-api.fleuva.com` in the README.
2. **One-time VPS setup** (follow `deploy/README.md`):
   - check whether your existing Postgres container shows `0.0.0.0:5432` in `docker ps` (Docker bypasses UFW);
   - create `/opt/doculex/.env` and `app.env` with chmod 600;
   - create a read-only GitLab deploy token for the registry;
   - set the CI variables (SSH key in base64, `SSH_KNOWN_HOSTS` checked against the server's own fingerprint, host), all protected and masked, with `main` protected;
   - set `DEPLOY_ENABLED=true`.
3. **Server secrets** in the VPS `app.env`:
   - `ANONYMISATION_HMAC_KEY` (`openssl rand -hex 32`); the app won't boot without it, and it must never change while decisions are in review;
   - `NOTIFY_URL` (a secret ntfy topic); the app refuses to boot in production without it;
   - `TRUST_PROXY=172.28.50.1` (in the compose file); add the Next.js container's fixed IP only once it exists (`deploy/README.md`, "Behind a second proxy");
   - `WEB_ORIGIN` in `app.env` if the browser calls the API directly.
   - `ASK_MIX=quota_floor` and `ASK_DECISION_FLOOR=0.65` in `app.env` (as in `deploy/app.env.example`); without them `/ask` answers from articles only. Also in your local `.env`.
4. **Production data, in order:**
   - deploy this branch before uploading any statute, and upload the same PDFs as locally (`eval/statutes/`: the a-mla.org AUPSRVE, not the droit-afrique copy);
   - run `db:migrate` up to 0020 (0014 refuses to run if any decision is already published);
   - upload each statute with its `actCode` and `actVersion` (required); `documents:set-act` is only for a statute uploaded before that;
   - create your admin key (`node dist/scripts/create-api-key.js --role admin …`);
   - check that `doculex_app` can create the `pgboss` schema (it owns the database, so it should).
5. **Spending caps before the URL is public:** a separate Anthropic workspace for DocuLex with a monthly limit, **plus** limits or budgets on OpenAI and Google. A cap on Anthropic alone pushes traffic down the fallback chain, and Gemini embeddings run on every `/ask`.
6. Check your **Gemini usage page**: one test run on 26 Nov reached the real API, and the request was rejected.
7. **Merge request !1** (`feature/phase-2-decisions` → `main`): push the 23 local commits, let CI go green (the first CI run of many of the Postgres suites, and of the DB-test guard in CI), review, merge. Before pushing, decide whether to reword the A1 commit message (`6f117fc`): its claim about AUSCGIE blank lines came from a stale dev database.

### Local environment

8. Add to `.env`: `TEST_DATABASE_URL=postgres://doculex:doculex@localhost:5433/doculex_test`. The database exists and is migrated to 0020; without this line `npm test` now stops at once.
9. **Install Node 22 (≥ 22.12) locally**: required now, `npm install` refuses Node 25.
10. Drop the leftovers whenever you like: the `doculex_bench` database (synthetic data) and the Docker volume `doculex_linux_nm`.
11. Restart the dev server after pulling. A server started without watch mode keeps running old code.
12. `npm audit`: `npm i` reported vulnerabilities after pg-boss. Never use `--force`.

### Data and labelling (only you or reviewers can do this)

13. **Read, correct and un-draft the 20 case-law questions** (ids 43–62, `"draft": true`). Then rerun the answer eval with `--out`, which now keeps each answer, and read #37 (§10 B19).
14. **Label `eval/decisions.json`** (10 decisions, including 2–3 with genuinely missing fields), then run `decisions:evaluate-extraction`.
15. **Label `eval/persons.local.json`** with real names (gitignored), then run `decisions:evaluate-anonymisation`.
16. **Label `eval/decision-search.json`** (15 draft queries, 0 labelled), then run `decisions:bench-search` on the **real** decisions.
17. **Review and publish the decisions in `in_review`** (11 as of 30 Nov). Avis 001/2015: its `3-1`, `4-4`… links point at AUDCG but the opinion is about the draft AUPC 2015; remove or correct them with the citation actions.
18. **Reach 100+ published decisions:** about 61 more PDFs.
    - Sources: ohada.org, or ohada.com/Ohadata with your account. Juricaf blocks AI agents, so download from it by hand.
    - Name files by reference (`J-16-120.pdf`), never by party.
    - Put them in `eval/decisions-pdf/` (gitignored), then run `decisions:ingest`.
19. **Find an AUSCGIE 2014 (FR) PDF.** Articles printed out of order are now handled (§10 A5); ingest it and check that its count matches the Act's last article. Also consider the Traité OHADA and the Règlement de procédure CCJA, and verify their version dates in the Journal officiel.
20. **Check the in-force dates** in `acts.ts` against the Journal officiel de l'OHADA.

### Legal, people, communication

21. **Send the lawyer email** (in the Claude Doc) and get `docs/politique-donnees.md` reviewed. Main questions:
    - transfers to US providers under Law No. 2024/017;
    - links to originals that show names;
    - clear-text questions kept in `queries`;
    - retention periods.

    Fill the policy's `[N]` placeholders and the README's "Policy reviewed by". Also correct line 33 of the policy with them: since 28 Nov the search index is computed only after anonymisation (§10 D34).
22. **Organise the review sessions** with 1–2 law students, using `docs/review-session.fr.md`:
    - one reviewer key per student;
    - a signed confidentiality form;
    - revoke the keys after each session (`keys:revoke`);
    - plan about 3 sessions to reach 100.

    Fill `eval/review-tally.csv`, then the README accuracy table.
23. **Record the 30-second demo GIF** from `/` and uncomment it in the README.
24. **LinkedIn posts** (FR for students and lecturers, EN for engineers): fill the `[brackets]`. Post only after go-live, the lawyer's answer and 100 decisions.
25. **GitHub mirror:** it already works. Pin the repo and set its description, topics and website. The fine-grained token expires, and the mirror stops silently when it does.
26. **Interview practice:** five questions were offered; say "interview" in a session to start.

---

## Appendix: session history

| Date | Session | Weekend / topic | Main outcome |
| --- | --- | --- | --- |
| 23–24 Nov | `9f233440` | W5: finish `/ask` | Tests for verifyCitations, costUsd, askQuestion; error handler; rate limit; cascade FK; `answerQuestion` trace; eval-answers; test DB; empty 0000 migration fixed |
| 24 Nov | `886138b8` | W6: deploy | Option B chosen; Dockerfile, compose, deploy/backup/restore scripts, nginx, runbook, `migrate.ts`, `HOST`; Prisma removed |
| 25 Nov | `0e3c9cb2` | W7: presentable v1 | Admin check moved to `onRequest`; eval grown to 42; English-answer bug found; Zod route schemas + Swagger; demo page; README rewrite |
| 25–26 Nov | `6ea4b294` | W8: Phase 2 start | api_keys + roles, decisions table, decision chunker, visibility predicate, migrations 0011–0012 |
| 26 Nov | `22592220` | W9: extraction | pg-boss, extraction job, LLM fallback refactor, extraction eval; 6 commits; MR !1 opened |
| 26 Nov | `dee7c8df` | W10: anonymisation | Rules ∪ LLM detection, placeholders, HMAC, review/publish flow, leak test, migration 0014 |
| 26 Nov | `5e1721e0` | W11: citations | Act table, detector, grading, LLM linking, article page, migration 0015 |
| 27 Nov | `e1bbdb61` | W12: decision search | `/api/decisions`, `/api/search`, `/api/stats`, migration 0016, bench script, iterative-scan fix |
| 27 Nov | `1c2cf641` | W13: /ask + case law (partial) | set-act, AUPSRVE ingested, chunker header fix, 62-question eval, reruns; `/ask` with decisions **not built** |
| 27 Nov | `b4b6c231` | W14: ship v2 | Takedown + breaker, authorization matrix, queue, `/review`, size caps, policy docs, README v2; commit `1ae102c` |
| 28 Nov | `d61a73d3` | Documentation | This file |
| 28–30 Nov | `f4fff383` | Fix pass before the frontend | 19 commits: §10 A1, A5, A6, A10, A11, B13–B15, B19–B21, C23, C24, C26, C28, CORS + second proxy hop, `decisions:redetect-citations`; the three Acts re-ingested; this file and the README brought up to date |
| 30 Nov | `bcfeea08` | §10 A2–A4: `/ask` cites decisions | Mix strategies measured (quota_floor 0.65 chosen), typed citations, party-argument check, prompt rules, `basis`, Ohadata headnote split, `MIN_SIMILARITY` re-measured (kept), translation + hybrid (lost, off), answer eval per type and language; migration 0020; 697 → 837 tests; `08e23fc`, `4cc29fa` + docs |
