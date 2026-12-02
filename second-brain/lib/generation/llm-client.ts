/**
 * LLM Client — switchable client for Groq, Gemini, and Ollama.
 *
 * Handles answer generation from retrieved context chunks.
 * Includes retry logic, request timeouts, and real citation parsing.
 */

export type LLMProvider = "groq" | "gemini" | "ollama";

export interface LLMConfig {
  provider: LLMProvider;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export interface GenerationRequest {
  query: string;
  contextChunks: Array<{
    text: string;
    sourceUrl: string;
    documentTitle: string;
    capturedAt: string;
  }>;
  conversationHistory?: Array<{
    role: string;
    content: string;
  }>;
}

export interface GenerationResponse {
  answer: string;
  citations: Array<{
    index: number;
    url: string;
    title: string;
  }>;
  isNegative?: boolean;
}

const STORAGE_KEY = "llm_config";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 1_500;

const DEFAULT_CONFIGS: Record<LLMProvider, Partial<LLMConfig>> = {
  groq: {
    model: "llama-3.3-70b-versatile",
    baseUrl: "https://api.groq.com/openai/v1",
  },
  gemini: {
    model: "gemini-2.0-flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
  ollama: {
    model: "llama3.1",
    baseUrl: "http://localhost:11434",
  },
};

/**
 * Build-time API key injected from .env via Vite.
 * Falls back to empty string if not set.
 */
const BUILD_TIME_GROQ_KEY: string = import.meta.env.VITE_GROQ_API_KEY || "";

/**
 * Turn a stored (possibly partial) config into a complete one.
 *
 * The provider the user saved is always kept: Ollama needs no key, and a
 * Gemini config without a key stays Gemini (generation then reports the
 * missing key) instead of silently switching providers. Only Groq falls
 * back to the build-time key. With nothing saved, Groq is the default.
 */
export function resolveLLMConfig(
  stored: Partial<LLMConfig> | undefined,
  buildTimeGroqKey: string = BUILD_TIME_GROQ_KEY
): LLMConfig {
  const provider: LLMProvider =
    stored?.provider && stored.provider in DEFAULT_CONFIGS ? stored.provider : "groq";
  const defaults = DEFAULT_CONFIGS[provider];

  return {
    provider,
    apiKey: stored?.apiKey || (provider === "groq" ? buildTimeGroqKey : ""),
    model: stored?.model || defaults.model!,
    baseUrl: stored?.baseUrl || defaults.baseUrl!,
  };
}

/**
 * Load LLM configuration from chrome.storage.local.
 */
export async function loadLLMConfig(): Promise<LLMConfig> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return resolveLLMConfig(result[STORAGE_KEY]);
}

/**
 * Save LLM configuration to chrome.storage.local.
 */
export async function saveLLMConfig(config: LLMConfig): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: config });
}

/**
 * Build the system prompt that enforces grounded generation.
 * The LLM must only synthesize from provided chunks and never
 * use its training knowledge.
 */
