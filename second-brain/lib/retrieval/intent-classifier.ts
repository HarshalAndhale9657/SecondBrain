/**
 * Intent Classifier — routes user input to the right handler.
 *
 * Instead of sending every message through the expensive RAG pipeline,
 * this module classifies the user's intent so the background service
 * worker can pick the cheapest, most accurate path.
 *
 * Intents:
 *   GREETING   — "hi", "hello" → friendly welcome (no search)
 *   CHITCHAT   — "thanks", "ok", "cool" → brief conversational reply (no search)
 *   FOLLOWUP   — "tell me more", "no i am not" → use cached context + LLM
 *   ACTIVE_TAB — "what is this page?", "summarize this" → query active tab
 *   SEARCH     — everything else → full RAG pipeline
 */

// ─── Intent Enum ─────────────────────────────────────────────────────────

export enum Intent {
  GREETING = "GREETING",
  CHITCHAT = "CHITCHAT",
  FOLLOWUP = "FOLLOWUP",
  ACTIVE_TAB = "ACTIVE_TAB",
  RECENCY = "RECENCY",
  SEARCH = "SEARCH",
}

// ─── Pattern Sets ────────────────────────────────────────────────────────

/** Greetings — exact match after normalization. */
const GREETINGS = new Set([
  "hey", "hi", "hello", "hola", "yo", "sup", "hii", "hiii",
  "good morning", "good evening", "good afternoon",
  "what's up", "whats up", "howdy", "heya", "hiya",
]);

/**
 * Chitchat — short conversational responses that don't need retrieval.
 * Matched as exact strings or prefixes.
 */
const CHITCHAT_EXACT = new Set([
  "ok", "okay", "k", "kk", "cool", "nice", "great", "awesome",
  "thanks", "thank you", "thx", "ty", "got it", "understood",
  "lol", "lmao", "haha", "hehe", "ha", "hmm", "hm",
  "yes", "no", "yep", "nope", "yeah", "nah", "yea",
  "sure", "alright", "right", "true", "false",
  "interesting", "wow", "oh", "ah", "ugh",
  "bye", "goodbye", "see ya", "later", "gn", "good night",
]);

/**
 * Prefixes that indicate the user is responding conversationally,
 * not asking a new search question.
 */
const CHITCHAT_PREFIXES = [
  "no i",
  "yes i",
  "i am not",
  "i'm not",
  "im not",
  "i don't",
  "i dont",
  "i wasn't",
  "i wasnt",
  "that's not",
  "thats not",
  "not really",
  "actually i",
  "well i",
  "but i",
  "no that",
  "yes that",
  "no it",
  "yes it",
];

/**
 * Patterns that indicate the user wants information about
 * the page they're currently viewing (active tab queries).
 */
