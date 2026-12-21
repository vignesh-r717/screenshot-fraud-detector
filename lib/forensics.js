// Client-side image forensics: Error Level Analysis (ELA), EXIF/metadata
// parsing, QR decoding and UPI payload parsing. Everything runs in the
// browser — no image leaves the device for these checks. Like the
// heuristics, these are indicators only, never proof of fraud.

import jsQR from "jsqr";

// ---------- helpers ----------

function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function scaledCanvas(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  return { canvas, ctx, w, h };
}

// Small JPEG thumbnail data URL for history storage.
export function makeThumbnail(img, maxSide = 180) {
  try {
    const { canvas } = scaledCanvas(img, maxSide);
    return canvas.toDataURL("image/jpeg", 0.7);
  } catch {
    return null;
  }
}

// ---------- Error Level Analysis ----------
// Recompress the image as JPEG at quality 0.9 and amplify the per-pixel
// difference. Regions edited/saved at a different quality level than the
// rest of the image tend to glow brighter. Text edges and high-contrast
// areas naturally glow too, so this is a hint, not proof.
export async function runELA(img, { quality = 0.9, amplify = 12, maxSide = 900 } = {}) {
  const { canvas, ctx, w, h } = scaledCanvas(img, maxSide);
  const original = ctx.getImageData(0, 0, w, h);

  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality)
  );
  if (!blob) throw new Error("ELA recompression failed in this browser.");
  const url = URL.createObjectURL(blob);
  try {
    const recompressed = await loadImageFromUrl(url);
    const c2 = document.createElement("canvas");
    c2.width = w;
    c2.height = h;
    const ctx2 = c2.getContext("2d", { willReadFrequently: true });
    ctx2.drawImage(recompressed, 0, 0, w, h);
    const again = ctx2.getImageData(0, 0, w, h);

    const heat = ctx.createImageData(w, h);
    let sum = 0;
    let max = 0;
    let hot = 0;
    const pixels = w * h;
    for (let i = 0; i < original.data.length; i += 4) {
      const dr = Math.abs(original.data[i] - again.data[i]);
      const dg = Math.abs(original.data[i + 1] - again.data[i + 1]);
      const db = Math.abs(original.data[i + 2] - again.data[i + 2]);
      const diff = Math.max(dr, dg, db);
      sum += diff;
      if (diff > max) max = diff;
      if (diff > 24) hot += 1;
      // Heat colour map: black -> purple -> red -> orange -> white.
      const v = Math.min(255, diff * amplify);
      heat.data[i] = v;
      heat.data[i + 1] = Math.max(0, v - 110) * 1.4;
      heat.data[i + 2] = v < 90 ? v * 1.6 : Math.max(0, 220 - v);
      heat.data[i + 3] = 255;
    }
    const heatCanvas = document.createElement("canvas");
    heatCanvas.width = w;
    heatCanvas.height = h;
    heatCanvas.getContext("2d").putImageData(heat, 0, 0);

    const meanDiff = +(sum / pixels).toFixed(2);
    const hotPercent = +((hot / pixels) * 100).toFixed(2);
    return {
      heatmapUrl: heatCanvas.toDataURL("image/png"),
      meanDiff,
      maxDiff: max,
      hotPercent,
      quality,
      verdict:
        hotPercent > 6
          ? "Large bright regions — parts of this image may have been saved/edited separately. Inspect the glowing areas (especially around amount/name)."
          : hotPercent > 1.5
            ? "Some bright regions. Normal around text edges and logos; suspicious if a flat area (amount, name, background patch) glows much more than its surroundings."
            : "Mostly uniform error level — consistent with a single, unedited save. (A careful fake can still look uniform.)",
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- EXIF / metadata (manual JPEG + PNG parsing, no deps) ----------

function readExifFromJpeg(view) {
  // Walk JPEG segments looking for APP1 "Exif\0\0".
  let offset = 2; // skip SOI
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const length = view.getUint16(offset + 2);
    if (marker === 0xe1 && length > 8) {
      const sig = String.fromCharCode(
        view.getUint8(offset + 4), view.getUint8(offset + 5),
        view.getUint8(offset + 6), view.getUint8(offset + 7)
      );
      if (sig === "Exif") return parseTiff(view, offset + 10);
    }
    offset += 2 + length;
  }
  return null;
}

function parseTiff(view, tiffStart) {
  const little = view.getUint16(tiffStart) === 0x4949; // "II"
  const u16 = (o) => view.getUint16(o, little);
  const u32 = (o) => view.getUint32(o, little);
  if (u16(tiffStart + 2) !== 42) return null;

  const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  function readValue(entryOffset) {
    const type = u16(entryOffset + 2);
    const count = u32(entryOffset + 4);
    const size = (TYPE_SIZES[type] || 1) * count;
    const valueOffset = size <= 4 ? entryOffset + 8 : tiffStart + u32(entryOffset + 8);
    if (valueOffset + size > view.byteLength) return null;
    if (type === 2) {
      // ASCII
      let s = "";
      for (let i = 0; i < count; i += 1) {
        const c = view.getUint8(valueOffset + i);
        if (c === 0) break;
        s += String.fromCharCode(c);
      }
      return s.trim() || null;
    }
    if (type === 3) return u16(valueOffset);
    if (type === 4) return u32(valueOffset);
    return null;
  }

  function readIfd(ifdOffset, wanted, out) {
    if (!ifdOffset || tiffStart + ifdOffset + 2 > view.byteLength) return;
    const entries = u16(tiffStart + ifdOffset);
    for (let i = 0; i < entries; i += 1) {
      const entry = tiffStart + ifdOffset + 2 + i * 12;
      if (entry + 12 > view.byteLength) break;
      const tag = u16(entry);
      if (wanted[tag]) {
        const value = readValue(entry);
        if (value !== null && value !== "") out[wanted[tag]] = value;
      }
      if (tag === 0x8769) {
        // Exif sub-IFD pointer
        readIfd(u32(entry + 8), { 0x9003: "dateTimeOriginal", 0x9004: "dateTimeDigitized" }, out);
      }
    }
  }

  const out = {};
  readIfd(u32(tiffStart + 4), {
    0x010f: "make",
    0x0110: "model",
    0x0131: "software",
    0x0132: "dateTime",
    0x010e: "description",
  }, out);
  return Object.keys(out).length ? out : null;
}

function readPngText(view) {
  // PNG tEXt / iTXt chunks sometimes carry Software / Creation Time.
  const out = {};
  let offset = 8;
  const decoder = new TextDecoder("latin1");
  while (offset + 8 <= view.byteLength) {
    const length = view.getUint32(offset);
    const type = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset + 4, 4));
    if (type === "tEXt" && length > 0 && offset + 8 + length <= view.byteLength) {
      const text = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset + 8, length));
      const sep = text.indexOf("\0");
      if (sep > 0) {
        const key = text.slice(0, sep).toLowerCase();
        const value = text.slice(sep + 1).trim();
        if (key.includes("software")) out.software = value;
        if (key.includes("creation") || key.includes("date")) out.dateTime = value;
        if (key.includes("author")) out.author = value;
      }
    }
    if (type === "IEND") break;
    offset += 12 + length;
  }
  return Object.keys(out).length ? out : null;
}

