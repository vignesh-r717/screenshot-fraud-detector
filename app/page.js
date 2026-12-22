"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ACCEPTED_TYPES, MAX_FILE_BYTES, runHeuristics } from "@/lib/heuristics";
import {
  SAMPLE_STATEMENT_CSV,
  analysePalette,
  combinedForensicsScore,
  compareImages,
  crossCheckQr,
  decodeQR,
  extractPdfTextBestEffort,
  loadHistory,
  makeThumbnail,
  matchStatement,
  parseStatement,
  parseUpiPayload,
  persistHistory,
  readMetadata,
  runCloneDetection,
  runELA,
  runNoiseMap,
  saveHistoryEntry,
} from "@/lib/forensics";

const FIELD_CARDS = [
  ["amount", "💰 Amount"],
  ["payee", "👤 Payee"],
  ["utr", "🔢 UTR / Transaction ID"],
  ["dateTime", "🗓️ Date / time shown"],
  ["appOrBank", "📱 App / bank"],
  ["upiId", "🆔 UPI ID"],
  ["status", "✅ Status shown"],
];

function scoreColour(score) {
  if (score === null || score === undefined) return "var(--warn)";
  if (score < 35) return "var(--pass)";
  if (score < 65) return "var(--warn)";
  return "var(--fail)";
}

function verdictClass(verdict) {
  if (!verdict) return "warn";
  if (verdict.includes("genuine")) return "pass";
  if (verdict.includes("fake")) return "fail";
  return "warn";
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

// Animated risk-score gauge.
function ScoreGauge({ score }) {
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (score === null || score === undefined) return;
    let frame;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 900);
      setShown(Math.round(score * (1 - Math.pow(1 - t, 3))));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [score]);
  return (
    <div
      className="score"
      style={{ "--score": shown, "--score-colour": scoreColour(score) }}
      role="img"
      aria-label={`Risk score ${score ?? "unknown"} out of 100`}
    >
      <div className="score-inner">
        <b>{score === null || score === undefined ? "—" : shown}</b>
        <span>risk / 100</span>
      </div>
    </div>
  );
}

function CopyButton({ value }) {
  const [copied, setCopied] = useState(false);
  if (!value) return null;
  return (
    <button
      className="copybtn no-print"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(String(value));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
    >
      {copied ? "Copied ✓" : "Copy"}
    </button>
  );
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("unreadable"));
    };
    img.src = url;
  });
}

const AI_ERROR_TITLES = {
  network: "🌐 Could not reach the AI service",
  timeout: "⏱️ AI service timed out",
  invalid_key: "🔑 API key rejected",
  quota: "🚦 AI rate limit / quota reached",
  provider_overload: "🛠️ AI provider overloaded",
  model_not_found: "🤖 AI model not found",
  bad_request: "⚠️ AI request rejected",
  bad_response: "📭 AI returned an unreadable reply",
  offline: "📴 You are offline",
  provider_error: "⚠️ AI analysis failed",
};

async function callAi(file) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    const err = new Error("This device is offline, so AI analysis cannot run right now.");
    err.kind = "offline";
    err.hint =
      "Reconnect (mobile hotspot works well if college Wi-Fi is blocking things) and retry. The on-device forensic checks below still work fully offline.";
    err.retryable = true;
    throw err;
  }
  const body = new FormData();
  body.append("file", file);
  let res;
  try {
    res = await fetch("/api/analyze", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(75000), // server retries internally; give it time
    });
  } catch (e) {
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    const err = new Error(
      timedOut
        ? "AI analysis took too long and timed out."
        : "Could not reach the analysis service on this device/server."
    );
    err.kind = timedOut ? "timeout" : "network";
    err.hint =
      "Check your connection — college/office Wi-Fi often blocks AI API calls, so try a mobile hotspot — then retry. The on-device forensic checks below still work.";
    err.retryable = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Analysis failed. Please try again.");
    err.kind = data.errorKind || "provider_error";
    err.hint = data.hint || null;
    err.retryable = Boolean(data.retryable);
    throw err;
  }
  return data;
}

