// Client-side heuristic checks. These are weak signals only: a genuine
// screenshot can trip a warning, and an edited one can pass them all.
// They are presented as indicators, never as proof.

export const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MB
export const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp"];

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function ageLabel(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// Basic canvas statistics: brightness, colour diversity, and a rough
// sharpness estimate from neighbouring-pixel differences. Heavily
// re-compressed or repeatedly forwarded screenshots tend to be softer
// and less colour-diverse, but so can genuine ones sent via chat apps.
export function canvasStats(img) {
  const maxSide = 320;
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const colours = new Set();
  let brightnessSum = 0;
  let edgeSum = 0;
  let edgeCount = 0;
  const grey = new Float32Array(w * h);

  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    grey[p] = lum;
    brightnessSum += lum;
    // Quantise to 4 bits/channel so near-identical colours collapse.
    colours.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  }
  for (let y = 0; y < h; y += 1) {
    for (let x = 1; x < w; x += 1) {
      edgeSum += Math.abs(grey[y * w + x] - grey[y * w + x - 1]);
      edgeCount += 1;
    }
  }

  return {
    avgBrightness: Math.round(brightnessSum / (w * h)),
    distinctColours: colours.size,
    sharpness: edgeCount ? +(edgeSum / edgeCount).toFixed(2) : 0,
  };
}

// Returns a list of { name, status: "pass" | "warn" | "info", detail }.
export function runHeuristics(file, img) {
  const checks = [];
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const aspect = height ? width / height : 0;

  checks.push({
    name: "File type",
    status: ACCEPTED_TYPES.includes(file.type) ? "pass" : "warn",
    detail: `${file.type || "unknown type"} · ${formatBytes(file.size)}. Phone screenshots are usually PNG or JPEG.`,
  });

  checks.push({
    name: "File size",
    status: file.size < 30 * 1024 ? "warn" : "pass",
    detail:
      file.size < 30 * 1024
        ? `${formatBytes(file.size)} is unusually small for a full-screen screenshot — it may have been heavily compressed, cropped, or generated.`
        : `${formatBytes(file.size)} is in the normal range for a screenshot.`,
  });

  // Typical phone screens are tall: aspect (w/h) roughly 0.40–0.60.
  const phoneLike = aspect >= 0.38 && aspect <= 0.65;
  checks.push({
    name: "Dimensions & aspect ratio",
    status: phoneLike ? "pass" : "warn",
    detail: `${width} × ${height}px (aspect ${aspect.toFixed(2)}). ${
      phoneLike
        ? "Consistent with a phone screen."
        : "Not a typical full phone-screen shape — it may be cropped or taken from another source. Cropping alone is not evidence of fraud."
    }`,
  });

  checks.push({
    name: "Resolution",
    status: width < 600 ? "warn" : "pass",
    detail:
      width < 600
        ? `Only ${width}px wide. Low resolution makes editing harder to spot and can hide inconsistencies.`
        : `${width}px wide — enough detail to inspect text and logos.`,
  });

  if (file.lastModified) {
    const age = Date.now() - file.lastModified;
    checks.push({
      name: "File last modified",
      status: "info",
      detail: `${new Date(file.lastModified).toLocaleString()} (${ageLabel(age)}). Compare this with the payment date/time shown in the screenshot — a big mismatch is worth questioning. Note: forwarding a file can reset this.`,
    });
  }

  try {
    const stats = canvasStats(img);
    checks.push({
      name: "Image sharpness",
      status: stats.sharpness < 2 ? "warn" : "pass",
      detail:
        stats.sharpness < 2
          ? `Soft image (edge score ${stats.sharpness}). Repeated compression or blurring can mask edits.`
          : `Crisp image (edge score ${stats.sharpness}), typical of a direct screenshot.`,
    });
    checks.push({
      name: "Colour & brightness",
      status: "info",
      detail: `Average brightness ${stats.avgBrightness}/255 across ~${stats.distinctColours.toLocaleString()} distinct colours (sampled). Very flat images can indicate a generated or heavily processed picture.`,
    });
  } catch {
    checks.push({
      name: "Image statistics",
      status: "info",
      detail: "Could not compute canvas statistics for this image in the browser.",
    });
  }

  return checks;
}
