# UPI Screenshot Fraud Detector

A small, deployable web app that checks a payment / UPI screenshot (Google Pay,
PhonePe, Paytm, BHIM, bank apps) for signs of editing or fabrication.

Upload a screenshot and you get:

- **Instant on-device heuristic checks** (no API key needed): file type/size,
  image dimensions and aspect ratio, resolution, file last-modified time, and
  basic canvas image statistics (sharpness, colour/brightness).
- **Image forensics (on-device, no API key)**: Error Level Analysis (ELA)
  heatmap (JPEG recompression difference), EXIF/metadata parsing (device,
  software, dates — editing-software tags flagged), and QR decoding with UPI
  payload (`pa`/`pn`/`am`) cross-checked against the AI-extracted fields.
- **Batch analysis**: queue up to 20 screenshots, analysed sequentially with
  a results table.
- **History dashboard**: past checks saved in browser localStorage with
  thumbnails, stats cards and a risk-score distribution chart.
- **PDF report export**: print-friendly report (browser "Save as PDF").
- **Extracted-field cards** with copy buttons for amount/payee/UTR/etc.
- **Deeper forensics**: clone/copy-move block-matching with overlay boxes,
  noise-consistency heatmap, colour-palette analysis vs known app brand
  colours (PhonePe/GPay/Paytm/BHIM), and a combined weighted **Forensics
  score** with per-signal bars.
- **Compare mode**: two screenshots side by side with a pixel-diff overlay
  and similarity %.
- **Bank statement verification (ground truth)**: upload/paste a statement
  (CSV/TXT; PDF best-effort) and match the screenshot UTR + amount against
  real transactions — MATCH / PARTIAL / NO MATCH. Parsed entirely in the
  browser; includes a sample statement CSV for demos.