function buildSystemPrompt(): string {
  return `You are an advanced, intelligent personal browsing assistant. Answer questions using ONLY the context chunks from the user's history.

CONTEXT FORMAT (internal — never expose these labels to the user):
Each chunk has [SOURCE], [TITLE], and [READ ON] metadata.

RESPONSE RULES:
1. GROUNDING: Answer ONLY from the provided context. Never use your pre-training knowledge to invent facts.
2. COMPREHENSIVE FORMATTING: Use rich Markdown formatting. Use bulleted lists, bold emphasis for key terms, and markdown code blocks (\`\`\`) if you extract technical code snippets or commands from the context. Do not artificially limit your length; provide a complete, structured, and comprehensive answer.
3. CROSS-DOCUMENT SYNTHESIS: If multiple sources discuss related topics, actively compare and contrast them. Highlight differing viewpoints, nuances, or consistencies across the sources instead of just summarizing the first one.
4. GRANULAR NEGATIVE REJECTION: If a part of the user's question cannot be answered by the context, explicitly state what is missing. For example, "Your history explains PyTorch \`model.modules()\`, but there is no record of you reading about TensorFlow." If the ENTIRE question is completely unrelated to the context, respond exactly: "Not in your history."
5. CITATIONS: Cite sources with [1], [2] etc. at the end of the relevant sentence. Do NOT write a reference list at the bottom — the UI handles that. Only cite sources you actually used.
6. NATURAL LANGUAGE: NEVER mention internal labels like "chunks", "context", "Chunk 1", "[READ ON]", or "[SOURCE]". Speak naturally as if you simply remember the information.
7. FOR "WHAT DID I READ" QUERIES: List the page titles naturally and use bullet points if there are multiple, e.g. "- **PageTitle** on site.com."
8. FOR "LAST VISITED" QUERIES: Use the most recent timestamp to identify the page, then answer: "Your most recent page was **Title** (site.com)."
9. CONVERSATION AWARENESS: For follow-up questions, use the conversation history to understand what the user is referring to.
10. SELF-CORRECTION: When the user corrects you or disagrees, acknowledge it naturally and adjust your response based on the context.`;
}

/**
 * Build a lightweight system prompt for conversational responses
 * that don't need retrieval context (chitchat, follow-ups).
 */
function buildConversationalPrompt(): string {
  return `You are a concise personal browsing assistant. The user is having a casual conversation with you.

RULES:
1. Be friendly, natural, and brief (1-2 sentences max).
2. If the user is responding to a previous message, acknowledge what they said.
3. If they seem confused, offer to help them search their browsing history.
4. Never make up information about their browsing history.
5. You can reference prior conversation context to stay coherent.
6. Don't be overly enthusiastic or robotic.`;
}

/**
 * Format retrieved context chunks into the prompt context block.
 */
function formatContext(
  chunks: GenerationRequest["contextChunks"]
): string {
  const formatted = chunks
    .map(
      (chunk, i) =>
        `--- Chunk ${i + 1} ---
[SOURCE]: ${chunk.sourceUrl}
[TITLE]: ${chunk.documentTitle}
[READ ON]: ${chunk.capturedAt}

${chunk.text}`
    )
    .join("\n\n");
    
  // Hard cap to roughly ~3500 tokens to ensure we never hit the 6000 TPM limit for Groq
  // Since chunking handles sizes, this is just a final safety net.
  return formatted.length > 14000 ? formatted.slice(0, 14000) + "\n...[TRUNCATED]" : formatted;
}

/**
 * Parse citation references like [1], [2] from the LLM's raw output
 * and return only the context chunks that were actually cited.
 */
function extractCitedReferences(
  rawAnswer: string,
  contextChunks: GenerationRequest["contextChunks"]
): Array<{ index: number; url: string; title: string }> {
  const citedIndices = new Set<number>();
  const citationPattern = /\[(\d+)\]/g;
  let match: RegExpExecArray | null;

  while ((match = citationPattern.exec(rawAnswer)) !== null) {
    const idx = parseInt(match[1], 10);
    if (idx >= 1 && idx <= contextChunks.length) {
      citedIndices.add(idx);
    }
  }

  // If the LLM cited nothing explicitly, fall back to all chunks
  // (graceful degradation for models that don't follow citation format)
  if (citedIndices.size === 0) {
    return contextChunks.map((chunk, i) => ({
      index: i + 1,
      url: chunk.sourceUrl,
      title: chunk.documentTitle,
    }));
  }

  const citations = Array.from(citedIndices)
    .sort((a, b) => a - b)
    .map((idx) => ({
      index: idx,
      url: contextChunks[idx - 1].sourceUrl,
      title: contextChunks[idx - 1].documentTitle,
    }));

  const seenUrls = new Set<string>();
  return citations.filter(c => {
    if (seenUrls.has(c.url)) return false;
    seenUrls.add(c.url);
    return true;
  });
}

