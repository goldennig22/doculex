# DocuLex

**Bilingual legal Q&A API for OHADA business law: ask in French or English, get the exact article it comes from, and the CCJA decision that applies it.**

[![pipeline](https://gitlab.com/wambahermann084/doculex/badges/main/pipeline.svg)](https://gitlab.com/wambahermann084/doculex/-/pipelines)
<!-- TODO: not live yet. Uncomment with the real domain once HTTPS is up:
**[Live demo](https://doculex-api.fleuva.com)** · **[API docs (Swagger)](https://doculex-api.fleuva.com/docs)** -->
*Not online yet: run it locally (see [Run locally](#run-locally)); the API docs are at `/docs`.*

<!-- TODO: 30-second demo GIF: one French question, one English question answered from a French article, one "not found"
![DocuLex demo](docs/demo.gif) -->

[OHADA](https://www.ohada.org) is the business law shared by 17 African countries, written as "Uniform Acts". DocuLex ingests those Acts (PDF), splits them **article by article**, and answers questions in French or English with citations to the exact article and pages. Every quote is checked word for word against the source, and when the answer isn't in the Acts, it says so instead of guessing.

| Measured on 62 hand-written questions (30 Nov 2026) | |
| --- | --- |
| Right article in the top 5 search results | **31 / 32** |
| Statute questions answered with a verified quote from the right article | **30 / 32** |
| Case-law questions answered with a verified quote from the right CCJA decision | **14 / 20** |
| Out-of-scope questions refused | **10 / 10** |
| Statute questions citing a decision (noise) | **0 / 31** |
| Mean latency · cost per question | **4.3 s · $0.0008** |

How these were measured, and what they don't check, is in [Results](#results).

**Highlights**

- **Article-level chunking** of legal PDFs: a pure, unit-tested chunker that skips tables of contents and cross-references and cleans PDF artefacts.
- **Answers that can't invent their sources:** the model cites a source *number*, the server maps it to the article, and any quote not found verbatim in that article is dropped. Two refusal layers return `found: false` instead of an answer.
- **A court's words, never a party's:** a quote from a decision is accepted only from a section where the court speaks, and never from a party's grievance ("Attendu que le requérant reproche…" up to "Mais attendu…"). The eval caught the model trying, twice.
- **Decisions backed by measurement:** how articles and decisions share the 5 sources was picked from 17 measured settings; hybrid search (keywords + vectors) lost to vector-only twice, the second time with the question translated, so it ships switched off.

Built with Node.js 22, TypeScript, Fastify, Postgres + pgvector, Drizzle ORM, the Vercel AI SDK (Claude, with OpenAI and Gemini as fallbacks) and Vitest. CI runs on [GitLab](https://gitlab.com/wambahermann084/doculex); the GitHub repository is a mirror.

**Why:** law students in Cameroon have no free place to read OHADA law next to the court decisions that apply it. Version 2 adds those decisions, anonymised and reviewed, each linked to the articles it cites.

---

## Status

- **v1 (statutes Q&A) is built:** ingest, vector search, cited answers, a one-page demo at `/`, Swagger docs at `/docs`.
- **v2 (case law) is built:** decision upload, metadata extraction, anonymisation, human review and publication, citation links to articles, takedown, case-law search, and `/ask` citing published decisions next to the articles they apply. Locally: 39 CCJA decisions ingested, 28 of them published.
- **Deployment:** the image-based pipeline (GitLab CI → registry → VPS, nginx in front) is written and tested locally, but not switched on: there is no public URL yet.
- **Next:** a Next.js frontend. Details in [Next steps](#next-steps).

---

## How it works

```mermaid
flowchart LR
  subgraph Ingest["Ingest (admin API key)"]
    A[Upload PDF] --> B[Extract text<br/>page by page]
    B --> C[Clean pages<br/>headers, hyphens, NUL]
    C --> D[Chunk by article<br/>+ section path]
    D --> E[Embed<br/>section path + text]
  end

  E --> DB[(Postgres + pgvector<br/>documents · chunks<br/>lexeme_stats · queries)]

  subgraph Ask["Ask (public, 10 / min / IP)"]
    Q[Question FR / EN] --> S[Vector search, two lists<br/>articles · published decisions]
    S --> M[Mix: 3 articles + up to 2 decisions<br/>scoring ≥ 0.65, one per decision]
    M --> T{Best source<br/>≥ MIN_SIMILARITY?}
    T -- no --> N[found: false]
    T -- yes --> P[Articles, all parts joined;<br/>each decision's best section<br/>where the court speaks]
    P --> L[LLM + Zod schema<br/>Claude → OpenAI → Gemini]
    L --> F{found?}
    F -- no --> N
    F -- yes --> V{A quote verbatim in its source,<br/>and not a party's argument?}
    V -- no --> N
    V -- yes --> R[Answer + typed citations<br/>article or decision · basis]
  end

  DB --> S
  DB -. measured twice, off (ASK_HYBRID) .-> K[Keyword search on the question<br/>and its translation + RRF]
```

Every question writes one row to `queries`: where it stopped (`threshold`, `llm`, `no_valid_citation`, `error`, or answered), the best article and best decision similarity, the model that answered, tokens, cost and latency.

### The ask pipeline

- **Two searches, then a mix.** Articles and published decisions are searched separately: in one ranked list, decisions crowd articles out (see Results). A decision counts once, however many of its sections match. The mix (`ASK_MIX=quota_floor`, `ASK_DECISION_FLOOR=0.65`) keeps 3 articles and adds up to 2 decisions scoring at least 0.65; when none does, the 5 places go to articles, as in v1.
- **Layer 1, similarity threshold.** If the best source the mix could send is further than `MIN_SIMILARITY` from the question, the API refuses without calling the LLM. It costs only the embedding. A decision below the floor can't let a question through: it can't reach the prompt either.
- **Sources are whole articles, and the court's own words.** The articles are rebuilt from all their parts, so a long article isn't cut in the middle of a condition. A decision is chosen on its closest section, whatever it is, but sent with its closest section **where the court speaks** (a ground of appeal, jurisdiction, admissibility, the operative part, an avis): never the facts, the procedure (which quotes the lower court) or the editor's headnote. Each decision says which article sources it applies, and when the court applied another version of the article than the one in the prompt.
- **Structured output.** The LLM must return `{ found, answer, citations: [{ source, quote }], confidence }`, validated with Zod. It answers in the language of the question, even from a source in the other language. The prompt's rules for decisions: a decision is never the law, it is attributed ("Selon la CCJA (arrêt n° 191/2015), …"); the article comes first, then the court's reading; an avis "estime", only an arrêt "a jugé"; a party's argument is never the court's view.
- **Layer 2a, the model refuses** with `found: false` when the sources don't contain the answer.
- **Layer 2b, quote verification.** Each citation must name a source that was sent and quote at least 20 characters found verbatim in it (case, whitespace and apostrophes normalised). A decision quote must also come from a section where the court speaks, and **not from a party's grievance**: from "Attendu que le requérant reproche / fait grief / soutient…" up to the court's answer ("Mais attendu", "Attendu en effet", "Vu l'article…"); with no answer marker, the rest of the section counts as the party's. Citations that fail are dropped, with the reason in the trace; if none is left, the answer is not shown. A model can invent a plausible sentence; it can't make that sentence appear in Article 2.
- **`basis`** says what the answer rests on (`statute`, `case_law`, `mixed`), read from the citations that survived, not declared by the model.
- **Fallback.** If Claude fails or times out, OpenAI answers, then Gemini, all under **one 20 s deadline** (at most 12 s per model; a model is skipped when less than 1 s is left). The model that answered is logged.

Example response (shape; the full one is in Swagger):

```json
{
  "status": "success",
  "data": {
    "found": true,
    "answer": "Il y a société de fait lorsque deux ou plusieurs personnes se comportent comme des associés … (art. 864). Selon la CCJA (arrêt n° 191/2015), les juges du fond peuvent déduire de l'apport et du partage des bénéfices un comportement non équivoque de s'associer.",
    "citations": [
      { "type": "article", "document": "UNIFORM ACT RELATING TO COMMERCIAL COMPANIES …", "article": "864",
        "pages": [188, 188], "quote": "act as partners without having formed between themselves one of the companies" },
      { "type": "decision", "decisionId": "3b6ab464-…", "caseNumber": "Arrêt N° 191/2015", "court": "CCJA",
        "decisionDate": "2015-12-23", "decisionType": "arret", "section": "moyen-1", "pages": [2, 3],
        "quote": "un comportement non équivoque de s’associer en vue de la création d’une société de fait" }
    ],
    "basis": "mixed",
    "confidence": "high",
    "language": "fr"
  }
}
```

### Case law (v2): from upload to the article page

```mermaid
flowchart LR
  subgraph Upload["Upload (contributor key, 30 / h)"]
    U[PDF or text] --> C[Chunk by section<br/>faits · moyen-N · dispositif]
  end

  C --> D[(decision: draft)]

  subgraph Jobs["Background jobs (pg-boss, enqueued in the upload's transaction)"]
    X[Extract metadata<br/>LLM, every field quoted<br/>and checked verbatim]
    A[Anonymise names<br/>rules ∪ LLM, names not offsets<br/>HMAC per decision]
    L[Link citations<br/>rules, then LLM picks<br/>from a closed act list]
    E1[Embed sections<br/>anonymised text only]
    A --> L
    A --> E1
  end

  D --> X
  D --> A
  A -- names replaced --> R[(in_review)]

  subgraph Review["Human review (reviewer key, never the uploader)"]
    R --> P[Confirm every name,<br/>fix metadata and citation links]
    P --> G{Publish checks:<br/>all names confirmed?<br/>no hashed name left?<br/>court + date? embedded?}
    G -- no --> P
  end

  G -- yes --> PUB[(published<br/>caption erased,<br/>links regraded)]
  P -- reject --> REJ[(rejected)]

  PUB --> S0[GET /api/decisions/:id/public<br/>anonymised text + links]
  PUB --> S1[GET /api/decisions<br/>filters + meaning]
  PUB --> S2[GET /api/articles/:doc/:ref<br/>the article + decisions citing it]
  PUB --> S3[GET /api/search]
  PUB -. "report (public, rate-limited):<br/>back to in_review at once" .-> R
```

Only `published` decisions are visible, and that is checked **inside every SQL query** (`searchableDocuments`), never filtered afterwards. Three CHECK constraints back it up: no published decision with a caption, without a reviewer, or with name detection not done.

### Data and anonymisation policy

The full policy, in French for the lawyer who reviewed it, is in [`docs/politique-donnees.md`](docs/politique-donnees.md). In short:

- **Natural persons are anonymised** (parties, their lawyers, notaries, the trader behind *Établissements X*). Companies, the State, courts and the judges sitting in the case stay named. One person keeps one letter within a decision, and gets a different one in another decision.
- **A person reviews every decision before it is public**, and the database refuses to publish while a name is unconfirmed. Clear names are erased from the database as each mention is confirmed. What stays is a keyed hash, used to check that no name reappears in the title, headnote or text.
- **Not automated:** indirect identifiers (an address, a land title number). Reviewers flag them, and the decision stays unpublished.
- **Before anonymisation, the clear text goes to LLM providers** (Anthropic, OpenAI, Google) for metadata extraction and name detection. This is stated openly and was raised with the legal reviewer. The search index (embeddings) is computed only **after** anonymisation, and citation linking only ever reads anonymised text.
- **Takedown:** anyone can report a published decision. A personal-data report takes it offline at once, before any check.

<!-- TODO: replace with the reviewer's name/role and date once the lawyer has read docs/politique-donnees.md -->
*Policy reviewed by: — (pending).*

### The chunker: the core of the project

Legal answers have to cite an **article**, so DocuLex never splits by fixed size. `src/services/chunker.service.ts` is a pure function with no database and no PDF library, covered by 38 unit tests. It:

- **Finds article headings** (`Article 1er`, `Art.2.-`, `ARTICLE 12 bis`, `Article 35-1`) only at the start of a line, and only if they follow the article sequence. That skips the table of contents and mid-sentence references like *« conformément à l'article 28 »*.
- **Accepts a block of articles printed out of order.** The AUPSRVE PDF prints 240…244 before 236…239, and every AUSCGIE 2014 copy found prints 485…493 before 477…484; a strict sequence lost everything after the jump. A forward jump is accepted only when the next run of headings fills the gap exactly and the sequence then resumes; anything else falls back to the strict rule.
- **Tracks the page range** of every article, including articles that cross a page break.
- **Cleans PDF artefacts:** repeated headers and footers (including headers that alternate between odd and even pages, and a header glued to the first line: `(GABON)Article 67`), bullet glyphs, page numbers and NUL characters.
- **Lets the document decide a hyphen at a line end.** `ex-⏎ploité` is joined because the Act writes *exploité* elsewhere; `procès-⏎verbal` keeps its hyphen because the Act writes *procès-verbal* mid-line; with no evidence either way, a compound prefix (`non-`, `sous-`…) keeps it.
- **Builds a section path** for each article, such as *Livre 1 > Titre 1 > Chapitre 2 - Capacité d'exercer le commerce*. It handles headings placed after an article (French Act) and right after the article line (English Act). The path is embedded together with the article text.
- **Splits long articles** (over 800 tokens) at sentence ends. Every part keeps its article number.

On the three Acts ingested: **307 articles in the AUDCG 2010 (French)** and **338 in the AUPSRVE 1998 (French)**, with no gaps, and **919 in the Companies Act 1997 (English)**, where the only gap is Art. 705, missing from the PDF's own text. Every chunker change is checked by re-chunking these PDFs and diffing every article against the previous version.

---

## Results

The v1 numbers below come from one run on 25 Nov 2026; the case-law ones (and the second hybrid run) from 30 Nov, after the three Acts were re-ingested. The question set is hand-written (`eval/questions.json`); v1 used the first 42:

- **32 in-document questions** (17 French, 15 English; 15 asked in the other language from the Act that answers them). Every expected article was checked against the text stored in the database.
- **10 out-of-document questions** (5 French, 5 English). Two are *near misses*: they ask about OHADA Acts that are not ingested (securities, insolvency), so they sound like the corpus but aren't in it.

**Hit@5** = an expected article is among the first 5 search results.

### Vector-only vs hybrid search

| Mode | Hit@5 |
| --- | --- |
| **Vector only (pgvector, cosine)** | **30 / 32** |
| Hybrid, keyword weight 0.5, both languages | 26 / 32 |

An earlier, wider sweep (5 Nov 2026, the first 23 questions) found the same order: vector-only first, and every hybrid setting (keyword weights 0.25 to 1, same-language or both) 1 to 4 questions behind.

The two vector misses: #17 asks in English about a French article and is the furthest question from any article (top similarity 0.620). #38 asks whether a private limited company can have a single member; search returned Art. 5 (*any* company may be formed by a single person) instead of the expected Art. 309, the SARL-specific rule.

**Decision:** v1 uses vector-only retrieval. Hybrid search stays in the code (`hybridSearch`), with its tests, behind a flag, so the comparison can be rerun.

**Why hybrid lost:**

1. **Postgres `ts_rank` has no IDF.** Frequent legal words (*company, commerçant, acte, uniforme*) counted as much as rare ones. A document-frequency filter (`lexeme_stats`, which drops words found in more than 10% of chunks) fixed the ranking itself: for *"maximum duration of a company"*, Art. 28 went to rank 1. Fusion still did not beat vectors.
2. **Keyword search can't cross languages.** An English question about a French article has no words in common with it. Limiting keyword search to the question's language helped same-language questions but hurt cross-language ones.

**Second try, 30 Nov: the question translated.** One call to the cheapest model translates the question; keyword search runs on the question in its own language and on the translation in the other, then RRF fuses them with the vector list. Measured on the 44 questions with an expected article (`npm run ask:evaluate-hybrid`). Cells: expected article in the top 3 · in the top 5.

| | All | Same language | Cross-language |
| --- | --- | --- | --- |
| **Vector only** | **37 · 41** / 44 | **20 · 21** / 22 | **15 · 18** / 20 |
| Hybrid, the question in both languages (the 5 Nov setting) | 31 · 38 | 18 · 21 | 13 · 16 |
| Hybrid + translation, keyword weight 0.25 | 34 · 39 | 19 · 21 | 14 · 16 |
| Hybrid + translation, keyword weight 0.5 | 33 · 37 | 18 · 20 | 14 · 16 |
| Hybrid + translation, keyword weight 1 | 29 · 36 | 16 · 19 | 12 · 16 |

The translation does its job: 44 / 44 usable, p95 2.1 s (under the 3 s timeout), $0.00005 a question. For #43, asked in French, "société de fait" finds only articles of the *other* Act in French full-text, while "de facto partnership" finds the whole chapter (867, 868, **864**, 866, 865). #13 goes from rank 4 to 1. But full-text ranking still costs more than it brings: #11 asks about "article 13" of the Companies Act, and keywords pull up article 13 of the AUDCG; for #1 the translation adds "Uniform Act on General Commercial Law", whose generic words bring in articles 59, 1 and 30. Five questions vector search had at rank 1 fall to 4–7.

**Decision, kept:** vector-only. The hybrid path is in `/ask` behind `ASK_HYBRID` (off), with the translation only after the threshold, so a refused question never pays for it.

### Filtered vector search: filter first, or vector first?

**The trap, measured on the first two Acts (before the AUPSRVE).** Query: the embedding of AUSCGIE art. 275 (*"The transfer of shares shall be evidenced in writing"*); filter: `section_path LIKE 'Livre 8%'` (69 of 1,226 chunks, unrelated to the query, like `q=cession de parts&country=CI`).

| Plan | Rows (want 10) | Correct |
| --- | --- | --- |
| Planner's choice: Seq Scan, filter, exact distance on 69 rows | 10 | 10 / 10 (reference) |
| HNSW forced, iterative scan off, `ef_search` 40, then 200 | **0** | 0 |
| HNSW top 100, then filter | **0** | 0 |
| HNSW forced, `hnsw.iterative_scan = relaxed_order` | 10 | 10 / 10 |

`Rows Removed by Filter: 40` with `rows=0` in EXPLAIN ANALYZE is the symptom: the index handed over its 40 candidates, the filter removed all of them.

**Decision search, per strategy** (`npm run decisions:bench-search`). Run on a **synthetic** corpus, before any real decision was ingested (39 are now, locally; the benchmark has not been rerun on them): 154 "decisions" of 8 consecutive real statute chunks each (real Gemini vectors), with courts, countries, years and citations assigned by rule. 15 questions, k = 10, recall against the exact ranking, time = Postgres execution time, "HNSW" = share of runs whose plan used the index.

| Filter (share of decisions) | exact | hnsw-iterative | overfetch-5 | overfetch-50 |
| --- | --- | --- | --- | --- |
| none (100%) | 1.00, 27 ms | 1.00, 3.5 ms (HNSW) | 0.97, 3.4 ms | 1.00, 18 ms |
| court (43%) | 1.00, 15 ms | 1.00, 9.6 ms (no HNSW) | 0.94, 3.1 ms | 1.00, 15 ms |
| country (14%) | 1.00, 6.0 ms | 1.00, 4.2 ms (no HNSW) | **0.59**, 3.1 ms | 1.00, 16 ms |
| year (4%) | 1.00, 2.0 ms | 1.00, 1.5 ms (no HNSW) | **0.32**, 3.0 ms | 1.00, 17 ms |
| court + year (2%) | 1.00, 1.3 ms | 1.00, 0.8 ms (no HNSW) | **0.29**, 3.0 ms | 1.00, 13 ms |
| act + article (5%) | 1.00, 2.0 ms | 1.00, 1.9 ms (no HNSW) | **0.28**, 3.1 ms | 0.98, 14 ms |

- **"Vector then filter" (over-fetch) loses results exactly when the filter matters**: 0.28–0.32 recall for a 2–5% filter. Fetching 50× as many chunks fixes recall and makes it the slowest strategy. Rejected.
- **With a filter on decisions, Postgres goes filter-first by itself**, even with `enable_seqscan = off`: it starts from the partial indexes on `decisions` and scores their chunks exactly (0% HNSW). The trap needs a filter the index can't avoid, like the `section_path` one above.
- **Without a filter, exact is the slow one**: it scores every decision chunk (27 ms here, linear in chunks), where HNSW reads a few hundred (3.5 ms). That's the case of `GET /api/search`.

Timing tip learned on the way: the first version timed the client and saw every strategy at 50–77 ms. That was Docker-on-Windows round trips and a 30 kB vector parameter, not the queries (0.8–27 ms in EXPLAIN ANALYZE). The benchmark now reads Postgres's own `Execution Time`.

### Relevance threshold (for `found: false`)

| | Top cosine similarity |
| --- | --- |
| Lowest, in-document | 0.620 (#17) |
| Highest, out-of-document | 0.675 (#41, a near miss) |

The two ranges **overlap**: a question about an Act that isn't ingested can sit closer to the corpus than a real question asked across languages. No similarity cutoff can separate them. Hence two layers: a low cutoff (0.60) that rejects clear noise without calling the LLM, then the LLM itself returns `found: false` when the retrieved articles don't contain the answer.

**Measured again on 30 Nov, with decisions in the search** (62 questions, `npm run ask:evaluate-mix`). Cells: statute questions refused · case-law questions refused · out-of-document questions let through to the LLM.

| Cutoff | Statutes only | Decisions above 0.65 also count (chosen) |
| --- | --- | --- |
| 0.59 | 0 · 3 · 6 / 10 | 0 · 0 · 6 / 10 |
| **0.60** | 1 · **5** · 6 / 10 | 1 · **1** · 6 / 10 |
| 0.65 | 1 · 9 · 2 / 10 | 1 · 2 · 2 / 10 |
| 0.67 | 3 · 12 · 0 / 10 | 3 · 5 · 0 / 10 |

Still no cutoff separates them (lowest answerable 0.595, highest out-of-document 0.664, about an Act not ingested). Decisions in the search let 4 of the 5 case-law questions through without moving the cutoff, so it stays at 0.60.

### Answer quality (`/ask`)

Measured with `src/scripts/eval-answers.ts`, which runs the real pipeline on the same 42 questions. **No second LLM grades the answers.** The grade uses only facts the pipeline already checked:

| Question | Verdict | Rule |
| --- | --- | --- |
| In-document | **correct** | Answered, and at least one citation names an expected article of the expected Act. Citations have passed quote verification, so this means "grounded in verbatim text of the right article". |
| In-document | wrong article | Answered, but every citation names another article. Read by hand: it can be a labelling error. |
| In-document | missed | Refused. Split by layer, and by whether the expected article was among the sources: if it was, it's a generation miss; if not, a retrieval miss. |
| Out-of-document | **refused** | `found: false`, split by layer (`threshold` / `llm` / `no_valid_citation`). |
| Out-of-document | answered | A failure: the answer is printed for review. |
| Any answered | language | The answer is in the language of the question (rule 4 of the prompt). |

What this does not check: whether the sentence itself is right. The script prints every miss with its `expected_answer_summary` next to the answer, to be read by hand. It also reports mean, p50 and p95 latency, cost per LLM call, and which model answered.

| | Result |
| --- | --- |
| In-document answered with an expected article | **30 / 32** |
| In-document wrongly refused | 1 (#17, by the LLM: the expected article was not in the sources) |
| In-document, other article cited | 1 (#38: cited Art. 5, see the vector misses above; the answer is true but not the expected article) |
| Out-of-document refused | **10 / 10**: 3 by the threshold, 7 by the LLM, 0 answered |
| Answers in the question's language | **30 / 31** (#37 was answered in another language; on a re-run it was answered in English, so the model is not fully consistent) |
| Latency | mean 2.9 s · p50 2.3 s · p95 6.2 s |
| Cost | $0.018 for the 42 questions: $0.00042 per question, $0.00046 per LLM call |
| Model that answered | Claude Haiku 5.5, 39 of 39 LLM calls (no fallback used) |

How to read latency and cost: the script calls the pipeline directly from a development machine (no HTTP, no nginx), so production adds network time. Cost is LLM tokens only, at the price in `src/config/prices.ts`; the question's embedding is not counted. Questions stopped by the threshold cost no LLM call.

### Case law (v2): v1 vs v2

Run on 27 Nov 2026 with the AUPSRVE added to the corpus, on **62 questions**: the 42 above, kept unchanged so the runs can be compared, plus **20 case-law questions** (10 French, 10 English) whose answer is in one CCJA decision (`expected_case_numbers`), sometimes also in an article.

**Retrieval (Hit@5).** v1 searches statutes only. "Mixed" puts the decision sections in the same index as the articles, in one top 5.

| | Statutes only (v1) | Mixed (statutes + decisions) |
| --- | --- | --- |
| Case law: the right decision in the top 5 | 0 / 20 | **18 / 20** |
| Case law: an expected article in the top 5 | **9 / 12** | 6 / 12 |
| In-document: the right article in the top 5 | **30 / 32** | 29 / 32 |

Decisions crowd articles out of a single top 5. The likely reason (not measured): a judgment quotes the article it applies, so its sections sit close to the same questions, and one relevant decision brings its neighbours along. For #43 (société de fait), the top 5 of one list is five decisions: art. 864 is lost and four of the five are off-topic.

**How to share the 5 places (30 Nov, `npm run ask:evaluate-mix`).** Articles and decisions searched separately, one place per decision, then mixed. Retrieval only, 62 questions; noise = a decision among the sources of a statute question.

| Mix | Statutes: article in the 5 | Case law: decision in the 5 (FR · EN) | Case law: article in the 5 | Noise: statute · out-of-doc |
| --- | --- | --- | --- | --- |
| Statutes only (v1) | 31 / 32 | 0 / 20 | 10 / 12 | 0 / 32 · 0 / 10 |
| Ranked together | 31 / 32 | 18 / 20 (9 · 9) | 7 / 12 | 3 / 32 · 7 / 10 |
| 3 articles + 2 decisions | 29 / 32 | 20 / 20 (10 · 10) | 8 / 12 | **32 / 32** · 10 / 10 |
| **3 + 2, decisions ≥ 0.65 (chosen)** | **31 / 32** | **17 / 20** (10 · 7) | 9 / 12 | 3 / 32 · 2 / 10 |
| 3 + 2, decisions ≥ 0.68 | 31 / 32 | 13 / 20 (10 · 3) | 9 / 12 | 2 / 32 · 0 / 10 |
| 3 + 2, decisions 0.03 above the best article | 31 / 32 | 15 / 20 (8 · 7) | 9 / 12 | 0 / 32 · 0 / 10 |

A fixed floor costs English questions first: the decisions are in French, so an English question scores about 0.05 lower against all of them. The margin over the best article doesn't depend on the language, but it drops the decisions of questions where the article is already a strong match. Choosing a decision on any of its sections and sending its best quotable one found 2 more decisions than choosing on quotable sections only (15 vs 13 with the margin): two English questions find their decision through its facts.

**Answers (`/ask`), the same 62 questions, the two best mixes and v1 under the new prompt.**

| | Statutes only (v1) | Decisions 0.03 above the best article | **Decisions ≥ 0.65 (chosen)** |
| --- | --- | --- | --- |
| Statutes: answered with an expected article | 30 / 32 | 30 / 32 | **30 / 32** |
| Out-of-document refused | 10 / 10 | 10 / 10 | **10 / 10** |
| Case law: answer cites the expected decision (FR · EN) | 0 / 20 | 12 / 20 (7 · 5) | **14 / 20** (9 · 5) |
| Case law: answered from the article only | 5 | 5 | 2 |
| Attribution: the answer names the CCJA and the decision | — | 12 / 12 | **14 / 14** |
| An avis called a judgment | — | 0 / 2 | **0 / 2** |
| Noise: statute question citing a decision · out-of-doc answered from one | 0 / 31 · 0 | 0 / 31 · 0 | **0 / 31 · 0** |
| Mean latency · p95 | 3.1 s · 6.8 s | 4.1 s · 7.8 s | 4.3 s · 8.6 s |
| Cost per LLM call | $0.00050 | $0.00064 | $0.00085 |

The floor wins on three questions where the article is a strong match (#50, #51, #53): with the margin the decision doesn't qualify and the answer stops at the article; with the floor it gives the article, then the court's reading of it. It loses #46 (its decision scores 0.638) and puts a decision in the prompt of 3 statute questions, none of which the model cited. Reading the 14 answers: the article comes first in all 5 that cite both, every decision is attributed, both avis are worded as opinions, and #43 says the court applied the 2014 version of art. 864 when the source holds the 1997 text.

What is still weak: English case-law questions (5 / 10), an ordonnance's reasoning (in a section that can't be quoted, so #60 is refused), and #55, where the model quoted the party's grievance twice; both quotes were dropped, so the answer was refused rather than wrong. The floor and the margin were tuned on the same 62 questions they are scored on.

### Extraction, anonymisation and citation links

Measured on decisions reviewed by law students (`eval/review-tally.csv`, one row per decision; method in `docs/review-session.fr.md`). The reviewer's corrections are the errors. That makes these numbers a **ceiling**: a reviewer misses errors too. One decision in five was reviewed twice, blind, to estimate how many.

<!-- TODO: fill from eval/review-tally.csv after the review sessions; leave "—" rather than an estimate -->
| | Result |
| --- | --- |
| Metadata fields right as extracted (court, chamber, number, date, country, subject, outcome) | — |
| Dates right (the judgment's, not the appeal's) | — |
| Names detected (recall: 1 − missed / all person names) | — |
| Wrongly hidden (a company, a sitting judge) | — |
| Headnotes published unchanged | — |
| Citation links right (precision) · citations found (recall) | — |
| Review time per decision (median) | — |
| Two reviewers agreed (double-checked decisions) | — |

---

## Design choices

| Choice | Why |
| --- | --- |
| **Chunk by article, not by size** | Citations must name an article; a fixed-size window cuts articles in half and mixes neighbours. |
| **Section path in the embedding** | Articles like *"Nul ne peut accomplir des actes de commerce… s'il n'est juridiquement capable"* only mention "capacity" in their chapter title. |
| **Postgres + pgvector, one database** | Text, vectors, full-text and filters in one place; no separate vector store to sync. |
| **Drizzle over Prisma** | Native `vector` type, HNSW index and generated `tsvector` columns declared in the schema; Prisma would need raw SQL for all of them. |
| **1536-dimension embeddings** | pgvector's HNSW index supports at most 2000 dimensions for `vector`. |
| **`ORDER BY distance`, not `similarity DESC`** | Postgres only uses the HNSW index when sorting by the distance operator itself. |
| **Vector-only retrieval** | Measured twice: every hybrid setting scored lower, also with the question translated for keyword search (see Results). Hybrid stays in `/ask` behind `ASK_HYBRID`, off. |
| **Translation only for keyword search, after the threshold, never needed** | Vectors already cross languages; full-text search can't. So the question is translated only when hybrid is on, only once layer 1 has passed (a refused question pays nothing more), by the cheapest priced model, in one attempt with a 3 s timeout. A failure is logged and keyword search uses the question alone; an unusable reply is ignored but its cost still counts. `queries` keeps the translation, and its tokens and cost are added to the answer's. |
| **Decision search: filter first, then exact vector, best section per decision** | Measured (see Results): over-fetching then filtering drops to 0.28 recall with a selective filter, and with any filter on decisions the planner goes filter-first anyway. Exact also gives each decision its closest section (`match.section`), which a chunk-level top-k can't promise. Cost: without a filter it scores every decision chunk (27 ms for ~1,200 chunks, linear). **Revisit** when `bench-search` shows the unfiltered case above ~100 ms (roughly 4,500 decision chunks, ~550 decisions, extrapolated): then rank unfiltered searches with `hnsw.iterative_scan` and over-fetch for the grouping. `DISTINCT ON (document_id) … ORDER BY document_id, distance` cannot use HNSW by construction. |
| **`hnsw.iterative_scan = relaxed_order` in `searchByEmbedding`** | A decisions-only search over a graph mostly made of statute chunks hits the filtered-HNSW trap: the 40 candidates are statutes, the WHERE removes them all, the result is empty (measured above). pgvector ≥ 0.8 keeps scanning until k rows pass; results are re-sorted (relaxed order). `SET LOCAL` in a transaction, never `SET`: the pool would keep it on the connection. |
| **`q` orders decisions, it never filters them** | `total` is the same with or without `q`, so pagination and counts don't depend on a similarity cut-off that would need its own calibration. A case number typed in `q` (`45/2019`, any zero-padding) is matched on `decisions.case_number` and pinned first: the tsvector keeps `045/2019` as one token, so keyword search misses `45/2019`. Whether full-text helps beyond case numbers is measured by `bench-search` once `eval/decision-search.json` is labelled, kept out until then (same rule as hybrid for statutes). |
| **Partial indexes for search, with the predicate stated in the query** | `(decision_date DESC, id)`, `(court, date)`, `(country, date)` `WHERE status = 'published'`: drafts are never searched. The query repeats `status = 'published'` word for word (the planner only uses a partial index when it can prove its predicate), sorts by `decision_date DESC NULLS LAST, id` (the index's own order: a bare `DESC` is `NULLS FIRST` and can't use it), and filters a year as a date range, never `extract(year …)`. Plus `decision_citations (act_code, article_ref)`: the existing index starts `(act_code, act_version, …)` and can't skip the version. |
| **`GET /api/search` merges by raw cosine, not RRF** | Articles and decisions are scored by the same model against the same query vector, so the scores compare. RRF only looks at positions: on two lists with no item in common it reduces to strict alternation, however weak the fifth decision is. |
| **API keys stored as SHA-256, with roles (admin > reviewer > contributor)** | A database leak gives no usable key. SHA-256, not bcrypt: a 256-bit random key cannot be guessed, and a deterministic hash can be looked up by index. The key is shown once by `npm run keys:create`. 401 = unknown or revoked key, 403 = valid key, role too low. The legacy `ADMIN_API_KEY` (compared with `timingSafeEqual`) still works on the statute routes until it is retired. |
| **Decisions chunked by section, one chunk per ground of appeal (moyen)** | A judgment has no "Article N". A size-based cut can separate a party's grievance from the court's answer, and the LLM would then present the losing argument as the holding. The last "PAR CES MOTIFS" is the dispositif (earlier ones quote the lower court). Costs are not stored. The caption (party names, but also court, case number and date) is never chunked or searchable; it is kept in `decisions.caption_text` (anonymised like any chunk: it lists the parties, so detection reads it, and the reviewer needs it) until a reviewer publishes or rejects the decision, then set to NULL. A CHECK constraint forbids a published decision with a caption. |
| **Unpublished decisions are filtered inside every SQL query** | One predicate (`searchableDocuments`) used by vector search, keyword search, `getArticleParts`, the public document routes and `lexeme_stats`. Filtering after the search would still let a draft take a top-5 place and set `topSimilarity`. A DB test gives a draft similarity 1.0 and checks no search returns it; another checks that a draft at similarity 1.0 never reaches `/ask`'s prompt, nor lets its question through the threshold. |
| **`/ask`: articles and decisions searched apart, then mixed (3 articles + up to 2 decisions ≥ 0.65)** | In one ranked list decisions crowd articles out. Seventeen settings were measured on retrieval, the two best on answers (see Results); the floor gave 2 more decisions cited than a margin over the best article, with no decision cited on a statute question. `ASK_MIX` and its parameter are checked at startup: `quota_floor` without a floor refuses to boot. |
| **A decision is one source, chosen on all its sections, sent with its best one where the court speaks** | Two moyens of one judgment side by side would take two of 5 places. Choosing on quotable sections only lost 2 English questions that find their decision through its facts; sending the facts would give the model a section it may not quote. A decision with no quotable section is dropped. |
| **Decision quotes: only where the court speaks, never a party's grievance** | Quotable: `moyen-N`, `competence`, `recevabilite`, `dispositif`, `texte` (an avis). Not: `faits` (the parties' story), `procedure` (quotes the lower court), `sommaire` (the editor). Inside a moyen the grievance comes first ("Attendu que le requérant reproche…") and its words are not the court's: quoting them would put the losing argument in the court's mouth. A zone runs from a grievance opener to the first answer marker ("Mais attendu", "Attendu en effet", "Vu l'article", "Attendu que pour infirmer…, l'arrêt", …), found on the 54 quotable sections of the published decisions; with no marker, to the end of the section (fails closed). A quote with any occurrence outside every zone is the court's. |
| **Typed citations (`type: article \| decision`), `basis` read from them** | The same discriminator as `GET /api/search`; a decision citation carries the id that opens its public page. `basis` is computed from the citations that survived verification, not asked of the model: its label could say `mixed` after its only decision quote was dropped as a party's. |
| **A decision says which prompt articles it applies, across versions** | Linked on act and article number, whatever the version, and the gap is written out ("the court applied the 2014 version, source 1 holds the 1997 text"). A strict version match would leave every Companies Act decision unlinked until the 2014 text is ingested. |
| **The Ohadata headnote is its own section, never quoted** | The publisher puts its own summary before each decision (an id, keywords, the holding in its words, the parties). In a judgment it falls in the caption, which is never chunked; in an ordonnance or an avis it opened the first section, where it could be quoted as the court's words. It now becomes a `sommaire` section: still searchable, never sent, never quoted. The 11 stored decisions were split in place (`decisions:split-headnotes`), moving name-mention offsets with the text, rather than re-chunked, which would undo their anonymisation and review. |
| **Upload limits in multipart, PDF checked by magic bytes** | The 20 MB limit stops reading before buffering; the client's `mimetype` can be faked, `%PDF-` cannot. |
| **Zod schemas on the routes, converted for OpenAPI (no `zod-to-json-schema`, no type-provider package)** | One definition validates the request, checks the response and generates the docs, so they can't drift apart. Zod 4 converts to JSON Schema itself; the glue is ~60 lines (`src/utils/zod-fastify.ts`). A response that breaks its schema is a 500 (our bug), never a 422. |
| **Decision metadata extracted by an LLM in a background job (pg-boss), not in the upload request** | The fallback chain can take ~90 s, longer than nginx waits, and a provider outage would turn a stored upload into a 500. pg-boss keeps the queue in the same Postgres (no Redis), so the job is sent inside the upload's transaction (`fromDrizzle`): no decision without its job, and no job that runs before its decision is committed. Provider errors retry (3, with backoff); a job that fails every retry goes to a dead-letter queue that marks the decision `needs_manual_entry`. |
| **The extraction job is idempotent** | pg-boss runs a job at least once: it can run twice if it expires while still running or the process dies before completion is recorded. The job skips a decision that is no longer `pending`, and writes with `UPDATE … WHERE extraction_status = 'pending'`: two overlapping runs may both pay for the LLM, but only one writes. No transaction is held open across the LLM call. |
| **Extracted fields must quote the decision** | Same discipline as `/ask`: each field comes with a quote, checked verbatim against the text sent; a date must match its quote (`10/05/2016` is 10 May); every digit of a case number must be in its quote; the CCJA never gets a country. A failing field becomes null, the others are kept. Invalid output (`NoObjectGeneratedError`) from **any** model in the fallback chain marks the decision for manual entry instead of retrying, even when the last model then had an outage: the chain keeps and classifies every attempt's error (`FallbackChainError`), not just the last one. What it can't catch, a real quote from the wrong passage (the pourvoi date), is what the extraction eval measures. |
| **Natural persons anonymised before publication: rules, then an LLM, then a person** | Cameroon's personal data law (Law No. 2024/017) is in force since 23 June 2026, and a party's name in a published decision is DocuLex's biggest legal risk. A background job (`anonymise-decision`, enqueued in the upload's transaction) runs two passes. **Rules** (a title or marker, then capitalised words: `M.`, `Mme`, `Monsieur`, `Maître`, `le sieur`, `Dame`, `le nommé`, `Mr`, `Mrs`, `Ets`…) are free and deterministic but blind to a bare name such as *« TCHOUPO, émancipé… »* in a quote. An **LLM** lists the persons, but is not trusted: it returns names verbatim, never offsets (a model counts tokens, not UTF-16 units, and an "almost right" offset publishes *Dame XA*), and a form not found in the text is dropped. The union is kept; every form of every person, including the upper-case surname derived from `TCHOUPO Jean-Marie`, is searched in every section, longest first (so `TCHOUPO` never splits `TCHOUPO Jean-Marie` into `X Jean-Marie`). Companies, the State, courts, and judges and clerks sitting in the case stay named; lawyers, notaries and the trader behind `Établissements KAMGA` (no legal personality of its own) do not. If the LLM fails, the rules still apply and the decision needs a manual review. |
| **Stable placeholders, one row per mention, the clear name erased on confirmation** | The same person is `X` everywhere in a decision, the next `Y`, in order of first appearance. The chunk text holds the placeholder from the moment detection runs; `name_mentions.original_text` holds the clear name only until a reviewer confirms the mention (a CHECK forbids a confirmed mention with a clear name). Offsets point at the placeholders and move when an earlier mention of the same text is edited (`replaceSpan`, the only code that edits such a text); reviews lock the decision row, so two reviewers can't corrupt each other's offsets. A chunk whose text changed loses its embedding (a vector computed from the clear names is derived from personal data), and a re-embedding job is sent in the same transaction. |
| **Embeddings only after anonymisation, in a job** | The upload stores sections without vectors and returns without calling any provider. The anonymisation job enqueues `embed-decision` when it saves (also on its rules-only and dead-letter paths, even when no name was found), so every vector is computed once, on anonymised text. Embedding at upload had raced detection: it could embed clear names and paid twice for every section that changed. Publish refuses a decision while a section has no vector. |
| **Names hashed with an HMAC, keyed and scoped to the decision** | Not plain SHA-256 as for API keys: a key is 256 random bits, a name is not, and hashing every surname of a list reverses an unkeyed hash in seconds. The key (`ANONYMISATION_HMAC_KEY`) lives outside the database, and the decision id is part of the message, so the same person in two decisions can't be linked. The hash is what makes the **leak check** possible: at publish, every 1–6-word sequence of every published field (title, headnote, subject, sections, section paths) is hashed and looked up, which catches the headnote the extraction LLM wrote from the clear text without ever storing the name. |
| **Review flow: draft → in_review → published \| rejected, anything else 409 (plus the takedown, below)** | The detection job moves a draft to `in_review`. `PATCH /api/decisions/:id` (reviewer) fixes metadata and confirms, puts back (`not_a_person`), reassigns or adds mentions, and removes, corrects or adds citation links, all or nothing. `POST /api/decisions/:id/publish` refuses with 409 until detection is done, every mention is confirmed, court and date are set, every chunk is embedded again and no hashed name is left; then it erases the caption. Zero mentions before detection would look like "nothing left to confirm", so a CHECK also forbids publishing a decision whose detection is not `done`. Nobody reviews their own upload: checked in the service (403), not left to the CHECK (a 500). Publishing again or rejecting resolves the decision's open reports. |
| **Takedown: a personal-data report takes a decision offline at once, behind a daily breaker** | `POST /api/decisions/:id/report` is public (no account needed to report your own name). Reason `personal_data` moves the decision back to `in_review` **before anyone checks**: a name left visible is the biggest legal risk, and a wrongful takedown only costs a re-publication. The other reasons are stored and notified, and the decision stays up. A public takedown is also a way to empty the site (4 addresses × 5 reports an hour = 100 decisions offline in 5 hours), so automatic takedowns stop at **5 per 24 hours**. Past that, reports are still stored and notified as "breaker open". The count runs under a Postgres advisory lock: a test fires two reports at once with one takedown left, and exactly one goes down. The answer is the same `202 { reportId }` either way, and any decision that is not published gets a `404`, like an unknown id. The notice (an ntfy topic, `NOTIFY_URL`, required in production) carries the reason, the public title and the review path, **never the reporter's message or address**: the message may hold the very name being reported. The job is enqueued in the report's transaction. |
| **AI never overwrites a person** | Each column is written `COALESCE(column, ai_value)`: what the contributor typed wins. `generated_by` becomes `ai` only if the AI filled at least one empty field (so a row can be mixed; per-field tracking can come with the review step). `outcome` is an enum (`cassation`, `rejet`, `irrecevabilite`…) so French and English decisions can be filtered alike. |
| **Citations stored as (act, version, article), not as a document or chunk id** | Article numbers belong to a *version* of an Act: AUDCG 1997 and 2010 number commercial leases differently (arts. 69–102 vs 101–134), so a 2008 decision's "article 7 de l'AUDCG" is not the 2010 article 7. A document id dies when a statute is deleted and uploaded again; chunk ids are recreated on re-ingest and differ per part. A statute declares what it holds (`documents.act_code`, `act_version`, set at upload or with `npm run documents:set-act`), and the article page joins on that. The version is the one named in the text ("du 17 avril 1997", "révisé"), otherwise the one in force on the decision date; less than 5 years after a revision it is only `medium` (the old version may govern the facts). |
| **Citation detection by rules first, in two passes** | Pass 1 lists every act named in the decision (abbreviations in upper case, titles by keyword so "relatif au droit des sociétés commerciales" without the GIE still matches, out-of-corpus texts like the Code civil so they are never guessed as the next article's act). Pass 2 reads each "article(s)" with its list ("13, 14 et 15"), range ("13 à 15", capped at 30; the hyphen in "35-1" is a sub-number) and qualifiers ("alinéa 2" is never an article), then attaches the act in a fixed order: named right after, "du même Acte uniforme", "susvisé" (the earlier citation of the same article), "en son article", then the last act of the paragraph (a guess, so `medium`). A title it doesn't know stays unresolved rather than taking the paragraph's act. Matching runs on a folded copy of the text with the *same length* (no NFD: it shifts every offset after an accent). |
| **An LLM only for references the rules can't resolve, picking from a closed list** | It gets each unresolved reference with its paragraph (anonymised text: the job is enqueued by the anonymisation job), and answers an act code from a `z.enum`, never an article number or a document id, plus the words that name the act. Kept only if the quote is verbatim in that excerpt *and* our own act table reads the same act in it; "l'Acte uniforme" alone names nothing. The rules' links are saved before the call, so a provider outage loses nothing. Every link is stored, unresolved ones as `low` for review; the public article page shows `high` and `medium` links of published decisions only (`searchableDocuments`). The publish step grades the links again with the final date. |
| **Reviewers fix citation links without deleting anything** | `remove` turns a link into `method = reviewer`, `confidence = low` with the reason `removed_by_reviewer`: every public reader already hides `low`, so no reader needed a new filter, and the history stays. `correct` keeps the old link the same way (`corrected_by_reviewer`) and adds a `high` reviewer link with the same section and words; `add` records one the detector missed. A CHECK requires who (`reviewed_by`) and when on every reviewer row, and regrading or a new run of the linking job never touches reviewer rows. After a detector fix, `npm run decisions:redetect-citations` reruns linking on decisions already linked (never on one not anonymised yet). |
| **A public decision page that can't show review data** | `GET /api/decisions/:id/public` answers only for a published decision (`searchableDocuments`, the same 404 otherwise) and selects its fields one by one: metadata, anonymised sections, `high`/`medium` links with the statute to open. Never a status, caption, name mention, reviewer or source URL (the original may show names). It is in the name-leak scan, and the authorization matrix now fails when any registered route has no row. |
| **LLM always mocked in tests** | Tests stay fast, free and deterministic; quality is measured separately by the eval scripts. |
| **Two refusal layers** | The threshold is free and stops clear noise; the LLM catches near misses the threshold can't separate (see the relevance threshold above). |
| **Citations by source number + quote verification** | The model cites `source: 1`, never an article number it could invent; the server maps it to document, article and pages, and drops any quote not found in that source. |
| **Minimum quote length (20 characters)** | An empty quote is a substring of every text; a short one (*"de commerce"*) matches most articles. Neither proves anything. |
| **Three-model fallback (Claude → OpenAI → Gemini), under one deadline** | Providers fail independently; an answer from the fallback beats a 500. Each model used to get its own 10 s, so a person could wait about 30 s; now the chain has one deadline (20 s for `/ask`, 90 s in the jobs) and each attempt gets at most 12 s (30 s in the jobs), so a hanging model still leaves time for the next. The model that answered is logged. |
| **One `queries` row per question, every path, tagged by source** | Each refusal layer, error rate, cost and latency can be measured from production data, not guessed. Logging failures are reported but never break an answer. `source` is `api` or `eval` (the answer eval's paid runs); rows logged before that column are left NULL, since API and eval rows can't be told apart after the fact. |
| **Answer eval without an LLM judge** | A judge would be a second model to trust and pay for. Verified citations to expected articles are deterministic; the meaning is checked by reading the printed misses. |
| **Rate limits: a global ceiling, and lower ones where a route costs money or writes (`@fastify/rate-limit`)** | Every route: 300 / min / IP. The database-only public routes cost CPU and connections too; at first only the paid routes were limited. `/ask` (an LLM call): 10 / min / IP. The public searches (`GET /api/decisions`, `GET /api/search`) embed `q`, a cheap but paid call: 60 / min / IP. Reports, the only public write: 5 / hour / IP, with a body under 4 KB. Decision uploads (embedding every section): 30 / hour **per API key**, not per IP, so a leaked key used from many addresses still gets only 30. This works because the limit runs after `requireRole`, which sets the key. Each upload is also capped at 150 pages and 200 chunks (the largest of the first 39 real decisions has 16 pages and 21 chunks). Fixed window, kept in memory (one process on one VPS). The library bounds memory with an LRU and sends `retry-after`, which a hand-written `Map` would not. |
| **`trustProxy` set to the proxies' addresses, not `true`** | Behind nginx every request comes from the proxy; as the container sees it, that is the Docker network's gateway (`172.28.50.1`), not `127.0.0.1`. Without it all clients share one rate-limit bucket; trusting any proxy would let a client fake `X-Forwarded-For`. When the Next.js server calls the API, it is a second hop: its fixed address is added to the list (tested: the real client survives both hops, an unlisted container can't choose its IP). See `deploy/README.md`. |
| **CORS for one exact origin (`WEB_ORIGIN`), with `@fastify/cors`** | Only the frontend's origin is echoed, never `*`, and other origins get no header at all. No credentials mode: callers authenticate with `x-api-key`, not cookies. Unset, the API sends no CORS headers. The plugin answers preflights on every route, which a hand-written hook would have to get right. |
| **Global error handler, `requestId` in every error** | 5xx responses never contain SQL, query parameters, stack traces or provider messages; the full error (with a Drizzle error's `cause`) is logged under the same request id. |
| **`ON DELETE CASCADE` on `chunks.document_id`** | Deleting a document is one atomic statement; no orphan chunks if the second of two deletes fails. |

### Things that went wrong, and what they taught

- **The question set was wrong before the search was.** Expected articles came from the 1997 AUDCG, while the PDF ingested was the 2010 revision, where the numbers changed. 4 "misses" were labelling errors. Every expected article is now checked against the uploaded PDF.
- **An `UPDATE` without `WHERE`** in the first backfill script would have written one vector onto every chunk. It was caught before running.
- **PostgreSQL 17 runs materialized-view queries with a restricted `search_path`**, so `ts_stat('SELECT … FROM chunks')` failed until written as `public.chunks`.
- **Postgres guessed a parameter type from context:** `count(*) * $1` made `$1` a `bigint`, so `0.1` failed until cast with `::float8`.
- **A PDF without a Unicode character map** produced NUL characters that Postgres rejects in `text` columns.
- **The first migration was empty.** `0000_enable_pgvector.sql` never contained `CREATE EXTENSION vector`; the dev database had it from a manual step. The first fresh database (for tests) failed at `type "vector" does not exist`, and so would the VPS. CI now migrates a fresh database on every push.
- **The integration tests never ran in CI.** The README said they did, but `RUN_DB_TESTS` was never set, and a moved test file still mocked a wrong path. Nothing failed, because nothing ran.
- **The admin key was checked after the upload was read.** The key check ran in `preHandler`, but `@fastify/multipart` parses the body earlier, in `preValidation`, so anyone could make the server buffer a 20 MB upload before getting a 401. A malformed body even returned a 500. The test called "401 before reading the body" never checked the second half of its name; a new test sends a broken multipart body without a key and expects 401. The check now runs in `onRequest`.
- **English questions answered in French.** The answer eval caught 10 of them, including questions about the English Act. The prompt asked for "the language of the question", but the server, which already detects it, never said which one it was. Passing the detected language in the prompt took the eval from 21 / 31 to 30 / 31 answers in the right language.
- **An empty quote passed verification:** `"any text".includes("")` is `true`. Caught while writing the unit tests, before any real traffic.
- **A test fixture that could never pass.** The extraction DB test built its judgment from the fixture's chunks in reverse order, which put the facts before the procedure, so no procedure section existed and the test failed on a fresh database. Found when the CI-like run was repeated locally for Weekend 10.
- **"Anything else is a 409" had a hole.** `PATCH { status: "draft" }` on a draft returned 200: the service checked only the statuses it expected. The illegal-transition test caught it; every requested status now goes through `assertTransition`.
- **The database was a stale witness.** A failing chunker test was first diagnosed from the stored chunks, which an older chunker had produced. Re-chunking the PDFs showed the current code didn't have the bug. Chunker questions are now answered by re-chunking the PDFs, and the database is re-ingested after the code changes.
- **Four articles were missing, and nothing said so.** The AUPSRVE was stored with 334 articles; the Act has 338. Its PDF prints 240…244 before 236…239, and the heading rule silently dropped the block. Chunking another copy of the same Act gave 338, and comparing the two found it.
- **A hyphen rule that broke real compounds.** Keeping the hyphen only after a known prefix (`non-`, `ex-`…) left `ex-ploité`, and joined compounds cut at a line end: `cidessus`, `dommagesintérêts`, `procèsverbal`, `fortyfive`. Letting the document decide fixed 13 articles of the AUDCG and 5 of the AUSCGIE, with the same article counts.
- **The editor's words looked like the court's.** Avis 002/2015's quotable text opened with "Ohadata J-16-208 SOCIETES COMMERCIALES – TRANSFORMATION…": the publisher's headnote, inside the one section of an avis that may be quoted. Found while checking what a decision source holds, before any answer quoted it.
- **`\b` doesn't know "é".** The eval's check for an avis called a judgment missed "a jugé," because in JavaScript `\b` only knows ASCII letters, so there is no word boundary between "é" and ",". Unicode lookarounds (`(?!\p{L})`) fixed it; the unit test caught it before the real run.
- **Vitest on Windows** loaded itself twice when the project was opened as `c:\` instead of `C:\`, and every suite failed with `Cannot read properties of undefined (reading 'config')`.

---

## API

Interactive docs with request and response examples (including `found: false`) are at **`/docs`**, generated from the same Zod schemas that validate requests and check responses. A small demo page is served at `/`: questions, and the case law of an article with a report form on each decision. Reviewers have their own page at `/review`: the queue, then one decision at a time, read with the reviewer's own key.

All routes are under `/api`. Responses use one shape: `{ status: "success", data }` or `{ status: "failed", message, errors?, requestId? }`. An invalid request gets a `422` with `errors` by field. Every error raised outside a controller (validation, invalid JSON, rate limit, server errors) carries a `requestId` that matches the server log; a 5xx only ever says `Internal server error`.

| Method + path | Auth | Description |
| --- | --- | --- |
| `GET /api/health` | None | Database (pgvector installed) and LLM provider status; `503` if the database is down, `degraded` if only the LLM is |
| `POST /api/documents/upload` | `x-api-key` | Multipart: `file` (PDF, max 20 MB), `title`, `language` (`fr`\|`en`), `sourceUrl?`, `actCode` + `actVersion` (required, e.g. `AUDCG` + `2010`; the version must be in the act table) → stored document, then every decision's citations are graded again; `409` if a document already holds that act version in that language |
| `GET /api/articles/:documentId/:articleRef` | None | An article (every part) and the published decisions citing it, newest first, with court, date, headnote and how each cites it; `12 bis` is sent as `12%20bis` (`1er` works); `404` unknown article or not a statute, `422` invalid ref |
| `GET /api/documents` | None | List documents |
| `GET /api/documents/:documentId/show` | None | One document; `422` if the id isn't a uuid, `404` if no such document |
| `DELETE /api/documents/:documentId/delete` | `x-api-key` | Delete a document and its chunks; `422` if the id isn't a uuid, `404` if no such document |
| `GET /api/decisions/:decisionId` | Reviewer key | A decision for review: metadata, the whole anonymised text, each name mention with its context and, until confirmed, the clear name; every citation found, with its act, version and confidence; the number of open reports |
| `PATCH /api/decisions/:decisionId` | Reviewer key | `{ metadata?, mentions?: [{ id, action: confirm \| not_a_person \| reassign }], addMentions?, citations?: [{ action: remove \| correct \| add, … }], anonymisationChecked?, status?: in_review \| rejected }`; `403` own upload, `404` a mention or link of another decision, `409` illegal transition, published/rejected decision, or a link already removed |
| `GET /api/decisions/:decisionId/public` | None | A published decision: metadata, the anonymised sections in reading order, and the articles it cites (`high`/`medium`), each with the ingested statute to open; `404` unless published |
| `POST /api/decisions` | Contributor key | Multipart: `file` (PDF) or `text`, `title`, `language`, `sourceName`, optional metadata → a draft; `422` over 150 pages or 200 chunks, `429` past 30 / hour for the key |
| `GET /api/decisions/queue` | Reviewer key | Decisions waiting for review (and drafts whose detection failed): reported first, then oldest; `ownUpload` marks the ones this key may not review |
| `POST /api/decisions/:decisionId/report` | None | `{ reason: personal_data \| wrong_metadata \| wrong_text \| other, message?, contact? }` → `202 { reportId }`. `personal_data` takes the decision offline at once (up to 5 a day); `404` unless published, `413` over 4 KB, `429` past 5 / hour / IP |
| `POST /api/decisions/:decisionId/publish` | Reviewer key | `409` while detection is pending, a mention is unconfirmed, court/date is missing, a section is being re-embedded, or an anonymised name is still in a published field |
| `POST /api/ai/ask` | None | `{ question }` (3–1000 characters) → `{ found, answer, citations[], basis, confidence, language }`; each citation is `type: article` (document, article, pages, quote) or `type: decision` (decisionId, case number, court, date, `decisionType`: `arret \| avis \| ordonnance \| autre`, section, pages, quote); `basis`: `statute \| case_law \| mixed`, null when not found; `422` invalid, `429` over 10 requests / minute / IP |
| `GET /api/decisions` | None | Published decisions: `q?`, `court?`, `country?`, `year?`, `subject?`, `outcome?`, `act?` + `article?` + `version?`, `page`, `limit` (max 50) → `{ items, page, limit, total, totalPages }`. With `q`, ranked by each decision's closest section (`match.section`, `match.similarity`), a case number in `q` first; without, newest first. `q` orders, never removes: `total` is the same. Past the last page: 200, no items. `422` for `article` without `act` |
| `GET /api/search` | None | `q`, `limit?` → statute articles and published decisions in one list, each with `type: article | decision`, by similarity |
| `GET /api/stats` | None | Published decisions by court, by country and by year, plus the total |

```bash
curl -X POST http://localhost:3000/api/ai/ask -H "content-type: application/json" \
  -d '{"question": "Quelles sont les conditions pour avoir la qualité de commerçant ?"}'
```

---

## Run locally

Requirements: Node.js 22, at least 22.12 (see `.nvmrc`; `engine-strict` makes `npm` refuse any other major) and Docker.

```bash
git clone <repo-url> doculex && cd doculex
npm ci
cp .env.example .env          # then fill in the keys (see below)
docker compose up -d          # Postgres 17 + pgvector on port 5433
npm run db:migrate
npm run dev                   # http://localhost:3000/api/health
```

Upload a document:

```bash
curl -X POST http://localhost:3000/api/documents/upload \
  -H "x-api-key: $ADMIN_API_KEY" \
  -F "title=Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial général" \
  -F "language=fr" -F "actCode=AUDCG" -F "actVersion=2010" \
  -F "file=@./ohada-acte-uniforme-2010-droit-commercial.pdf"
```

Send the request from a UTF-8 client (Swagger at `/docs` works): Git Bash's `curl` on Windows stores accented titles in the console's code page.

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | e.g. `postgres://doculex:doculex@localhost:5433/doculex` |
| `ANONYMISATION_HMAC_KEY` | Yes | At least 32 characters (`openssl rand -hex 32`). Keys the hashes of anonymised names; never change it while decisions are in review, or their leak check stops matching |
| `ADMIN_API_KEY` | Yes | At least 32 characters. Legacy admin key for the statute routes, until it is replaced by keys from `npm run keys:create -- --role admin --label "…"` |
| `EMBEDDING_MODEL` | Yes | Embedding model id |
| `GEMINI_API_KEY` | Yes | Embeddings, and the last fallback model |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | Yes | Primary and second answer models |
| `LLM_MODEL` | Yes | Primary answer model (Anthropic), e.g. `claude-haiku-5-5` |
| `LLM_2ND_MODEL` | Yes | Second model (OpenAI), used if the primary fails |
| `LLM_FALLBACK_MODEL` | Yes | Last model (Gemini) |
| `MIN_SIMILARITY` | Yes | Layer-1 cutoff; below it `/ask` refuses without calling the LLM (`0.6`) |
| `ASK_MIX` | No | What `/ask` puts in its 5 sources: `statutes` (articles only, the default), `ranked`, `quota`, `quota_floor`, `quota_margin`. The examples set the measured choice, `quota_floor` |
| `ASK_DECISION_FLOOR` | With `quota_floor` | Lowest similarity a decision needs to take a place (`0.65`). The app refuses to start without it |
| `ASK_DECISION_MARGIN` | With `quota_margin` | How far above the best article a decision must score (`0.03` was measured) |
| `ASK_HYBRID` / `ASK_KEYWORD_WEIGHT` | No | `true` ranks articles with keyword search on the question and its translation (one extra call to the cheapest model); default `false`, as measured. Weight of each keyword list, default `0.5` |
| `LLM_PROVIDER` | No | `anthropic` \| `openai` \| `google`, for the health check |
| `NOTIFY_URL` | In production | Where reports on decisions are announced (a plain-text POST; a secret ntfy topic URL works as is). The app refuses to boot in production without it; in development the notice is printed |
| `TRUST_PROXY` | No | Addresses of the proxies in front of the app as it sees them, comma-separated; set in `deploy/docker-compose.prod.yml` (`172.28.50.1`, plus the Next.js container's fixed IP once it exists). Never a subnet. Unset in development |
| `WEB_ORIGIN` | No | The web frontend's exact origin for CORS, e.g. `http://localhost:3001` (no path, no trailing slash, no `*`). Unset: no CORS headers |
| `EMBEDDING_PARALLEL_CALLS` | No | Default `2`, gentle on free-tier rate limits |
| `PORT` | No | Default `3000` |
| `TEST_DATABASE_URL` / `RUN_DB_TESTS` | Tests only | A separate, migrated database for the Postgres integration tests, and `1` to run them. With `RUN_DB_TESTS` and no `TEST_DATABASE_URL`, or the same database as `DATABASE_URL`, the run stops at once with one message |

The model names must match the keys of `src/config/prices.ts`, or `cost_usd` is logged as `null`.

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start with reload |
| `npm test` | Vitest (with `RUN_DB_TESTS=1` and `TEST_DATABASE_URL`, also the Postgres integration tests) |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| `npm run keys:create -- --role reviewer --label "relecteur-1"` · `npm run keys:revoke -- --label "relecteur-1"` | Create a key (shown once), or revoke keys by `--label` or `--prefix`; `--list` shows the active ones. Revoke student keys after each review session |
| `npm run db:generate -- --name=<change>` | New migration from `schema.ts` |
| `npm run db:migrate` | Apply migrations |
| `npm run documents:evaluate-retrieval -- --mode vector` | Retrieval evaluation (`vector` \| `keyword` \| `hybrid`, `--kw-weight`, `--same-lang`) |
| `npm run documents:evaluate-answers` | Answer evaluation through the real `/ask` pipeline (`--ids 1,2`, `--show-all`, `--out file.json`, which keeps each answer's text and detected language, `--mix quota_floor=0.65` to run another mix than `ASK_MIX`). By category and language, with attribution, an avis called a judgment, and noise; every answer citing a decision is printed to read. Calls the LLM: costs money, and writes to `queries` with `source = eval` |
| `npm run ask:evaluate-mix` | Which mix fills `/ask`'s 5 sources best: 17 settings from one embedding per question, then layer 1 at every cutoff from 0.55 to 0.70 (`--detail "<setting>"`, `--out`). Retrieval only, no LLM |
| `npm run ask:evaluate-hybrid` | Vector-only vs hybrid, with and without the question translated, same-language vs cross-language (`--detail`, `--out`). One translation per question: costs a few cents |
| `npm run decisions:split-headnotes` | One-off: moves the Ohadata headnote out of the first section of decisions stored before the chunker knew it; dry run by default, `--apply` writes and re-embeds the two changed chunks |
| `npm run documents:embed-missing` | Embed chunks that have no vector yet |
| `npm run documents:set-act -- --document <uuid> --act AUDCG --version 2010` | Says which act version a statute already uploaded holds, then grades every decision's citations again |
| `npm run decisions:evaluate-anonymisation` | Name detection evaluation on hand-labelled decisions in `eval/persons.local.json` (gitignored: real names): recall of name occurrences for rules only, LLM only and both, plus wrongly hidden and extra mentions (`--ids`, `--out` writes counts only). Calls the LLM: costs money |
| `npm run decisions:ingest -- --dir eval/decisions-pdf` | Uploads a folder of decision PDFs (named by reference, never by party; optional `<name>.json` with known metadata) through the real path and runs the jobs. `--publish-unreviewed` confirms every detected name **unread** and publishes: local benchmark data only, refused in production. Calls the LLM: costs money |
| `npm run decisions:bench-search` | Filtered vector search, measured: recall and Postgres execution time of exact vs HNSW vs over-fetch per filter, which plan ran, `--explain` for the API's real plans; vector vs keyword when `eval/decision-search.json` is labelled. Embeds each question once (cached in `eval/.cache/`) |
| `npm run decisions:redetect-citations -- --case "101/2015"` | Runs citation linking again after a detector or act-table fix (`--id`, repeatable, `--case` or `--all`): rule and LLM links replaced, reviewer links kept, before/after counts printed. Refuses a decision not anonymised yet. Calls the LLM for references with no act: costs money |
| `npm run decisions:evaluate-extraction` | Metadata extraction evaluation on the hand-labelled `eval/decisions.json`: per field correct / missed / invented / wrong (`--ids`, `--judge` to grade subjects y/n, `--out`). Calls the LLM: costs money |

### Tests

837 tests in 47 files, all passing on 30 Nov 2026 with the Postgres suites included (none skipped). The areas below counted the first 697; the last row is what `/ask` with decisions added. The LLM and the embedding provider are always mocked; only the eval scripts call them for real.

| Area | Tests | Covers |
| --- | --- | --- |
| Statutes and `/ask` | 118 | Chunker (38: headings, out-of-order blocks, page ranges, headers, page breaks, hyphens decided by the document, section paths, splits); search (16, 7 against real pgvector); the ask pipeline (13: every `stopped_at` path, the source tag); the fallback chain (9: one deadline under fake timers, every attempt's error kept and classified); quote verification and cost (11); the `/ask` route (12); upload, delete, health (19) |
| Decisions: upload to links | 238 | Decision chunker (21), upload route and size caps (18); metadata extraction (41, 11 against Postgres: quotes checked, jobs idempotent, unusable output from any model goes to manual entry); anonymisation (75: rules, derived surnames, placeholders, offsets, HMAC, leak check, the job); citations (83: detector with real CCJA wording such as "157-1)", grading, LLM linking, the job) |
| Review, publish, takedown | 75 | Review routes (20) and the PATCH schema (4); against Postgres (36): detection, mentions, publish refused until everything holds, illegal transitions, four eyes, citation links removed/corrected/added with who and when, re-detection refused before anonymisation, embeddings enqueued only after it, and a leak test (no fixture party name in any published response, every `/api` route scanned or exempt with a reason); reports and the takedown breaker (15) |
| Public reads | 64 | Decision search (48, 25 against Postgres: each filter, ranking, drafts never in any result or count, the public decision page); the article page (10); visibility of unpublished decisions in every search (6) |
| Access and platform | 162 | The authorization matrix (132: 17 routes × 7 callers, plus 401/403 before 422, rate limits per IP and per key, and a check that every registered route has a row); API keys (13); CORS and the proxy chain (9); OpenAPI docs (5); `queries.source` (3) |
| Eval helpers | 29 | Answer grading (16), extraction and anonymisation grading (8), search benchmark helpers (5) |
| Config and test setup | 11 | Node version pins agree, `drizzle.config.ts` without a `.env`, the DB-test guard (no `TEST_DATABASE_URL`, or the dev database) |
| `/ask` with decisions (30 Nov) | 140 | The mix strategies on #43's real numbers, one place per decision, layer 1 over both kinds; typed citations; a fake decision quote and a grievance quote dropped (real 191/2015 wording; party zones on the patterns found in the published decisions, fail-closed); a draft at similarity 1.0 never in the prompt (Postgres); `interprets` across versions; `basis`; the Ohadata headnote (detection, chunking, the in-place split with mention offsets); translation (timeout, unusable reply, cost) and hybrid fusion; the eval graders (attribution, avis wording, noise, threshold sweep) |

Locally, the integration tests need their own database (never the dev one: they insert fixtures and rank over every chunk):

```bash
docker exec pgvector-db createdb -U doculex doculex_test
DATABASE_URL=postgres://doculex:doculex@localhost:5433/doculex_test npm run db:migrate
# then in .env: TEST_DATABASE_URL=postgres://doculex:doculex@localhost:5433/doculex_test and RUN_DB_TESTS=1
```

In CI, a `pgvector/pgvector:pg17` service starts empty: every migration is applied from zero, then the whole suite runs, integration tests included.

---

## Project layout

```
src/
  app.ts, server.ts  app wiring; server.ts also starts the pg-boss workers (tests never start one)
  routes/            URL → controller, route schemas (routes/schemas: OpenAPI, examples)
  controllers/       call services, shape responses
  middleware/        requireRole (API keys with roles)
  services/          chunker, documents (ingest), embeddings, search, ask + answer (pipeline, prompt, quote
                     verification), ask-retrieval (two searches, the mix, sources), party-argument (grievance zones),
                     translation, llm (fallback chain, one-shot cheapest call), queries (log), health;
                     decisions, decision-chunker, -extraction, -review, -report, -search, search-all, articles
    anonymisation/   rules, LLM detection, mentions and placeholders, names (HMAC, leak check)
    citations/       act table, detector, grading, LLM linking, database side
  jobs/              pg-boss queue: extract-decision, anonymise-decision, embed-decision, link-citations, notify-report
  config/            env (Zod-validated), prices per model
  db/                Drizzle schema and client
  scripts/           evals (retrieval, answers, mix, hybrid, extraction, anonymisation; graders in lib/),
                     ingest-decisions, redetect-citations, split-headnotes, set-document-act, keys, embed-missing,
                     bench-decision-search, migrate
  utils/             Zod schemas, Zod ↔ Fastify glue, response helpers, error handler
public/              index.html (demo + case-law search), review.html (reviewers)
deploy/              Compose file, nginx, deploy / backup / restore scripts, runbook (deploy/README.md)
drizzle/             SQL migrations 0000–0020 (including the custom pgvector and lexeme_stats ones)
eval/                question sets and labels; PDFs and real names stay local (gitignored)
docs/                data policy (FR), review-session checklist (FR), project documentation
test/                Vitest suites: api/, services/, jobs/, scripts/, config/
```

---

## Next steps

**Code**

- **The weak spots of `/ask` with decisions** (see Results):
  - English case-law questions (5 / 10 cite the decision);
  - an ordonnance's reasoning sits in its `procedure` section, which can't be quoted;
  - only the quotes are checked, not the answer's own sentences: an answer can still state what an unquoted article says (#44) or paraphrase a party;
  - the English grievance markers are untested on real text (every published decision is French).
- **A held-out question set** for the mix and the cutoff, which were tuned on the questions they are scored on.
- **The Next.js frontend**, including the reviewers' write actions (confirming names, fixing citations and publishing still go through the API or Swagger).
- **Act table gaps**: the OHADA Treaty and the CCJA Rules of procedure have no versions yet, so their citations can't link; AUPSRVE 2023 is missing; some in-force dates are unverified.
- **Known chunker limits**: articles printed out of order inherit the section path of the text around them (AUPSRVE arts. 240–244); a hyphen at a line end with no other occurrence in the Act still follows the prefix rule (2 cases in a second copy of the AUPSRVE, none in the ingested Acts).
- Real prices for the two fallback models in `src/config/prices.ts`, and source links from citations to the original PDF.

**Outside the code**

- A domain, HTTPS and the first real deploy; spending caps on every provider before the URL is public.
- The legal review of `docs/politique-donnees.md` (retention periods, transfers to US providers), then a retention job.
- Review sessions with law students, which fill the extraction, anonymisation and linking table above, and 100+ published decisions.
- Labelling `eval/decision-search.json` and the 20 draft case-law questions.

**Not planned:** user accounts, re-ranking models, OCR for scanned PDFs.

---

*DocuLex is a research tool, not legal advice.*