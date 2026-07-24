/**
 * Retrieval System — hybrid vector search with temporal decay, MMR,
 * document diversity, and robust negative rejection.
 *
 * Implements the full retrieval pipeline:
 * 1. Vector similarity search (cosine distance via PGlite/pgvector)
 * 2. Temporal decay re-ranking (exponential decay favoring recent reads)
 * 3. Time-scoped query parsing (extracting date ranges from natural language)
 * 4. Comparative time scope parsing (two date ranges for "X vs Y" queries)
 * 5. "First/earliest" detection (reverse chronological ordering)
 * 6. Maximal Marginal Relevance diversification
 * 7. Document-level diversity guarantee
 * 8. Negative rejection (confidence threshold for "not in history")
 */

import type { SearchResult } from "../storage/pglite-db";

// ─── Temporal Decay ──────────────────────────────────────────────────────

/**
 * Half-life of browsing relevance in seconds (7 days).
 * Documents read 7 days ago get half the temporal weight of documents read now.
 */
const HALF_LIFE_SECONDS = 7 * 24 * 3600;
const DECAY_CONSTANT = Math.log(2) / HALF_LIFE_SECONDS;

/**
 * Apply exponential temporal decay to search results.
 * Final score = similarity * exp(-lambda * delta_t)
 *
 * Documents read recently get a multiplicative boost when semantic
 * similarity is comparable. This prevents obsolete content from
 * outranking recent, equally relevant reads.
 */
export function applyTemporalDecay(
  results: SearchResult[],
  queryTime: Date = new Date()
): Array<SearchResult & { finalScore: number }> {
  return results.map((result) => {
    const capturedAt = new Date(result.captured_at);
    const deltaSeconds = (queryTime.getTime() - capturedAt.getTime()) / 1000;
    const decayFactor = Math.exp(-DECAY_CONSTANT * Math.max(0, deltaSeconds));
    const finalScore = result.similarity * decayFactor;

    return { ...result, finalScore };
  });
}

// ─── Time-Scoped Query Parsing ───────────────────────────────────────────

export interface DateRange {
  from: string; // ISO 8601
  to: string; // ISO 8601
}

/**
 * Extract date range from natural language time expressions in queries.
 * Returns null if no temporal markers are detected.
 *
 * Supports: "today", "yesterday", "this week", "last week",
 * "this month", "last month", "N days ago", "N weeks ago",
 * "past week", "past month", "last N days"
 */