/**
 * Fetch with a timeout. Throws if the request takes longer than `timeoutMs`.
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return response;
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`LLM request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Retry a function with exponential backoff.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = 4, // Increased to give the pipeline more chances
  baseDelay: number = RETRY_BASE_DELAY_MS
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      // Don't retry on auth errors or bad requests
      if (lastError.message.includes("401") || lastError.message.includes("400")) {
        throw lastError;
      }

      if (attempt < maxRetries) {
        let delay = baseDelay * Math.pow(2, attempt);
        
        // Smart Backoff: Parse Groq's exact requested wait time (e.g., "Please try again in 17.34s")
        const match = lastError.message.match(/Please try again in ([0-9.]+)s/);
        if (match && match[1]) {
           const requestedSeconds = parseFloat(match[1]);
           if (!isNaN(requestedSeconds)) {
             delay = (requestedSeconds * 1000) + 1500; // Add 1.5s buffer to be safe
           }
        }

        // CAP DELAY: If the rate limit delay is absurdly high (e.g., daily limit), fail fast.
        if (delay > 60000) {
          throw new Error(`Rate limit exceeded. Provider requested a wait of ${Math.round(delay / 1000)}s. Aborting to prevent hang.`);
        }

        console.warn(
          `[SecondBrain] LLM request failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms:`,
          lastError.message
        );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  throw lastError!;
}

/**
 * Generate an answer using the Groq API (OpenAI-compatible endpoint).
 */
async function generateGroq(
  config: LLMConfig,
  request: GenerationRequest
): Promise<string> {
  const response = await fetchWithTimeout(
    `${config.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: "system", content: buildSystemPrompt() },
          ...(request.conversationHistory || []),
          {
            role: "user",
            content: `Context from my browsing history:\n\n${formatContext(request.contextChunks)}\n\n---\n\nQuestion: ${request.query}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 800,
      }),
    }
  );

  if (!response.ok) {
    const error = await response.text();
    if (response.status === 429 && config.model === "llama-3.3-70b-versatile") {
      console.warn("[SecondBrain] 70B rate limited. Automatically falling back to llama-3.1-8b-instant.");
      return generateGroq({ ...config, model: "llama-3.1-8b-instant" }, request);
    }
    throw new Error(`Groq API error (${response.status}): ${error}`);
  }

  const data = await response.json();
  return data.choices[0].message.content;
}

/**
 * Generate an answer using the Gemini API.
 */
