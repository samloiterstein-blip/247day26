"use strict";

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const TEMPLATE_EXT = new Set([".png", ".jpg", ".jpeg"]);
// Templates rasterized from a multi-page PDF use this suffix:
//   <kit>__page-01.png, <kit>__page-02.png, ...
// Pages with the same <kit> prefix are grouped into one downloadable kit.
const PAGE_SUFFIX_RE = /__page-(\d+)$/;

/**
 * Returns the base name without extension. "1200x628.png" → "1200x628".
 */
function stripExt(filename) {
  const ext = path.extname(filename);
  return ext ? filename.slice(0, -ext.length) : filename;
}

/**
 * Splits a template filename into { kit, page }. Templates that don't carry
 * a `__page-NN` suffix are treated as a one-page kit named after the file.
 */
function parseTemplateName(filename) {
  const base = stripExt(filename);
  const match = base.match(PAGE_SUFFIX_RE);
  if (!match) return { kit: base, page: 1 };
  return { kit: base.slice(0, match.index), page: Number(match[1]) };
}

/**
 * Lists usable templates in the templates directory. Each entry includes the
 * public URL plus, when a sibling JSON config exists, the parsed logo box so
 * the frontend can show debug outlines if it ever needs to.
 */
function listTemplates(templatesDir) {
  let entries;
  try {
    entries = fs.readdirSync(templatesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!TEMPLATE_EXT.has(ext)) continue;

    const base = stripExt(entry.name);
    const configPath = path.join(templatesDir, `${base}.json`);
    let box = null;
    let hasConfig = false;
    if (fs.existsSync(configPath)) {
      hasConfig = true;
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (cfg && cfg.logo && Number.isFinite(cfg.logo.width) && Number.isFinite(cfg.logo.height)) {
          box = {
            x: Math.max(0, Math.round(Number(cfg.logo.x) || 0)),
            y: Math.max(0, Math.round(Number(cfg.logo.y) || 0)),
            width: Math.max(1, Math.round(Number(cfg.logo.width))),
            height: Math.max(1, Math.round(Number(cfg.logo.height))),
          };
        }
      } catch {
        // Bad config — fall back to centered placement.
        box = null;
      }
    }

    out.push({
      name: entry.name,
      url: `/media-kit/${encodeURIComponent(entry.name)}`,
      hasConfig,
      box,
    });
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Groups templates into "kits" by their `<basename>__page-NN.png` prefix.
 * A kit with one page is still a valid kit (e.g. a standalone PNG template).
 *
 * @param {Object[]} templates  Output of listTemplates().
 * @returns {Object[]}          [{ kit, pageCount, templates: [...sorted by page] }]
 */
function groupKits(templates) {
  const kits = new Map();
  for (const t of templates) {
    const { kit, page } = parseTemplateName(t.name);
    if (!kits.has(kit)) kits.set(kit, []);
    kits.get(kit).push({ ...t, page });
  }
  return Array.from(kits.entries())
    .map(([kit, list]) => {
      list.sort((a, b) => a.page - b.page);
      return { kit, pageCount: list.length, templates: list };
    })
    .sort((a, b) => a.kit.localeCompare(b.kit));
}

/**
 * Loads the placement config sibling for a template, if any. Phase 2 helper.
 * Returns null when no config or the config is malformed.
 */
function loadTemplateConfig(templatesDir, templateName) {
  const base = stripExt(templateName);
  const configPath = path.join(templatesDir, `${base}.json`);
  if (!fs.existsSync(configPath)) return null;
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!cfg || !cfg.logo) return null;
    const { x, y, width, height } = cfg.logo;
    if (![x, y, width, height].every((v) => Number.isFinite(Number(v)))) return null;
    const out = {
      logo: {
        x: Math.max(0, Math.round(Number(x))),
        y: Math.max(0, Math.round(Number(y))),
        width: Math.max(1, Math.round(Number(width))),
        height: Math.max(1, Math.round(Number(height))),
      },
    };
    // Optional: paint the box with this color before compositing the logo.
    // Use to hide a printed "LOGO HERE" placeholder. Accepts any CSS color
    // sharp/libvips understands (e.g. "#ffffff", "white", "rgba(255,255,255,0)").
    if (typeof cfg.clearColor === "string" && cfg.clearColor.trim()) {
      out.clearColor = cfg.clearColor.trim();
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Composite a logo onto a template image.
 *
 * - Preserves the logo aspect ratio (`fit: "inside"`).
 * - Does not enlarge above the box; `withoutEnlargement: false` is fine because
 *   we want small logos to grow up to the box, but never break aspect ratio.
 * - Centers the resized logo inside the requested box.
 * - Preserves transparency (sharp keeps PNG alpha by default).
 *
 * @param {Object}  args
 * @param {string}  args.templatePath  Absolute path to the template image.
 * @param {Buffer}  args.logoBuffer    Raw logo bytes from the upload.
 * @param {Object} [args.box]          { x, y, width, height } in template-pixel space. If omitted, a centered box covering 50% of the canvas is used.
 * @param {string} [args.clearColor]   When set, paint a solid rectangle of this color over the box before compositing the logo. Useful to hide a printed "LOGO HERE" placeholder in the template.
 * @returns {Promise<Buffer>}          PNG buffer of the final composition.
 */
async function compositeLogo({ templatePath, logoBuffer, box, clearColor }) {
  const template = sharp(templatePath);
  const meta = await template.metadata();
  const canvasW = meta.width || 1200;
  const canvasH = meta.height || 628;

  const placement = box || {
    width: Math.round(canvasW * 0.5),
    height: Math.round(canvasH * 0.5),
    x: Math.round(canvasW * 0.25),
    y: Math.round(canvasH * 0.25),
  };

  const layers = [];

  // Optional placeholder cover. Drawn first so the logo sits on top of it.
  if (clearColor) {
    const cover = await sharp({
      create: {
        width: placement.width,
        height: placement.height,
        channels: 4,
        background: clearColor,
      },
    })
      .png()
      .toBuffer();
    layers.push({ input: cover, left: placement.x, top: placement.y });
  }

  // Resize logo to fit inside the box while preserving aspect ratio. SVG inputs
  // are rasterized to the target size automatically.
  const resized = await sharp(logoBuffer)
    .resize({
      width: placement.width,
      height: placement.height,
      fit: "inside",
      withoutEnlargement: false,
    })
    .png()
    .toBuffer({ resolveWithObject: true });

  const logoW = resized.info.width;
  const logoH = resized.info.height;
  const left = placement.x + Math.round((placement.width - logoW) / 2);
  const top = placement.y + Math.round((placement.height - logoH) / 2);
  layers.push({ input: resized.data, left, top });

  return template.composite(layers).png().toBuffer();
}

module.exports = {
  listTemplates,
  loadTemplateConfig,
  compositeLogo,
  groupKits,
  parseTemplateName,
};
