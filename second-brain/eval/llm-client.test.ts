import { describe, it, expect, vi, afterEach } from "vitest";
import { generateAnswer, loadLLMConfig, resolveLLMConfig } from "../lib/generation/llm-client";

const context = [
  { text: "Cosine similarity measures the angle between vectors.", sourceUrl: "https://example.com/cos", documentTitle: "Cosine", capturedAt: "2026-12-01T00:00:00Z" },
];

function storeConfig(config: unknown) {
  (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ llm_config: config });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LLM provider selection", () => {
  it("keeps Ollama when it is saved without an API key", async () => {
    storeConfig({ provider: "ollama", apiKey: "", model: "qwen2.5:3b-instruct", baseUrl: "http://localhost:11434" });
    const config = await loadLLMConfig();
    expect(config.provider).toBe("ollama");
    expect(config.baseUrl).toBe("http://localhost:11434");
    expect(config.model).toBe("qwen2.5:3b-instruct");
  });

  it("sends an Ollama request to localhost and never to Groq", async () => {
    storeConfig({ provider: "ollama", apiKey: "", model: "llama3.1", baseUrl: "http://localhost:11434" });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ message: { content: "It measures the angle between vectors [1]." } }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await generateAnswer({ query: "What does cosine similarity measure?", contextChunks: context });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("http://localhost:11434/api/chat");
    expect(res.citations).toEqual([{ index: 1, url: "https://example.com/cos", title: "Cosine" }]);
  });

  it("does not switch a keyless Gemini config to Groq", () => {
    const config = resolveLLMConfig({ provider: "gemini", apiKey: "", model: "gemini-2.0-flash" }, "build-key");
    expect(config.provider).toBe("gemini");
    expect(config.apiKey).toBe("");
  });

  it("uses Groq with the build-time key when nothing is saved", () => {
    const config = resolveLLMConfig(undefined, "build-key");
    expect(config).toEqual({
      provider: "groq",
      apiKey: "build-key",
      model: "llama-3.3-70b-versatile",
      baseUrl: "https://api.groq.com/openai/v1",
    });
  });
});
