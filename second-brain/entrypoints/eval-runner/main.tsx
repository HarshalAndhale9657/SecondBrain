import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../sidepanel/styles.css";

function EvalRunner() {
  const [file, setFile] = useState<File | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [total, setTotal] = useState(0);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      setFile(e.target.files[0]);
    }
  };

  const runEval = async () => {
    if (!file) return;
    setIsRunning(true);
    
    const text = await file.text();
    const questions = JSON.parse(text);
    setTotal(questions.length);
    
    const logs = [];

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      setProgress(i + 1);
      
      try {
        const reqId = crypto.randomUUID();

        const res: any = await new Promise((resolve, reject) => {
          const handler = (msg: any) => {
            if (msg.type === "QUERY_RESPONSE" && msg.payload.requestId === reqId) {
              chrome.runtime.onMessage.removeListener(handler);
              clearTimeout(timeoutId);
              resolve(msg.payload);
            }
          };
          chrome.runtime.onMessage.addListener(handler);

          chrome.runtime.sendMessage({
            type: "QUERY",
            payload: { requestId: reqId, query: q.question, conversationHistory: [] }
          });

          // Timeout to prevent infinite freeze if Service Worker dies
          const timeoutId = setTimeout(() => {
            chrome.runtime.onMessage.removeListener(handler);
            resolve({ error: "Service Worker timeout after 45s (probably died during rate-limit wait)" });
          }, 45000);
        });

        logs.push({
          question_id: q.id,
          question: q.question,
          topology: q.topology,
          expected: q.ground_truth_answer,
          actual_answer: res.error ? `ERROR: ${res.error}` : res.answer,
          retrieved_chunks: res.retrievedChunks || [],
          is_negative_case: res.isNegative || false,
          score: "PENDING_MANUAL_REVIEW"
        });

        // 25-second delay to strictly respect Groq's 6000 TPM limit (approx 2 requests per minute)
        if (i < questions.length - 1) {
          await new Promise(r => setTimeout(r, 25000));
        }

      } catch (err: any) {
        logs.push({
          question_id: q.id,
          question: q.question,
          topology: q.topology,
          expected: q.ground_truth_answer,
          actual_answer: `CRASH: ${err.message}`,
          retrieved_chunks: [],
          is_negative_case: false,
          score: "PENDING_MANUAL_REVIEW"
        });
      }
    }

    // Download logs
    const blob = new Blob([JSON.stringify(logs, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "eval-logs-output.json";
    a.click();

    setIsRunning(false);
  };

  return (
    <div style={{ padding: "2rem", fontFamily: "system-ui" }}>
      <h1>Second Brain - Evaluation Runner</h1>
      <p>Upload your filled <code>eval/questions.json</code> to run the pipeline against your real IndexedDB history.</p>
      <input type="file" accept=".json" onChange={handleFileChange} />
      <br /><br />
      <button 
        onClick={runEval} 
        disabled={!file || isRunning}
        style={{ padding: "8px 16px", cursor: "pointer" }}
      >
        {isRunning ? `Running... (${progress}/${total})` : "Run Evaluation"}
      </button>
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  root.render(<EvalRunner />);
}