// Returns { found, fields: [{label, value}], note }
export async function readMetadata(file) {
  const fields = [
    ["File name", file.name],
    ["File type", file.type || "unknown"],
    ["File size", `${(file.size / 1024).toFixed(1)} KB`],
  ];
  if (file.lastModified) {
    fields.push(["File last modified", new Date(file.lastModified).toLocaleString()]);
  }
  let exif = null;
  try {
    const buffer = await file.arrayBuffer();
    const view = new DataView(buffer);
    if (file.type === "image/jpeg") exif = readExifFromJpeg(view);
    else if (file.type === "image/png") exif = readPngText(view);
  } catch {
    exif = null;
  }
  if (!exif) {
    return {
      found: false,
      fields,
      note: "No EXIF metadata found. That is normal for screenshots — phones usually strip EXIF from screenshots, and chat apps remove it when forwarding. A photo of a screen or an image exported from editing software is more likely to carry EXIF.",
    };
  }
  const labels = {
    make: "Camera/device make",
    model: "Device model",
    software: "Software (editing tool?)",
    dateTime: "Date/time in metadata",
    dateTimeOriginal: "Original capture date/time",
    dateTimeDigitized: "Digitized date/time",
    description: "Description",
    author: "Author",
  };
  for (const [key, label] of Object.entries(labels)) {
    if (exif[key]) fields.push([label, String(exif[key])]);
  }
  const edited = exif.software && /photoshop|gimp|picsart|snapseed|canva|illustrator|paint/i.test(exif.software);
  return {
    found: true,
    fields,
    note: edited
      ? `⚠️ Metadata names editing software ("${exif.software}") — this image passed through an editor. Strong reason to verify the payment independently.`
      : "Metadata present. Compare the dates/device with the payment shown; a mismatch is worth questioning. Metadata can be stripped or forged, so absence/presence alone proves nothing.",
  };
}

