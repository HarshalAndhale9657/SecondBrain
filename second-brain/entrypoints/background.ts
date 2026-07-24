/**
 * Background Service Worker — central event router and control plane.
 *
 * Responsibilities:
 * 1. Receive captured pages from Content Scripts
 * 2. Run SimHash deduplication against existing index
 * 3. Route unique content to Offscreen Document for embedding
 * 4. Store documents and chunks in PGlite
 * 5. Handle queries from the Side Panel (retrieval + generation)
 * 6. Manage Offscreen Document lifecycle
 * 7. Handle backfill requests
 */

import {
  computeSimHash,
  hammingDistance,
  splitSimHash,
  joinSimHash,
  classifyDuplicate,
  DedupAction,
} from "@/lib/dedup/simhash";
import { chunkText } from "@/lib/embedding/chunker";
import {
  insertDocument,
  insertChunk,
  updateLastVisited,
  getAllSimHashes,
  getAllDocuments,
  getIndexStats,
  deleteDocument,
  wipeDatabase,
  vectorSearch,
  vectorSearchASC,
  flagNearDuplicate,
  flushDatabase,
} from "@/lib/storage/pglite-db";
import { isUrlBlocked, togglePause, isPaused, loadBlocklistConfig, blockDomain, unblockDomain } from "@/lib/privacy/blocklist";
import { generateAnswer, generateConversationalResponse, rewriteQueryWithLLM, loadLLMConfig, saveLLMConfig, analyzeQueryIntent } from "@/lib/generation/llm-client";
import {
  applyTemporalDecay,
  parseTimeScope,
  parseComparativeTimeScope,
  wantsEarliestFirst,
  ensureDocumentDiversity,
  shouldRejectAsAbsent,
  applyMMR,
} from "@/lib/retrieval/search";
import { classifyIntent, Intent } from "@/lib/retrieval/intent-classifier";
import { cleanUrl } from "@/lib/capture/url-cleaner";
import type { ExtensionMessage } from "@/lib/messages";

