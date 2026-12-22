import { NextResponse } from "next/server";

// The uploaded image is processed in memory only. It is never written to
// disk or stored. When an API key is configured it is sent to the
// configured vision-model provider for analysis.

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MB
const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp"];
const VERDICTS = ["likely genuine", "suspicious", "likely fake", "inconclusive"];

// All three providers expose an OpenAI-compatible chat-completions endpoint,
// so one code path serves all of them. Gemini and Groq both have free tiers
// (no card required); OpenAI is paid. Free-tier model names and limits change
// often — check Google AI Studio / the Groq console for current availability
// and override the model with GEMINI_MODEL / GROQ_MODEL / AI_MODEL if needed.
const PROVIDERS = {
  gemini: {
    label: "Google Gemini (free tier)",
    keyEnv: "GEMINI_API_KEY",
    modelEnv: "GEMINI_MODEL",
    defaultModel: "gemini-3.5-flash-lite",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  groq: {
    label: "Groq (free tier)",
    keyEnv: "GROQ_API_KEY",
    modelEnv: "GROQ_MODEL",
    defaultModel: "qwen/qwen3.8-27b",
    baseUrl: "https://api.groq.com/openai/v1",
  },
  ollama: {
    label: "Ollama (local, free & private)",
    keyEnv: null, // no API key: runs on your own machine/server
    modelEnv: "OLLAMA_MODEL",
    defaultModel: "qwen3-vl:8b-instruct",
    baseUrl: null, // OLLAMA_BASE_URL or http://localhost:11434, resolved below
  },
  openai: {
    label: "OpenAI",
    keyEnv: "OPENAI_API_KEY",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
    baseUrl: null, // OPENAI_BASE_URL or the OpenAI default, resolved below
  },
};

// Pick the provider: AI_PROVIDER wins; otherwise prefer a free key
// (Gemini, then Groq) over a paid OpenAI key.
function resolveProvider() {
  const requested = (process.env.AI_PROVIDER || "").trim().toLowerCase();
  if (requested) {
    if (!PROVIDERS[requested]) return { error: `AI_PROVIDER "${requested}" is not supported. Use gemini, groq, ollama, or openai.` };
    const cfg = PROVIDERS[requested];
    if (cfg.keyEnv && !process.env[cfg.keyEnv]) return { name: requested, cfg, missingKey: true };
    return { name: requested, cfg };
  }
  for (const name of ["gemini", "groq"]) {
    if (process.env[PROVIDERS[name].keyEnv]) return { name, cfg: PROVIDERS[name] };
  }
  // Ollama needs no key; treat an explicitly set OLLAMA_* var as opting in.
  if (process.env.OLLAMA_BASE_URL || process.env.OLLAMA_MODEL) {
    return { name: "ollama", cfg: PROVIDERS.ollama };
  }
  if (process.env.OPENAI_API_KEY) return { name: "openai", cfg: PROVIDERS.openai };
  return { name: null, cfg: null };
}

function providerSettings(name, cfg) {
  return {
    apiKey: cfg.keyEnv ? process.env[cfg.keyEnv] : null,
    model: process.env.AI_MODEL || process.env[cfg.modelEnv] || cfg.defaultModel,
    baseUrl: (name === "openai"
      ? process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"
      : name === "ollama"
        ? process.env.OLLAMA_BASE_URL || "http://localhost:11434"
        : cfg.baseUrl
    ).replace(/\/$/, ""),
  };
}

const NO_KEY_MESSAGE =
  "AI analysis is not configured on this deployment. You do not need a paid OpenAI key: get a free Gemini key from Google AI Studio (aistudio.google.com/apikey, no card required) and set GEMINI_API_KEY, or a free Groq key from console.groq.com and set GROQ_API_KEY — in .env.local locally, or in your hosting provider's environment variables — then restart/redeploy. Or run a local model free with Ollama: set AI_PROVIDER=ollama (see README). Heuristic checks in the browser still work without a key. See the README 'Free AI options' section.";

// ---- resilient provider calls -------------------------------------------
// College / office Wi-Fi often blocks or drops API calls, and free tiers
// throttle. So: retry transient failures with backoff, fall back to a
// second model where one exists, and always return a classified error
// ({ error, errorKind, hint, retryable }) the UI can explain in plain
// English. Provider error bodies are never echoed (they can contain
// account details) and keys are never logged.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errorResponse({ kind, message, hint, retryable = false, status = 502, provider = null, attempts = null }) {
  return NextResponse.json(
    { error: message, errorKind: kind, hint, retryable, provider, attempts },
    { status }
  );
}

