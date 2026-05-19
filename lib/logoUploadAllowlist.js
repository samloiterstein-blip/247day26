"use strict";

const path = require("path");

/** Extensions accepted for logo uploads (ingest, media kits, persistence). */
const ALLOWED_LOGO_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".pdf",
  ".tif",
  ".tiff",
  ".bmp",
  ".heic",
  ".heif",
]);

const ALLOWED_LOGO_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/svg+xml",
  "image/webp",
  "image/gif",
  "image/tiff",
  "image/x-tiff",
  "image/bmp",
  "image/x-ms-bmp",
  "image/heic",
  "image/heif",
  "application/pdf",
  "application/x-pdf",
]);

/** MIME types that are only accepted when the filename extension is on the allowlist. */
const AMBIGUOUS_LOGO_MIME = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
]);

function logoExtFromOriginalname(originalname) {
  return path.extname(String(originalname || "")).toLowerCase();
}

/**
 * Multer `file` shape: { originalname, mimetype, ... }
 */
function isAllowedLogoUpload(file) {
  if (!file) return false;
  const mime = String(file.mimetype || "").toLowerCase().trim();
  const ext = logoExtFromOriginalname(file.originalname);
  if (ALLOWED_LOGO_MIME.has(mime)) return true;
  if (AMBIGUOUS_LOGO_MIME.has(mime) && ALLOWED_LOGO_EXT.has(ext)) return true;
  return false;
}

function mediaKitLogoUploadErrorMessage() {
  return "Unsupported file type. Use PNG, JPG, JPEG, SVG, WebP, GIF, PDF, TIFF, BMP, or HEIC.";
}

module.exports = {
  ALLOWED_LOGO_EXT,
  ALLOWED_LOGO_MIME,
  AMBIGUOUS_LOGO_MIME,
  isAllowedLogoUpload,
  mediaKitLogoUploadErrorMessage,
  logoExtFromOriginalname,
};
