import React, { useState, useEffect, Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { ChatView } from "./components/ChatView";
import { IndexBrowser } from "./components/IndexBrowser";
import { SettingsPanel } from "./components/SettingsPanel";
import { MessageSquare, Database, Settings, Sun, Moon } from "lucide-react";
import { motion } from "framer-motion";
import { Toaster } from "sonner";

type Tab = "ask" | "index" | "settings";

/**
 * Error Boundary — catches unhandled React render errors and
 * displays a recovery UI instead of unmounting the entire panel.
 */
class ErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[SecondBrain] UI crashed:", error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            padding: "2rem",
            textAlign: "center",
            color: "#9ca3b8",
            fontFamily: "Inter, system-ui, sans-serif",
          }}
        >
          <div style={{ fontSize: "2rem", marginBottom: "1rem", opacity: 0.3 }}>
            &#x26A0;
          </div>
          <div style={{ fontSize: "14px", fontWeight: 600, marginBottom: "0.5rem" }}>
            Something went wrong
          </div>
          <div style={{ fontSize: "12px", marginBottom: "1rem", color: "#6b7394" }}>
            {this.state.error?.message || "Unknown error"}
          </div>
          <button
            onClick={() => this.setState({ hasError: false, error: null })}
            style={{
              padding: "8px 16px",
              background: "#242837",
              border: "1px solid #2a2e3f",
              borderRadius: "6px",
              color: "#e8eaf0",
              cursor: "pointer",
              fontFamily: "inherit",
              fontSize: "12px",
            }}
          >
            Try Again
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

export function App(): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<Tab>("ask");
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("second-brain-theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("second-brain-theme", theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(t => t === "dark" ? "light" : "dark");
  };

  return (
    <ErrorBoundary>
      <div className="app-container">
        <div className="tab-bar">
          <button
            className={`tab-button ${activeTab === "ask" ? "active" : ""}`}
            onClick={() => setActiveTab("ask")}
          >
            <MessageSquare />
            Ask
          </button>
          <button
            className={`tab-button ${activeTab === "index" ? "active" : ""}`}
            onClick={() => setActiveTab("index")}
          >
            <Database />
            Index
          </button>
          <button
            className={`tab-button ${activeTab === "settings" ? "active" : ""}`}
            onClick={() => setActiveTab("settings")}
          >
            <Settings />
            Settings
          </button>
          
          <button 
            className="tab-button" 
            style={{ flex: "0 0 auto", padding: "10px", marginLeft: "auto" }}
            onClick={toggleTheme}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </button>
        </div>

        <div className="tab-content" style={{ position: "relative", overflow: "hidden" }}>
          <ErrorBoundary>
            <motion.div
              initial={false}
              animate={{ opacity: activeTab === "ask" ? 1 : 0, zIndex: activeTab === "ask" ? 1 : 0, scale: activeTab === "ask" ? 1 : 0.98 }}
              transition={{ duration: 0.25, ease: "easeInOut" }}
              style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: activeTab === "ask" ? "auto" : "none" }}
            >
              <ChatView />
            </motion.div>
            <motion.div
              initial={false}
              animate={{ opacity: activeTab === "index" ? 1 : 0, zIndex: activeTab === "index" ? 1 : 0, scale: activeTab === "index" ? 1 : 0.98 }}
              transition={{ duration: 0.25, ease: "easeInOut" }}
              style={{ position: "absolute", inset: 0, overflowY: "auto", overflowX: "hidden", pointerEvents: activeTab === "index" ? "auto" : "none" }}
            >
              <IndexBrowser />
            </motion.div>
            <motion.div
              initial={false}
              animate={{ opacity: activeTab === "settings" ? 1 : 0, zIndex: activeTab === "settings" ? 1 : 0, scale: activeTab === "settings" ? 1 : 0.98 }}
              transition={{ duration: 0.25, ease: "easeInOut" }}
              style={{ position: "absolute", inset: 0, overflowY: "auto", overflowX: "hidden", pointerEvents: activeTab === "settings" ? "auto" : "none" }}
            >
              <SettingsPanel />
            </motion.div>
          </ErrorBoundary>
        </div>
      </div>
      <Toaster position="bottom-center" theme={theme} toastOptions={{ style: { background: "var(--bg-card)", color: "var(--text-primary)", border: "1px solid var(--border-light)" } }} />
    </ErrorBoundary>
  );
}