// ---------- QR decode + UPI payload ----------

export function decodeQR(img) {
  try {
    const { ctx, w, h } = scaledCanvas(img, 1400);
    const imageData = ctx.getImageData(0, 0, w, h);
    const result = jsQR(imageData.data, w, h, { inversionAttempts: "attemptBoth" });
    return result?.data || null;
  } catch {
    return null;
  }
}

// Parse upi://pay?pa=...&pn=...&am=...&tn=...&cu=INR
export function parseUpiPayload(raw) {
  if (!raw || !/^upi:\/\//i.test(raw.trim())) return null;
  try {
    const url = new URL(raw.trim());
    const params = url.searchParams;
    return {
      payeeVpa: params.get("pa"),
      payeeName: params.get("pn"),
      amount: params.get("am"),
      note: params.get("tn"),
      currency: params.get("cu") || "INR",
      raw,
    };
  } catch {
    return null;
  }
}

export function amountToNumber(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/[^0-9.]/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

// Cross-check QR UPI fields against AI-extracted fields.
// Returns [{label, qrValue, aiValue, status: match|mismatch|unknown}]
export function crossCheckQr(upi, extracted) {
  if (!upi) return [];
  const rows = [];
  const qrAmount = amountToNumber(upi.amount);
  const aiAmount = amountToNumber(extracted?.amount);
  rows.push({
    label: "Amount",
    qrValue: upi.amount ? `₹${upi.amount}` : "Not in QR",
    aiValue: extracted?.amount || "Not extracted",
    status:
      qrAmount !== null && aiAmount !== null
        ? Math.abs(qrAmount - aiAmount) < 0.01
          ? "match"
          : "mismatch"
        : "unknown",
  });
  const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const nameMatch =
    upi.payeeName && extracted?.payee
      ? norm(extracted.payee).includes(norm(upi.payeeName).slice(0, 8)) ||
        norm(upi.payeeName).includes(norm(extracted.payee).slice(0, 8))
      : null;
  rows.push({
    label: "Payee name",
    qrValue: upi.payeeName || "Not in QR",
    aiValue: extracted?.payee || "Not extracted",
    status: nameMatch === null ? "unknown" : nameMatch ? "match" : "mismatch",
  });
  const vpaMatch =
    upi.payeeVpa && extracted?.upiId
      ? norm(upi.payeeVpa) === norm(extracted.upiId)
      : null;
  rows.push({
    label: "Payee UPI ID (VPA)",
    qrValue: upi.payeeVpa || "Not in QR",
    aiValue: extracted?.upiId || "Not extracted",
    status: vpaMatch === null ? "unknown" : vpaMatch ? "match" : "mismatch",
  });
  return rows;
}

// ---------- History (localStorage) ----------

const HISTORY_KEY = "sfd-history-v1";
const HISTORY_MAX = 50;

export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHistoryEntry(entry) {
  const history = loadHistory();
  history.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ...entry });
  const trimmed = history.slice(0, HISTORY_MAX);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
  } catch {
    // Storage full (thumbnails): retry without thumbnails on older entries.
    try {
      const slim = trimmed.map((h, i) => (i > 5 ? { ...h, thumbnail: null } : h));
      localStorage.setItem(HISTORY_KEY, JSON.stringify(slim));
      return slim;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function persistHistory(history) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    /* ignore quota errors */
  }
  return history;
}