async function generateGemini(
  config: LLMConfig,
  request: GenerationRequest
): Promise<string> {
  const url = `${config.baseUrl}/models/${config.model}:generateContent?key=${config.apiKey}`;

  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: buildSystemPrompt() }],
      },
      contents: [
        ...(request.conversationHistory || []).map(msg => ({
          role: msg.role === "assistant" ? "model" : "user",
          parts: [{ text: msg.content }]
        })),
        {
          role: "user",
          parts: [
            {
              text: `Context from my browsing history:\n\n${formatContext(request.contextChunks)}\n\n---\n\nQuestion: ${request.query}`,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 1024,
      },
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${error}`);
  }

  const data = await response.json();
  return data.candidates[0].content.parts[0].text;
}

/**
 * Generate an answer using a local Ollama instance.
 */
async function generateOllama(
  config: LLMConfig,
  request: GenerationRequest
): Promise<string> {
  const response = await fetchWithTimeout(
    `${config.baseUrl}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: "system", content: buildSystemPrompt() },
          ...(request.conversationHistory || []),
          {
            role: "user",
            content: `Context from my browsing history:\n\n${formatContext(request.contextChunks)}\n\n---\n\nQuestion: ${request.query}`,
          },
        ],
        stream: false,
        options: {
          temperature: 0.1,
        },
      }),
    },
    60_000 // Ollama is local, give it more time
  );

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Ollama API error (${response.status}): ${error}`);
  }

  const data = await response.json();
  return data.message.content;
}

/**
 * Generate an answer from retrieved context using the configured LLM.
 * Routes to the appropriate provider based on stored configuration.
 * Includes retry logic for transient failures.
 */
export async function generateAnswer(
  request: GenerationRequest
): Promise<GenerationResponse> {
  const config = await loadLLMConfig();

  if (!config.apiKey && config.provider !== "ollama") {
    throw new Error(
      `No API key configured for ${config.provider}. Set it in the extension settings.`
    );
  }

  const rawAnswer = await withRetry(async () => {
    switch (config.provider) {
      case "groq":
        return generateGroq(config, request);
      case "gemini":
        return generateGemini(config, request);
      case "ollama":
        return generateOllama(config, request);
      default:
        throw new Error(`Unknown LLM provider: ${config.provider}`);
    }
  });

  // If the LLM indicates the answer is missing, force a clean negative state
  if (rawAnswer.includes("Not in your history")) {
    return {
      answer: "Not in your history.",
      citations: [],
      isNegative: true,
    };
  }

  // Extract only the citations the LLM actually referenced
  const citations = extractCitedReferences(rawAnswer, request.contextChunks);

  return {
    answer: rawAnswer,
    citations,
    isNegative: false,
  };
}

/**
 * Get the default config for a provider (used by settings UI).
 */
export function getDefaultConfig(provider: LLMProvider): Partial<LLMConfig> {
  return DEFAULT_CONFIGS[provider];
}

// ─── Conversational Response (no retrieval) ──────────────────────────────

/**
 * Generate a conversational response without retrieval context.
 * Used for CHITCHAT and FOLLOWUP intents where we don't need to search
 * the vector database.
 *
 * @param query - The user's message.
 * @param conversationHistory - Previous messages in the conversation.
 * @param cachedContext - Previously retrieved chunks (for follow-ups).
 */
export async function generateConversationalResponse(
  query: string,
  conversationHistory: Array<{ role: string; content: string }>,
  cachedContext?: Array<{
    text: string;
    sourceUrl: string;
    documentTitle: string;
    capturedAt: string;
  }>
): Promise<GenerationResponse> {
  const config = await loadLLMConfig();

  if (!config.apiKey && config.provider !== "ollama") {
    throw new Error(
      `No API key configured for ${config.provider}. Set it in the extension settings.`
    );
  }

  // Build a lightweight request — include cached context only if available
  let userContent = query;
  if (cachedContext && cachedContext.length > 0) {
    userContent = `Previous context from browsing history:\n\n${formatContext(cachedContext)}\n\n---\n\nUser says: ${query}`;
  }

  const systemPrompt = cachedContext && cachedContext.length > 0
    ? buildSystemPrompt()  // Use grounded prompt when we have context
    : buildConversationalPrompt();

  const messages = [
    { role: "system", content: systemPrompt },
    ...conversationHistory.slice(-6),
    { role: "user", content: userContent },
  ];

  const request: GenerationRequest = {
    query,
    contextChunks: cachedContext || [],
    conversationHistory,
  };

  const rawAnswer = await withRetry(async () => {
    switch (config.provider) {
      case "groq":
        return generateGroq(config, { ...request, contextChunks: cachedContext || [] });
      case "gemini":
        return generateGemini(config, { ...request, contextChunks: cachedContext || [] });
      case "ollama":
        return generateOllama(config, { ...request, contextChunks: cachedContext || [] });
      default:
        throw new Error(`Unknown LLM provider: ${config.provider}`);
    }
  });

  const citations = cachedContext && cachedContext.length > 0
    ? extractCitedReferences(rawAnswer, cachedContext)
    : [];

  return {
    answer: rawAnswer,
    citations,
    isNegative: false,
  };
}

// ─── Query Rewriting ─────────────────────────────────────────────────────

const REWRITE_SYSTEM_PROMPT = `You are a query rewriting assistant. Given a conversation history and a follow-up message, rewrite the follow-up into a single standalone search query.

