import React, { useState, useRef, useEffect, useCallback } from "react";
import type { QueryResponseMessage } from "@/lib/messages";
import { BrainCircuit, Send, User, Bot, Link2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: Array<{ index: number; url: string; title: string }>;
  isNegative?: boolean;
  isLoading?: boolean;
  isError?: boolean;
}

function stripCitations(raw: string): string {
  let cleaned = raw.replace(/\n*(?:\[\d+\]\s+.+(?:\n|$))+$/, "").trim();
  cleaned = cleaned.replace(/^\[\d+\]\s+\S.*$/gm, "").trim();
  return cleaned;
}

function TypewriterMarkdown({ content, isNew }: { content: string; isNew: boolean }) {
  const cleanContent = stripCitations(content);
  const [displayedContent, setDisplayedContent] = useState(isNew ? "" : cleanContent);
  const [currentIndex, setCurrentIndex] = useState(isNew ? 0 : cleanContent.length);

  useEffect(() => {
    if (currentIndex < cleanContent.length) {
      const timeout = setTimeout(() => {
        const nextChunkSize = Math.floor(Math.random() * 4) + 1;
        setDisplayedContent(cleanContent.substring(0, currentIndex + nextChunkSize));
        setCurrentIndex((prev) => prev + nextChunkSize);
      }, 5);
      return () => clearTimeout(timeout);
    } else {
      setDisplayedContent(cleanContent);
    }
  }, [currentIndex, cleanContent]);

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code({ node, inline, className, children, ...props }: any) {
          const match = /language-(\w+)/.exec(className || "");
          return !inline && match ? (
            <SyntaxHighlighter
              style={oneDark}
              language={match[1]}
              PreTag="div"
              customStyle={{ borderRadius: "8px", margin: "12px 0", fontSize: "13px" }}
              {...props}
            >
              {String(children).replace(/\n$/, "")}
            </SyntaxHighlighter>
          ) : (
            <code
              className={className}
              style={{
                background: "var(--btn-secondary-bg)",
                padding: "2px 6px",
                borderRadius: "4px",
                fontSize: "13px",
                fontFamily: "'Fira Code', 'Consolas', monospace",
              }}
              {...props}
            >
              {children}
            </code>
          );
        },
      }}
    >
      {displayedContent}
    </ReactMarkdown>
  );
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
            <div className="empty-state-icon-wrapper">
              <BrainCircuit className="empty-state-icon" />
            </div>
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
                <div className="message-header">
                  {msg.role === "user" ? <User /> : <Bot />}
                  {msg.role === "user" ? "You" : "Second Brain"}
                </div>
                <div>
                  {msg.role === "assistant" && !msg.isError
                    ? <TypewriterMarkdown content={msg.content} isNew={messages.findIndex((m) => m.id === msg.id) === messages.length - 1} />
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
                        <Link2 />
                        <span>[{cite.index}] {cite.title}</span>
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
            title="Send"
          >
            <Send />
          </button>
        </div>
      </div>
    </div>
  );
}