export function parseTimeScope(query: string): DateRange | null {
  const now = new Date();
  const lowerQuery = query.toLowerCase();

  if (lowerQuery.includes("today")) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }

  if (lowerQuery.includes("yesterday")) {
    const start = new Date(now);
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  // "past week" / "this past week" — last 7 days
  if (/past\s+week/.test(lowerQuery)) {
    const start = new Date(now);
    start.setDate(start.getDate() - 7);
    start.setHours(0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }

  if (lowerQuery.includes("this week")) {
    const start = new Date(now);
    start.setDate(start.getDate() - start.getDay());
    start.setHours(0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }

  if (lowerQuery.includes("last week")) {
    const start = new Date(now);
    start.setDate(start.getDate() - start.getDay() - 7);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    end.setHours(23, 59, 59, 999);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  // "past month" — last 30 days
  if (/past\s+month/.test(lowerQuery)) {
    const start = new Date(now);
    start.setDate(start.getDate() - 30);
    start.setHours(0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }

  if (lowerQuery.includes("this month")) {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { from: start.toISOString(), to: now.toISOString() };
  }

  if (lowerQuery.includes("last month")) {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  // Helper to convert word numbers like "ten" to digits
  const textToNum = (text: string): number => {
    const wordMap: Record<string, number> = {
      'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 
      'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10
    };
    return wordMap[text] !== undefined ? wordMap[text] : parseInt(text, 10);
  };

  // "last N days/hours/minutes" pattern
  const lastNMatch = lowerQuery.match(/last\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|hours?|min(?:ute|ite)?s?)/);
  if (lastNMatch) {
    const num = textToNum(lastNMatch[1]);
    const unit = lastNMatch[2];
    const start = new Date(now);
    if (unit.startsWith('day')) {
      start.setDate(start.getDate() - num);
      start.setHours(0, 0, 0, 0);
    } else if (unit.startsWith('hour')) {
      start.setHours(start.getHours() - num);
    } else if (unit.startsWith('min')) {
      start.setMinutes(start.getMinutes() - num);
    }
    return { from: start.toISOString(), to: now.toISOString() };
  }

  // "N weeks/days/hours/minutes ago" pattern
  const agoMatch = lowerQuery.match(/(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(weeks?|days?|hours?|min(?:ute|ite)?s?)\s+ago/);
  if (agoMatch) {
    const num = textToNum(agoMatch[1]);
    const unit = agoMatch[2];
    const start = new Date(now);
    if (unit.startsWith('week')) {
      start.setDate(start.getDate() - num * 7);
      start.setHours(0, 0, 0, 0);
    } else if (unit.startsWith('day')) {
      start.setDate(start.getDate() - num);
      start.setHours(0, 0, 0, 0);
    } else if (unit.startsWith('hour')) {
      start.setHours(start.getHours() - num);
    } else if (unit.startsWith('min')) {
      start.setMinutes(start.getMinutes() - num);
    }
    return { from: start.toISOString(), to: now.toISOString() };
  }

  return null;
}

// ─── Comparative Time Scope ──────────────────────────────────────────────

export interface ComparativeTimeScope {
  rangeA: DateRange;
  rangeB: DateRange;
  labelA: string; // e.g. "last week"
  labelB: string; // e.g. "this week"
}

/**
 * Detect comparative time queries like "last week vs this week" or
 * "yesterday compared to today". Returns two date ranges if a
 * comparative pattern is found, null otherwise.
 */
export function parseComparativeTimeScope(
  query: string
): ComparativeTimeScope | null {
  const lowerQuery = query.toLowerCase();

  // Find the comparator
  const splitMatch = lowerQuery.match(/\s+(vs\.?|versus|compared\s+to|and|or)\s+/i);
  if (!splitMatch) return null;

  // Split into two halves
  const parts = lowerQuery.split(splitMatch[0]);
  if (parts.length !== 2) return null;

  const partA = parts[0].trim();
  const partB = parts[1].trim();

  const rangeA = parseTimeScope(partA);
  const rangeB = parseTimeScope(partB);

  // Both halves must contain a valid time scope
  if (!rangeA || !rangeB) return null;

  // Provide a label for the LLM to differentiate
  const labelA = partA.length > 30 ? "Period A" : partA;
  const labelB = partB.length > 30 ? "Period B" : partB;

  return { rangeA, rangeB, labelA, labelB };
}

// ─── "First / Earliest" Detection ───────────────────────────────────────

/**
 * Detect if the user is asking for the first/earliest/oldest result.
 * This flips the sort order from DESC (newest first) to ASC (oldest first).
 */
export function wantsEarliestFirst(query: string): boolean {
  return /\b(first|earliest|oldest|original|initially)\b/i.test(query);
}

// ─── Maximal Marginal Relevance ──────────────────────────────────────────

/**
 * Compute cosine similarity between two embedding vectors.
 * Both vectors are assumed to be L2-normalized.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Apply Maximal Marginal Relevance to select a diverse subset of results.
 *
 * MMR balances relevance (similarity to query) and diversity (dissimilarity
 * to already-selected results). This prevents returning 5 chunks from the
 * same page when the user needs cross-document synthesis.
 *
 * @param results - Candidate results with similarity scores.
 * @param embeddings - Embedding vectors for each candidate (parallel array).
 * @param topN - Number of results to select.
 * @param lambda - Tradeoff parameter: 1.0 = pure relevance, 0.0 = pure diversity.
 */
export function applyMMR(
  results: Array<SearchResult & { finalScore: number }>,
  embeddings: number[][],
  topN: number = 5,
  lambda: number = 0.5
): Array<SearchResult & { finalScore: number }> {
  if (results.length <= topN) return results;

  const selected: number[] = [];
  const candidates = new Set(results.map((_, i) => i));

  // Greedily select top-N by MMR score
  for (let step = 0; step < topN; step++) {
    let bestIndex = -1;
    let bestMMR = -Infinity;

    for (const i of candidates) {
      const relevance = results[i].finalScore;

      // Max similarity to any already-selected result
      let maxSimToSelected = 0;
      for (const j of selected) {
        const sim = cosineSimilarity(embeddings[i], embeddings[j]);
        maxSimToSelected = Math.max(maxSimToSelected, sim);
      }

      const mmrScore =
        lambda * relevance - (1 - lambda) * maxSimToSelected;

      if (mmrScore > bestMMR) {
        bestMMR = mmrScore;
        bestIndex = i;
      }
    }

    if (bestIndex >= 0) {
      selected.push(bestIndex);
      candidates.delete(bestIndex);
    }
  }

  return selected.map((i) => results[i]);
}

// ─── Document-Level Diversity ────────────────────────────────────────────

/**
 * Ensure the top-N results include at least `minDocs` unique source
 * documents. If the naive top-N is dominated by one document,
 * swap in the highest-scoring chunk from an underrepresented document.
 *
 * This is a lighter alternative to full MMR that doesn't require
 * chunk embeddings — it only uses the source_url to enforce diversity.
 *
 * @param results - Results sorted by finalScore DESC.
 * @param topN - Number of results to return.
 * @param minDocs - Minimum number of unique source documents to include.
 */
export function ensureDocumentDiversity(
  results: Array<SearchResult & { finalScore: number }>,
  topN: number = 5,
  minDocs: number = 3
): Array<SearchResult & { finalScore: number }> {
  if (results.length <= topN) return results;

  // Collect unique documents from the full candidate set
  const uniqueDocs = new Set(results.map((r) => r.source_url));
  if (uniqueDocs.size <= 1) {
    // Only one document in the entire result set — can't diversify
    return results.slice(0, topN);
  }

  const selected: Array<SearchResult & { finalScore: number }> = [];
  const selectedUrls = new Map<string, number>(); // url → count
  const used = new Set<number>();

  // Pass 1: Greedily pick the best result per unique document
  // until we have minDocs unique docs or run out of candidates
  for (const result of results) {
    if (selected.length >= minDocs) break;
    if (!selectedUrls.has(result.source_url)) {
      selected.push(result);
      selectedUrls.set(result.source_url, 1);
      used.add(results.indexOf(result));
    }
  }

  // Pass 2: Fill remaining slots with the highest-scoring unused results
  for (const [idx, result] of results.entries()) {
    if (selected.length >= topN) break;
    if (!used.has(idx)) {
      selected.push(result);
      used.add(idx);
    }
  }

  // Re-sort by finalScore DESC to maintain relevance ordering
  selected.sort((a, b) => b.finalScore - a.finalScore);

  return selected;
}

// ─── Negative Rejection ──────────────────────────────────────────────────

/**
 * Minimum cosine similarity threshold for considering a result relevant.
 * If no result exceeds this threshold, the system returns "Not in your history."
 *
 * Set at 0.25 — high enough to reject adjacent-topic false positives
 * (e.g., asking about "Vue" when only "React" is indexed) but low
 * enough to avoid false negatives on legitimate but loosely worded queries.
 */
const RELEVANCE_THRESHOLD = 0.25;

/**
 * Similarity "gap" threshold — if the top result is only marginally
 * above RELEVANCE_THRESHOLD, it's likely a near-miss rather than
 * a genuine match. We apply extra scrutiny in this zone.
 */
const MARGINAL_ZONE = 0.30;

/**
 * Determine if the search results indicate the query topic is absent
 * from the user's browsing history.
 *
 * Returns true if the system should respond with "Not in your history."
 *
 * Two-pass check:
 * 1. Hard reject: max similarity < RELEVANCE_THRESHOLD
 * 2. Marginal reject: max similarity is in [THRESHOLD, MARGINAL_ZONE]
 *    AND fewer than 2 results are above the threshold (weak signal)
 */
export function shouldRejectAsAbsent(results: SearchResult[]): boolean {
  if (results.length === 0) return true;

  const maxSimilarity = Math.max(...results.map((r) => r.similarity));

  // Hard reject: nothing relevant at all
  if (maxSimilarity < RELEVANCE_THRESHOLD) return true;

  // Marginal check: if the top result is barely above threshold
  // and there's only 1 result crossing it, be skeptical
  if (maxSimilarity < MARGINAL_ZONE) {
    const aboveThreshold = results.filter(
      (r) => r.similarity >= RELEVANCE_THRESHOLD
    ).length;
    if (aboveThreshold < 2) return true;
  }

  return false;
}
