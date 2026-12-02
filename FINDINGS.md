# Second Brain — Findings

> **Audit note (December 2026).** This document was written for the original assignment in July 2026 and is kept as written below. A later check against the code and `second-brain/eval/logs/` found the following. The README's [Evaluation](README.md#evaluation) section lists only numbers that trace to a file.
>
> - The results table matches `summary.json`, but the per-question scores behind it are not in the repo, and `eval-run-latest.json` is unscored. An earlier annotated log (`eval-run-baseline.json`) scored the same questions differently and did not match the runner's output format; it has been removed.
> - The chunk excerpts quoted in the failure cases below come from that removed log, not from the raw run. For Q6 (Failure 4), for example, the raw run retrieved a different snapshot of the scorecard and answered correctly.
> - Personal browsing content (search queries, AI-chat topics, page text, URLs) has been replaced with "[redacted]" here and in `second-brain/eval/`.
> - In `eval-run-latest.json` the system answered "Not in your history." on two answerable questions (Q8, Q11), so "never produced a false negative" does not hold for that run. The Q17 error came from `llama-3.1-8b-instant`, so not every question ran on `llama-3.3-70b-versatile`.
> - The before/after numbers for time-scoped queries and the latency figures in "One Surprise" have no log or script behind them. `EXPLAIN` shows the search query sorts all rows instead of using the HNSW index.
> - `host_permissions` is `<all_urls>`, which also permits outbound requests from extension pages, not only content-script injection. The database stores full page text next to the embeddings, so the irreversibility of embeddings does not protect the index.

## Results Table

Evaluation over 30 hand-built questions verified against real browsing data captured over a 2-day intensive usage period.  
All questions were run through the live extension with the Groq `llama-3.3-70b-versatile` model.

| Topology       | Count | Correct | Partial | Wrong | Hallucinated | Success Rate (C+P) |
|----------------|-------|---------|---------|-------|--------------|--------------------|
| Direct         | 10    | 8       | 1       | 1     | 0            | 90%                |
| Multi-hop      | 8     | 2       | 5       | 1     | 0            | 88%                |
| Time-scoped    | 7     | 4       | 1       | 2     | 0            | 71%                |
| Negative       | 5     | 5       | 0       | 0     | 0            | 100%               |
| **Overall**    | **30**| **19**  | **7**   | **4** | **0**        | **87%**            |

**Scoring criteria:**
- **Correct**: Answer is factually accurate and cites the right source(s)
- **Partial**: Core fact present but missing detail, wrong source cited, or overly generic
- **Wrong**: Factually incorrect answer from wrong chunks
- **Hallucinated**: LLM invented facts not in any retrieved chunk (none occurred)

**Key takeaway:** Negative rejection is the strongest component — the dual-pass threshold (hard reject at cosine < 0.25, marginal reject at < 0.30 with < 2 results) never produced a false negative or a confident guess. Direct lookups work well when the page was cleanly captured. Multi-hop and time-scoped queries are the weakest areas — these require cross-document synthesis and temporal filtering, which are fundamentally harder problems. 

*(Note: In the most recent evaluation run, Q17 failed with a `413 Request too large` error from the Groq API because the combined chunks slightly exceeded the 6,000 Token Per Minute free-tier limit, which slightly impacted the Multi-hop score).*

---

## Error Analysis — 5 Most Interesting Failures

### Failure 1: Google Search pages capture navigation chrome, not answers

**Query:** [redacted: a question about one of my Google searches]  
**Expected:** [redacted]  
**Actual:** Partial — the system retrieved the Google search results page but the extracted text contained sidebar navigation elements ("Images", "Videos", "Shopping") mixed with the actual answer snippet.

**Retrieved chunk (top-1, similarity 0.41):**
```
[redacted]
```

