"use strict";

require("dotenv").config();

const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");

const { parseFile } = require("./lib/parseFile");
const { geocodeBatchSSE } = require("./lib/geocode");
const { parseUsAddressParts, inferAddressFieldsFromPlaceName } = require("./lib/addressParts");
const persistence = require("./lib/persistence");
const { processBrandImage } = require("./lib/processBrandImage");
const {
  isAllowedLogoUpload,
  mediaKitLogoUploadErrorMessage,
} = require("./lib/logoUploadAllowlist");
const { stripStoreNumberFromLabel } = require("./lib/stripStoreName");
const mediaKits = require("./lib/mediaKits");

const app = express();
/** Default port kept off 3000/8080 to reduce collisions with other local apps */
const DEFAULT_PORT = 8847;
const PORT = Number(process.env.PORT) || DEFAULT_PORT;

/** Local file fallback (when Supabase env is not set) */
const IS_VERCEL = Boolean(process.env.VERCEL);
const PROJECT_ROOT = IS_VERCEL ? path.join("/tmp", "nacs-map") : __dirname;

// ─────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────

/** Large spreadsheets + chunked confirm bodies (single chunk ~250 stores). */
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "64mb" }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.min(
      1024 * 1024 * 1024,
      Number(process.env.UPLOAD_MAX_FILE_MB || 512) * 1024 * 1024
    ),
  },
});

if (!persistence.useSupabase()) {
  persistence.initializeFileData(PROJECT_ROOT);
  persistence.ensureUploadsDir(PROJECT_ROOT);
}

if (IS_VERCEL && !persistence.useSupabase()) {
  console.warn(
    "[NACS] SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY must both be set on Vercel. Without them, /api/stores/confirm writes to ephemeral disk only — nothing appears in Supabase."
  );
}

const FAVICON_FILE = path.join(
  __dirname,
  "public",
  "Logo & Brand",
  "Favicon.png"
);
app.get("/favicon.ico", (req, res) => {
  res.type("image/png");
  res.sendFile(FAVICON_FILE);
});

if (!persistence.useSupabase()) {
  app.use(
    "/uploads/brands",
    express.static(path.join(PROJECT_ROOT, "public", "uploads", "brands"))
  );
}
app.use(express.static(path.join(__dirname, "public")));

// ─────────────────────────────────────────────────────
// Media Kits — template directory + generated output
// ─────────────────────────────────────────────────────

const MEDIA_KIT_TEMPLATES_DIR = path.join(__dirname, "public", "media-kit");

// Generated PNGs are returned inline (base64) in the JSON response so the
// flow is stateless across function invocations — Vercel gives each lambda
// its own /tmp, so writing PNGs to disk and serving them on a second request
// silently fails when the second request lands on a different instance.

function parseLogoPreviewOptions(input) {
  const fitRaw = String(input.fit || "").toLowerCase();
  const fit = fitRaw === "cover" ? "cover" : "contain";
  const insetPctRaw = Number(input.insetPct);
  const insetPct = Number.isFinite(insetPctRaw) ? Math.max(0, Math.min(45, insetPctRaw)) : 0;
  const bgRaw = String(input.background || "").trim();
  const bgMatch = bgRaw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  const background = bgMatch ? bgRaw : "#ffffff";
  return { fit, insetPct, background };
}

const mediaKitUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (isAllowedLogoUpload(file)) return cb(null, true);
    cb(new Error(mediaKitLogoUploadErrorMessage()));
  },
});

// ─────────────────────────────────────────────────────
// In-memory parse sessions
// ─────────────────────────────────────────────────────

const sessions = new Map();

// Clean up sessions older than 1 hour
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, session] of sessions.entries()) {
    if (session.createdAt < cutoff) sessions.delete(id);
  }
}, 10 * 60 * 1000);

// ─────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────

/**
 * Lets the ingest UI warn if the deploy is not wired to Supabase.
 * Local .env is never sent to Vercel — only booleans, no secrets.
 */
app.get("/api/data-backend", (req, res) => {
  res.json({
    ...persistence.getSupabaseEnvStatus(),
    vercel: Boolean(process.env.VERCEL),
  });
});