const FORENSICS_HINT =
  "Good news: the on-device forensic checks (ELA, clone, noise, EXIF, QR and the combined forensics score) run entirely in your browser and still work — use those results below.";

function classifyFetchError(err, cfg, providerName) {
  const code = err?.cause?.code || err?.code || "";
  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return {
      kind: "timeout",
      retryable: true,
      message: `The AI provider (${cfg.label}) took too long to respond and the request timed out.`,
      hint: `This usually means a slow or unstable connection, or the provider is busy. Wait a few seconds and retry — on college Wi-Fi, switching to a mobile hotspot often fixes it. ${FORENSICS_HINT}`,
    };
  }
  return {
    kind: "network",
    retryable: true,
    message: `Could not reach the AI provider (${cfg.label})${code ? ` (${code})` : ""}.`,
    hint: `Your network may be blocking the AI service — college/office Wi-Fi commonly blocks API calls. Try a mobile hotspot or a different network, then retry.${providerName === "openai" ? " Also check OPENAI_BASE_URL if you set one." : ""} ${FORENSICS_HINT}`,
  };
}

function classifyHttpError(status, cfg, providerName, model) {
  const consoleName =
    providerName === "gemini"
      ? "Google AI Studio"
      : providerName === "groq"
        ? "the Groq console"
        : "your provider dashboard";
  if (status === 401 || status === 403) {
    return {
      kind: "invalid_key",
      retryable: false,
      message: `The AI provider (${cfg.label}) rejected the API key (HTTP ${status}).`,
      hint: `The key in ${cfg.keyEnv} is invalid, revoked, or not allowed to use this model. Create a fresh key in ${consoleName}, put it in .env.local (never commit it), and restart the app. Retrying with the same key will not help. ${FORENSICS_HINT}`,
    };
  }
  if (status === 429) {
    return {
      kind: "quota",
      retryable: true,
      message: `AI provider (${cfg.label}) rate limit / quota reached (HTTP 429).`,
      hint: `Free tiers have per-minute and per-day limits. Wait a minute and retry; if it keeps happening, check today's usage in ${consoleName}. ${FORENSICS_HINT}`,
    };
  }
  if (status === 404) {
    return {
      kind: "model_not_found",
      retryable: false,
      message: `The AI model "${model}" was not found at ${cfg.label} (HTTP 404).`,
      hint: `Free-tier model names change often. Check the current vision model name in ${consoleName} and set it via AI_MODEL or ${cfg.modelEnv} in .env.local, then restart. ${FORENSICS_HINT}`,
    };
  }
  if (status === 400) {
    return {
      kind: "bad_request",
      retryable: false,
      message: `The AI provider (${cfg.label}) rejected the request (HTTP 400).`,
      hint: `This is usually an invalid API key or a model name your account cannot use ("${model}"). Verify ${cfg.keyEnv} and the model (AI_MODEL / ${cfg.modelEnv}) in ${consoleName}, then restart. ${FORENSICS_HINT}`,
    };
  }
  if (status >= 500) {
    return {
      kind: "provider_overload",
      retryable: true,
      message: `The AI provider (${cfg.label}) is overloaded or having trouble (HTTP ${status}).`,
      hint: `This is on the provider's side, not your network or key. Wait a few seconds and retry. ${FORENSICS_HINT}`,
    };
  }
  return {
    kind: "provider_error",
    retryable: false,
    message: `AI provider (${cfg.label}) returned an error (HTTP ${status}).`,
    hint: `Check that ${cfg.keyEnv} is valid and "${model}" is a vision-capable model your account can use in ${consoleName}. ${FORENSICS_HINT}`,
  };
}

