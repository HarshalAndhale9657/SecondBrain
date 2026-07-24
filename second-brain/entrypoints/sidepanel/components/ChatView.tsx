import React, { useState, useRef, useEffect, useCallback } from "react";
import type { QueryResponseMessage } from "@/lib/messages";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: Array<{ index: number; url: string; title: string }>;
  isNegative?: boolean;
  isLoading?: boolean;
  isError?: boolean;
}

/**
 * Render inline markdown formatting: **bold**, *italic*, `code`.
 * Returns an array of React nodes with proper styling.
 */
function renderInline(text: string, keyPrefix: string = ""): React.ReactNode[] {
  // Pattern matches: **bold**, *italic*, `code`
  const inlinePattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  const parts = text.split(inlinePattern);

  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={key} style={{
          background: "rgba(99, 102, 241, 0.15)",
          padding: "1px 5px",
          borderRadius: "4px",
          fontSize: "12px",
          fontFamily: "'Fira Code', 'Consolas', monospace",
        }}>
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

/**
 * Clean the LLM's raw answer for display:
 * 1. Strip the reference list block (e.g. "[1] Title — URL") since
 *    citations are rendered separately in the UI.
 * 2. Render markdown: **bold**, *italic*, `code`, lists, paragraphs.
 */
function formatAnswer(raw: string): React.ReactNode {
  // Strip trailing reference block (lines starting with [1], [2], etc.)
  let cleaned = raw.replace(
    /\n*(?:\[\d+\]\s+.+(?:\n|$))+$/,
    ""
  ).trim();

  // Also strip standalone reference lines anywhere in the text
  cleaned = cleaned.replace(/^\[\d+\]\s+\S.*$/gm, "").trim();

  // Remove consecutive blank lines
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");

  // Split into paragraphs (double newline)
  const paragraphs = cleaned.split(/\n{2,}/);
  const elements: React.ReactNode[] = [];

  paragraphs.forEach((para, pIdx) => {
    const trimmed = para.trim();
    if (!trimmed) return;

    // Check if this paragraph is a list (bullet or numbered)
    const lines = trimmed.split("\n");
    const isList = lines.every(
      (line) => /^\s*[-*•]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)
    );

    if (isList) {
      const isBullet = /^\s*[-*•]\s+/.test(lines[0]);
      const ListTag = isBullet ? "ul" : "ol";
      elements.push(
        <ListTag key={`list-${pIdx}`} style={{
          margin: "6px 0",
          paddingLeft: "20px",
          listStyleType: isBullet ? "disc" : "decimal",
        }}>
          {lines.map((line, lIdx) => {
            const content = line.replace(/^\s*[-*•]\s+/, "").replace(/^\s*\d+[.)]\s+/, "");
            return (
              <li key={lIdx} style={{ marginBottom: "2px" }}>
                {renderInline(content, `${pIdx}-${lIdx}`)}
              </li>
            );
          })}
        </ListTag>
      );
    } else {
      // Regular paragraph — render inline formatting
      // Handle single newlines within a paragraph as line breaks
      const subLines = trimmed.split("\n");
      elements.push(
        <p key={`p-${pIdx}`} style={{ margin: "4px 0" }}>
          {subLines.map((line, lIdx) => (
            <React.Fragment key={lIdx}>
              {lIdx > 0 && <br />}
              {renderInline(line, `${pIdx}-${lIdx}`)}
            </React.Fragment>
          ))}
        </p>
      );
    }
  });

  return <>{elements}</>;
}

export function ChatView(): React.JSX.Element {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isQuerying, setIsQuerying] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  useEffect(() => {
    const handler = (message: QueryResponseMessage) => {
      if (message.type !== "QUERY_RESPONSE") return;

      const { requestId, answer, citations, isNegative, error } =
        message.payload;

      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === requestId
            ? {
                ...msg,
                content: error
                  ? `Error: ${error}`
                  : answer,
                citations: error ? undefined : citations,
                isNegative,
                isLoading: false,
                isError: !!error,
              }
            : msg
        )
      );
      setIsQuerying(false);
    };

    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, []);

  const handleSubmit = useCallback(() => {
    const query = input.trim();
    if (!query || isQuerying) return;

    const requestId = crypto.randomUUID();

    // Add user message
    setMessages((prev) => [
      ...prev,
      { id: `user-${requestId}`, role: "user", content: query },
      { id: requestId, role: "assistant", content: "", isLoading: true },
    ]);

    setInput("");
    setIsQuerying(true);

    // Build conversation history from completed messages (last 6 = 3 turns)
    const completedMessages = messages
      .filter((m) => !m.isLoading && !m.isError && m.content)
      .slice(-6)
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));

    chrome.runtime.sendMessage({
      type: "QUERY",
      payload: {
        requestId,
        query,
        conversationHistory: completedMessages,
      },
    });

    // Client-side timeout (45s) — if no response arrives, show error
    setTimeout(() => {
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === requestId && msg.isLoading
            ? {
                ...msg,
                content: "Request timed out. The LLM or embedding service may be unavailable. Check your API key in Settings.",
                isLoading: false,
                isError: true,
              }
            : msg
        )
      );
      setIsQuerying(false);
    }, 45_000);
  }, [input, isQuerying, messages]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit]
  );

  const openUrl = useCallback((url: string) => {
    chrome.tabs.create({ url, active: true });
  }, []);

  return (
    <div className="chat-container">
      <div className="messages-area">
        {messages.length === 0 && (
          <div className="empty-state">
            <div className="empty-state-icon">&#x1F9E0;</div>
            <div className="empty-state-title">Second Brain</div>
            <div className="empty-state-desc">
              Ask questions about pages you have read. Your browsing history is
              indexed locally and never leaves your machine.
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div key={msg.id}>
            {msg.isLoading ? (
              <div className="message message-loading">
                <div className="loading-dots">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            ) : (
              <div
                className={`message ${
                  msg.role === "user"
                    ? "message-user"
                    : msg.isError
                      ? "message-error"
                      : msg.isNegative
                        ? "message-negative"
                        : "message-assistant"
                }`}
              >
                <div>
                  {msg.role === "assistant" && !msg.isError
                    ? formatAnswer(msg.content)
                    : msg.content}
                </div>

                {msg.citations && msg.citations.length > 0 && (
                  <div className="citations">
                    {msg.citations.map((cite) => (
                      <a
                        key={cite.index}
                        className="citation-link"
                        onClick={() => openUrl(cite.url)}
                        title={cite.url}
                      >
                        [{cite.index}] {cite.title}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        <div ref={messagesEndRef} />
      </div>

      <div className="input-area">
        <div className="input-row">
          <textarea
            ref={inputRef}
            className="input-field"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask about your browsing history..."
            rows={1}
            disabled={isQuerying}
          />
          <button
            className="send-button"
            onClick={handleSubmit}
            disabled={!input.trim() || isQuerying}
          >
            Ask
          </button>
        </div>
      </div>
    </div>
  );
}