// ---------- Clone / copy-move detection (lite) ----------
// Block-matching on a downscaled grayscale copy: hash 16x16 blocks by their
// 4x4 sub-block means, flag distant block pairs with near-identical content.
// Flat blocks (solid backgrounds) are skipped — they match everywhere and
// mean nothing. Duplicated name/amount patches are the classic copy-move.
export function runCloneDetection(img, { maxWidth = 400, block = 16, step = 8 } = {}) {
  const scale = Math.min(1, maxWidth / img.naturalWidth);
  const w = Math.max(block, Math.round(img.naturalWidth * scale));
  const h = Math.max(block, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const grey = new Float32Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    grey[p] = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }

  const buckets = new Map();
  const blocks = [];
  for (let y = 0; y + block <= h; y += step) {
    for (let x = 0; x + block <= w; x += step) {
      // 4x4 sub-block means, quantised — robust to slight recompression.
      const features = [];
      let mean = 0;
      for (let sy = 0; sy < 4; sy += 1) {
        for (let sx = 0; sx < 4; sx += 1) {
          let sum = 0;
          const cell = block / 4;
          for (let yy = 0; yy < cell; yy += 1) {
            for (let xx = 0; xx < cell; xx += 1) {
              sum += grey[(y + sy * cell + yy) * w + (x + sx * cell + xx)];
            }
          }
          const m = sum / (cell * cell);
          features.push(m);
          mean += m;
        }
      }
      mean /= 16;
      const variance =
        features.reduce((s, f) => s + (f - mean) * (f - mean), 0) / 16;
      if (variance < 60) continue; // flat block: skip
      const key = features.map((f) => Math.round(f / 12)).join(",");
      const entry = { x, y, features };
      blocks.push(entry);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(entry);
    }
  }

  const flagged = new Map(); // "x,y" -> {x,y}
  let pairs = 0;
  for (const group of buckets.values()) {
    if (group.length < 2 || group.length > 40) continue;
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const a = group[i];
        const b = group[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < block * 3) continue; // neighbours naturally resemble
        const err =
          a.features.reduce((s, f, k) => s + Math.abs(f - b.features[k]), 0) / 16;
        if (err > 6) continue;
        pairs += 1;
        flagged.set(`${a.x},${a.y}`, a);
        flagged.set(`${b.x},${b.y}`, b);
      }
    }
  }

  // Overlay: original (downscaled) with red boxes on flagged blocks.
  const overlay = document.createElement("canvas");
  overlay.width = w;
  overlay.height = h;
  const octx = overlay.getContext("2d");
  octx.drawImage(canvas, 0, 0);
  octx.strokeStyle = "rgba(242,109,109,0.95)";
  octx.lineWidth = 2;
  for (const b of flagged.values()) octx.strokeRect(b.x, b.y, block, block);

  const coverage = blocks.length
    ? +((flagged.size / blocks.length) * 100).toFixed(1)
    : 0;
  return {
    overlayUrl: overlay.toDataURL("image/png"),
    pairs,
    flaggedBlocks: flagged.size,
    coverage,
    verdict:
      pairs === 0
        ? "No duplicated regions found. (Small or blurred copy-moves can still slip past this lite check.)"
        : coverage > 8
          ? "Many duplicated blocks — repeated UI elements (icons, list rows) can cause this, but check whether the boxed areas include the amount/name region."
          : "Some duplicated blocks found. Repeated icons/rows are normal; duplicated patches around the amount or payee name are a classic copy-move edit sign.",
  };
}

// ---------- Colour palette vs app brand colours ----------
const BRAND_COLOURS = [
  { app: "PhonePe", hex: "#5F259F", rgb: [95, 37, 159] },
  { app: "Google Pay", hex: "#4285F4", rgb: [66, 133, 244] },
  { app: "Google Pay", hex: "#34A853", rgb: [52, 168, 83] },
  { app: "Paytm", hex: "#002E6E", rgb: [0, 46, 110] },
  { app: "Paytm", hex: "#00B9F1", rgb: [0, 185, 241] },
  { app: "BHIM", hex: "#F26522", rgb: [242, 101, 34] },
];