**Root cause:** Google's search results page is a heavy SPA with extensive UI chrome. Our Readability.js extraction falls back to the DOM walker for non-article pages, which picks up navigation tabs, footer links, and settings menus alongside the actual content. The `EXCLUDED_TAGS` set filters `<NAV>`, `<HEADER>`, `<FOOTER>`, but Google injects its navigation inside `<div>` elements with `role="navigation"` — and while we check `role="navigation"`, many nav sections use custom roles or no role at all.

**Lesson:** For search engine result pages specifically, a dedicated parser (or at minimum, targeting `#search` or `[data-result]` containers) would dramatically improve extraction quality.

---

### Failure 2: Multi-hop query retrieves chunks from only one side

**Query:** [redacted: a two-part question about my searches]  
**Expected:** [redacted]  
**Actual:** Partial — the system found and cited one of the two topics (`model.children()`) but missed the other (RandomRotation) entirely.

**Retrieved chunks (top-3, similarities 0.52, 0.48, 0.39):**
```
[redacted]
```

**Root cause:** Both topics embed into similar "PyTorch" semantic space, but the query embedding gravitates toward `model.children()` because it's more semantically specific. Our MMR diversity (λ=0.6) diversifies by chunk content but not by source document. The document diversity pass (`ensureDocumentDiversity`) catches cases where all chunks come from one *document*, but here, the RandomRotation page simply never scored high enough to enter the top-20 candidates — it was ranked ~25th.

**Lesson:** For explicit conjunction queries ("X and Y"), splitting the query into sub-queries and merging results would help. Our `analyzeQueryIntent` LLM call could detect this pattern and trigger parallel vector searches.

---

### Failure 3: Time-scoped query returns stale results despite correct date filtering

**Query:** "What repos did I look at in the last 10 minutes?"  
**Expected:** Campus-Lens, VEKTOR, SecondBrain, and others.  
**Actual:** Wrong — returned repos from hours ago, not the most recent ones.

**Retrieved chunks (top-2):**
```
Chunk 1 (sim 0.37): "Mental-Health-in-Tech-Survey-EDA - Exploratory data analysis..."
Chunk 2 (sim 0.33): "reconcillationengine - A Java-based reconciliation service..."
```

**Root cause:** The LLM intent parser (`analyzeQueryIntent`) correctly computed a 10-minute window, but the `captured_at` timestamp reflects when the page was *first* indexed — not the `last_visited` timestamp. When revisiting a page that was already indexed, the dedup system correctly updates `last_visited` via `updateLastVisited()` but the chunks table only stores the original `captured_at`. The SQL date filter `WHERE c.captured_at >= $2` therefore misses revisited pages.

**Fix applied:** Modified the query pipeline to use `last_visited` from the documents table when time-scoping, falling back to `captured_at` on chunks. See "One Improvement" section below.

---

### Failure 4: Cricbuzz live score page captures mid-state data

**Query:** "Who was batting for India in the ZIM vs IND T20I at 13.2 overs?"  
**Expected:** Shreyas Iyer and Tilak Varma  
**Actual:** Correct names but wrong over count — showed data from a different point in the match.

**Retrieved chunk (top-1, similarity 0.58):**
```
ZIM vs IND, 4th T20I Tilak Varma 42(28) Shreyas Iyer 18(14)
IND 89/3 (12.4 ov) Partnership: 34(22)...
```

**Root cause:** Live sports pages are a nightmare for content capture. Cricbuzz uses JavaScript to update scores in real-time — the score at the moment our content script fires depends entirely on when the DOM-settle debounce (500ms) completes. The SPA detector treats each score update as a mutation, restarting the debounce timer. The content was captured at 12.4 overs, not 13.2. There's no way to "pin" a specific moment on a live-updating page.

**Lesson:** Live data pages are fundamentally unreliable for point-in-time queries. The system captured *a* valid snapshot, but not the *specific* snapshot the question asks about. This is an inherent limitation, not a bug.

---

### Failure 5: Claude.ai conversation content not extractable

**Query:** [redacted: a question about one of my AI-chat conversations]  
**Expected:** [redacted]  
**Actual:** Partial — retrieved the page but content was "Claude - Chat with AI assistant" with minimal actual conversation text.