// Quick Mapbox token diagnostic — shows first/last 6 chars of token and live Mapbox test result.
app.get("/api/mapbox-test", async (req, res) => {
  const { resolveMapboxToken } = require("./lib/geocode");
  const token = resolveMapboxToken();
  if (!token) {
    return res.json({ ok: false, reason: "No token resolved", tokenHint: "none" });
  }
  const tokenHint = token.slice(0, 6) + "..." + token.slice(-6);
  try {
    const result = await new Promise((resolve) => {
      const https = require("https");
      const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/Sacramento%20CA.json?access_token=${token}&limit=1`;
      https.get(url, (r) => {
        let d = "";
        r.on("data", (c) => (d += c));
        r.on("end", () => {
          try {
            const j = JSON.parse(d);
            resolve({ status: r.statusCode, features: j.features?.length ?? 0, message: j.message });
          } catch {
            resolve({ status: r.statusCode, raw: d.slice(0, 100) });
          }
        });
      }).on("error", (e) => resolve({ error: e.message }));
    });
    res.json({ ok: result.status === 200 && result.features > 0, tokenHint, ...result });
  } catch (e) {
    res.json({ ok: false, tokenHint, error: e.message });
  }
});

// Serve pdfjs browser build for client-side PDF→PNG conversion (used in logo uploads).
// These .mjs files are excluded from Vercel Lambda bundles when served server-side,
// so we expose them here as static assets for the browser instead.
const PDFJS_BUILD = path.join(__dirname, "node_modules", "pdfjs-dist", "build");
app.get("/pdfjs/pdf.mjs", (req, res) => {
  res.type("application/javascript");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(path.join(PDFJS_BUILD, "pdf.mjs"));
});
app.get("/pdfjs/pdf.worker.mjs", (req, res) => {
  res.type("application/javascript");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(path.join(PDFJS_BUILD, "pdf.worker.mjs"));
});

// Map dashboard
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// Ingest platform
app.get("/ingest", (req, res) => res.sendFile(path.join(__dirname, "public", "ingest.html")));

// Media Kits page
app.get("/media-kits", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "media-kits.html"))
);

// Store analytics (client-side aggregates from /api/stores)
app.get("/analytics", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "analytics.html"))
);

// ── GET /api/media-kits/templates — flat list of every page-template ──
app.get("/api/media-kits/templates", (req, res) => {
  try {
    const templates = mediaKits.listTemplates(MEDIA_KIT_TEMPLATES_DIR);
    res.json({ templates });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to list templates" });
  }
});

// ── GET /api/media-kits/kits — templates grouped into multi-page kits ──
app.get("/api/media-kits/kits", (req, res) => {
  try {
    const templates = mediaKits.listTemplates(MEDIA_KIT_TEMPLATES_DIR);
    const kits = mediaKits.groupKits(templates);
    res.json({ kits });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to list kits" });
  }
});

// ── POST /api/media-kits/generate-kit — composite logo onto every page ──
//
// Returns the rendered PNGs inline as base64 data URLs so the browser can
// preview, download per-page, and build a ZIP client-side without a second
// round-trip. This avoids relying on disk between requests, which doesn't
// work on Vercel (each invocation gets its own /tmp).
//
// Body (multipart/form-data):
//   - logo: image file
//   - kit:  the kit name (basename without `__page-NN`)
app.post("/api/media-kits/generate-kit", (req, res) => {
  mediaKitUpload.single("logo")(req, res, async (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      const msg =
        uploadErr.code === "LIMIT_FILE_SIZE"
          ? "Logo is too large. Maximum size is 10 MB."
          : uploadErr.message || "Upload failed";
      return res.status(status).json({ error: msg });
    }

    try {
      if (!req.file) {
        return res.status(400).json({ error: "No logo file uploaded." });
      }
      const kitName = String(req.body.kit || "").trim();
      if (!kitName) {
        return res.status(400).json({ error: "Missing kit selection." });
      }
      const safeKit = path.basename(kitName);

      const allTemplates = mediaKits.listTemplates(MEDIA_KIT_TEMPLATES_DIR);
      const kits = mediaKits.groupKits(allTemplates);
      const kit = kits.find((k) => k.kit === safeKit);
      if (!kit) {
        return res.status(400).json({ error: "Unknown kit." });
      }

      let logoRasterBuffer;
      try {
        const processed = await processBrandImage(req.file.buffer, req.file.originalname, {
          skipTrim: true,
        });
        logoRasterBuffer = processed.buffer;
      } catch (normErr) {
        return res.status(400).json({
          error: normErr.message || "Invalid logo file.",
        });
      }

      const pages = [];

      for (const tpl of kit.templates) {
        const templatePath = path.join(MEDIA_KIT_TEMPLATES_DIR, tpl.name);
        const config = mediaKits.loadTemplateConfig(
          MEDIA_KIT_TEMPLATES_DIR,
          tpl.name
        );
        const box = config && config.logo ? config.logo : null;
        const clearColor = config && config.clearColor ? config.clearColor : null;

        const pngBuffer = await mediaKits.compositeLogo({
          templatePath,
          logoBuffer: logoRasterBuffer,
          box,
          clearColor,
        });

        const pageNum = String(tpl.page).padStart(2, "0");
        pages.push({
          page: tpl.page,
          template: tpl.name,
          downloadName: `${safeKit}__page-${pageNum}.png`,
          contentType: "image/png",
          base64: pngBuffer.toString("base64"),
        });
      }

      res.json({
        kit: safeKit,
        pageCount: pages.length,
        pages,
        zipFilename: `${safeKit}.zip`,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: err.message || "Failed to generate kit" });
    }
  });
});

// ── POST /api/media-kits/generate — composite logo onto a single template ──
//
// Returns the rendered PNG inline (raw bytes by default, or as a JSON
// data URL when `?format=json` is passed). Inline keeps the response
// stateless so it works on Vercel without cross-instance disk reads.
app.post("/api/media-kits/generate", (req, res) => {
  mediaKitUpload.single("logo")(req, res, async (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      const msg =
        uploadErr.code === "LIMIT_FILE_SIZE"
          ? "Logo is too large. Maximum size is 10 MB."
          : uploadErr.message || "Upload failed";
      return res.status(status).json({ error: msg });
    }

    try {
      if (!req.file) {
        return res.status(400).json({ error: "No logo file uploaded." });
      }

      const templateName = String(req.body.template || "").trim();
      if (!templateName) {
        return res.status(400).json({ error: "Missing template selection." });
      }

      const safeName = path.basename(templateName);
      const available = mediaKits.listTemplates(MEDIA_KIT_TEMPLATES_DIR);
      const match = available.find((t) => t.name === safeName);
      if (!match) {
        return res.status(400).json({ error: "Unknown template." });
      }

      let logoRasterBuffer;
      try {
        const processed = await processBrandImage(req.file.buffer, req.file.originalname, {
          skipTrim: true,
        });
        logoRasterBuffer = processed.buffer;
      } catch (normErr) {
        return res.status(400).json({
          error: normErr.message || "Invalid logo file.",
        });
      }

      const templatePath = path.join(MEDIA_KIT_TEMPLATES_DIR, safeName);
      const config = mediaKits.loadTemplateConfig(MEDIA_KIT_TEMPLATES_DIR, safeName);
      const box = config && config.logo ? config.logo : null;
      const clearColor = config && config.clearColor ? config.clearColor : null;

      const pngBuffer = await mediaKits.compositeLogo({
        templatePath,
        logoBuffer: logoRasterBuffer,
        box,
        clearColor,
      });

      const downloadName = `media-kit-${path.parse(safeName).name}.png`;

      if (String(req.query.format || "").toLowerCase() === "json") {
        return res.json({
          template: safeName,
          downloadName,
          contentType: "image/png",
          base64: pngBuffer.toString("base64"),
          usedConfig: Boolean(box),
        });
      }

      res.set("Content-Type", "image/png");
      res.set(
        "Content-Disposition",
        `attachment; filename="${downloadName}"`
      );
      res.send(pngBuffer);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: err.message || "Failed to generate graphic" });
    }
  });
});

// ── GET /api/stores — serve all confirmed stores ─────
app.get("/api/stores", async (req, res) => {
  try {
    const stores = await persistence.readStores(PROJECT_ROOT);
    res.json(stores);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to load stores" });
  }
});

// ── GET /api/brand-profile — saved offer + banners for a retailer name ──
// Endpoint name kept for backward compat; ?brand= and ?retailer= both supported.
app.get("/api/brand-profile", async (req, res) => {
  try {
    const retailer = req.query.retailer || req.query.brand;
    const p = await persistence.getBrandProfile(PROJECT_ROOT, retailer);
    if (!p) return res.json(null);
    res.json({
      displayName: p.displayName || "",
      offer: p.offer || "",
      logoUrl: p.logoUrl || "",
      banners: Array.isArray(p.banners) ? p.banners : [],
      updatedAt: p.updatedAt || null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to load retailer profile" });
  }
});

// ── GET /api/uploads/history — list recent upload batches ──
app.get("/api/uploads/history", async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 40;
    const history = await persistence.getUploadHistory(PROJECT_ROOT, { limit });
    res.json({ uploads: history });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to load upload history" });
  }
});

// ── GET /api/uploads/history/:batchId — full editable payload for one upload ──
app.get("/api/uploads/history/:batchId", async (req, res) => {
  try {
    const batch = await persistence.getUploadBatchDetails(PROJECT_ROOT, req.params.batchId);
    if (!batch) return res.status(404).json({ error: "Upload batch not found" });
    res.json(batch);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to load upload details" });
  }
});

// ── PATCH /api/uploads/history/:batchId/stores/:storeId — edit a store row ──
app.patch("/api/uploads/history/:batchId/stores/:storeId", async (req, res) => {
  try {
    const updated = await persistence.updateStoreForUpload(
      PROJECT_ROOT,
      req.params.batchId,
      req.params.storeId,
      req.body || {}
    );
    if (!updated) return res.status(404).json({ error: "Store not found" });
    res.json({ store: updated });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to update store" });
  }
});

// ── DELETE /api/uploads/history/:batchId/stores/:storeId — remove one store row ──
app.delete("/api/uploads/history/:batchId/stores/:storeId", async (req, res) => {
  try {
    const out = await persistence.deleteStoreForUpload(
      PROJECT_ROOT,
      req.params.batchId,
      req.params.storeId
    );
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to delete store" });
  }
});

// ── PATCH /api/uploads/history/:batchId/banners — edit banner offer/logo/name ──
app.patch("/api/uploads/history/:batchId/banners", async (req, res) => {
  try {
    const updated = await persistence.updateBannerForUpload(
      PROJECT_ROOT,
      req.params.batchId,
      req.body || {}
    );
    if (!updated) return res.status(404).json({ error: "Banner not found" });
    res.json({ banner: updated });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to update banner" });
  }
});

// ── POST /api/uploads/history/:batchId/banners/merge-duplicates ──
// Finds brands under this batch's retailer that share the same display_name,
// merges them into one (keeps the one with a logo), and re-points all stores.
app.post("/api/uploads/history/:batchId/banners/merge-duplicates", async (req, res) => {
  try {
    const result = await persistence.mergeDuplicateBanners(PROJECT_ROOT, req.params.batchId);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Merge failed" });
  }
});

// ── PATCH /api/uploads/history/:batchId/retailer — rename umbrella retailer ──
app.patch("/api/uploads/history/:batchId/retailer", async (req, res) => {
  try {
    await persistence.updateRetailerForUpload(PROJECT_ROOT, req.params.batchId, {
      name: req.body?.name,
    });
    const batch = await persistence.getUploadBatchDetails(PROJECT_ROOT, req.params.batchId);
    if (!batch) return res.status(404).json({ error: "Upload batch not found" });
    res.json({ retailer: batch.retailer, retailerId: batch.retailerId });
  } catch (err) {
    console.error(err);
    if (err.code === "RETAILER_NAME_CONFLICT") {
      return res.status(409).json({ error: err.message || "Retailer name conflict" });
    }
    if (err.code === "STORE_MERGE_ADDRESS_CONFLICT") {
      return res.status(409).json({ error: err.message || "Duplicate address under that retailer" });
    }
    res.status(400).json({ error: err.message || "Failed to update retailer" });
  }
});

// ── DELETE /api/uploads/history/:batchId — remove one ingest batch and its store rows ──
app.delete("/api/uploads/history/:batchId", async (req, res) => {
  try {
    const out = await persistence.deleteUploadBatch(PROJECT_ROOT, req.params.batchId);
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to delete upload" });
  }
});

// ── POST /api/uploads/history/:batchId/geocode-gaps — Mapbox gap-fill for coords / city / state / ZIP ──
app.post("/api/uploads/history/:batchId/geocode-gaps", async (req, res) => {
  try {
    const result = await persistence.backfillGeocodeForUploadBatch(PROJECT_ROOT, req.params.batchId);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Geocode backfill failed" });
  }
});

// ── POST /api/banner-logo — upload a single banner logo, return its public URL ──
// Used by the multi-banner ingest flow to attach a logo per detected banner before confirm.
app.post("/api/banner-logo", upload.single("logo"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No logo file uploaded" });
    const logoOptions = parseLogoPreviewOptions(req.body || {});
    const logoUrl = await persistence.saveBrandLogo(PROJECT_ROOT, req.file, logoOptions);
    res.json({ logoUrl });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to upload logo" });
  }
});

// ── POST /api/banner-logo/reprocess — re-render an existing logo URL for map pin fit ──
app.post("/api/banner-logo/reprocess", async (req, res) => {
  try {
    const logoUrl = String(req.body.logoUrl || "").trim();
    if (!logoUrl) return res.status(400).json({ error: "logoUrl is required" });
    const logoOptions = parseLogoPreviewOptions(req.body || {});
    const nextUrl = await persistence.saveBrandLogoFromUrl(PROJECT_ROOT, logoUrl, logoOptions);
    res.json({ logoUrl: nextUrl });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || "Failed to reprocess logo" });
  }
});

/** Strip extension + common decorations to suggest a retailer name from filename. */
function guessRetailerFromFilename(filename) {
  if (!filename) return "";
  return String(filename)
    .replace(/\.(xlsx?|csv|pdf|docx?)$/i, "")
    .replace(/(combined|store|stores|list|locations?|247.*day|247|24[\s_-]?7).*/i, "")
    .replace(/\d{1,2}[\s_.\-]\d{2,4}/g, "")
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ── POST /api/ingest — parse uploaded file (file-only) ─────────
// Accepts a single file. Retailer name + offer + per-banner logos are captured
// AFTER parsing on the QA screen. The response includes:
//   • retailerLabel        — best-effort guess (banner→retailer match, then filename)
//   • retailerOffer        — saved offer for that retailer (if any), else file-detected offer
//   • banners[]            — { name, displayName, logoUrl, count, knownBrand }
//                            knownBrand=true when an existing brand row already has a logo
//   • multiBanner          — true if more than one banner detected
app.post(
  "/api/ingest",
  upload.fields([
    { name: "file", maxCount: 1 },
    { name: "logo", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const mainFile = req.files && req.files.file && req.files.file[0];
      if (!mainFile) {
        return res.status(400).json({ error: "No store list file uploaded" });
      }

      // Optional power-user fields (form supplies these only when the user expanded
      // the Advanced section). Otherwise we infer everything below.
      const retailerHint = (req.body.retailer || req.body.brand || "").trim();
      const offerHint = (req.body.offer || "").trim();
      const bodyLogoUrl = (req.body.logoUrl || "").trim();

      let umbrellaLogoUrl = null;
      const logoFile = req.files && req.files.logo && req.files.logo[0];
      if (logoFile) {
        try {
          umbrellaLogoUrl = await persistence.saveBrandLogo(PROJECT_ROOT, logoFile);
        } catch (err) {
          return res.status(400).json({ error: err.message || "Invalid logo file" });
        }
      }
      if (!umbrellaLogoUrl && bodyLogoUrl) umbrellaLogoUrl = bodyLogoUrl;

      // Parse the file. defaultBrand is intentionally not set — the parser will
      // emit per-row subBrand from the file's "Store Brand" column. Falling back
      // to retailerHint only when the file has no banner column would conflate the
      // banner with the retailer name; we leave it null and let the UI/RPC default.
      const result = await parseFile(mainFile.buffer, mainFile.originalname, {
        brand: retailerHint || null,
        offer: offerHint || null,
      });

      if (result.error) {
        return res.status(422).json({ error: result.error });
      }
      if (!result.stores || result.stores.length === 0) {
        return res.status(422).json({
          error: "No store records found in the file. Please check the format.",
        });
      }

      // Tag stores with source filename and normalize banner name (strip store #IDs).
      // "KWIK TRIP #1001" / "KWIK TRIP #1002" → all become "KWIK TRIP" so they
      // share a single banner row in the QA panel instead of creating 919 separate ones.
      const stores = result.stores.map((s) => {
        const rawBanner = (s.subBrand || s.brand || "").trim();
        const normalizedBanner = stripStoreNumberFromLabel(rawBanner) || rawBanner;
        return {
          ...s,
          source: mainFile.originalname,
          subBrand: normalizedBanner || s.subBrand,
        };
      });

      // Tally banners using the already-normalized subBrand.
      const bannerCounts = new Map();
      for (const s of stores) {
        const banner = (s.subBrand || s.brand || retailerHint || "").trim();
        if (!banner) continue;
        const existing = bannerCounts.get(banner) || { name: banner, count: 0 };
        existing.count += 1;
        bannerCounts.set(banner, existing);
      }
      const detectedBanners = Array.from(bannerCounts.values()).sort(
        (a, b) => b.count - a.count
      );

      // Look up known brand rows for these banner names → pre-fill logos & infer retailer.
      const known = await persistence.findKnownBrandsByName(
        PROJECT_ROOT,
        detectedBanners.map((b) => b.name)
      );

      // Choose a retailer name. Priority:
      //   1) explicit hint from form
      //   2) most-frequent retailer that any of the detected banners already belong to
      //   3) filename guess
      //   4) the single banner name (single-banner files)
      let retailerLabel = retailerHint || "";
      let retailerKnown = false;
      if (!retailerLabel) {
        const retailerVotes = new Map();
        for (const b of detectedBanners) {
          const k = known[b.name.toLowerCase()];
          if (k && k.retailerName) {
            const cur = retailerVotes.get(k.retailerName) || 0;
            retailerVotes.set(k.retailerName, cur + b.count);
          }
        }
        if (retailerVotes.size > 0) {
          retailerLabel = [...retailerVotes.entries()].sort((a, b) => b[1] - a[1])[0][0];
          retailerKnown = true;
        }
      }
      if (!retailerLabel) retailerLabel = guessRetailerFromFilename(mainFile.originalname);
      if (!retailerLabel && detectedBanners.length === 1) {
        retailerLabel = detectedBanners[0].name;
      }
      if (!retailerLabel) retailerLabel = "Unknown";

      // Look up saved retailer profile so we can fall back to its banners' offers
      // for any newly-detected banner that doesn't have its own saved offer yet.
      const retailerProfile = retailerLabel
        ? await persistence.getBrandProfile(PROJECT_ROOT, retailerLabel)
        : null;
      const savedBannersByName = new Map();
      if (retailerProfile && Array.isArray(retailerProfile.banners)) {
        for (const sb of retailerProfile.banners) {
          if (sb && sb.name) savedBannersByName.set(String(sb.name).toLowerCase(), sb);
        }
      }

      // Default retailer-level offer (legacy single-offer-per-batch flows + the
      // file-detected promo). Each banner's saved `offer` overrides this.
      const retailerOfferDefault =
        offerHint ||
        result.offer ||
        (retailerProfile && retailerProfile.offer) ||
        null;

      // Build the banners response with pre-filled logos, offers, and flags.
      const initialBanners = detectedBanners.map((b) => {
        const k = known[b.name.toLowerCase()];
        const saved = savedBannersByName.get(b.name.toLowerCase()) || null;
        const logoFromKnown = (k && k.logoUrl) || (saved && saved.logoUrl) || null;
        const logoFromForm =
          umbrellaLogoUrl &&
          retailerHint &&
          b.name.toLowerCase() === retailerHint.toLowerCase()
            ? umbrellaLogoUrl
            : null;
        const savedOffer = (k && k.offer) || (saved && saved.offer) || null;
        return {
          name: b.name,
          sourceName: b.name,
          displayName: (k && k.displayName) || b.name,
          logoUrl: logoFromForm || logoFromKnown || null,
          offer: savedOffer || retailerOfferDefault || "",
          count: b.count,
          knownBrand: Boolean(k),
        };
      });

      // Single-banner files where no banner column existed: synthesize one from
      // the chosen retailer so the UI has a logo + offer slot to render.
      if (initialBanners.length === 0) {
        initialBanners.push({
          name: retailerLabel,
          sourceName: retailerLabel,
          displayName: retailerLabel,
          logoUrl: umbrellaLogoUrl || (retailerProfile && retailerProfile.logoUrl) || null,
          offer: retailerOfferDefault || "",
          count: stores.length,
          knownBrand: false,
        });
      }

      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        stores,
        offer: result.offer,
        retailerLabel,
        retailerOfferDefault,
        banners: initialBanners,
        createdAt: Date.now(),
      });

      res.json({
        sessionId,
        count: stores.length,
        inFileDuplicates: result.inFileDuplicates || 0,
        offer: result.offer,
        retailerLabel,
        retailerKnown,
        filename: mainFile.originalname,
        // Legacy fields kept so older clients still work.
        brandLabel: retailerLabel,
        logoUrl: umbrellaLogoUrl || null,
        banners: initialBanners,
        multiBanner: initialBanners.length > 1,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: err.message || "Ingest failed" });
    }
  }
);

// ── POST /api/duplicates-check — given a retailer + addresses, return which already exist ──
app.post("/api/duplicates-check", async (req, res) => {
  try {
    const retailerLabel = String(req.body.retailerLabel || "").trim();
    const addresses = Array.isArray(req.body.addresses) ? req.body.addresses : [];
    if (!retailerLabel || addresses.length === 0) {
      return res.json({ duplicateAddresses: [], duplicateCount: 0 });
    }
    const norms = addresses.map((a) =>
      String(a || "")
        .toLowerCase()
        .replace(/[\.,]/g, "")
        .replace(/(\d{5})-\d{4}\b/g, "$1")
        .replace(/\s+/g, " ")
        .trim()
    );
    const dupes = await persistence.findStoreDuplicates(PROJECT_ROOT, retailerLabel, norms);
    res.json({
      duplicateAddresses: Array.from(dupes),
      duplicateCount: dupes.size,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Duplicate check failed" });
  }
});

// ── GET /api/geocode/:sessionId — SSE geocoding stream ─
app.get("/api/geocode/:sessionId", async (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: "Session not found. Please re-upload the file." });
  }

  req.on("close", () => {});

  await geocodeBatchSSE(session.stores, res, {
    retailerLabel: session.retailerLabel,
  });
});

// ── POST /api/stores/confirm — save QA'd stores ──────
app.post("/api/stores/confirm", async (req, res) => {
  try {
    const {
      stores,
      // New canonical fields:
      retailerLabel: bodyRetailer,
      // Legacy retailer-level offer still accepted (used as default for any
      // banner that doesn't carry its own `offer`).
      retailerOffer: bodyRetailerOffer,
      banners: bodyBanners,
      // Legacy field still accepted from older clients:
      brandLabel,
      batchId: continueBatchId,
      source: bodySource,
    } = req.body;
    if (!Array.isArray(stores)) {
      return res.status(400).json({ error: "stores must be an array" });
    }

    const retailerLabel =
      (bodyRetailer || brandLabel || "").trim() ||
      stripStoreNumberFromLabel((stores[0] && (stores[0].retailer || stores[0].brand)) || "") ||
      "Unknown";
    const batchSource = (bodySource || "").trim() || (stores[0] && stores[0].source) || null;

    const newStores = stores.map((s) => {
      let city = s.city ?? null;
      let zip = s.zip ?? null;
      let state = s.state ?? null;
      if ((!city || !zip) && s.address) {
        const p = parseUsAddressParts(s.address);
        if (!city) city = p.city;
        if (!zip) zip = p.zip;
      }
      if ((!state || !zip || !city) && s.geocodedAddress) {
        const g = inferAddressFieldsFromPlaceName(s.geocodedAddress);
        if (!state && g.state) state = g.state;
        if (!city && g.city) city = g.city;
        if (!zip && g.zip) zip = g.zip;
      }
      const banner =
        (s.subBrand && String(s.subBrand).trim()) ||
        (s.bannerName && String(s.bannerName).trim()) ||
        (s.brand && String(s.brand).trim()) ||
        retailerLabel;
      return {
        id: s.id || crypto.randomUUID(),
        name: banner,
        siteLabel: s.siteLabel || null,
        siteNumber: s.siteNumber || null,
        address: s.address,
        city,
        zip,
        // Carry retailer for the local-file mode; banner is the per-row label.
        retailer: retailerLabel,
        brand: banner,
        subBrand: banner,
        state: state != null && String(state).trim() !== "" ? String(state).trim() : null,
        // Offer + logo now live at the banner level; per-store fields here
        // are kept for the local-file fallback only.
        offer: s.offer || null,
        logoUrl: s.logoUrl || null,
        lat: s.lat,
        lon: s.lon,
        geocodeConfidence: s.geocodeConfidence || null,
        geocodedAddress: s.geocodedAddress || null,
        flags: s.flags || [],
        source: s.source || "manual",
        addedAt: new Date().toISOString(),
      };
    });

    // Build the banners list to send to the RPC. Prefer client-supplied banners
    // (with explicit logo URLs + per-banner offer text); fall back to deriving
    // from the store rows when the client didn't pass any banners.
    let banners;
    if (Array.isArray(bodyBanners) && bodyBanners.length > 0) {
      banners = bodyBanners.map((b) => ({
        name: String(b.name || "").trim(),
        displayName: b.displayName || b.name || "",
        logoUrl: b.logoUrl || null,
        offer: b.offer != null ? String(b.offer) : "",
      }));
    } else {
      const seen = new Map();
      for (const s of newStores) {
        const k = (s.subBrand || s.brand || retailerLabel).trim();
        if (!k || seen.has(k)) continue;
        seen.set(k, {
          name: k,
          displayName: k,
          logoUrl: s.logoUrl || null,
          offer: s.offer || bodyRetailerOffer || "",
        });
      }
      banners = Array.from(seen.values());
    }

    const result = await persistence.ingestConfirmStores(PROJECT_ROOT, newStores, retailerLabel, {
      continueBatchId: continueBatchId || null,
      source: batchSource,
      retailerOffer: bodyRetailerOffer || null,
      banners,
    });
    await persistence.upsertProfilesFromConfirmedStores(PROJECT_ROOT, newStores);

    let total = result.total;
    if (persistence.useSupabase()) {
      total = await persistence.getStoreCount(PROJECT_ROOT);
    } else if (total == null) {
      total = (await persistence.readStores(PROJECT_ROOT)).length;
    }

    res.json({
      added: result.added ?? newStores.length,
      skipped: result.skipped ?? 0,
      total,
      batchId: result.batchId ?? null,
      persistedTo: persistence.useSupabase() ? "supabase" : "local",
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to save stores" });
  }
});

// ── POST /api/admin/normalize-store-names — bulk-fix "Unknown" store names ──
app.post("/api/admin/normalize-store-names", async (req, res) => {
  try {
    const result = await persistence.normalizeStoreNames();
    res.json({ ok: true, updated: result.updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to normalize store names" });
  }
});

// ── DELETE /api/stores — clear all stores (dev only) ─
app.delete("/api/stores", async (req, res) => {
  try {
    await persistence.clearStores(PROJECT_ROOT);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to clear stores" });
  }
});

// ─────────────────────────────────────────────────────
// Local dev: run `node server.js`. Vercel loads this module via api/index.js (no listen).
module.exports = app;

if (require.main === module) {
  const server = app.listen(PORT, () => {
    const backend = persistence.useSupabase()
      ? persistence.getSupabaseEnvStatus().useSupabaseWrites
        ? "Supabase"
        : "Supabase (read-only; add SUPABASE_SERVICE_ROLE_KEY for ingest)"
      : "local files";
    console.log(`NACS Map running at http://localhost:${PORT} (data: ${backend})`);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `Port ${PORT} is already in use. Stop the other process (e.g. lsof -i :${PORT}) or run: PORT=${DEFAULT_PORT + 1} npm run dev`
      );
      process.exit(1);
    }
    throw err;
  });
}