export function analysePalette(img) {
  const { ctx, w, h } = scaledCanvas(img, 320);
  const { data } = ctx.getImageData(0, 0, w, h);
  const counts = new Map();
  const brandHits = new Map();
  let total = 0;
  for (let i = 0; i < data.length; i += 16) {
    // sample every 4th pixel
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    total += 1;
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    const entry = counts.get(key) || { count: 0, r: 0, g: 0, b: 0 };
    entry.count += 1;
    entry.r += r;
    entry.g += g;
    entry.b += b;
    counts.set(key, entry);
    for (const brand of BRAND_COLOURS) {
      const d = Math.hypot(r - brand.rgb[0], g - brand.rgb[1], b - brand.rgb[2]);
      if (d < 55) brandHits.set(brand.app, (brandHits.get(brand.app) || 0) + 1);
    }
  }
  const dominant = [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((e) => {
      const r = Math.round(e.r / e.count);
      const g = Math.round(e.g / e.count);
      const b = Math.round(e.b / e.count);
      return {
        hex: `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase(),
        percent: +((e.count / total) * 100).toFixed(1),
      };
    });
  const brandMatches = [...brandHits.entries()]
    .map(([app, hits]) => ({ app, percent: +((hits / total) * 100).toFixed(2) }))
    .filter((m) => m.percent >= 0.05)
    .sort((a, b) => b.percent - a.percent);
  return { dominant, brandMatches, brands: BRAND_COLOURS };
}

// ---------- Noise consistency map ----------
// Local variance per 8x8 block, rendered as a heatmap. Edited/pasted regions
// often carry different noise/texture than the surrounding screenshot.
export function runNoiseMap(img, { maxSide = 720, block = 8 } = {}) {
  const { ctx, w, h } = scaledCanvas(img, maxSide);
  const { data } = ctx.getImageData(0, 0, w, h);
  const grey = new Float32Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    grey[p] = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }
  const bw = Math.floor(w / block);
  const bh = Math.floor(h / block);
  const variances = [];
  for (let by = 0; by < bh; by += 1) {
    for (let bx = 0; bx < bw; bx += 1) {
      let mean = 0;
      for (let y = 0; y < block; y += 1)
        for (let x = 0; x < block; x += 1)
          mean += grey[(by * block + y) * w + bx * block + x];
      mean /= block * block;
      let variance = 0;
      for (let y = 0; y < block; y += 1)
        for (let x = 0; x < block; x += 1) {
          const d = grey[(by * block + y) * w + bx * block + x] - mean;
          variance += d * d;
        }
      variances.push(Math.sqrt(variance / (block * block)));
    }
  }
  const sorted = [...variances].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1;
  const mean = variances.reduce((s, v) => s + v, 0) / (variances.length || 1);
  const std = Math.sqrt(
    variances.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (variances.length || 1)
  );
  const inconsistency = mean ? +(std / mean).toFixed(2) : 0;

  const heat = document.createElement("canvas");
  heat.width = bw;
  heat.height = bh;
  const hctx = heat.getContext("2d");
  const imageData = hctx.createImageData(bw, bh);
  variances.forEach((v, i) => {
    const t = Math.min(1, v / (median * 6 + 1));
    imageData.data[i * 4] = Math.round(255 * t);
    imageData.data[i * 4 + 1] = Math.round(180 * t * t);
    imageData.data[i * 4 + 2] = Math.round(255 * (1 - t) * 0.6);
    imageData.data[i * 4 + 3] = 255;
  });
  hctx.putImageData(imageData, 0, 0);
  const scaled = document.createElement("canvas");
  scaled.width = w;
  scaled.height = h;
  const sctx = scaled.getContext("2d");
  sctx.imageSmoothingEnabled = false;
  sctx.drawImage(heat, 0, 0, w, h);

  return {
    heatmapUrl: scaled.toDataURL("image/png"),
    inconsistency,
    verdict:
      inconsistency > 1.6
        ? "Noise/texture varies a lot across the image. Text-heavy screenshots vary naturally, but a smooth patch inside a textured area (or vice versa) can mark an edit."
        : "Noise/texture is fairly consistent across the image, as expected for a single screenshot.",
  };
}

// ---------- Combined forensics score ----------
// Merges on-device signals into 0-100 (higher = more suspicious).
// Each signal contributes with a plain-language explanation.
export function combinedForensicsScore({ ela, clone, noise, metadata, qrMismatch }) {
  const signals = [];
  if (ela) {
    const score = Math.min(100, ela.hotPercent * 12);
    signals.push({
      name: "Error Level Analysis",
      score: Math.round(score),
      weight: 30,
      detail: `${ela.hotPercent}% hot pixels`,
    });
  }
  if (clone) {
    const score = Math.min(100, clone.coverage * 6 + (clone.pairs > 0 ? 15 : 0));
    signals.push({
      name: "Clone / copy-move",
      score: Math.round(score),
      weight: 25,
      detail: `${clone.pairs} duplicated block pairs (${clone.coverage}% coverage)`,
    });
  }
  if (noise) {
    const score = Math.min(100, Math.max(0, (noise.inconsistency - 0.8) * 70));
    signals.push({
      name: "Noise consistency",
      score: Math.round(score),
      weight: 20,
      detail: `inconsistency index ${noise.inconsistency}`,
    });
  }
  if (metadata) {
    const edited = /editing software/i.test(metadata.note);
    signals.push({
      name: "Metadata / EXIF",
      score: edited ? 90 : metadata.found ? 25 : 10,
      weight: 15,
      detail: edited
        ? "editing software named in metadata"
        : metadata.found
          ? "metadata present"
          : "no EXIF (normal for screenshots)",
    });
  }
  if (qrMismatch !== null && qrMismatch !== undefined) {
    signals.push({
      name: "QR cross-check",
      score: qrMismatch ? 95 : 0,
      weight: 10,
      detail: qrMismatch ? "QR fields mismatch screenshot" : "QR fields match",
    });
  }
  const totalWeight = signals.reduce((s, x) => s + x.weight, 0) || 1;
  const score = Math.round(
    signals.reduce((s, x) => s + x.score * x.weight, 0) / totalWeight
  );
  return { score, signals };
}

// ---------- Side-by-side compare / diff ----------
export async function compareImages(imgA, imgB, { maxSide = 640 } = {}) {
  const a = scaledCanvas(imgA, maxSide);
  const canvasB = document.createElement("canvas");
  canvasB.width = a.w;
  canvasB.height = a.h;
  const ctxB = canvasB.getContext("2d", { willReadFrequently: true });
  ctxB.drawImage(imgB, 0, 0, a.w, a.h);
  const dataA = a.ctx.getImageData(0, 0, a.w, a.h);
  const dataB = ctxB.getImageData(0, 0, a.w, a.h);
  const diff = a.ctx.createImageData(a.w, a.h);
  let changed = 0;
  let sum = 0;
  const pixels = a.w * a.h;
  for (let i = 0; i < dataA.data.length; i += 4) {
    const d = Math.max(
      Math.abs(dataA.data[i] - dataB.data[i]),
      Math.abs(dataA.data[i + 1] - dataB.data[i + 1]),
      Math.abs(dataA.data[i + 2] - dataB.data[i + 2])
    );
    sum += d;
    if (d > 28) changed += 1;
    const v = Math.min(255, d * 3);
    diff.data[i] = v;
    diff.data[i + 1] = Math.max(0, v - 120);
    diff.data[i + 2] = Math.max(0, 160 - v);
    diff.data[i + 3] = 255;
  }
  const diffCanvas = document.createElement("canvas");
  diffCanvas.width = a.w;
  diffCanvas.height = a.h;
  diffCanvas.getContext("2d").putImageData(diff, 0, 0);
  const changedPercent = +((changed / pixels) * 100).toFixed(2);
  return {
    diffUrl: diffCanvas.toDataURL("image/png"),
    changedPercent,
    similarity: +(100 - changedPercent).toFixed(2),
    meanDiff: +(sum / pixels).toFixed(2),
    sameDimensions:
      imgA.naturalWidth === imgB.naturalWidth &&
      imgA.naturalHeight === imgB.naturalHeight,
  };
}

// ---------- Bank statement verification (ground truth) ----------
// Parses CSV/TXT statement text entirely in the browser. Extracts per-line
// transactions with 12-digit UPI references (UTR), amounts and dates, then
// matches against the screenshot's extracted UTR + amount.

export const SAMPLE_STATEMENT_CSV = `Date,Description,Ref No/UTR,Debit,Credit,Balance
18/12/2026,UPI/DR/635412789045/SWIGGY/UTIB0001234,635412789045,349.00,,12450.50
19/12/2026,UPI/CR/635598712304/FRIEND NAME/SBIN0005678,635598712304,,500.00,12950.50
20/12/2026,UPI/DR/635701234567/ELECTRICITY BILL,635701234567,1200.00,,11750.50
21/12/2026,NEFT CR SALARY DECEMBER,NEFT123456789,,25000.00,36750.50
21/12/2026,UPI/DR/635812345678/AMAZON PAY,635812345678,899.00,,35851.50
`;

function extractRefs(text) {
  return [...new Set(text.match(/\b\d{12}\b/g) || [])];
}

function extractAmounts(text) {
  const matches = text.match(/(?:₹|Rs\.?|INR)?\s*\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+\.\d{2}/g) || [];
  return matches
    .map((m) => parseFloat(m.replace(/[^0-9.]/g, "")))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 10000000);
}

export function parseStatement(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const transactions = [];
  for (const line of lines) {
    const refs = extractRefs(line);
    const amounts = extractAmounts(line.replace(/\b\d{12}\b/g, " "));
    const dateMatch = line.match(
      /\b(\d{1,2}[-/ ](?:\d{1,2}|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[-/ ]\d{2,4}|\d{4}-\d{2}-\d{2})\b/i
    );
    // Skip header-ish lines with no ref, no date and no amount.
    if (!refs.length && !dateMatch && !amounts.length) continue;
    if (/^(date|txn|transaction|description|particulars)/i.test(line) && !refs.length) continue;
    transactions.push({
      raw: line.slice(0, 300),
      refs,
      amounts,
      date: dateMatch ? dateMatch[1] : null,
    });
  }
  return transactions;
}

// Best-effort PDF text extraction without heavy deps: pulls text-showing
// strings from uncompressed content streams. Most bank PDFs compress their
// streams, in which case this returns little/nothing and the UI tells the
// user to use CSV/TXT or paste text instead.
export async function extractPdfTextBestEffort(file) {
  const buffer = await file.arrayBuffer();
  const text = new TextDecoder("latin1").decode(buffer);
  const chunks = [];
  const tjPattern = /\((?:\\.|[^()\\]){2,}\)\s*Tj/g;
  let match;
  while ((match = tjPattern.exec(text)) !== null) {
    chunks.push(
      match[0]
        .replace(/\)\s*Tj$/, "")
        .slice(1)
        .replace(/\\([()\\])/g, "$1")
    );
  }
  return chunks.join("\n");
}

// Match screenshot fields against parsed statement transactions.
// Returns { status: "match"|"partial"|"nomatch"|"nodata", ... }
export function matchStatement(transactions, extracted) {
  const utr = (extracted?.utr || "").replace(/\D/g, "");
  const amount = amountToNumber(extracted?.amount);
  if (!transactions.length) {
    return { status: "nodata", message: "No transactions could be parsed from that statement text." };
  }
  if (!utr && amount === null) {
    return {
      status: "nodata",
      message: "Run AI analysis first so the screenshot UTR/amount can be matched against the statement.",
    };
  }
  const utrHit = utr
    ? transactions.find((t) => t.refs.includes(utr) || t.raw.replace(/\D/g, "").includes(utr))
    : null;
  if (utrHit) {
    const amountOk =
      amount === null || utrHit.amounts.some((a) => Math.abs(a - amount) < 0.01);
    return amountOk
      ? {
          status: "match",
          transaction: utrHit,
          message: "MATCH FOUND — this UTR and amount appear in the statement. This is the ground-truth check: the payment really reached the account.",
        }
      : {
          status: "partial",
          transaction: utrHit,
          message: `PARTIAL MATCH — the UTR exists in the statement but the amount differs (screenshot ₹${amount}, statement amounts: ${utrHit.amounts.join(", ") || "none parsed"}). Possible edited amount.`,
        };
  }
  const amountHit =
    amount !== null
      ? transactions.find((t) => t.amounts.some((a) => Math.abs(a - amount) < 0.01))
      : null;
  if (amountHit) {
    return {
      status: "partial",
      transaction: amountHit,
      message: `PARTIAL MATCH — an amount of ₹${amount} exists in the statement, but with a different/no UTR (${amountHit.refs.join(", ") || "no 12-digit ref on that row"}). Could be a different payment of the same amount — do not rely on this alone.`,
    };
  }
  return {
    status: "nomatch",
    message:
      "NO MATCH — neither the UTR nor the amount appears in this statement. If this is the receiving account's statement covering the payment date, the payment likely never arrived: treat the screenshot as fake until proven otherwise.",
  };
}
