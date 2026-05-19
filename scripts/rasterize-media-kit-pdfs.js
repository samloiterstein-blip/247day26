"use strict";

/**
 * One-time prep tool for media-kit PDF templates.
 *
 *   node scripts/rasterize-media-kit-pdfs.js
 *
 * For every PDF in public/media-kit/, render each page at 1200x628 to a sibling
 * PNG and auto-detect the gray "RETAILER LOGO" placeholder box. Writes a
 * matching <basename>__page-NN.png + .json next to the PDF, ready to be
 * picked up by /api/media-kits/templates.
 *
 * Re-run any time you drop a new PDF or change the source artwork. Existing
 * .json files are NOT overwritten unless --force is passed (so manual tweaks
 * to box coordinates survive a re-run).
 *
 * pdfjs-dist + @napi-rs/canvas are devDependencies — this never runs at
 * request time.
 */

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { createCanvas } = require("@napi-rs/canvas");

const TEMPLATES_DIR = path.join(__dirname, "..", "public", "media-kit");
const TARGET_W = 1200;
const TARGET_H = 628;
const FORCE = process.argv.includes("--force");

async function loadPdfjs() {
  // pdfjs-dist v5 ships ESM; require the legacy CJS-friendly build.
  const mod = await import("pdfjs-dist/legacy/build/pdf.mjs");
  return mod;
}

function gray2dToPngBuffer(canvas) {
  const png = canvas.toBuffer("image/png");
  return png;
}

/**
 * Find the largest cluster of mid-gray pixels (the "RETAILER LOGO" placeholder)
 * in a 1200x628 PNG. Returns { x, y, width, height } in template-pixel space,
 * or null when nothing convincing is found.
 *
 * Mid-gray heuristic mirrors the manual exploration we did in chat: R≈G≈B,
 * channel value in [130, 165]. Followed by a small dilation to merge text
 * pixels that punch holes in the placeholder, then a connected-component
 * scan to pick the biggest blob.
 */
async function detectLogoBox(pngBuffer) {
  const { data, info } = await sharp(pngBuffer)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const C = info.channels;

  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * C;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (
        Math.abs(r - g) < 14 &&
        Math.abs(g - b) < 14 &&
        Math.abs(r - b) < 14 &&
        r >= 130 &&
        r <= 165
      ) {
        mask[y * W + x] = 1;
      }
    }
  }

  // Dilation — fills the holes left by the "RETAILER LOGO" letters.
  const dilated = new Uint8Array(W * H);
  const radius = 3;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!mask[y * W + x]) continue;
      const yMin = Math.max(0, y - radius);
      const yMax = Math.min(H - 1, y + radius);
      const xMin = Math.max(0, x - radius);
      const xMax = Math.min(W - 1, x + radius);
      for (let yy = yMin; yy <= yMax; yy++) {
        for (let xx = xMin; xx <= xMax; xx++) {
          dilated[yy * W + xx] = 1;
        }
      }
    }
  }

  const visited = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  const candidates = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (!dilated[idx] || visited[idx]) continue;
      let top = 0;
      stack[top++] = idx;
      visited[idx] = 1;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let count = 0;
      while (top > 0) {
        const cur = stack[--top];
        const cy = (cur / W) | 0;
        const cx = cur - cy * W;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        count++;
        if (cx > 0 && dilated[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          stack[top++] = cur - 1;
        }
        if (cx < W - 1 && dilated[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          stack[top++] = cur + 1;
        }
        if (cy > 0 && dilated[cur - W] && !visited[cur - W]) {
          visited[cur - W] = 1;
          stack[top++] = cur - W;
        }
        if (cy < H - 1 && dilated[cur + W] && !visited[cur + W]) {
          visited[cur + W] = 1;
          stack[top++] = cur + W;
        }
      }
      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      // Filter out tiny noise and absurdly large blobs (e.g. a gray sky background).
      if (count > 4000 && w > 80 && h > 80 && w < W * 0.7 && h < H * 0.7) {
        // Density: how filled is the bounding box? Real placeholder squares are
        // densely gray (>0.5). Random gray patches in photos tend to be sparse.
        const density = count / (w * h);
        if (density > 0.45) {
          candidates.push({ x: minX, y: minY, width: w, height: h, count, density });
        }
      }
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.count - a.count);
  const best = candidates[0];
  return {
    x: best.x,
    y: best.y,
    width: best.width,
    height: best.height,
  };
}

async function renderPdfPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  const baseViewport = page.getViewport({ scale: 1 });
  // Scale to fit our target 1200x628 canvas. Templates we expect are already
  // 1200x628, so this is just a defensive normalization.
  const scale = Math.min(
    TARGET_W / baseViewport.width,
    TARGET_H / baseViewport.height
  );
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(TARGET_W, TARGET_H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, TARGET_W, TARGET_H);
  // Center the rendered page on the canvas.
  const offsetX = Math.round((TARGET_W - viewport.width) / 2);
  const offsetY = Math.round((TARGET_H - viewport.height) / 2);
  ctx.translate(offsetX, offsetY);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  return gray2dToPngBuffer(canvas);
}

async function processPdf(pdfPath) {
  const pdfjs = await loadPdfjs();
  const pdfData = new Uint8Array(fs.readFileSync(pdfPath));
  const pdf = await pdfjs.getDocument({
    data: pdfData,
    disableFontFace: true,
    isEvalSupported: false,
  }).promise;

  const baseName = path.basename(pdfPath, path.extname(pdfPath));
  const dir = path.dirname(pdfPath);
  const padWidth = String(pdf.numPages).length;

  console.log(
    `[rasterize] ${path.relative(process.cwd(), pdfPath)} — ${pdf.numPages} page(s)`
  );

  for (let p = 1; p <= pdf.numPages; p++) {
    const tag = `page-${String(p).padStart(padWidth, "0")}`;
    const pageBase = `${baseName}__${tag}`;
    const pngPath = path.join(dir, `${pageBase}.png`);
    const jsonPath = path.join(dir, `${pageBase}.json`);

    const pngBuffer = await renderPdfPage(pdf, p);
    fs.writeFileSync(pngPath, pngBuffer);

    if (!FORCE && fs.existsSync(jsonPath)) {
      console.log(`  ✓ ${path.basename(pngPath)} (kept existing JSON)`);
      continue;
    }

    const box = await detectLogoBox(pngBuffer);
    if (box) {
      const config = { logo: box, clearColor: "#ffffff" };
      fs.writeFileSync(jsonPath, JSON.stringify(config, null, 2) + "\n");
      console.log(
        `  ✓ ${path.basename(pngPath)}  box=${box.width}x${box.height}@${box.x},${box.y}`
      );
    } else {
      console.log(
        `  ! ${path.basename(pngPath)}  no logo box detected — falls back to centered 50% placement`
      );
    }
  }

  await pdf.destroy();
}

async function main() {
  if (!fs.existsSync(TEMPLATES_DIR)) {
    console.error(`Templates dir not found: ${TEMPLATES_DIR}`);
    process.exit(1);
  }
  const pdfs = fs
    .readdirSync(TEMPLATES_DIR)
    .filter((f) => f.toLowerCase().endsWith(".pdf"));
  if (!pdfs.length) {
    console.log(`No PDFs found in ${TEMPLATES_DIR}`);
    return;
  }
  for (const f of pdfs) {
    await processPdf(path.join(TEMPLATES_DIR, f));
  }
  console.log("Done. Refresh /media-kits to see new templates.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