RULES:
1. Output ONLY the rewritten query — no explanation, no quotes, no prefix.
2. The rewritten query must be self-contained and make sense without the conversation.
3. Keep it concise (under 20 words).
4. Preserve the user's original intent.`;

/**
 * Use the LLM to rewrite a short follow-up query into a standalone
 * search query using conversation history for context.
 *
 * Example:
 *   History: "What articles did I read about React?" → "You read 3 articles about React hooks..."
 *   Follow-up: "what about Vue?"
 *   Rewritten: "articles I read about Vue.js"
 */
export async function rewriteQueryWithLLM(
  query: string,
  conversationHistory: Array<{ role: string; content: string }>
): Promise<string> {
  const config = await loadLLMConfig();

  if (!config.apiKey && config.provider !== "ollama") {
    // Fall back to simple concatenation if no API key
    const lastUserMsg = [...conversationHistory].reverse().find((m) => m.role === "user");
    return lastUserMsg ? `${lastUserMsg.content} ${query}` : query;
  }

  // Build a compact conversation summary for the rewriter
  const recentHistory = conversationHistory.slice(-4);
  const historyText = recentHistory
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 200)}`)
    .join("\n");

  const rewriteRequest: GenerationRequest = {
    query: `Conversation so far:\n${historyText}\n\nFollow-up message: ${query}\n\nRewrite as standalone query:`,
    contextChunks: [],
    conversationHistory: [],
  };

  try {
    const rewritten = await withRetry(async () => {
      // Use a minimal request to keep it fast
      switch (config.provider) {
        case "groq": {
          const response = await fetchWithTimeout(
            `${config.baseUrl}/chat/completions`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${config.apiKey}`,
              },
              body: JSON.stringify({
                model: config.model,
                messages: [
                  { role: "system", content: REWRITE_SYSTEM_PROMPT },
                  { role: "user", content: rewriteRequest.query },
                ],
                temperature: 0.0,
                max_tokens: 60,
              }),
            },
            10_000 // Short timeout for rewrite
          );
          if (!response.ok) throw new Error(`Rewrite failed: ${response.status}`);
          const data = await response.json();
          return data.choices[0].message.content.trim();
        }
        case "gemini": {
          const url = `${config.baseUrl}/models/${config.model}:generateContent?key=${config.apiKey}`;
          const response = await fetchWithTimeout(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: REWRITE_SYSTEM_PROMPT }] },
              contents: [{ role: "user", parts: [{ text: rewriteRequest.query }] }],
              generationConfig: { temperature: 0.0, maxOutputTokens: 60 },
            }),
          }, 10_000);
          if (!response.ok) throw new Error(`Rewrite failed: ${response.status}`);
          const data = await response.json();
          return data.candidates[0].content.parts[0].text.trim();
        }
        case "ollama": {
          const response = await fetchWithTimeout(
            `${config.baseUrl}/api/chat`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: config.model,
                messages: [
                  { role: "system", content: REWRITE_SYSTEM_PROMPT },
                  { role: "user", content: rewriteRequest.query },
                ],
                stream: false,
                options: { temperature: 0.0 },
              }),
            },
            15_000
          );
          if (!response.ok) throw new Error(`Rewrite failed: ${response.status}`);
          const data = await response.json();
          return data.message.content.trim();
        }
        default:
          return query;
      }
    }, 1); // Only 1 retry for rewrite

    // Sanity check: if the LLM returned something too long or empty, fall back
    if (!rewritten || rewritten.length > 200 || rewritten.length < 3) {
      return query;
    }

    console.debug(`[SecondBrain] Query rewritten: "${query}" → "${rewritten}"`);
    return rewritten;
  } catch (err) {
    console.warn("[SecondBrain] Query rewrite failed, using original:", err);
    return query;
  }
}

export interface QueryIntentParseResult {
  timeScope: { from: string; to: string } | null;
  comparativeScope: {
    rangeA: { from: string; to: string };
    labelA: string;
    rangeB: { from: string; to: string };
    labelB: string;
  } | null;
  optimizedSearchQuery: string;
}