- **Optional AI vision analysis**: when an API key is configured — a **free**
  Gemini or Groq key works, no paid OpenAI key needed (see
  [Free AI options](#free-ai-options-no-openai-key-needed)) — the image is
  sent to that provider's vision model, which returns a risk score
  (0–100), a verdict (`likely genuine` / `suspicious` / `likely fake` /
  `inconclusive`), extracted fields (amount, payee, UPI ID, UTR, date/time,
  app/bank, status), per-check results (font consistency, alignment/spacing,
  logo/UI authenticity, amount and UTR format plausibility, timestamp
  consistency, compression/editing artifacts, colour/contrast), red flags, and
  recommended verification steps.

> **Disclaimer:** Results are indicators only, not proof of fraud or
> authenticity. Always verify the payment in your own bank/UPI app — check the
> credited amount and the UTR/transaction ID — before releasing goods or
> services. Never rely on a screenshot alone.

> **Privacy:** Uploaded images are processed in memory only and are never
> stored on the server. If AI analysis is configured, the image is sent to the
> configured vision-model provider for analysis. Heuristic checks run entirely
> in the browser.

## Tech stack

- [Next.js](https://nextjs.org/) (App Router) + React + [jsQR](https://github.com/cozmo/jsQR) (QR decoding)
- One API route: `app/api/analyze/route.js`
- Deploys as-is on Vercel (or any Node host)

## Run locally

Requirements: Node.js 18.18+ and npm.

```bash
npm install
cp .env.example .env.local   # optional: add a free GEMINI_API_KEY (see below)
npm run dev
```

Open <http://localhost:3000>.

Without an API key the app runs in **heuristic-only mode** and clearly says so
in the UI. To enable AI analysis for free, put a Gemini key in `.env.local`
(see the next section for how to get one):

```bash
GEMINI_API_KEY=your-free-key-here
```

Restart `npm run dev` after changing env vars.

Production build:

```bash
npm run build
npm start
```

## Free AI options (no OpenAI key needed)

You do **not** need a paid OpenAI key. Two providers offer free tiers with
vision models, and this app supports both (plus OpenAI if you already have a
key). **Recommendation: start with Gemini** — its Flash models are strong at
reading screenshots/OCR-style detail, the free quota is enough for personal
use and testing, and getting a key takes about a minute with just a Google
account. Use Groq as a fast backup, or if Gemini's free quota/model
availability doesn't suit your region.

Provider selection: if `AI_PROVIDER` is set
(`gemini` | `groq` | `ollama` | `openai`) it wins; otherwise the app
auto-detects, preferring `GEMINI_API_KEY`, then `GROQ_API_KEY`, then Ollama
(if `OLLAMA_BASE_URL` or `OLLAMA_MODEL` is set), then `OPENAI_API_KEY`.

### Option 1 — Google Gemini (recommended, free)

1. Go to [Google AI Studio](https://aistudio.google.com/apikey) and sign in
   with a Google account. No credit card or billing account is needed for the
   free tier.
2. Click **Create API key** (accept the terms; a Google Cloud project is
   created for you automatically if you don't pick one).
3. Copy the key. Treat it like a password — never commit it or share it.
4. Set it locally in `.env.local`:

   ```bash
   GEMINI_API_KEY=your-free-key-here
   # Optional: AI_PROVIDER=gemini
   # Optional model override: GEMINI_MODEL=gemini-3.5-flash-lite
   ```

   …or on Vercel: Project → Settings → Environment Variables → add
   `GEMINI_API_KEY`, then redeploy.
5. Restart `npm run dev` (locally) and run an analysis. The default model is
   `gemini-3.5-flash-lite` via Gemini's OpenAI-compatible endpoint
   (`https://generativelanguage.googleapis.com/v1beta/openai`).

**Have Google AI Pro (Gemini Pro)?** The Pro subscription itself does not
automatically make API calls free — Gemini API billing is separate from the
subscription. However, Google AI Pro includes **$10/month in Google Cloud
credits for the Gemini API**, claimable in Google AI Studio (**Claim monthly
credits / Redeem**); each grant is valid for 12 months and applies to a paid
Gemini API key. Note that prepay billing may require a paid balance greater
than $0 before promotional credits apply. Practical path: start on the
free-tier key above, and claim the Pro credits later if you want higher
limits or paid models. Check AI Studio for the current terms, as offers
change.

### Option 2 — Groq (free)

1. Create a free account at [console.groq.com](https://console.groq.com) (no
   card required for the free tier) and create an API key under **API Keys**.
2. Set it locally in `.env.local`, or in Vercel's Environment Variables:

   ```bash
   GROQ_API_KEY=your-free-key-here
   # Optional: AI_PROVIDER=groq
   # Optional model override: GROQ_MODEL=qwen/qwen3.8-27b
   ```

3. Restart/redeploy. The default model is `qwen/qwen3.8-27b` (a vision model)
   via Groq's OpenAI-compatible endpoint (`https://api.groq.com/openai/v1`).

### Option 3 — Ollama (free, local, private)

[Ollama](https://ollama.com) runs open models on your own computer/server.
It's completely free, needs no API key, and **images never leave your
machine** — the most private option. The trade-offs: you need hardware with
enough RAM/VRAM for a vision model, it's slower than cloud APIs, and quality
depends on the model and hardware you run.

1. Install Ollama from [ollama.com](https://ollama.com) and make sure it's
   running (`ollama serve`, or the desktop app).
2. Pull a vision-capable model **before** first use (one-time download,
   several GB):

   ```bash
   ollama pull qwen3-vl:8b-instruct
   # Smaller/faster on modest hardware:
   # ollama pull qwen3-vl:4b-instruct
   ```

3. Configure the app in `.env.local`:

   ```bash
   AI_PROVIDER=ollama
   # Optional (default http://localhost:11434):
   # OLLAMA_BASE_URL=http://localhost:11434
   # Optional model override (default qwen3-vl:8b-instruct):
   # OLLAMA_MODEL=qwen3-vl:4b-instruct
   ```

4. Restart `npm run dev` and run an analysis. If Ollama is unreachable or the
   model isn't pulled, the app returns a clear error telling you what to fix.

**Important deployment note:** Ollama **cannot run inside Vercel serverless**
(or similar serverless hosts) — there's no persistent machine/GPU there. To
use Ollama in production, deploy this app on the **same machine or VPS** as
Ollama (e.g. `npm run build && npm start` on that box, behind your own
reverse proxy), or point `OLLAMA_BASE_URL` at an Ollama instance you expose
securely (authenticated reverse proxy / private network / tunnel — never
expose a raw Ollama port to the public internet; it has no auth of its own).
For a simple public Vercel deployment, use the free Gemini or Groq options
above instead.


### Free-tier caveats (read this)

- **Rate limits:** free tiers cap requests per minute/day and tokens per
  minute/day, per project/account. When you hit a cap the app shows a clear
  rate-limit error (HTTP 429) — wait and retry. Exact limits are shown in
  Google AI Studio / the Groq console for your project; they change over
  time, so trust those pages over any numbers in blogs or this README.
- **Model names change:** free-tier models get renamed, deprecated, or moved
  to paid tiers. If you get a model-not-found error, check the current
  vision/Flash model list in AI Studio or the Groq console and set
  `GEMINI_MODEL` / `GROQ_MODEL` (or `AI_MODEL`) to a current model ID.
- **Privacy:** on free tiers, providers may use submitted content to improve
  their products, per their terms (this is explicitly the case for Gemini's
  free tier in many regions). Check the provider's current terms, and don't
  upload sensitive screenshots (full account numbers, OTPs, personal
  documents) to a free tier. This app never stores your image itself; it is
  sent to the configured provider only for analysis.
- **Availability:** free tiers may not be available in every country/region,
  and neither provider guarantees free access forever. For a public,
  high-volume deployment, budget for a paid tier and add rate limiting.


## Environment variables

| Variable          | Required | Default                     | Purpose                                                                 |
| ----------------- | -------- | --------------------------- | ----------------------------------------------------------------------- |
| `AI_PROVIDER`     | No       | auto-detect                 | Force a provider: `gemini`, `groq`, `ollama`, or `openai`. Auto-detect prefers Gemini → Groq → Ollama (if `OLLAMA_*` set) → OpenAI. |
| `AI_MODEL`        | No       | provider default            | Override the model for the selected provider (beats the per-provider model vars). |
| `GEMINI_API_KEY`  | No       | —                           | Free Google AI Studio key; enables AI analysis on Gemini's free tier.   |
| `GEMINI_MODEL`    | No       | `gemini-3.5-flash-lite`     | Gemini vision/Flash model ID (check AI Studio — names change).          |
| `GROQ_API_KEY`    | No       | —                           | Free Groq key; enables AI analysis on Groq's free tier.                 |
| `GROQ_MODEL`      | No       | `qwen/qwen3.8-27b`          | Groq vision model ID (check the Groq console — names change).           |
| `OLLAMA_BASE_URL` | No       | `http://localhost:11434`    | Ollama server URL. Setting this (or `OLLAMA_MODEL`) opts into Ollama in auto-detect. |
| `OLLAMA_MODEL`    | No       | `qwen3-vl:8b-instruct`      | Ollama vision model; must be pulled first (`ollama pull <model>`).      |
| `OPENAI_API_KEY`  | No       | —                           | Paid OpenAI key (kept for backwards compatibility).                     |
| `OPENAI_MODEL`    | No       | `gpt-4o-mini`               | OpenAI vision-capable model name your account can use.                  |
| `OPENAI_BASE_URL` | No       | `https://api.openai.com/v1` | OpenAI-compatible API base URL (for compatible providers/gateways).     |

With no key set and Ollama not configured, the app runs in heuristic-only mode.

Never commit a real key. `.env.local` is git-ignored; `.env.example` contains
empty placeholders only.

## Deploy to Vercel

Option A — Git import (recommended):

1. Push this project to a GitHub/GitLab/Bitbucket repository.
2. In [Vercel](https://vercel.com/new), import the repository. Framework preset
   "Next.js" is detected automatically; no build settings need changing.
3. Under **Environment Variables**, add `GEMINI_API_KEY` (free, recommended)
   or `GROQ_API_KEY` (free) — or `OPENAI_API_KEY` if you prefer OpenAI.
   Optionally also set `AI_PROVIDER` / `AI_MODEL`.
4. Deploy. To change env vars later: Project → Settings → Environment
   Variables, then redeploy.

Option B — Vercel CLI:

```bash
npm i -g vercel
vercel            # first deploy (preview)
vercel env add GEMINI_API_KEY production
vercel --prod     # production deploy
```

Any other Node host works too: `npm run build && npm start`, with the same env
vars set in the host's dashboard.

## How it works

```
Browser                          Server (Next.js API route)
───────                          ──────────────────────────
Pick / drop image
  ├─ validate type + size
  ├─ preview
  ├─ heuristic checks (canvas)   POST /api/analyze (multipart)
  └─ "Run AI analysis" ────────►   ├─ validate type + size (≤ 8 MB)
                                   ├─ no API key → { aiConfigured: false }
                                   └─ key set → vision model call with a
                                      structured-JSON prompt → sanitised
                                      result (score, verdict, fields,
                                      checks, red flags, next steps)
```

- `app/page.js` — UI (upload, preview, results).
- `lib/heuristics.js` — client-side checks and canvas statistics.
- `lib/forensics.js` — ELA heatmap, EXIF/metadata parser, QR/UPI decode + cross-check, history storage.
- `app/api/analyze/route.js` — validation, provider call, response sanitising.
  Model output is clamped/whitelisted before it reaches the browser.
- Accepted images: PNG, JPEG, WebP, up to 8 MB. Bad files and provider
  failures return plain-language errors; provider error bodies are not echoed.

## Limitations

- A screenshot can never prove a payment happened. Only your bank/UPI app and
  the UTR can do that.
- Heuristics are weak signals: forwarded/compressed genuine screenshots can
  warn, and a well-made fake can pass.
- AI verdicts depend on image quality and the model; cropped or blurry images
  should come back `inconclusive`.
- This is a v1 for personal/small-team use. Before offering it publicly,
  consider rate limiting and abuse controls: on a free tier you'll hit the
  provider's rate limits, and on a paid tier every AI analysis costs money —
  either way, an open public endpoint can be abused at your expense.

## Extending it

- **Other screenshot types** (trading P&L, chat/social): add a prompt variant
  in `app/api/analyze/route.js` and a type selector in `app/page.js`.
- **OCR cross-checks**: run OCR (e.g. Tesseract) and compare extracted text
  against the model's fields; mismatches are a useful signal.
- **Metadata/EXIF**: parse EXIF client-side for editing-software tags.
- **History**: persist analyses (without the images) if users need an audit
  trail — add a database and be explicit about retention.
- **Batch mode**: accept multiple screenshots and flag duplicates/reuse.