export default defineBackground(() => {
  // ─── Constants ────────────────────────────────────────────────────────

  const EMBEDDING_TIMEOUT_MS = 90_000;
  const EMBEDDING_MAX_RETRIES = 2;
  const EMBEDDING_RETRY_DELAY_MS = 3_000;

  // ─── Offscreen Document Management ─────────────────────────────────

  let offscreenReady = false;

  /**
   * Ensure the Offscreen Document is alive.
   * Clears stale flag and re-creates if Chrome destroyed it.
   */
  async function ensureOffscreenDocument(): Promise<void> {
    // Always verify via Chrome API — never trust the in-memory flag alone
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });

    if (existingContexts.length > 0) {
      offscreenReady = true;
      return;
    }

    // Flag was stale — Chrome killed the document. Reset and recreate.
    offscreenReady = false;

    try {
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL("/offscreen.html"),
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification: "Run Transformers.js embedding model via WASM",
      });
      offscreenReady = true;
    } catch (err: unknown) {
      // If another call already created it (race condition), that's fine
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("Only a single offscreen")) {
        throw err;
      }
      offscreenReady = true;
    }
  }

  /**
   * Send texts to the Offscreen Document for embedding and wait for results.
   * Includes timeout and retry logic for robustness.
   */
  async function requestEmbeddings(
    texts: string[],
    retryCount: number = 0
  ): Promise<number[][]> {
    await ensureOffscreenDocument();

    const requestId = crypto.randomUUID();

    return new Promise<number[][]>((resolve, reject) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout>;

      const handler = (message: ExtensionMessage) => {
        if (
          message.type === "EMBED_RESPONSE" &&
          (message as any).payload.requestId === requestId
        ) {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          chrome.runtime.onMessage.removeListener(handler);

          const payload = (message as any).payload;
          if (payload.error) {
            reject(new Error(payload.error));
          } else {
            resolve(payload.embeddings);
          }
        }
      };

      chrome.runtime.onMessage.addListener(handler);

      chrome.runtime.sendMessage({
        type: "EMBED_TEXT",
        payload: { requestId, texts },
      });

      timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        chrome.runtime.onMessage.removeListener(handler);

        // Retry with backoff
        if (retryCount < EMBEDDING_MAX_RETRIES) {
          const delay = EMBEDDING_RETRY_DELAY_MS * Math.pow(2, retryCount);
          console.warn(
            `[SecondBrain] Embedding timeout, retrying in ${delay}ms (attempt ${retryCount + 1}/${EMBEDDING_MAX_RETRIES})`
          );
          // Reset offscreen flag so it gets re-checked on retry
          offscreenReady = false;
          setTimeout(() => {
            requestEmbeddings(texts, retryCount + 1)
              .then(resolve)
              .catch(reject);
          }, delay);
        } else {
          reject(new Error("Embedding request timed out after retries"));
        }
      }, EMBEDDING_TIMEOUT_MS);
    });
  }

  // ─── Page Capture Pipeline ─────────────────────────────────────────

  async function processCapture(
    url: string,
    title: string,
    textContent: string,
    excerpt: string,
    byline: string | null,
    capturedAt: string,
    isBackfill: boolean = false
  ): Promise<void> {
    // Check blocklist
    const blocked = await isUrlBlocked(url);
    if (blocked) {
      console.debug("[SecondBrain] Blocked:", url);
      return;
    }

    // Compute SimHash for dedup
    const simhash = computeSimHash(textContent);
    const { hi, lo } = splitSimHash(simhash);

    // Compare against existing documents
    const existingHashes = await getAllSimHashes();
    let dedupAction: string = DedupAction.DISTINCT;
    let matchedDocId: number | null = null;

    for (const existing of existingHashes) {
      const existingHash = joinSimHash(existing.simhash_hi, existing.simhash_lo);
      const distance = hammingDistance(simhash, existingHash);
      const action = classifyDuplicate(distance);

      if (action === DedupAction.IDENTICAL) {
        dedupAction = DedupAction.IDENTICAL;
        matchedDocId = existing.doc_id;
        break;
      }

      if (action === DedupAction.NEAR_DUPLICATE && dedupAction === DedupAction.DISTINCT) {
        dedupAction = DedupAction.NEAR_DUPLICATE;
        matchedDocId = existing.doc_id;
      }
    }

    // Handle dedup decision
    if (dedupAction === DedupAction.IDENTICAL && matchedDocId !== null) {
      // Exact duplicate: just update timestamp
      await updateLastVisited(matchedDocId);
      await flushDatabase();
      console.debug("[SecondBrain] Duplicate detected, updated timestamp:", url);
      return;
    }

    // Insert the document
    const docId = await insertDocument(
      url,
      title,
      textContent,
      excerpt,
      byline,
      hi,
      lo,
      capturedAt,
      isBackfill
    );

    if (dedupAction === DedupAction.NEAR_DUPLICATE && matchedDocId !== null) {
      // Near-duplicate: store but flag for retrieval collapse
      await flagNearDuplicate(docId, matchedDocId);
      console.debug("[SecondBrain] Near-duplicate flagged:", url);
    }

    // Chunk the text
    const chunks = chunkText(textContent, url, title, capturedAt);

    if (chunks.length === 0) {
      console.debug("[SecondBrain] No chunks produced:", url);
      return;
    }

    // Request embeddings from Offscreen Document
    const chunkTexts = chunks.map((c) => c.text);

    try {
      const embeddings = await requestEmbeddings(chunkTexts);

      // Store chunks with embeddings
      for (let i = 0; i < chunks.length; i++) {
        await insertChunk(
          docId,
          chunks[i].metadata.chunkIndex,
          chunks[i].text,
          new Float32Array(embeddings[i]),
          chunks[i].metadata.sourceUrl,
          chunks[i].metadata.documentTitle,
          chunks[i].metadata.capturedAt
        );
      }

      // Flush DB to IndexedDB — critical for persistence.
      // Chrome kills service workers after ~30s idle without
      // any cleanup event, so we must sync after every write batch.
      await flushDatabase();

      console.debug(
        `[SecondBrain] Indexed ${chunks.length} chunks from: ${url}`
      );
    } catch (err) {
      console.error("[SecondBrain] Embedding failed:", err);
    }
  }

  // ─── Query Pipeline ────────────────────────────────────────────────

  /**
   * Cached retrieval context from the last successful search.
   * Used to provide context for follow-up queries without re-running
   * the expensive vector search pipeline.
   */
  let lastRetrievalContext: Array<{
    text: string;
    sourceUrl: string;
    documentTitle: string;
    capturedAt: string;
  }> = [];

  /**
   * Get the active tab's URL and title. Optionally checks if the page
   * is already in the index to provide richer context.
   */
  async function getActiveTabContext(): Promise<{
    url: string;
    title: string;
    textContent?: string;
  } | null> {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.url || !tab.title) return null;

      // Check if this URL is already indexed
      const docs = await getAllDocuments();
      const cleanedUrl = cleanUrl(tab.url);
      const indexedDoc = docs.find((doc) => cleanUrl(doc.url) === cleanedUrl);

      return {
        url: tab.url,
        title: tab.title,
        textContent: indexedDoc?.text_content,
      };
    } catch {
      return null;
    }
  }

  /**
   * Handle an active tab query — the user is asking about their current page
   * or what they're currently doing. Combines the active tab's info with
   * a few recent pages for broader context.
   */
  async function handleActiveTabQuery(
    query: string,
    requestId: string,
    conversationHistory: Array<{ role: string; content: string }>
  ): Promise<void> {
    const tabContext = await getActiveTabContext();

    if (!tabContext) {
      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: "I can't access your current tab. Make sure you have a page open.",
          citations: [],
          retrievedChunks: [],
          isNegative: true,
        },
      });
      return;
    }

    // Build context from the active tab
    const contextChunks: Array<{
      text: string;
      sourceUrl: string;
      documentTitle: string;
      capturedAt: string;
    }> = [];

    if (tabContext.textContent) {
      // Page is indexed — use full content (truncated for LLM)
      const truncatedText = tabContext.textContent.slice(0, 4000);
      contextChunks.push({
        text: `[CURRENTLY VIEWING]\n${truncatedText}`,
        sourceUrl: tabContext.url,
        documentTitle: tabContext.title,
        capturedAt: new Date().toISOString(),
      });
    } else {
      // Page is not indexed — use just the title/URL as lightweight context
      contextChunks.push({
        text: `[CURRENTLY VIEWING]\nPage title: ${tabContext.title}\nURL: ${tabContext.url}`,
        sourceUrl: tabContext.url,
        documentTitle: tabContext.title,
        capturedAt: new Date().toISOString(),
      });
    }

    // Also include a few recent documents for "what am I doing" context
    try {
      const docs = await getAllDocuments();
      const recentDocs = docs
        .filter((doc) => cleanUrl(doc.url) !== cleanUrl(tabContext.url)) // Exclude current tab
        .slice(0, 3);

      for (const doc of recentDocs) {
        contextChunks.push({
          text: `[RECENTLY VISITED]\nPage title: ${doc.title}\nURL: ${doc.url}\nLast visited: ${new Date(doc.last_visited).toLocaleString()}`,
          sourceUrl: doc.url,
          documentTitle: doc.title,
          capturedAt: doc.last_visited,
        });
      }
    } catch {
      // Non-critical — proceed with just the active tab context
    }

    // Cache the context for follow-ups
    lastRetrievalContext = contextChunks;

    try {
      const response = await generateAnswer({
        query,
        contextChunks,
        conversationHistory,
      });

      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: response.answer,
          citations: response.citations,
          retrievedChunks: contextChunks.map((c) => ({
            text: c.text.slice(0, 200),
            sourceUrl: c.sourceUrl,
            similarity: 1.0,
          })),
          isNegative: false,
        },
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: "",
          citations: [],
          retrievedChunks: [],
          isNegative: false,
          error: errorMessage,
        },
      });
    }
  }

  /**
   * Handle a chitchat or follow-up query — the user is responding
   * conversationally, not asking a new search question.
   */
  async function handleConversationalQuery(
    query: string,
    requestId: string,
    conversationHistory: Array<{ role: string; content: string }>,
    useCachedContext: boolean
  ): Promise<void> {
    try {
      const cachedContext = useCachedContext ? lastRetrievalContext : undefined;

      const response = await generateConversationalResponse(
        query,
        conversationHistory,
        cachedContext
      );

      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: response.answer,
          citations: response.citations,
          retrievedChunks: [],
          isNegative: false,
        },
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: "",
          citations: [],
          retrievedChunks: [],
          isNegative: false,
          error: errorMessage,
        },
      });
    }
  }

  /**
   * Handle a recency query — the user is asking about their most
   * recently visited pages. Uses database ordering (last_visited DESC)
   * instead of vector similarity search.
   */
  async function handleRecencyQuery(
    query: string,
    requestId: string,
    conversationHistory: Array<{ role: string; content: string }>
  ): Promise<void> {
    try {
      const docs = await getAllDocuments(); // Already sorted by last_visited DESC
      const recentDocs = docs.slice(0, 5); // Top 5 most recent

      if (recentDocs.length === 0) {
        chrome.runtime.sendMessage({
          type: "QUERY_RESPONSE",
          payload: {
            requestId,
            answer: "Your index is empty. Browse some pages first.",
            citations: [],
            retrievedChunks: [],
            isNegative: true,
          },
        });
        return;
      }

      // Build context from the most recent documents
      const contextChunks = recentDocs.map((doc) => ({
        text: `Page title: ${doc.title}\nURL: ${doc.url}\nLast visited: ${new Date(doc.last_visited).toLocaleString()}\nExcerpt: ${doc.excerpt || doc.text_content.slice(0, 300)}`,
        sourceUrl: doc.url,
        documentTitle: doc.title,
        capturedAt: doc.last_visited,
      }));

      // Cache for follow-ups
      lastRetrievalContext = contextChunks;

      const response = await generateAnswer({
        query,
        contextChunks,
        conversationHistory,
      });

      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: response.answer,
          citations: response.citations,
          retrievedChunks: contextChunks.map((c) => ({
            text: c.text.slice(0, 200),
            sourceUrl: c.sourceUrl,
            similarity: 1.0,
          })),
          isNegative: response.isNegative ?? false,
        },
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: "",
          citations: [],
          retrievedChunks: [],
          isNegative: false,
          error: errorMessage,
        },
      });
    }
  }

  async function handleQuery(
    query: string,
    requestId: string,
    conversationHistory?: Array<{ role: string; content: string }>
  ): Promise<void> {
    try {
      // Guard: check if database has any content before doing expensive work
      const stats = await getIndexStats();
      if (stats.chunkCount === 0) {
        chrome.runtime.sendMessage({
          type: "QUERY_RESPONSE",
          payload: {
            requestId,
            answer: "Your index is empty. Browse some pages first so I have something to search.",
            citations: [],
            retrievedChunks: [],
            isNegative: true,
          },
        });
        return;
      }

      // ── Intent Classification ─────────────────────────────────────
      const hasHistory = !!conversationHistory && conversationHistory.length > 0;
      const hasCachedContext = lastRetrievalContext.length > 0;
      const intent = classifyIntent(query, hasHistory, hasCachedContext);

      console.debug(`[SecondBrain] Intent: ${intent} for query: "${query}"`);

      // ── Route by intent ───────────────────────────────────────────

      if (intent === Intent.GREETING) {
        chrome.runtime.sendMessage({
          type: "QUERY_RESPONSE",
          payload: {
            requestId,
            answer: `Hey! 👋 I'm your browsing assistant. I have **${stats.documentCount} pages** indexed. Ask me anything about what you've read!`,
            citations: [],
            retrievedChunks: [],
            isNegative: false,
          },
        });
        return;
      }

      if (intent === Intent.ACTIVE_TAB) {
        await handleActiveTabQuery(query, requestId, conversationHistory || []);
        return;
      }

      if (intent === Intent.CHITCHAT) {
        await handleConversationalQuery(query, requestId, conversationHistory || [], false);
        return;
      }

      if (intent === Intent.FOLLOWUP) {
        // Follow-ups use cached retrieval context from the previous search
        await handleConversationalQuery(query, requestId, conversationHistory || [], true);
        return;
      }

      if (intent === Intent.RECENCY) {
        // Recency queries: bypass vector search entirely.
        // Instead, get the most recent documents by last_visited timestamp.
        await handleRecencyQuery(query, requestId, conversationHistory || []);
        return;
      }

      // ── SEARCH intent — full RAG pipeline ─────────────────────────

      // 1. Semantic Intent Routing via 70B LLM (JSON Mode)
      // This completely replaces rewriteQueryWithLLM and regex time parsing
      const parsedIntent = await analyzeQueryIntent(query);
      
      const effectiveQuery = parsedIntent.optimizedSearchQuery || query;
      const comparativeScope = parsedIntent.comparativeScope;
      const timeScope = parsedIntent.timeScope;

      // ── Check for comparative time queries ("last week vs this week") ──
      if (comparativeScope) {
        // Run two separate time-scoped searches and merge
        const queryEmbeddings = await requestEmbeddings([effectiveQuery]);
        const queryEmbedding = new Float32Array(queryEmbeddings[0]);

        const resultsA = await vectorSearch(
          queryEmbedding, 10,
          comparativeScope.rangeA.from, comparativeScope.rangeA.to
        );
        const resultsB = await vectorSearch(
          queryEmbedding, 10,
          comparativeScope.rangeB.from, comparativeScope.rangeB.to
        );

        // Label the context chunks so the LLM knows which time period each belongs to
        const contextChunks = [
          ...resultsA.slice(0, 5).map((r) => ({
            text: `[TIME PERIOD: ${comparativeScope.labelA.toUpperCase()}]\n${r.chunk_text}`,
            sourceUrl: r.source_url,
            documentTitle: r.document_title,
            capturedAt: r.captured_at,
          })),
          ...resultsB.slice(0, 5).map((r) => ({
            text: `[TIME PERIOD: ${comparativeScope.labelB.toUpperCase()}]\n${r.chunk_text}`,
            sourceUrl: r.source_url,
            documentTitle: r.document_title,
            capturedAt: r.captured_at,
          })),
        ];

        if (contextChunks.length === 0) {
          chrome.runtime.sendMessage({
            type: "QUERY_RESPONSE",
            payload: {
              requestId,
              answer: "Not in your history.",
              citations: [],
              retrievedChunks: [],
              isNegative: true,
            },
          });
          return;
        }

        lastRetrievalContext = contextChunks;

        const response = await generateAnswer({
          query,
          contextChunks,
          conversationHistory,
        });

        chrome.runtime.sendMessage({
          type: "QUERY_RESPONSE",
          payload: {
            requestId,
            answer: response.answer,
            citations: response.citations,
            retrievedChunks: contextChunks.map((c) => ({
              text: c.text.slice(0, 200),
              sourceUrl: c.sourceUrl,
              similarity: 1.0,
            })),
            isNegative: response.isNegative ?? false,
          },
        });
        return;
      }

      // ── Check for "first/earliest" queries ────────────────────────
      const isEarliestFirst = wantsEarliestFirst(effectiveQuery);

      // Embed the highly-optimized query
      const queryEmbeddings = await requestEmbeddings([effectiveQuery]);
      const queryEmbedding = new Float32Array(queryEmbeddings[0]);

      // Choose search strategy: ASC for "first article", DESC for normal
      let results;
      if (isEarliestFirst) {
        results = await vectorSearchASC(
          queryEmbedding,
          20,
          0.25,
          timeScope?.from,
          timeScope?.to
        );
      } else {
        results = await vectorSearch(
          queryEmbedding,
          20,
          timeScope?.from,
          timeScope?.to
        );
      }

      // Check for negative case — but with keyword fallback
      let isNegative = shouldRejectAsAbsent(results);

      // Keyword fallback: if vector search rejects the query,
      // check if the query contains a site/brand name that matches
      // any indexed document's title or URL. This handles meta-queries
      // like "what i did on LeetCode" where the semantic intent doesn't
      // match the actual page content embeddings.
      //
      // TIGHTENED: Require 2+ matching words OR a single word that's 5+
      // chars to prevent false rescues on adjacent-topic negatives
      // (e.g., "React" matching when asking about "React Native").
      if (isNegative) {
        const queryLower = query.toLowerCase();
        const docs = await getAllDocuments();

        // Extract meaningful words from query (3+ chars, skip stop words)
        const stopWords = new Set(["what", "did", "the", "was", "were", "how", "who", "where", "when", "which", "that", "this", "with", "from", "about", "have", "had", "has", "can", "could", "would", "should", "will", "does", "your", "their", "last", "visited", "read", "page", "pages", "site", "tab"]);
        const queryWords = queryLower
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter((w) => w.length >= 3 && !stopWords.has(w));

        const matchedDocs = docs.filter((doc) => {
          const titleLower = doc.title.toLowerCase();
          const urlLower = doc.url.toLowerCase();
          // Count how many query words match this document
          const matchCount = queryWords.filter(
            (word) => titleLower.includes(word) || urlLower.includes(word)
          ).length;
          // Require 2+ word matches, OR 1 match if the word is 5+ chars
          // (a long word is more likely to be a specific proper noun)
          return matchCount >= 2 || (matchCount === 1 && queryWords.some(
            (w) => w.length >= 5 && (titleLower.includes(w) || urlLower.includes(w))
          ));
        });

        if (matchedDocs.length > 0) {
          isNegative = false;
          // Replace the failed vector search results with synthesized chunks from the matched documents
          results = matchedDocs.map((doc, idx) => ({
            chunk_id: -idx, // Mock ID
            doc_id: doc.doc_id,
            chunk_text: doc.text_content.slice(0, 1500),
            source_url: doc.url,
            document_title: doc.title,
            captured_at: doc.captured_at,
            similarity: 1.0, // High similarity for a direct keyword match
          }));
        }
      }

      if (isNegative) {
        chrome.runtime.sendMessage({
          type: "QUERY_RESPONSE",
          payload: {
            requestId,
            answer: "Not in your history.",
            citations: [],
            retrievedChunks: [],
            isNegative: true,
          },
        });
        return;
      }

      // Apply temporal decay
      const decayedResults = applyTemporalDecay(results);
      decayedResults.sort((a, b) => b.finalScore - a.finalScore);

      // Apply MMR to re-rank based on semantic diversity (avoid redundant chunks)
      // We parse the stringified embeddings back into arrays for the MMR function
      const chunkEmbeddings = decayedResults.map(r => 
        r.embedding_str ? JSON.parse(r.embedding_str) as number[] : []
      );
      
      const mmrResults = applyMMR(decayedResults, chunkEmbeddings, 10, 0.6);

      // Apply document diversity — ensure at least 3 unique sources in top 5
      // This is critical for multi-hop queries that need cross-document synthesis
      const topResults = ensureDocumentDiversity(mmrResults, 5, 3);

      // Generate answer
      const contextChunks = topResults.map((r) => ({
        text: r.chunk_text,
        sourceUrl: r.source_url,
        documentTitle: r.document_title,
        capturedAt: r.captured_at,
      }));

      // Cache retrieval context for follow-up queries
      lastRetrievalContext = contextChunks;

      const response = await generateAnswer({
        query,
        contextChunks,
        conversationHistory,
      });

      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: response.answer,
          citations: response.citations,
          retrievedChunks: topResults.map((r) => ({
            text: r.chunk_text,
            sourceUrl: r.source_url,
            similarity: r.similarity,
          })),
          isNegative: response.isNegative ?? false,
        },
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      chrome.runtime.sendMessage({
        type: "QUERY_RESPONSE",
        payload: {
          requestId,
          answer: "",
          citations: [],
          retrievedChunks: [],
          isNegative: false,
          error: errorMessage,
        },
      });
    }
  }

  // ─── History Backfill ──────────────────────────────────────────────

  async function handleBackfill(
    maxUrls: number,
    daysBack: number
  ): Promise<void> {
    const startTime = Date.now() - daysBack * 24 * 3600 * 1000;

    const historyItems = await chrome.history.search({
      text: "",
      maxResults: maxUrls,
      startTime,
    });

    console.debug(
      `[SecondBrain] Backfill: found ${historyItems.length} history items`
    );

    for (const item of historyItems) {
      if (!item.url) continue;

      const blocked = await isUrlBlocked(item.url);
      if (blocked) continue;

      // Signal content script to capture this page
      try {
        const tab = await chrome.tabs.create({
          url: item.url,
          active: false,
        });

        // Wait for page to load
        await new Promise<void>((resolve) => {
          const listener = (
            tabId: number,
            changeInfo: chrome.tabs.TabChangeInfo
          ) => {
            if (tabId === tab.id && changeInfo.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);

          // Timeout fallback
          setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 10000);
        });

        // Signal content script to capture
        if (tab.id) {
          try {
            await chrome.tabs.sendMessage(tab.id, {
              type: "CAPTURE_CURRENT_PAGE",
            });
          } catch {
            // Content script may not be injected yet
          }

          // Wait a bit for capture to complete
          await new Promise((r) => setTimeout(r, 2000));

          // Close the background tab
          await chrome.tabs.remove(tab.id);
        }
      } catch (err) {
        console.debug("[SecondBrain] Backfill error for:", item.url, err);
      }
    }
  }

  // ─── SPA Navigation Monitoring ─────────────────────────────────────

  chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId !== 0) return; // Only main frame

    chrome.tabs.sendMessage(details.tabId, {
      type: "SPA_NAVIGATION",
      url: details.url,
    }).catch(() => {
      // Content script may not be injected
    });
  });

  // ─── Message Router ────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener(
    (message: ExtensionMessage, _sender, sendResponse) => {
      switch (message.type) {
        case "PAGE_CAPTURED":
          processCapture(
            message.payload.url,
            message.payload.title,
            message.payload.textContent,
            message.payload.excerpt,
            message.payload.byline,
            message.payload.capturedAt
          ).then(() => sendResponse({ success: true }))
           .catch((err) => sendResponse({ success: false, error: err.message }));
          return true;

        case "RUN_EVAL_QUERY": {
          const reqId = crypto.randomUUID();

          // Set up a listener to intercept the QUERY_RESPONSE for this reqId
          const listener = (msg: any) => {
            if (msg.type === "QUERY_RESPONSE" && msg.payload.requestId === reqId) {
              chrome.runtime.onMessage.removeListener(listener);
              sendResponse(msg.payload);
            }
          };
          chrome.runtime.onMessage.addListener(listener);

          handleQuery(message.payload.query, reqId).catch((err) => {
            chrome.runtime.onMessage.removeListener(listener);
            sendResponse({ error: err.message });
          });

          // Must return true to keep sendResponse channel open
          return true;
        }

        case "QUERY":
          handleQuery(message.payload.query, message.payload.requestId, message.payload.conversationHistory);
          return false; // Response sent via separate message

        case "GET_DOCUMENTS":
          getAllDocuments()
            .then((docs) => sendResponse({ documents: docs }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "GET_STATS":
          getIndexStats()
            .then((stats) => sendResponse(stats))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "DELETE_DOCUMENT":
          deleteDocument(message.payload.docId)
            .then(() => flushDatabase())
            .then(() => sendResponse({ success: true }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "WIPE_DATABASE":
          wipeDatabase()
            .then(() => flushDatabase())
            .then(() => sendResponse({ success: true }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "TOGGLE_PAUSE":
          togglePause()
            .then((paused) => sendResponse({ isPaused: paused }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "GET_PAUSE_STATE":
          isPaused()
            .then((paused) => sendResponse({ isPaused: paused }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "TRIGGER_BACKFILL":
          handleBackfill(message.payload.maxUrls, message.payload.daysBack)
            .then(() => sendResponse({ success: true }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "UPDATE_BLOCKLIST":
          (message.payload.action === "block"
            ? blockDomain(message.payload.domain)
            : unblockDomain(message.payload.domain)
          )
            .then(() => sendResponse({ success: true }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "GET_BLOCKLIST":
          loadBlocklistConfig()
            .then((config) => sendResponse(config))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        case "SAVE_LLM_CONFIG": {
          const baseUrls: Record<string, string> = {
            groq: "https://api.groq.com/openai/v1",
            gemini: "https://generativelanguage.googleapis.com/v1beta",
            ollama: "http://localhost:11434",
          };
          saveLLMConfig({
            provider: message.payload.provider,
            apiKey: message.payload.apiKey,
            model: message.payload.model,
            baseUrl: baseUrls[message.payload.provider],
          })
            .then(() => sendResponse({ success: true }))
            .catch((err) => sendResponse({ error: err.message }));
          return true;
        }

        case "GET_LLM_CONFIG":
          loadLLMConfig()
            .then((config) => sendResponse(config))
            .catch((err) => sendResponse({ error: err.message }));
          return true;

        default:
          return false;
      }
    }
  );

  // ─── Side Panel Setup ──────────────────────────────────────────────

  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(console.error);

  console.debug("[SecondBrain] Service Worker initialized.");
});