function systemPrompt() {
  const today = new Date().toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return `You are an assistant that inspects payment / UPI screenshots (for example Google Pay, PhonePe, Paytm, BHIM, or bank apps in India) for signs of editing or fabrication.

Today's date is ${today} (India). A transaction date on or before today is NOT a future date — never flag a past or current date as a red flag. Only flag a date that is after today.

You cannot prove fraud or authenticity from an image. Report indicators only, be calibrated, and prefer "inconclusive" when the image is blurry, cropped, or lacks enough detail.

Look carefully at:
- Font consistency: mixed fonts, weights, sizes, or anti-aliasing between amount, names, and labels.
- Alignment and spacing: misaligned text, uneven padding, elements that sit oddly versus the app's real layout.
- Logo and UI authenticity: wrong colours, distorted or low-quality logos, status bar / navigation elements that do not match the claimed app or a real phone UI.
- Amount and UTR/transaction ID plausibility: UPI UTRs are typically 12 digits; check format, digit spacing, and whether IDs look typed over.
- Timestamp consistency: date/time format, day-of-week agreement, and consistency between fields.
- Compression / editing artifacts: smudging, halos, clone-stamp repetition, inconsistent JPEG noise, or sharp text over a blurry background (or vice versa).
- Colour and contrast inconsistencies: patches with different background shade, brightness, or contrast, especially around the amount or payee name.

Extract fields only when actually visible; use null when not visible. Never invent a UTR, amount, or name.

Respond with ONLY a JSON object of this exact shape:
{
  "riskScore": <integer 0-100, higher = more likely edited/fake>,
  "verdict": "likely genuine" | "suspicious" | "likely fake" | "inconclusive",
  "summary": "<2-3 sentence plain-language summary>",
  "extracted": {
    "amount": <string or null>,
    "payee": <string or null>,
    "upiId": <string or null>,
    "utr": <string or null>,
    "dateTime": <string or null>,
    "appOrBank": <string or null>,
    "status": <string or null>
  },
  "checks": [
    { "name": "<check name>", "status": "pass" | "warn" | "fail", "explanation": "<what you observed>" }
  ],
  "redFlags": ["<specific concern>", "..."],
  "recommendedSteps": ["<verification step>", "..."]
}

Include checks for each area you could assess. Recommended steps should always include verifying the payment in the bank/UPI app and checking the UTR, and not releasing goods/services based on the screenshot alone.`;
}

function sanitiseResult(raw) {
  const result = raw && typeof raw === "object" ? raw : {};
  const score = Number(result.riskScore);
  const checks = Array.isArray(result.checks) ? result.checks : [];
  const extracted =
    result.extracted && typeof result.extracted === "object" ? result.extracted : {};

  const cleanString = (v) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null;
  const cleanList = (v) =>
    (Array.isArray(v) ? v : [])
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim().slice(0, 500))
      .slice(0, 12);

  return {
    riskScore: Number.isFinite(score)
      ? Math.min(100, Math.max(0, Math.round(score)))
      : null,
    verdict: VERDICTS.includes(result.verdict) ? result.verdict : "inconclusive",
    summary: cleanString(result.summary) || "The model did not return a summary.",
    extracted: {
      amount: cleanString(extracted.amount),
      payee: cleanString(extracted.payee),
      upiId: cleanString(extracted.upiId),
      utr: cleanString(extracted.utr),
      dateTime: cleanString(extracted.dateTime),
      appOrBank: cleanString(extracted.appOrBank),
      status: cleanString(extracted.status),
    },
    checks: checks
      .filter((c) => c && typeof c === "object")
      .map((c) => ({
        name: cleanString(c.name) || "Check",
        status: ["pass", "warn", "fail"].includes(c.status) ? c.status : "warn",
        explanation: cleanString(c.explanation) || "",
      }))
      .slice(0, 16),
    redFlags: cleanList(result.redFlags),
    recommendedSteps: cleanList(result.recommendedSteps),
  };
}

export async function GET() {
  const { name, cfg, missingKey, error } = resolveProvider();
  const configured = Boolean(name && !missingKey && !error);
  return NextResponse.json({
    aiConfigured: configured,
    provider: configured ? name : null,
    model: configured ? providerSettings(name, cfg).model : null,
  });
}