export default function Home() {
  const [tab, setTab] = useState("analyze");
  const inputRef = useRef(null);
  const batchInputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [heuristics, setHeuristics] = useState([]);
  const [ela, setEla] = useState(null);
  const [elaBusy, setElaBusy] = useState(false);
  const [metadata, setMetadata] = useState(null);
  const [qrRaw, setQrRaw] = useState(null);
  const [qrChecked, setQrChecked] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(null);
  const [analysing, setAnalysing] = useState(false);
  const [aiResult, setAiResult] = useState(null);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [aiError, setAiError] = useState(null); // {kind,message,hint,retryable}
  const [online, setOnline] = useState(true);
  const [history, setHistory] = useState([]);
  const [historyView, setHistoryView] = useState(null);
  const [batch, setBatch] = useState([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [clone, setClone] = useState(null);
  const [palette, setPalette] = useState(null);
  const [noise, setNoise] = useState(null);
  const [compareFiles, setCompareFiles] = useState([null, null]);
  const [compareUrls, setCompareUrls] = useState([null, null]);
  const [compareResult, setCompareResult] = useState(null);
  const [statementText, setStatementText] = useState("");
  const [statementResult, setStatementResult] = useState(null);
  const [statementInfo, setStatementInfo] = useState(null);

  useEffect(() => {
    setOnline(navigator.onLine);
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    fetch("/api/analyze")
      .then((res) => res.json())
      .then((data) => setAiConfigured(Boolean(data.aiConfigured)))
      .catch(() => setAiConfigured(false));
    setHistory(loadHistory());
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  useEffect(() => () => previewUrl && URL.revokeObjectURL(previewUrl), [previewUrl]);

  const upi = useMemo(() => parseUpiPayload(qrRaw), [qrRaw]);
  const qrRows = useMemo(
    () => (upi && aiResult ? crossCheckQr(upi, aiResult.extracted) : []),
    [upi, aiResult]
  );

  const forensicsScore = useMemo(() => {
    if (!ela && !clone && !noise && !metadata) return null;
    const qrMismatch = qrRows.length
      ? qrRows.some((r) => r.status === "mismatch")
      : null;
    return combinedForensicsScore({ ela, clone, noise, metadata, qrMismatch });
  }, [ela, clone, noise, metadata, qrRows]);

  async function acceptCompare(index, candidate) {
    if (!candidate || !ACCEPTED_TYPES.includes(candidate.type)) return;
    const files = [...compareFiles];
    files[index] = candidate;
    setCompareFiles(files);
    setCompareResult(null);
    if (files[0] && files[1]) {
      try {
        const a = await loadImage(files[0]);
        const b = await loadImage(files[1]);
        setCompareUrls([a.url, b.url]);
        setCompareResult(await compareImages(a.img, b.img));
      } catch {
        setCompareResult(null);
      }
    } else {
      const { url } = await loadImage(candidate).catch(() => ({ url: null }));
      const urls = [...compareUrls];
      urls[index] = url;
      setCompareUrls(urls);
    }
  }

  async function acceptStatementFile(candidate) {
    if (!candidate) return;
    setStatementResult(null);
    try {
      let text = "";
      if (/pdf$/i.test(candidate.name) || candidate.type === "application/pdf") {
        text = await extractPdfTextBestEffort(candidate);
        if (text.replace(/\s/g, "").length < 40) {
          setStatementInfo(
            "Could not extract text from that PDF (most bank PDFs compress their text). Please download the statement as CSV/TXT from your bank, or copy-paste the statement text below."
          );
          return;
        }
      } else {
        text = await candidate.text();
      }
      setStatementText(text);
      const txns = parseStatement(text);
      setStatementInfo(`Parsed ${txns.length} transaction row(s) from ${candidate.name}.`);
    } catch {
      setStatementInfo("That statement file could not be read. Try CSV/TXT or paste the text.");
    }
  }

  function verifyAgainstStatement() {
    const txns = parseStatement(statementText);
    setStatementInfo(`Parsed ${txns.length} transaction row(s).`);
    setStatementResult(matchStatement(txns, aiResult?.extracted));
  }

  function downloadSampleStatement() {
    const blob = new Blob([SAMPLE_STATEMENT_CSV], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "sample-statement.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  const reset = useCallback(() => {
    setFile(null);
    setPreviewUrl(null);
    setHeuristics([]);
    setEla(null);
    setMetadata(null);
    setQrRaw(null);
    setQrChecked(false);
    setClone(null);
    setPalette(null);
    setNoise(null);
    setStatementResult(null);
    setAiResult(null);
    setAiError(null);
    setNotice(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = "";
  }, []);

  const acceptFile = useCallback(async (candidate) => {
    setError(null);
    setAiError(null);
    setNotice(null);
    setAiResult(null);
    setEla(null);
    setMetadata(null);
    setQrRaw(null);
    setQrChecked(false);
    setClone(null);
    setPalette(null);
    setNoise(null);
    setStatementResult(null);
    if (!candidate) return;
    if (!ACCEPTED_TYPES.includes(candidate.type)) {
      setError("That file is not a PNG, JPEG, or WebP image. Please upload a screenshot image.");
      return;
    }
    if (candidate.size > MAX_FILE_BYTES) {
      setError("That image is larger than 8 MB. Please upload a smaller screenshot.");
      return;
    }
    try {
      const { img, url } = await loadImage(candidate);
      setFile(candidate);
      setPreviewUrl(url);
      setHeuristics(runHeuristics(candidate, img));
      // Forensics run automatically, all on-device.
      setElaBusy(true);
      runELA(img)
        .then(setEla)
        .catch(() => setEla(null))
        .finally(() => setElaBusy(false));
      readMetadata(candidate).then(setMetadata).catch(() => setMetadata(null));
      setQrRaw(decodeQR(img));
      setQrChecked(true);
      // Heavier forensics after a tick so the preview paints first.
      setTimeout(() => {
        try { setClone(runCloneDetection(img)); } catch { setClone(null); }
        try { setPalette(analysePalette(img)); } catch { setPalette(null); }
        try { setNoise(runNoiseMap(img)); } catch { setNoise(null); }
      }, 30);
    } catch {
      setError("That file could not be read as an image. It may be corrupted or mislabelled.");
    }
  }, []);

  async function analyse() {
    if (!file) return;
    setAnalysing(true);
    setError(null);
    setAiError(null);
    setNotice(null);
    setAiResult(null);
    try {
      const data = await callAi(file);
      if (!data.aiConfigured) {
        setAiConfigured(false);
        setNotice(data.message);
        return;
      }
      setAiResult(data.result);
      // Save to history dashboard (thumbnail only, stays on this device).
      try {
        const { img, url } = await loadImage(file);
        const entry = {
          checkedAt: new Date().toISOString(),
          fileName: file.name,
          thumbnail: makeThumbnail(img),
          riskScore: data.result.riskScore,
          verdict: data.result.verdict,
          summary: data.result.summary,
          extracted: data.result.extracted,
          redFlags: data.result.redFlags,
        };
        URL.revokeObjectURL(url);
        setHistory(saveHistoryEntry(entry));
      } catch {
        /* history is best-effort */
      }
    } catch (e) {
      setAiError({
        kind: e.kind || "provider_error",
        message: e.message || "Could not reach the analysis service. Check your connection and try again.",
        hint: e.hint || null,
        retryable: e.retryable !== false,
      });
    } finally {
      setAnalysing(false);
    }
  }

  // ---------- batch ----------
  function acceptBatch(fileList) {
    const items = Array.from(fileList || [])
      .filter((f) => ACCEPTED_TYPES.includes(f.type) && f.size <= MAX_FILE_BYTES)
      .slice(0, 20)
      .map((f) => ({ file: f, status: "queued", score: null, verdict: null, amount: null, error: null }));
    setBatch(items);
  }

  async function runBatch() {
    setBatchRunning(true);
    const items = [...batch];
    for (let i = 0; i < items.length; i += 1) {
      items[i] = { ...items[i], status: "analysing" };
      setBatch([...items]);
      try {
        const { img, url } = await loadImage(items[i].file);
        const checks = runHeuristics(items[i].file, img);
        const warns = checks.filter((c) => c.status === "warn").length;
        const data = await callAi(items[i].file);
        if (data.aiConfigured) {
          items[i] = {
            ...items[i],
            status: "done",
            score: data.result.riskScore,
            verdict: data.result.verdict,
            amount: data.result.extracted?.amount || null,
            heuristicWarns: warns,
          };
          setHistory(
            saveHistoryEntry({
              checkedAt: new Date().toISOString(),
              fileName: items[i].file.name,
              thumbnail: makeThumbnail(img),
              riskScore: data.result.riskScore,
              verdict: data.result.verdict,
              summary: data.result.summary,
              extracted: data.result.extracted,
              redFlags: data.result.redFlags,
            })
          );
        } else {
          items[i] = {
            ...items[i],
            status: "done",
            score: null,
            verdict: "heuristics only (AI not configured)",
            heuristicWarns: warns,
          };
        }
        URL.revokeObjectURL(url);
      } catch (e) {
        items[i] = {
          ...items[i],
          status: "error",
          error: e.hint ? `${e.message} ${e.hint}` : e.message,
        };
      }
      setBatch([...items]);
    }
    setBatchRunning(false);
  }

  // ---------- history stats ----------
  const stats = useMemo(() => {
    const scored = history.filter((h) => typeof h.riskScore === "number");
    const avg = scored.length
      ? Math.round(scored.reduce((s, h) => s + h.riskScore, 0) / scored.length)
      : null;
    const fake = history.filter((h) => h.verdict === "likely fake").length;
    const buckets = [0, 0, 0, 0, 0]; // 0-19,20-39,40-59,60-79,80-100
    scored.forEach((h) => {
      buckets[Math.min(4, Math.floor(h.riskScore / 20))] += 1;
    });
    return {
      total: history.length,
      avg,
      fakePercent: history.length ? Math.round((fake / history.length) * 100) : 0,
      buckets,
      maxBucket: Math.max(1, ...buckets),
    };
  }, [history]);

  const tabs = [
    ["analyze", "🔍 Analyze"],
    ["batch", "🗂️ Batch"],
    ["compare", "⚖️ Compare"],
    ["history", `📊 History${history.length ? ` (${history.length})` : ""}`],
    ["how", "ℹ️ How it works"],
  ];

  return (
    <main className="wrap">
      <header className="hero no-print">
        <div className="hero-shield" aria-hidden="true">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
            <path d="M12 2.5 4.5 5.2v5.6c0 4.9 3.2 8.6 7.5 10.7 4.3-2.1 7.5-5.8 7.5-10.7V5.2L12 2.5Z" fill="url(#shieldGrad)" opacity=".95"/>
            <path d="m8.6 12.1 2.3 2.3 4.5-4.8" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"/>
            <defs><linearGradient id="shieldGrad" x1="4" y1="2" x2="20" y2="22"><stop stopColor="#2dd4ee"/><stop offset=".55" stopColor="#5b9bff"/><stop offset="1" stopColor="#8b7cff"/></linearGradient></defs>
          </svg>
        </div>
        <span className="badge">Payment / UPI screenshots · AI + image forensics</span>
        {!online && (
          <div>
            <span className="badge offline-badge">
              📴 Offline — AI analysis unavailable, on-device forensics still work
            </span>
          </div>
        )}
        <h1>Screenshot <span className="grad">Fraud Detector</span></h1>
        <p>
          Upload a payment screenshot someone sent you. Get on-device forensic checks
          (heuristics, Error Level Analysis, EXIF metadata, QR verification) plus,
          when configured, an AI vision analysis of fonts, alignment, logos, UTR
          format, timestamps, and editing artifacts.
        </p>
        <div className="hero-chips" aria-hidden="true">
          <span className="hero-chip">🔬 ELA heatmap</span>
          <span className="hero-chip">🧬 Clone detection</span>
          <span className="hero-chip">📷 EXIF metadata</span>
          <span className="hero-chip">🔳 QR cross-check</span>
          <span className="hero-chip">🏦 Bank statement match</span>
          <span className="hero-chip">🤖 AI vision score</span>
        </div>
        <nav className="tabs" aria-label="Sections">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              className={`tab${tab === key ? " active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>

      {tab === "analyze" && (
        <div className="grid">
          <section className="card no-print">
            <h2><span className="stepnum">1</span> Upload the screenshot</h2>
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
                      <span className="spinner" /> Analysing… (auto-retries if the network drops)
                    </>
                  ) : aiError ? (
                    "↻ Retry AI analysis"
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
                on-device forensic checks still work. You don&apos;t need a paid OpenAI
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
            {aiError && (
              <div className="notice error ai-error" role="alert">
                <strong>{AI_ERROR_TITLES[aiError.kind] || AI_ERROR_TITLES.provider_error}</strong>
                <div>{aiError.message}</div>
                {aiError.hint && <div className="ai-error-hint">{aiError.hint}</div>}
                <div className="row no-print">
                  <button className="btn-primary" onClick={analyse} disabled={analysing || !online}>
                    {analysing ? "Retrying…" : !online ? "📴 Offline — reconnect to retry" : "↻ Retry AI analysis"}
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={() =>
                      document.getElementById("forensics-results")?.scrollIntoView({ behavior: "smooth" })
                    }
                  >
                    View on-device forensics ↓
                  </button>
                </div>
              </div>
            )}

            <p className="sub" style={{ marginTop: 16 }}>
              🔒 Privacy: your image is processed in memory only and is not stored on the
              server. Forensic checks (ELA, EXIF, QR) run entirely in your browser. If AI
              analysis is configured, the image is sent to the configured vision-model
              provider to be analysed. History is saved only in this browser.
            </p>
          </section>

          <section className="card report">
            <div className="print-only report-head">
              <h2>Screenshot Fraud Detector — Analysis Report</h2>
              <p>Generated {new Date().toLocaleString()} · File: {file?.name || "—"}</p>
            </div>
            <h2 className="no-print" id="forensics-results"><span className="stepnum">2</span> Results</h2>
            {file && aiError && (
              <div className="notice ai-fallback-banner" role="status">
                <strong>🔬 AI unavailable — on-device forensics are complete.</strong>
                <div>
                  {forensicsScore
                    ? `Combined forensics score: ${forensicsScore.score}/100 (ELA, clone, noise, metadata, QR — computed in your browser, no internet needed). `
                    : "ELA, clone, noise, EXIF and QR checks below were computed in your browser, no internet needed. "}
                  For a demo this is the full forensic lab; retry AI when the network cooperates.
                </div>
                <div className="row no-print">
                  <button className="btn-ghost" onClick={analyse} disabled={analysing || !online}>
                    {analysing ? "Retrying AI…" : !online ? "📴 Offline" : "↻ Retry AI analysis"}
                  </button>
                </div>
              </div>
            )}
            {!file && (
              <div className="empty-state">
                <div className="big">🛡️</div>
                <b>Waiting for a screenshot</b>
                <p>
                  Upload one on the left to see instant on-device forensic checks here.
                  Then run AI analysis for a risk score, extracted payment fields, and
                  specific red flags.
                </p>
              </div>
            )}

            {file && (
              <>
                <h3>On-device heuristic checks (no API key needed)</h3>
                <Checks checks={heuristics} />
                <p className="empty">
                  These are weak signals only — a genuine screenshot can warn, and an edited
                  one can pass.
                </p>

                <h3>Error Level Analysis (ELA) heatmap</h3>
                {elaBusy && <p className="empty">Computing ELA heatmap…</p>}
                {ela && (
                  <>
                    <div className="ela-grid">
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={previewUrl} alt="Original screenshot" />
                        <figcaption>Original</figcaption>
                      </figure>
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={ela.heatmapUrl} alt="ELA heatmap" />
                        <figcaption>ELA heatmap (JPEG q{ela.quality})</figcaption>
                      </figure>
                    </div>
                    <div className="statline">
                      <span>Mean error <b>{ela.meanDiff}</b></span>
                      <span>Max error <b>{ela.maxDiff}</b></span>
                      <span>Hot pixels <b>{ela.hotPercent}%</b></span>
                    </div>
                    <p className="detail">{ela.verdict}</p>
                    <p className="empty">
                      How to read it: the image is re-saved as JPEG and the difference is
                      amplified. Areas edited or pasted at a different quality level glow
                      brighter than their surroundings. Text edges and logos naturally glow —
                      look for a flat region (amount, name, background patch) glowing unlike
                      the rest.
                    </p>
                  </>
                )}

                <h3>EXIF / metadata</h3>
                {metadata ? (
                  <>
                    <table className="fields">
                      <tbody>
                        {metadata.fields.map(([label, value]) => (
                          <tr key={label}>
                            <th>{label}</th>
                            <td>{value}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="detail">{metadata.note}</p>
                  </>
                ) : (
                  <p className="empty">Reading metadata…</p>
                )}

                <h3>QR code verification</h3>
                {qrChecked && !qrRaw && (
                  <p className="empty">
                    No QR code found in this image. (Payment success screenshots usually
                    don&apos;t contain one — this check matters when a QR is visible.)
                  </p>
                )}
                {qrRaw && !upi && (
                  <p className="detail">
                    QR code decoded, but it is not a UPI payload: <code>{qrRaw.slice(0, 120)}</code>
                  </p>
                )}
                {upi && (
                  <>
                    <table className="fields">
                      <tbody>
                        <tr><th>QR payee UPI ID</th><td>{upi.payeeVpa || "—"}</td></tr>
                        <tr><th>QR payee name</th><td>{upi.payeeName || "—"}</td></tr>
                        <tr><th>QR amount</th><td>{upi.amount ? `₹${upi.amount}` : "Not fixed in QR"}</td></tr>
                        {upi.note && <tr><th>QR note</th><td>{upi.note}</td></tr>}
                      </tbody>
                    </table>
                    {aiResult && qrRows.length > 0 && (
                      <>
                        <h3>QR vs screenshot cross-check</h3>
                        <table className="fields">
                          <thead>
                            <tr><th>Field</th><th>In QR</th><th>On screenshot (AI)</th><th>Match</th></tr>
                          </thead>
                          <tbody>
                            {qrRows.map((row) => (
                              <tr key={row.label}>
                                <th>{row.label}</th>
                                <td>{row.qrValue}</td>
                                <td>{row.aiValue}</td>
                                <td>
                                  <span className={`pill ${row.status === "match" ? "pass" : row.status === "mismatch" ? "fail" : "info"}`}>
                                    {row.status}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <p className="empty">
                          A mismatch means the visible payment details don&apos;t agree with
                          the QR embedded in the same image — verify independently before trusting it.
                        </p>
                      </>
                    )}
                    {!aiResult && (
                      <p className="empty">Run AI analysis to cross-check these QR fields against the screenshot text.</p>
                    )}
                  </>
                )}
              </>
            )}


                <h3>Clone / copy-move detection</h3>
                {clone ? (
                  <>
                    <div className="ela-grid">
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={previewUrl} alt="Original screenshot" />
                        <figcaption>Original</figcaption>
                      </figure>
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={clone.overlayUrl} alt="Clone detection overlay" />
                        <figcaption>Duplicated blocks boxed in red</figcaption>
                      </figure>
                    </div>
                    <div className="statline">
                      <span>Duplicated pairs <b>{clone.pairs}</b></span>
                      <span>Flagged blocks <b>{clone.flaggedBlocks}</b></span>
                      <span>Coverage <b>{clone.coverage}%</b></span>
                    </div>
                    <p className="detail">{clone.verdict}</p>
                  </>
                ) : (
                  <p className="empty">Running clone detection…</p>
                )}

                <h3>Noise consistency map</h3>
                {noise ? (
                  <>
                    <div className="ela-grid">
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={previewUrl} alt="Original screenshot" />
                        <figcaption>Original</figcaption>
                      </figure>
                      <figure>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={noise.heatmapUrl} alt="Noise consistency heatmap" />
                        <figcaption>Local texture/noise variance</figcaption>
                      </figure>
                    </div>
                    <div className="statline">
                      <span>Inconsistency index <b>{noise.inconsistency}</b></span>
                    </div>
                    <p className="detail">{noise.verdict}</p>
                  </>
                ) : (
                  <p className="empty">Computing noise map…</p>
                )}

                <h3>Colour palette vs app brand colours</h3>
                {palette ? (
                  <>
                    <div className="swatches">
                      {palette.dominant.map((c) => (
                        <div className="swatch" key={c.hex}>
                          <span className="chip" style={{ background: c.hex }} />
                          <b>{c.hex}</b>
                          <small>{c.percent}%</small>
                        </div>
                      ))}
                    </div>
                    {palette.brandMatches.length > 0 ? (
                      <table className="fields">
                        <tbody>
                          {palette.brandMatches.map((m) => (
                            <tr key={m.app}>
                              <th>{m.app} brand colour presence</th>
                              <td>{m.percent}% of sampled pixels</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="empty">
                        No known app brand colour (PhonePe purple, GPay blue/green, Paytm
                        blue, BHIM orange) detected in quantity. Fine for dark-mode or
                        bank-app screenshots; odd if the screenshot claims to be one of
                        those apps in light mode.
                      </p>
                    )}
                    <p className="empty">
                      A fake built in an editor often uses slightly wrong brand colours.
                      Compare the dominant colours above with the real app.
                    </p>
                  </>
                ) : (
                  <p className="empty">Analysing colours…</p>
                )}

                {forensicsScore && (
                  <>
                    <h3>Combined forensics score (on-device)</h3>
                    <div className="scorewrap">
                      <ScoreGauge score={forensicsScore.score} />
                      <div className="signalbars">
                        {forensicsScore.signals.map((signal) => (
                          <div className="signalbar" key={signal.name}>
                            <div className="signalhead">
                              <span>{signal.name}</span>
                              <b style={{ color: scoreColour(signal.score) }}>{signal.score}</b>
                            </div>
                            <div className="bartrack">
                              <div
                                className="barfill"
                                style={{ width: `${signal.score}%`, background: scoreColour(signal.score) }}
                              />
                            </div>
                            <small>{signal.detail} · weight {signal.weight}%</small>
                          </div>
                        ))}
                      </div>
                    </div>
                    <p className="empty">
                      Weighted merge of the on-device forensic signals only (ELA, clone,
                      noise, metadata, QR). Independent of the AI score below — when both
                      agree, confidence is higher.
                    </p>
                  </>
                )}

            {aiResult && (
              <>
                <h3>AI analysis</h3>
                <div className={`verdict-banner ${verdictClass(aiResult.verdict)}`}>
                  <ScoreGauge score={aiResult.riskScore} />
                  <div>
                    <div className="verdict">
                      {aiResult.verdict}{" "}
                      <span className={`pill ${verdictClass(aiResult.verdict)}`}>verdict</span>
                    </div>
                    <div className="summary">{aiResult.summary}</div>
                  </div>
                </div>

                <h3>Extracted payment fields</h3>
                <div className="fieldcards">
                  {FIELD_CARDS.map(([key, label]) => (
                    <div className="fieldcard" key={key}>
                      <div className="fieldlabel">{label}</div>
                      <div className="fieldvalue">
                        {aiResult.extracted?.[key] || <span className="empty">Not visible</span>}
                      </div>
                      <CopyButton value={aiResult.extracted?.[key]} />
                    </div>
                  ))}
                </div>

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


                <h3>🏦 Bank statement verification (ground truth)</h3>
                <p className="detail">
                  The strongest check of all: does this payment actually appear in the
                  receiving account&apos;s statement? Upload a statement CSV/TXT (PDF
                  best-effort) or paste statement text. Everything is parsed in your
                  browser — the statement never leaves this device.
                </p>
                <div className="row no-print">
                  <label className="btn-ghost filebtn">
                    Upload statement (CSV/TXT/PDF)
                    <input
                      type="file"
                      accept=".csv,.txt,.pdf,text/csv,text/plain,application/pdf"
                      hidden
                      onChange={(e) => acceptStatementFile(e.target.files?.[0])}
                    />
                  </label>
                  <button className="btn-ghost" onClick={downloadSampleStatement}>
                    ⬇️ Sample statement CSV (demo)
                  </button>
                </div>
                <textarea
                  className="statementbox no-print"
                  rows={5}
                  placeholder="…or paste statement text here (rows with date, description, UTR/reference, amount)"
                  value={statementText}
                  onChange={(e) => setStatementText(e.target.value)}
                />
                {statementInfo && <p className="empty">{statementInfo}</p>}
                <div className="row no-print">
                  <button
                    className="btn-primary"
                    onClick={verifyAgainstStatement}
                    disabled={!statementText.trim()}
                  >
                    Verify UTR {aiResult.extracted?.utr || ""} against statement
                  </button>
                </div>
                {statementResult && (
                  <div
                    className={`notice ${
                      statementResult.status === "match"
                        ? "success"
                        : statementResult.status === "nomatch"
                          ? "error"
                          : ""
                    }`}
                  >
                    <strong>
                      {statementResult.status === "match" && "✅ MATCH FOUND"}
                      {statementResult.status === "partial" && "⚠️ PARTIAL MATCH"}
                      {statementResult.status === "nomatch" && "🚨 NO MATCH"}
                      {statementResult.status === "nodata" && "ℹ️ Cannot verify yet"}
                    </strong>
                    <p style={{ margin: "6px 0 0" }}>{statementResult.message}</p>
                    {statementResult.transaction && (
                      <p className="statementrow">
                        <code>{statementResult.transaction.raw}</code>
                      </p>
                    )}
                  </div>
                )}

                <div className="row no-print">
                  <button className="btn-primary" onClick={() => window.print()}>
                    ⬇️ Download report (PDF)
                  </button>
                </div>
                <p className="empty no-print">
                  Opens the print dialog — choose &quot;Save as PDF&quot;. The report includes
                  the score, extracted fields, forensic checks, and red flags.
                </p>
              </>
            )}
          </section>
        </div>
      )}


      {tab === "compare" && (
        <section className="card no-print" style={{ marginTop: 28 }}>
          <h2>Side-by-side compare</h2>
          <p className="sub">
            Upload two screenshots (e.g. a known-genuine one and a suspected fake, or
            two versions of the same payment). The diff overlay highlights every
            changed pixel — edited amounts/names light up.
          </p>
          <div className="comparegrid">
            {[0, 1].map((index) => (
              <div key={index}>
                <label className="dropzone comparezone">
                  {compareUrls[index] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={compareUrls[index]} alt={`Screenshot ${index === 0 ? "A" : "B"}`} className="compareimg" />
                  ) : (
                    <>
                      <div className="big">🖼️</div>
                      <p>Screenshot {index === 0 ? "A" : "B"}</p>
                      <small>click to choose</small>
                    </>
                  )}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    hidden
                    onChange={(e) => acceptCompare(index, e.target.files?.[0])}
                  />
                </label>
                <div className="filemeta">{compareFiles[index]?.name || "No file chosen"}</div>
              </div>
            ))}
          </div>
          {compareResult && (
            <>
              <h3>Difference overlay</h3>
              <div className="ela-grid">
                <figure>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={compareUrls[0]} alt="Screenshot A" />
                  <figcaption>A</figcaption>
                </figure>
                <figure>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={compareResult.diffUrl} alt="Pixel difference overlay" />
                  <figcaption>Changed pixels glow</figcaption>
                </figure>
              </div>
              <div className="statline">
                <span>Similarity <b>{compareResult.similarity}%</b></span>
                <span>Changed pixels <b>{compareResult.changedPercent}%</b></span>
                <span>Mean difference <b>{compareResult.meanDiff}</b></span>
                <span>Same dimensions <b>{compareResult.sameDimensions ? "yes" : "no"}</b></span>
              </div>
              <p className="detail">
                {compareResult.changedPercent < 1
                  ? "Nearly identical images — if these were supposed to be two different payments, one is a reuse of the other."
                  : compareResult.changedPercent < 15
                    ? "Mostly identical with localised changes — exactly the pattern of an edited amount/name/date. Inspect the glowing regions."
                    : "Substantially different images. The overlay still shows where they diverge most."}
              </p>
            </>
          )}
        </section>
      )}

      {tab === "batch" && (
        <section className="card no-print" style={{ marginTop: 28 }}>
          <h2>Batch analysis</h2>
          <p className="sub">
            Upload up to 20 screenshots. Each one gets heuristic checks plus AI analysis
            (when configured), run one by one. Results are also saved to History.
          </p>
          <div
            className={`dropzone${dragging ? " dragging" : ""}`}
            role="button"
            tabIndex={0}
            onClick={() => batchInputRef.current?.click()}
            onKeyDown={(e) => e.key === "Enter" && batchInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              acceptBatch(e.dataTransfer.files);
            }}
          >
            <div className="big">🗂️</div>
            <p>Drag &amp; drop multiple screenshots here</p>
            <small>or click to choose files (PNG, JPEG, WebP · max 8 MB each)</small>
          </div>
          <input
            ref={batchInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            hidden
            onChange={(e) => acceptBatch(e.target.files)}
          />
          {batch.length > 0 && (
            <>
              <div className="row">
                <button className="btn-primary" onClick={runBatch} disabled={batchRunning}>
                  {batchRunning ? (
                    <>
                      <span className="spinner" /> Analysing batch…
                    </>
                  ) : (
                    `Run batch (${batch.length} image${batch.length === 1 ? "" : "s"})`
                  )}
                </button>
                <button className="btn-ghost" onClick={() => setBatch([])} disabled={batchRunning}>
                  Clear queue
                </button>
              </div>
              <div className="tablewrap">
                <table className="batchtable">
                  <thead>
                    <tr>
                      <th>File</th>
                      <th>Status</th>
                      <th>Risk score</th>
                      <th>Verdict</th>
                      <th>Amount</th>
                      <th>Heuristic warnings</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batch.map((item, i) => (
                      <tr key={`${item.file.name}-${i}`}>
                        <td className="filename">{item.file.name}</td>
                        <td>
                          {item.status === "analysing" ? (
                            <><span className="spinner dark" /> analysing</>
                          ) : (
                            item.status
                          )}
                          {item.error ? <div className="detail">{item.error}</div> : null}
                        </td>
                        <td>
                          {item.score !== null && item.score !== undefined ? (
                            <b style={{ color: scoreColour(item.score) }}>{item.score}/100</b>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {item.verdict ? (
                            <span className={`pill ${verdictClass(item.verdict)}`}>{item.verdict}</span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>{item.amount || "—"}</td>
                        <td>{item.heuristicWarns ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}

      {tab === "history" && (
        <section className="card no-print" style={{ marginTop: 28 }}>
          <h2>Check history dashboard</h2>
          <p className="sub">
            Past checks saved in this browser only (localStorage) — nothing is uploaded
            or stored on a server.
          </p>
          {history.length === 0 ? (
            <p className="empty">
              No checks yet. Run an AI analysis on the Analyze tab (or a batch) and it
              will appear here with its risk score.
            </p>
          ) : (
            <>
              <div className="statcards">
                <div className="statcard">
                  <b>{stats.total}</b>
                  <span>Total checks</span>
                </div>
                <div className="statcard">
                  <b style={{ color: scoreColour(stats.avg) }}>{stats.avg ?? "—"}</b>
                  <span>Average risk score</span>
                </div>
                <div className="statcard">
                  <b style={{ color: "var(--fail)" }}>{stats.fakePercent}%</b>
                  <span>Likely fake</span>
                </div>
                <div className="statcard">
                  <b>{history.filter((h) => h.verdict === "likely genuine").length}</b>
                  <span>Likely genuine</span>
                </div>
              </div>

              <h3>Risk score distribution</h3>
              <div className="barchart" role="img" aria-label="Risk score distribution chart">
                {stats.buckets.map((count, i) => (
                  <div className="barcol" key={i}>
                    <div className="barcount">{count || ""}</div>
                    <div
                      className="bar"
                      style={{
                        height: `${Math.max(4, (count / stats.maxBucket) * 110)}px`,
                        background: scoreColour(i * 20 + 10),
                      }}
                    />
                    <div className="barlabel">{i * 20}–{i === 4 ? 100 : i * 20 + 19}</div>
                  </div>
                ))}
              </div>

              <div className="row">
                <button
                  className="btn-ghost"
                  onClick={() => {
                    setHistory(persistHistory([]));
                    setHistoryView(null);
                  }}
                >
                  Clear all history
                </button>
              </div>

              <div className="historylist">
                {history.map((entry) => (
                  <div className="historyitem" key={entry.id}>
                    {entry.thumbnail ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={entry.thumbnail} alt="" className="thumb" />
                    ) : (
                      <div className="thumb placeholder">🖼️</div>
                    )}
                    <div className="historymeta">
                      <div className="name">{entry.fileName || "Screenshot"}</div>
                      <div className="detail">
                        {new Date(entry.checkedAt).toLocaleString()}
                        {entry.extracted?.amount ? ` · ${entry.extracted.amount}` : ""}
                        {entry.extracted?.payee ? ` · ${entry.extracted.payee}` : ""}
                      </div>
                    </div>
                    <div className="historyscore">
                      <b style={{ color: scoreColour(entry.riskScore) }}>
                        {entry.riskScore ?? "—"}
                      </b>
                      <span className={`pill ${verdictClass(entry.verdict)}`}>{entry.verdict}</span>
                    </div>
                    <div className="historyactions">
                      <button className="btn-ghost small" onClick={() => setHistoryView(entry)}>
                        View
                      </button>
                      <button
                        className="btn-ghost small"
                        onClick={() => {
                          setHistory(persistHistory(history.filter((h) => h.id !== entry.id)));
                          if (historyView?.id === entry.id) setHistoryView(null);
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {historyView && (
                <div className="historydetail">
                  <h3>
                    {historyView.fileName} — {new Date(historyView.checkedAt).toLocaleString()}
                  </h3>
                  <div className="scorewrap">
                    <ScoreGauge score={historyView.riskScore} />
                    <div>
                      <div className="verdict">{historyView.verdict}</div>
                      <div className="summary">{historyView.summary}</div>
                    </div>
                  </div>
                  <div className="fieldcards">
                    {FIELD_CARDS.map(([key, label]) => (
                      <div className="fieldcard" key={key}>
                        <div className="fieldlabel">{label}</div>
                        <div className="fieldvalue">
                          {historyView.extracted?.[key] || <span className="empty">Not visible</span>}
                        </div>
                        <CopyButton value={historyView.extracted?.[key]} />
                      </div>
                    ))}
                  </div>
                  {historyView.redFlags?.length > 0 && (
                    <>
                      <h3>Red flags</h3>
                      <ul className="tight">
                        {historyView.redFlags.map((flag, i) => (
                          <li key={i}>{flag}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  <div className="row">
                    <button className="btn-ghost" onClick={() => setHistoryView(null)}>
                      Close details
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {tab === "how" && (
        <section className="card no-print" style={{ marginTop: 28 }}>
          <h2>How it works</h2>
          <p className="sub">
            Four independent layers of checks. No single layer proves fraud — together
            they make a fake much harder to hide.
          </p>
          <div className="howgrid">
            <div className="howcard">
              <h3>1 · Heuristic checks</h3>
              <p>
                Instant, on-device: file type/size, dimensions vs real phone screens,
                resolution, last-modified time, sharpness and colour statistics.
              </p>
            </div>
            <div className="howcard">
              <h3>2 · Error Level Analysis</h3>
              <p>
                The image is re-saved as JPEG and the difference amplified into a heatmap.
                Pasted/edited regions saved at a different quality level glow brighter
                than their surroundings.
              </p>
            </div>
            <div className="howcard">
              <h3>3 · EXIF &amp; QR verification</h3>
              <p>
                Metadata can reveal editing software or a device/date that doesn&apos;t
                match the payment. If a UPI QR is visible, it is decoded and its
                amount/payee cross-checked against the screenshot text.
              </p>
            </div>
            <div className="howcard">
              <h3>4 · AI vision analysis</h3>
              <p>
                A vision model (Gemini / Groq / Ollama / OpenAI) inspects fonts,
                alignment, logos, UTR format, timestamps and editing artifacts, then
                returns a 0–100 risk score with extracted fields and red flags.
              </p>
            </div>
          </div>
          <h3>How to truly verify a UPI payment</h3>
          <ul className="tight">
            <li>Open <b>your own</b> bank/UPI app — never trust the sender&apos;s screenshot.</li>
            <li>Check the credited amount and match the 12-digit UTR/transaction ID.</li>
            <li>Wait for the bank SMS/credit entry if anything looks off.</li>
            <li>Release goods/services only after the money is visible in your account.</li>
          </ul>
          <p className="empty">
            Privacy: forensic checks run in your browser; the server processes the image
            in memory only and stores nothing. History lives in this browser&apos;s
            localStorage and can be cleared anytime from the History tab.
          </p>
        </section>
      )}

      <div className="disclaimer">
        <strong>Important:</strong> results are indicators only, not proof of fraud or
        authenticity. A clean result does not guarantee a payment is real, and a warning
        does not prove someone is scamming you. Always verify the payment in your own
        bank or UPI app — check the credited amount and the UTR/transaction ID — before
        releasing goods or services. Never rely on a screenshot alone.
      </div>

      <footer className="no-print">
        Screenshot Fraud Detector v2 · Heuristics, ELA, EXIF &amp; QR checks run entirely
        in your browser · AI analysis is optional and bring-your-own-key
      </footer>
    </main>
  );
}