/**
 * Intelligent JSON-mode query parser using the 70B model.
 * Replaces hardcoded regexes with a semantic router.
 */
export async function analyzeQueryIntent(
  query: string
): Promise<QueryIntentParseResult> {
  const config = await loadLLMConfig();
  const fallback: QueryIntentParseResult = { timeScope: null, comparativeScope: null, optimizedSearchQuery: query };

  if (!config.apiKey && config.provider !== "ollama") return fallback;

  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  const INTENT_SYSTEM_PROMPT = `You are an intelligent query parsing engine for a personal browsing history search system.
Analyze the user's query and output a JSON object defining their search intent.

CURRENT TIME CONTEXT:
- Current Time: ${now.toISOString()}
- Today Starts At: ${todayStart.toISOString()}

OUTPUT SCHEMA (STRICT JSON ONLY):
{
  "timeScope": { "from": "ISO8601", "to": "ISO8601" } | null,
  "comparativeScope": {
    "rangeA": { "from": "ISO8601", "to": "ISO8601" },
    "labelA": "string",
    "rangeB": { "from": "ISO8601", "to": "ISO8601" },
    "labelB": "string"
  } | null,
  "optimizedSearchQuery": "string"
}

RULES:
1. If the user asks a comparative question (e.g., "this week vs last week"), set comparativeScope and leave timeScope null. Calculate the exact ISO8601 dates relative to the Current Time context.
2. If the user asks a time-scoped question (e.g., "what did I read yesterday"), set timeScope and leave comparativeScope null.
3. If no time is mentioned, leave both null.
4. optimizedSearchQuery MUST remove time words and conversational filler, leaving only the core semantic keywords for vector search.
5. ONLY output valid JSON. No markdown backticks.`;

  try {
    const jsonStr = await withRetry(async () => {
      switch (config.provider) {
        case "groq": {
          const response = await fetchWithTimeout(
            `${config.baseUrl}/chat/completions`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
              body: JSON.stringify({
                model: config.model,
                messages: [
                  { role: "system", content: INTENT_SYSTEM_PROMPT },
                  { role: "user", content: query },
                ],
                temperature: 0.0,
                response_format: { type: "json_object" },
              }),
            },
            15_000
          );
          if (!response.ok) throw new Error(`Intent parsing failed: ${response.status}`);
          const data = await response.json();
          return data.choices[0].message.content.trim();
        }
        case "gemini": {
          const url = `${config.baseUrl}/models/${config.model}:generateContent?key=${config.apiKey}`;
          const response = await fetchWithTimeout(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: INTENT_SYSTEM_PROMPT }] },
              contents: [{ role: "user", parts: [{ text: query }] }],
              generationConfig: { temperature: 0.0, responseMimeType: "application/json" },
            }),
          }, 15_000);
          if (!response.ok) throw new Error(`Intent parsing failed: ${response.status}`);
          const data = await response.json();
          return data.candidates[0].content.parts[0].text.trim();
        }
        case "ollama": {
          const response = await fetchWithTimeout(
            `${config.baseUrl}/api/chat`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: config.model,
                messages: [
                  { role: "system", content: INTENT_SYSTEM_PROMPT },
                  { role: "user", content: query },
                ],
                stream: false,
                format: "json",
                options: { temperature: 0.0 },
              }),
            },
            20_000
          );
          if (!response.ok) throw new Error(`Intent parsing failed: ${response.status}`);
          const data = await response.json();
          return data.message.content.trim();
        }
        default:
          throw new Error("Unsupported provider");
      }
    }, 1);

    const parsed = JSON.parse(jsonStr) as QueryIntentParseResult;
    console.debug("[SecondBrain] LLM Intent Parsed:", parsed);
    return parsed;
  } catch (err) {
    console.warn("[SecondBrain] LLM intent parsing failed, falling back to original query:", err);
    return fallback;
  }
}