const ACTIVE_TAB_PATTERNS = [
  /\b(this|current)\s+(page|tab|site|article|video|website)\b/i,
  /\bwhat\s+(is|am)\s+(this|i)\s*(looking at|reading|watching|viewing|on|doing)\b/i,
  /\bsummarize\s+(this|current|the\s+page)\b/i,
  /\bwhat\s+(am\s+)?i\s+(watching|reading|looking at|viewing|browsing|doing)\b/i,
  /\bwhat\s+am\s+i\s+(up\s+to|doing\s+right\s+now|currently)\b/i,
  /\btell\s+me\s+about\s+this\s+(page|tab|site|article)\b/i,
  /\bwhat('s|s)?\s+on\s+(this|my)\s+(screen|tab|page)\b/i,
  /\bwhat\s+is\s+this\s+about\b/i,
  /\bwhat\s+i\s+am\s+doing\b/i,
];

/**
 * Patterns that indicate the user wants to know about their
 * most recently visited pages — answered by recency sort, not
 * vector similarity.
 */
const RECENCY_PATTERNS = [
  /\b(last|latest|most\s+recent|newest)\s+(tab|page|site|visit|visited|website|article)\b/i,
  /\b(recently|just)\s+(visited|read|opened|browsed|viewed|looked\s+at)\b/i,
  /\bwhat\s+(did|have)\s+i\s+(just|last|recently)\s+(visit|read|open|view|look)\b/i,
  /\bwhat('s|s)?\s+my\s+(last|latest|most\s+recent)\s+(tab|page|site)\b/i,
  /\blast\s+(few\s+)?(pages?|tabs?|sites?)\s+(i\s+)?(visited|read|opened)\b/i,
  /\brecent\s+(history|pages?|tabs?|activity|browsing)\b/i,
  /\bwhat\s+was\s+i\s+(just|last)\s+(on|reading|viewing)\b/i,
];

/**
 * Patterns that indicate a follow-up to the previous conversation,
 * where the user expects the assistant to remember context.
 */
const FOLLOWUP_PATTERNS = [
  /\btell\s+me\s+more\b/i,
  /\bmore\s+(details?|info(rmation)?|about)\b/i,
  /\bcan\s+you\s+(explain|elaborate|clarify)\b/i,
  /\bwhat\s+(about|do\s+you\s+mean)\b/i,
  /\bgo\s+on\b/i,
  /\bcontinue\b/i,
  /\bexpand\s+on\s+that\b/i,
  /\blike\s+what\b/i,
  /\bsuch\s+as\b/i,
  /\bfor\s+example\b/i,
  /\bwhy\s+(is\s+)?that\b/i,
  /\bhow\s+(is\s+)?that\b/i,
  /\band\s+(what|how|why)\b/i,
  /\bwhat\s+else\b/i,
  /\banything\s+else\b/i,
];

// ─── Classifier ──────────────────────────────────────────────────────────

/**
 * Normalize the query for matching: lowercase, strip punctuation,
 * collapse whitespace.
 */
function normalize(query: string): string {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Classify the user's intent based on their message and conversation state.
 *
 * @param query - The raw user input.
 * @param hasConversationHistory - Whether there are prior messages in the chat.
 * @param hasCachedContext - Whether previous retrieval results are cached.
 * @returns The classified intent.
 */
export function classifyIntent(
  query: string,
  hasConversationHistory: boolean,
  hasCachedContext: boolean
): Intent {
  const cleaned = normalize(query);
  const wordCount = cleaned.split(/\s+/).length;

  // ── Greeting ──────────────────────────────────────────────
  if (GREETINGS.has(cleaned) || (wordCount <= 2 && cleaned.length <= 5)) {
    return Intent.GREETING;
  }

  // ── Active tab queries ────────────────────────────────────
  for (const pattern of ACTIVE_TAB_PATTERNS) {
    if (pattern.test(query)) {
      return Intent.ACTIVE_TAB;
    }
  }

  // ── Chitchat — exact match ────────────────────────────────
  if (CHITCHAT_EXACT.has(cleaned)) {
    return Intent.CHITCHAT;
  }

  // ── Chitchat / Followup — prefix-based responses ──────────
  // Only apply when there's conversation history (otherwise
  // "no i am not" as the first message would be weird but should
  // still go through search as a fallback).
  if (hasConversationHistory) {
    for (const prefix of CHITCHAT_PREFIXES) {
      if (cleaned.startsWith(prefix)) {
        // If we have cached retrieval context, the user is likely
        // responding to a previous search result → FOLLOWUP
        if (hasCachedContext) {
          return Intent.FOLLOWUP;
        }
        return Intent.CHITCHAT;
      }
    }
  }

  // ── Follow-up patterns ────────────────────────────────────
  if (hasConversationHistory) {
    for (const pattern of FOLLOWUP_PATTERNS) {
      if (pattern.test(query)) {
        return Intent.FOLLOWUP;
      }
    }

    // Short queries (≤4 words) with history and cached context
    // are likely follow-ups referencing "it", "that", "this"
    if (wordCount <= 4 && hasCachedContext) {
      const referentialWords = /\b(it|that|this|those|these|them|they|its|the same)\b/i;
      if (referentialWords.test(query)) {
        return Intent.FOLLOWUP;
      }
    }
  }

  // ── Recency queries ───────────────────────────────────────
  // Detected after follow-ups but before generic search,
  // since "last page" is not a follow-up — it's a distinct query.
  for (const pattern of RECENCY_PATTERNS) {
    if (pattern.test(query)) {
      return Intent.RECENCY;
    }
  }

  // ── Default: Search ───────────────────────────────────────
  return Intent.SEARCH;
}
