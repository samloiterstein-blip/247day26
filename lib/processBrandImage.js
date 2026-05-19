"use strict";

const path = require("path");

/** Max raw upload before we reject (default 100 MB). */
const MAX_RAW_BYTES = Math.max(
  5 * 1024 * 1024,
  Number(process.env.LOGO_MAX_UPLOAD_MB || 100) * 1024 * 1024
);

/** Longest edge after processing (map pins don’t need 8K sources). */
const MAX_EDGE_PX = Math.min(8192, Math.max(512, Number(process.env.LOGO_MAX_EDGE_PX || 4096)));
const DEFAULT_PREVIEW_SIZE = 256;

/**
 * Normalize huge PNG/JPEG/WebP/GIF/PDF for storage; pass SVG through (size-capped).
 * @param {object} [options]
 * @param {boolean} [options.skipTrim] — when true, skip whitespace trim (use for media-kit compositing).
 * Returns { buffer, ext, contentType } for upload.
 */
async function processBrandImage(buffer, originalName, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Empty image upload");
  }
  if (buffer.length > MAX_RAW_BYTES) {
    throw new Error(`Image must be ${Math.round(MAX_RAW_BYTES / (1024 * 1024))} MB or smaller`);
  }

  let ext = path.extname(originalName || "").toLowerCase() || ".png";
  if (ext !== ".pdf" && buffer.length > 4 && buffer.slice(0, 5).toString("latin1").startsWith("%PDF")) {
    ext = ".pdf";
  }

  const skipTrim = Boolean(options.skipTrim);
  const logoOptions = normalizeLogoOptions(options);
  const hasVisualTweaks =
    logoOptions.insetPct > 0 ||
    logoOptions.fit !== "contain" ||
    logoOptions.background !== "#ffffff";

  if (ext === ".svg" && !hasVisualTweaks) {
    return {
      buffer,
      ext: ".svg",
      contentType: "image/svg+xml",
    };
  }

  if (ext === ".pdf") {
    buffer = await renderPdfFirstPageAsPng(buffer);
    ext = ".png";
  }

  let sharp;
  try {
    sharp = require("sharp");
  } catch {
    return passthroughRaster(buffer, ext);
  }

  try {
    const sharpOpts = ext === ".gif" ? { pages: 1 } : {};
    let pipeline = sharp(buffer, { failOn: "none", ...sharpOpts }).rotate();
    // Crop per-logo whitespace so marks are legible in small circular map pins.
    // Media-kit logos skip trim so PDF/campaign art keeps intentional margins.
    if (!skipTrim) {
      pipeline = pipeline.trim({ threshold: 8 });
    }

    const meta = await pipeline.metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w > MAX_EDGE_PX || h > MAX_EDGE_PX) {
      pipeline = pipeline.resize({
        width: MAX_EDGE_PX,
        height: MAX_EDGE_PX,
        fit: "inside",
        withoutEnlargement: true,
      });
    }

    if (hasVisualTweaks) {
      const out = await renderIntoPinFrame(pipeline, logoOptions);
      return { buffer: out, ext: ".png", contentType: "image/png" };
    }

    const hasAlpha = meta.hasAlpha === true;
    if (hasAlpha || ext === ".png") {
      const out = await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
      return { buffer: out, ext: ".png", contentType: "image/png" };
    }

    const out = await pipeline.webp({ quality: 90, effort: 4 }).toBuffer();
    return { buffer: out, ext: ".webp", contentType: "image/webp" };
  } catch (err) {
    return passthroughRaster(buffer, ext);
  }
}

async function renderPdfFirstPageAsPng(pdfBuffer) {
  // First attempt with sharp directly (works when PDF support is available in libvips).
  try {
    const sharp = require("sharp");
    return await sharp(pdfBuffer, { density: 300, page: 0, pages: 1 })
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toBuffer();
  } catch {
    // Fall through to pdfjs render path below.
  }

  throw new Error(
    "PDF logos are not supported. Please export your logo as a PNG, JPG, or SVG and upload that instead."
  );
}

function passthroughRaster(buffer, ext) {
  const mime =
    ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".gif"
          ? "image/gif"
          : "image/png";
  return { buffer, ext: ext || ".png", contentType: mime };
}

function normalizeLogoOptions(options) {
  const fit = String(options.fit || "contain").toLowerCase() === "cover" ? "cover" : "contain";
  const insetRaw = Number(options.insetPct);
  const insetPct = Number.isFinite(insetRaw) ? clamp(insetRaw, 0, 45) : 0;
  const sizeRaw = Number(options.sizePx);
  const sizePx = Number.isFinite(sizeRaw) ? Math.round(clamp(sizeRaw, 128, 1024)) : DEFAULT_PREVIEW_SIZE;
  return {
    fit,
    insetPct,
    sizePx,
    background: normalizeHexColor(options.background || "#ffffff"),
  };
}

async function renderIntoPinFrame(pipeline, options) {
  const sharp = require("sharp");
  const insetPx = Math.round((options.sizePx * options.insetPct) / 100);
  const innerSize = Math.max(8, options.sizePx - insetPx * 2);
  const rendered = await pipeline
    .resize({
      width: innerSize,
      height: innerSize,
      fit: options.fit,
      withoutEnlargement: false,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();

  const canvas = sharp({
    create: {
      width: options.sizePx,
      height: options.sizePx,
      channels: 4,
      background: hexToRgba(options.background),
    },
  });

  return canvas
    .composite([{ input: rendered, top: insetPx, left: insetPx }])
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
}

function normalizeHexColor(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return "#ffffff";
  if (match[1].length === 3) {
    const [r, g, b] = match[1].split("");
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return raw.toLowerCase();
}

function hexToRgba(hex) {
  const safe = normalizeHexColor(hex);
  return {
    r: parseInt(safe.slice(1, 3), 16),
    g: parseInt(safe.slice(3, 5), 16),
    b: parseInt(safe.slice(5, 7), 16),
    alpha: 1,
  };
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

module.exports = { processBrandImage, MAX_RAW_BYTES, MAX_EDGE_PX };
