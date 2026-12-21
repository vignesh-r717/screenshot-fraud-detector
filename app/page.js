"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ACCEPTED_TYPES, MAX_FILE_BYTES, runHeuristics } from "@/lib/heuristics";

const FIELD_LABELS = [
  ["amount", "Amount"],
  ["payee", "Payee"],
  ["upiId", "UPI ID"],
  ["utr", "UTR / transaction ID"],
  ["dateTime", "Date / time shown"],
  ["appOrBank", "App / bank"],
  ["status", "Status shown"],
];

function scoreColour(score) {
  if (score === null || score === undefined) return "var(--warn)";
  if (score < 35) return "var(--pass)";
  if (score < 65) return "var(--warn)";
  return "var(--fail)";
}

function Checks({ checks }) {
  if (!checks?.length) return <p className="empty">No checks to show yet.</p>;
  return (
    <div>
      {checks.map((check, i) => (
        <div className="check" key={`${check.name}-${i}`}>
          <span className={`pill ${check.status}`}>{check.status}</span>
          <div>
            <div className="name">{check.name}</div>
            <div className="detail">{check.explanation || check.detail}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

export default function Home() {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [heuristics, setHeuristics] = useState([]);
  const [aiConfigured, setAiConfigured] = useState(null); // null = unknown yet
  const [analysing, setAnalysing] = useState(false);
  const [aiResult, setAiResult] = useState(null);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetch("/api/analyze")
      .then((res) => res.json())
      .then((data) => setAiConfigured(Boolean(data.aiConfigured)))
      .catch(() => setAiConfigured(false));
  }, []);

  useEffect(() => () => previewUrl && URL.revokeObjectURL(previewUrl), [previewUrl]);

  const reset = useCallback(() => {
    setFile(null);
    setPreviewUrl(null);
    setHeuristics([]);
    setAiResult(null);
    setNotice(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = "";
  }, []);

  const acceptFile = useCallback(
    (candidate) => {
      setError(null);
      setNotice(null);
      setAiResult(null);
      if (!candidate) return;
      if (!ACCEPTED_TYPES.includes(candidate.type)) {
        setError("That file is not a PNG, JPEG, or WebP image. Please upload a screenshot image.");
        return;
      }
      if (candidate.size > MAX_FILE_BYTES) {
        setError("That image is larger than 8 MB. Please upload a smaller screenshot.");
        return;
      }
      const url = URL.createObjectURL(candidate);
      const img = new Image();
      img.onload = () => {
        setFile(candidate);
        setPreviewUrl(url);
        setHeuristics(runHeuristics(candidate, img));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        setError("That file could not be read as an image. It may be corrupted or mislabelled.");
      };
      img.src = url;
    },
    []
  );

  async function analyse() {
    if (!file) return;
    setAnalysing(true);
    setError(null);
    setNotice(null);
    setAiResult(null);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch("/api/analyze", { method: "POST", body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Analysis failed. Please try again.");
        return;
      }
      if (!data.aiConfigured) {
        setAiConfigured(false);
        setNotice(data.message);
        return;
      }
      setAiResult(data.result);
    } catch {
      setError("Could not reach the analysis service. Check your connection and try again.");
    } finally {
      setAnalysing(false);
    }
  }

  return (
    <main className="wrap">
      <header className="hero">
        <span className="badge">Payment / UPI screenshots</span>
        <h1>Screenshot Fraud Detector</h1>
        <p>
          Upload a payment screenshot someone sent you. Get instant on-device checks plus,
          when configured, an AI vision analysis of fonts, alignment, logos, UTR format,
          timestamps, and editing artifacts.
        </p>
      </header>

      <div className="grid">
        <section className="card">
          <h2>1. Upload the screenshot</h2>
          <p className="sub">
            Best results: the original full-screen screenshot (Google Pay, PhonePe, Paytm,
            BHIM, or a bank app), not a photo of a screen or a heavily forwarded copy.
            PNG, JPEG, or WebP, up to 8 MB.
          </p>

          {!previewUrl ? (
            <div
              className={`dropzone${dragging ? " dragging" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => e.key === "Enter" && inputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                acceptFile(e.dataTransfer.files?.[0]);
              }}
            >
              <div className="big">🖼️</div>
              <p>Drag &amp; drop the screenshot here</p>
              <small>or click to choose a file</small>
            </div>
          ) : (
            <div className="preview">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={previewUrl} alt="Uploaded payment screenshot preview" />
              <div className="filemeta">
                {file?.name} · {file ? `${(file.size / 1024).toFixed(0)} KB` : ""}
              </div>
            </div>
          )}

          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            onChange={(e) => acceptFile(e.target.files?.[0])}
          />

          {file && (
            <div className="row">
              <button className="btn-primary" onClick={analyse} disabled={analysing}>
                {analysing ? (
                  <>
                    <span className="spinner" /> Analysing…
                  </>
                ) : (
                  "2. Run AI analysis"
                )}
              </button>
              <button className="btn-ghost" onClick={() => inputRef.current?.click()}>
                Replace
              </button>
              <button className="btn-ghost" onClick={reset}>
                Remove
              </button>
            </div>
          )}

          {aiConfigured === false && (
            <div className="notice">
              <strong>AI analysis is not configured on this deployment.</strong> The
              on-device checks on the right still work. You don&apos;t need a paid OpenAI
              key: get a free Gemini key from Google AI Studio (no card required) and set{" "}
              <code>GEMINI_API_KEY</code>, or a free Groq key and set{" "}
              <code>GROQ_API_KEY</code>, or run a local Ollama model with{" "}
              <code>AI_PROVIDER=ollama</code> — in <code>.env.local</code> (locally) or in your
              hosting provider&apos;s environment variables — then restart or redeploy. See
              the README &quot;Free AI options&quot; section.
            </div>
          )}
          {notice && <div className="notice">{notice}</div>}
          {error && <div className="notice error">{error}</div>}

          <p className="sub" style={{ marginTop: 16 }}>
            🔒 Privacy: your image is processed in memory only and is not stored on the
            server. If AI analysis is configured, the image is sent to the configured
            vision-model provider to be analysed.
          </p>
        </section>

        <section className="card">
          <h2>Results</h2>
          {!file && (
            <p className="empty">
              Upload a screenshot to see instant on-device checks here. Then run AI
              analysis for a risk score, extracted payment fields, and specific red flags.
            </p>
          )}

          {file && (
            <>
              <h3>On-device checks (no API key needed)</h3>
              <Checks checks={heuristics} />
              <p className="empty">
                These are weak signals only — a genuine screenshot can warn, and an edited
                one can pass.
              </p>
            </>
          )}

          {aiResult && (
            <>
              <h3>AI analysis</h3>
              <div className="scorewrap">
                <div
                  className="score"
                  style={{
                    "--score": aiResult.riskScore ?? 0,
                    "--score-colour": scoreColour(aiResult.riskScore),
                  }}
                >
                  <div className="score-inner">
                    <b>{aiResult.riskScore ?? "—"}</b>
                    <span>risk / 100</span>
                  </div>
                </div>
                <div>
                  <div className="verdict">{aiResult.verdict}</div>
                  <div className="summary">{aiResult.summary}</div>
                </div>
              </div>

              <h3>Extracted fields</h3>
              <table className="fields">
                <tbody>
                  {FIELD_LABELS.map(([key, label]) => (
                    <tr key={key}>
                      <th>{label}</th>
                      <td>{aiResult.extracted?.[key] || "Not visible"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <h3>AI checks</h3>
              <Checks checks={aiResult.checks} />

              {aiResult.redFlags?.length > 0 && (
                <>
                  <h3>Red flags</h3>
                  <ul className="tight">
                    {aiResult.redFlags.map((flag, i) => (
                      <li key={i}>{flag}</li>
                    ))}
                  </ul>
                </>
              )}

              {aiResult.recommendedSteps?.length > 0 && (
                <>
                  <h3>Recommended verification</h3>
                  <ul className="tight">
                    {aiResult.recommendedSteps.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </section>
      </div>

      <div className="disclaimer">
        <strong>Important:</strong> results are indicators only, not proof of fraud or
        authenticity. A clean result does not guarantee a payment is real, and a warning
        does not prove someone is scamming you. Always verify the payment in your own
        bank or UPI app — check the credited amount and the UTR/transaction ID — before
        releasing goods or services. Never rely on a screenshot alone.
      </div>

      <footer>
        Open-source v1 · Heuristic checks run entirely in your browser · AI analysis is
        optional and bring-your-own-key
      </footer>
    </main>
  );
}