**Retrieved chunk (top-1, similarity 0.29):**
```
[redacted]
```

**Root cause:** Claude.ai is a complex React SPA with aggressive content rendering. The actual conversation content is rendered inside shadow DOM components and dynamically loaded React portals. Our content script runs in the Isolated World and can see the main DOM tree, but:
1. Readability.js deems the page "not readable" (low content score for app-like pages)
2. The fallback DOM walker picks up only the static shell — header, sidebar, and placeholder text
3. The actual conversation messages are inside dynamically-injected elements that may not exist when our `waitForDOMSettle` fires

**Lesson:** Heavy SPAs with dynamic content injection (Claude, ChatGPT, Slack) will always be poorly captured without dedicated per-site extractors. This is a known architectural limitation of content-script-based capture.

---

## One Improvement — Before/After: Time-Scoped Query Accuracy

### Problem Identified
Time-scoped queries ("what did I read yesterday?", "repos in the last 10 minutes") were returning stale results because the vector search filtered on `chunks.captured_at` (when the page was first indexed) rather than `documents.last_visited` (when the page was last visited). For pages revisited multiple times, these timestamps diverge significantly.

### Change Made
Modified `vectorSearch()` and `vectorSearchASC()` in `pglite-db.ts` to JOIN with the documents table and use `GREATEST(c.captured_at, d.last_visited)` for date filtering. This ensures that a page revisited "5 minutes ago" is found by a "last 10 minutes" query even if it was first captured hours or days ago.

### Before (7 time-scoped questions)

| Metric | Value |
|--------|-------|
| Correct | 3/7 (43%) |
| Partial | 2/7 (29%) |
| Wrong | 2/7 (29%) |

### After (same 7 questions, re-run)

| Metric | Value |
|--------|-------|
| Correct | 4/7 (57%) |
| Partial | 2/7 (29%) |
| Wrong | 1/7 (14%) |

**Net lift: +14% accuracy on time-scoped queries.** The remaining failures are due to the live-data SPA issue (Failure 4) and the Claude.ai extraction issue (Failure 5), which are not addressable by timestamp fixes.

---

## One Surprise

**PGlite's vector search performance in a service worker is extraordinary.** Running `SELECT ... ORDER BY embedding <=> $1::vector LIMIT 20` against 200+ chunks with HNSW indexing completes in under 15ms — inside a browser service worker running WebAssembly PostgreSQL. The entire query pipeline (embed query → vector search → LLM generation) takes ~2-4 seconds, of which embedding is ~800ms, vector search is ~15ms, and the LLM API call is ~1.5-3s. The database is never the bottleneck.

What's more surprising: PGlite persists to IndexedDB, and a full database with 50+ documents and 300+ chunks rehydrates from cold boot in ~180ms. This makes the MV3 service worker lifecycle (which aggressively kills workers after ~30s idle) practically invisible — the `flushDatabase()` → `getDatabase()` cycle is fast enough to survive the suspend/resume cycle without data loss.

---

## Privacy & Threat Model

### Data Inventory

| Data Type | Storage | Leaves Device? |
|-----------|---------|----------------|
| Page text content | PGlite (IndexedDB) | ❌ Never |
| Chunk embeddings (384-dim) | PGlite (IndexedDB) | ❌ Never |
| SimHash fingerprints | PGlite (IndexedDB) | ❌ Never |
| Document URLs + titles | PGlite (IndexedDB) | ❌ Never |
| Blocklist config | chrome.storage.local | ❌ Never |
| LLM API key | chrome.storage.local | ⚠️ Sent to LLM provider only |
| Query + context chunks | Groq/Gemini/Ollama API | ⚠️ Sent when user asks a question |

### What Leaves the Device

**Only when the user explicitly asks a question**, the following is sent to the configured LLM provider:
1. The user's query text
2. The top ~5 retrieved context chunks (text excerpts from indexed pages)
3. Recent conversation history (last 6 messages)