export async function POST(request) {
  let formData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected a multipart form upload with an image file." },
      { status: 400 }
    );
  }

  const file = formData.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json({ error: "No image file was uploaded." }, { status: 400 });
  }
  if (!ACCEPTED_TYPES.includes(file.type)) {
    return NextResponse.json(
      { error: "Only PNG, JPEG, or WebP images are supported." },
      { status: 400 }
    );
  }
  if (file.size === 0 || file.size > MAX_FILE_BYTES) {
    return NextResponse.json(
      { error: "Image must be between 1 byte and 8 MB." },
      { status: 400 }
    );
  }

  const { name: providerName, cfg, missingKey, error: providerError } = resolveProvider();
  if (providerError) {
    return NextResponse.json({ error: providerError }, { status: 500 });
  }
  if (!providerName) {
    return NextResponse.json({ aiConfigured: false, message: NO_KEY_MESSAGE });
  }
  if (missingKey) {
    return NextResponse.json({
      aiConfigured: false,
      message: `AI_PROVIDER is set to "${providerName}" but ${cfg.keyEnv} is not set. Set ${cfg.keyEnv} in .env.local (locally) or in your hosting provider's environment variables, then restart/redeploy. ${NO_KEY_MESSAGE}`,
    });
  }

  const { apiKey, model, baseUrl } = providerSettings(providerName, cfg);

  const buffer = Buffer.from(await file.arrayBuffer());
  const base64 = buffer.toString("base64");
  const dataUrl = `data:${file.type};base64,${base64}`;

  if (providerName === "ollama") {
    // Ollama's native chat API: base64 images + JSON-format output.
    // The image never leaves the machine/server running Ollama.
    let ollamaRes;
    try {
      ollamaRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        signal: AbortSignal.timeout(55000), // local models can be slow
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          stream: false,
          format: "json",
          options: { temperature: 0.1 },
          messages: [
            { role: "system", content: systemPrompt() },
            {
              role: "user",
              content:
                "Inspect this payment / UPI screenshot for signs of editing or fabrication and respond with the JSON object described.",
              images: [base64],
            },
          ],
        }),
      });
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      return errorResponse({
        kind: timedOut ? "timeout" : "network",
        retryable: true,
        provider: providerName,
        message: timedOut
          ? `Ollama at ${baseUrl} did not finish in time. Local models can be slow on the first run while they load into memory.`
          : `Could not reach Ollama at ${baseUrl}.`,
        hint: `Is Ollama installed and running (\`ollama serve\`) on this machine/server, and is OLLAMA_BASE_URL correct? Note Ollama cannot run inside Vercel serverless — run this app on the same machine/VPS as Ollama. ${FORENSICS_HINT}`,
      });
    }
    if (ollamaRes.status === 404) {
      return errorResponse({
        kind: "model_not_found",
        provider: providerName,
        message: `Ollama model "${model}" was not found.`,
        hint: `Pull it first with \`ollama pull ${model}\`, or set OLLAMA_MODEL / AI_MODEL to a vision model you have already pulled (check with \`ollama list\`). ${FORENSICS_HINT}`,
      });
    }
    if (!ollamaRes.ok) {
      return errorResponse({
        kind: "provider_error",
        retryable: ollamaRes.status >= 500,
        provider: providerName,
        message: `Ollama returned an error (HTTP ${ollamaRes.status}).`,
        hint: `Check that "${model}" is a vision-capable model and that Ollama has enough RAM/VRAM for it. ${FORENSICS_HINT}`,
      });
    }
    let ollamaPayload;
    try {
      ollamaPayload = await ollamaRes.json();
    } catch {
      return errorResponse({ kind: "bad_response", retryable: true, provider: providerName, message: "Ollama returned an unreadable response.", hint: `Retry once; if it repeats, try a stronger vision model via OLLAMA_MODEL. ${FORENSICS_HINT}` });
    }
    let ollamaParsed;
    try {
      const text = String(ollamaPayload?.message?.content || "")
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
      ollamaParsed = JSON.parse(text);
    } catch {
      return errorResponse({
        kind: "bad_response",
        retryable: true,
        provider: providerName,
        message: `Ollama model "${model}" did not return valid JSON.`,
        hint: `Retry once, or try a stronger vision model via OLLAMA_MODEL (for example qwen3-vl:8b-instruct). ${FORENSICS_HINT}`,
      });
    }
    return NextResponse.json({
      aiConfigured: true,
      provider: providerName,
      model,
      result: sanitiseResult(ollamaParsed),
    });
  }

  // Attempt plan (max 3 fetches, 20s each, inside the 60s budget):
  //   1. primary model
  //   2. fallback model if one exists (Gemini), else primary again
  //   3. primary again
  // Only transient failures retry: network drop, timeout, 429 quota,
  // 5xx overload, unreadable/invalid-JSON response. A rejected key or
  // unknown model fails fast — retrying cannot fix those.
  const fallbackModel =
    providerName === "gemini" && model !== "gemini-3.8-flash" ? "gemini-3.8-flash" : null;
  const attemptModels = [model, fallbackModel || model, model];
  const backoffMs = [0, 1000, 2500]; // before attempts 2 and 3 (+ jitter)
  let lastError = null;
  let attemptsMade = 0;

  for (let attempt = 0; attempt < attemptModels.length; attempt += 1) {
    const tryModel = attemptModels[attempt];
    if (attempt > 0) {
      const retryAfter = lastError?.retryAfterMs || 0;
      await sleep(Math.max(backoffMs[attempt], retryAfter) + Math.random() * 400);
    }
    attemptsMade = attempt + 1;

    let upstream;
    try {
      upstream = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        signal: AbortSignal.timeout(20000),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: tryModel,
          temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt() },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Inspect this payment / UPI screenshot for signs of editing or fabrication and respond with the JSON object described.",
                },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
        }),
      });
    } catch (err) {
      // Network unreachable / DNS / connection reset / timeout.
      lastError = classifyFetchError(err, cfg, providerName);
      continue;
    }

    if (!upstream.ok) {
      // Do not echo provider error bodies; they can contain account details.
      lastError = classifyHttpError(upstream.status, cfg, providerName, tryModel);
      const retryAfterSec = Number(upstream.headers.get("retry-after"));
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        lastError.retryAfterMs = Math.min(retryAfterSec * 1000, 5000);
      }
      // A fallback model may succeed where the primary is quota-limited
      // or missing; other non-retryable errors fail fast.
      const tryFallback =
        fallbackModel && tryModel !== fallbackModel && lastError.kind === "model_not_found";
      if (!lastError.retryable && !tryFallback) break;
      if (lastError.kind === "model_not_found" && tryModel === fallbackModel) break;
      continue;
    }

    let payload;
    try {
      payload = await upstream.json();
    } catch {
      lastError = {
        kind: "bad_response",
        retryable: true,
        message: `The AI provider (${cfg.label}) returned an unreadable response.`,
        hint: `This is usually a dropped connection mid-response. Retry — a mobile hotspot helps if college Wi-Fi keeps cutting out. ${FORENSICS_HINT}`,
      };
      continue;
    }

    let parsed;
    try {
      // Some providers wrap JSON in code fences despite JSON mode; strip them.
      const content = payload?.choices?.[0]?.message?.content;
      const text = String(content || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      parsed = JSON.parse(text);
    } catch {
      lastError = {
        kind: "bad_response",
        retryable: true,
        message: `The AI model ("${tryModel}") did not return valid JSON.`,
        hint: `Retry once; if it repeats, use a different model (AI_MODEL / ${cfg.modelEnv}). ${FORENSICS_HINT}`,
      };
      continue;
    }

    return NextResponse.json({
      aiConfigured: true,
      provider: providerName,
      model: tryModel,
      attempts: attemptsMade,
      result: sanitiseResult(parsed),
    });
  }

  const failure = lastError || classifyFetchError(new Error("unreachable"), cfg, providerName);
  return errorResponse({
    ...failure,
    provider: providerName,
    attempts: attemptsMade,
    message:
      attemptsMade > 1
        ? `${failure.message} (Tried ${attemptsMade} times${fallbackModel ? ", including a fallback model" : ""}.)`
        : failure.message,
  });
}