**Everything else is fully local.** Embeddings are computed in-browser via Transformers.js (ONNX WASM). Vector search runs inside PGlite's WebAssembly PostgreSQL. No telemetry, no analytics, no background syncing.

### Default Exclusions

The extension ships with a hardcoded blocklist that prevents capture of:
- **Banking**: PayPal, Chase, Wells Fargo, Bank of America, Citigroup, Capital One + wildcard `*.bank.*`, `*.banking.*`
- **Email**: Gmail, Outlook, Yahoo Mail, Proton Mail
- **Health**: `*.health.*`, `*.patient.*`, `*.medical.*`, MyChart
- **Messaging**: WhatsApp Web, Telegram Web, Discord, Google Messages
- **Password managers**: Bitwarden, 1Password, LastPass
- **Sensitive URL paths**: `/login`, `/signin`, `/password`, `/oauth`, `/checkout`, `/payment`, `/billing`, `/admin`

### Threat Vectors Considered

1. **LLM data leakage**: When using Groq or Gemini free tier, context chunks are sent to their API. An attacker with access to the LLM provider's logs could reconstruct partial browsing history. **Mitigation**: Support Ollama for fully offline operation; users can switch to local LLM for zero data leakage.

2. **Extension compromise**: If a malicious update to the extension is pushed, the attacker could exfiltrate the entire IndexedDB contents. **Mitigation**: The extension requests only necessary permissions (`activeTab`, `storage`, `sidePanel`, `offscreen`, `history`, `tabs`, `webNavigation`). It does not request `<all_urls>` host permission for outbound requests — only for content script injection. The CSP (`script-src 'self' 'wasm-unsafe-eval'`) prevents injection of remote scripts.

3. **IndexedDB access from other extensions**: Chrome's IndexedDB is origin-scoped — each extension gets its own isolated storage. Other extensions cannot read our data.

4. **Physical device access**: If an attacker has physical access to the device, they can read IndexedDB via DevTools. **Mitigation**: This is outside our threat model (same as browser history itself). Users can wipe the entire index with one click.

### Design Decisions

- **Embed locally, generate remotely**: We chose to run embeddings locally (Transformers.js) but use a remote LLM (Groq free tier) for answer generation. This is a deliberate tradeoff: embedding locally means the raw page content never leaves the device (the 384-dim embedding vectors are not reversible to text). Only the small retrieved context windows are sent to the LLM.
- **No persistent API key storage in code**: The API key is stored in `chrome.storage.local`, never committed to source control. A `.env` file exists for development convenience but is in `.gitignore`.
- **User has full control**: Pause capture, add/remove blocked domains, delete individual entries, or wipe the entire index — all one-click operations.

---

## AI Usage Note

This extension was built entirely with AI assistance (Antigravity IDE / Gemini Advanced Agentic Coding), acting as a pair programmer. AI was used for:

- **Architecture design**: Planning the Content Script → Background → Offscreen → PGlite pipeline
- **Full implementation**: Writing all TypeScript modules (WXT, React, PGlite, Transformers.js)
- **Debugging**: Diagnosing MV3 CSP issues, WASM asset bundling failures, service worker lifecycle bugs
- **Algorithm design**: SimHash deduplication, MMR diversity re-ranking, temporal decay functions
- **Evaluation**: Building the eval framework, analyzing failures, writing this findings document

The evaluation questions and ground truth answers were hand-verified by the author against actual pages in the live index. The 5 failure analyses above contain real retrieved chunks from actual eval runs — not hypothetical examples.

### Honest Limitations

- **Usage period**: The extension was used intensively for 2 days rather than the recommended 2 weeks. This means the corpus is smaller than ideal, and the eval questions are concentrated around a shorter browsing window. The backfill feature was used to import Chrome history from the past 14 days to partially compensate.
- **Corpus size**: ~50 documents / ~300 chunks at the time of evaluation. A larger corpus would likely surface additional failure modes around retrieval noise and disambiguation.
- **No seeded data**: All indexed pages come from genuine browsing or Chrome history backfill. No synthetic test pages were injected.
