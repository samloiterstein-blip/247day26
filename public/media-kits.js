"use strict";

(function () {
  const els = {
    form: document.getElementById("mk-form"),
    kits: document.getElementById("mk-kits"),
    logoInput: document.getElementById("mk-logo"),
    logoPreviewWrap: document.getElementById("mk-logo-preview-wrap"),
    logoPreviewImg: document.getElementById("mk-logo-preview"),
    logoFileNote: document.getElementById("mk-logo-file-note"),
    logoClear: document.getElementById("mk-logo-clear"),
    error: document.getElementById("mk-error"),
    generateBtn: document.getElementById("mk-generate-btn"),
    previewCard: document.getElementById("mk-preview-card"),
    previewSummary: document.getElementById("mk-preview-summary"),
    previewGrid: document.getElementById("mk-preview-grid"),
    downloadZip: document.getElementById("mk-download-zip"),
  };

  const state = {
    selectedKit: null,
    hasLogo: false,
    /** Last result payload from /generate-kit. */
    lastKit: null,
    /** Blob URL for raster logo preview; revoked when replaced or cleared. */
    logoObjectUrl: null,
  };

  function revokeLogoPreviewUrl() {
    if (state.logoObjectUrl) {
      URL.revokeObjectURL(state.logoObjectUrl);
      state.logoObjectUrl = null;
    }
  }

  /** File types that reliably render in an img element with createObjectURL. */
  function fileShowsRasterPreviewInImg(file) {
    const n = (file.name || "").toLowerCase();
    return /\.(png|jpe?g|gif|webp|svg)$/i.test(n);
  }

  function showError(msg) {
    if (!msg) {
      els.error.hidden = true;
      els.error.textContent = "";
      return;
    }
    els.error.hidden = false;
    els.error.textContent = msg;
  }

  function updateGenerateBtn() {
    els.generateBtn.disabled = !(state.selectedKit && state.hasLogo);
  }

  function base64ToBytes(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function loadKits() {
    try {
      const res = await fetch("/api/media-kits/kits");
      if (!res.ok) throw new Error(`Failed to load kits (${res.status})`);
      const data = await res.json();
      renderKits(data.kits || []);
    } catch (err) {
      els.kits.innerHTML = "";
      const empty = document.createElement("div");
      empty.className = "mk-templates-empty";
      empty.textContent = err.message || "Failed to load kits.";
      els.kits.appendChild(empty);
    }
  }

  function renderKits(kits) {
    els.kits.innerHTML = "";

    if (!kits.length) {
      const empty = document.createElement("div");
      empty.className = "mk-templates-empty";
      empty.textContent = "No kits available.";
      els.kits.appendChild(empty);
      return;
    }

    kits.forEach((kit, i) => {
      const label = document.createElement("label");
      label.className = "mk-kit";

      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "kit";
      radio.value = kit.kit;

      const cover = kit.templates[0];
      const img = document.createElement("img");
      img.className = "mk-template-thumb";
      img.src = cover.url;
      img.alt = kit.kit;
      img.loading = "lazy";

      const meta = document.createElement("div");
      meta.className = "mk-kit-meta";
      const name = document.createElement("span");
      name.className = "mk-kit-name";
      name.textContent = kit.kit;
      const count = document.createElement("span");
      count.className = "mk-kit-count";
      count.textContent =
        kit.pageCount === 1 ? "1 graphic" : `${kit.pageCount} graphics`;
      meta.appendChild(name);
      meta.appendChild(count);

      label.appendChild(radio);
      label.appendChild(img);
      label.appendChild(meta);

      radio.addEventListener("change", () => {
        state.selectedKit = kit.kit;
        document
          .querySelectorAll(".mk-kit.selected")
          .forEach((el) => el.classList.remove("selected"));
        label.classList.add("selected");
        showError(null);
        updateGenerateBtn();
      });

      els.kits.appendChild(label);

      if (i === 0) {
        radio.checked = true;
        radio.dispatchEvent(new Event("change"));
      }
    });
  }

  els.logoInput.addEventListener("change", () => {
    const file = els.logoInput.files && els.logoInput.files[0];
    revokeLogoPreviewUrl();
    if (els.logoFileNote) {
      els.logoFileNote.hidden = true;
      els.logoFileNote.textContent = "";
    }
    if (!file) {
      state.hasLogo = false;
      els.logoPreviewWrap.hidden = true;
      els.logoPreviewImg.removeAttribute("src");
      els.logoPreviewImg.hidden = true;
      updateGenerateBtn();
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showError("Logo is too large. Maximum size is 10 MB.");
      els.logoInput.value = "";
      state.hasLogo = false;
      updateGenerateBtn();
      return;
    }
    showError(null);
    state.hasLogo = true;
    els.logoPreviewWrap.hidden = false;

    if (fileShowsRasterPreviewInImg(file)) {
      state.logoObjectUrl = URL.createObjectURL(file);
      els.logoPreviewImg.src = state.logoObjectUrl;
      els.logoPreviewImg.hidden = false;
      if (els.logoFileNote) els.logoFileNote.hidden = true;
    } else {
      els.logoPreviewImg.removeAttribute("src");
      els.logoPreviewImg.hidden = true;
      if (els.logoFileNote) {
        els.logoFileNote.textContent = `Selected: ${file.name} — preview appears after you generate.`;
        els.logoFileNote.hidden = false;
      }
    }
    updateGenerateBtn();
  });

  els.logoClear.addEventListener("click", () => {
    revokeLogoPreviewUrl();
    els.logoInput.value = "";
    els.logoPreviewWrap.hidden = true;
    els.logoPreviewImg.removeAttribute("src");
    els.logoPreviewImg.hidden = true;
    if (els.logoFileNote) {
      els.logoFileNote.hidden = true;
      els.logoFileNote.textContent = "";
    }
    state.hasLogo = false;
    updateGenerateBtn();
  });

  function renderPreviews(data) {
    els.previewGrid.innerHTML = "";
    data.pages.forEach((p) => {
      const card = document.createElement("div");
      card.className = "mk-preview-tile";

      const frame = document.createElement("div");
      frame.className = "mk-preview-frame";
      const img = document.createElement("img");
      img.src = `data:${p.contentType};base64,${p.base64}`;
      img.alt = p.downloadName;
      img.loading = "lazy";
      frame.appendChild(img);

      const footer = document.createElement("div");
      footer.className = "mk-preview-tile-footer";
      const label = document.createElement("span");
      label.textContent = `Page ${String(p.page).padStart(2, "0")}`;
      const link = document.createElement("button");
      link.type = "button";
      link.className = "link-btn";
      link.textContent = "Download PNG";
      link.addEventListener("click", () => {
        const blob = new Blob([base64ToBytes(p.base64)], { type: p.contentType });
        triggerDownload(blob, p.downloadName);
      });
      footer.appendChild(label);
      footer.appendChild(link);

      card.appendChild(frame);
      card.appendChild(footer);
      els.previewGrid.appendChild(card);
    });

    els.previewSummary.textContent = `${data.pageCount} graphic${
      data.pageCount === 1 ? "" : "s"
    } generated. Download individually below or grab the full kit as a ZIP.`;

    els.downloadZip.hidden = false;
    state.lastKit = data;
    els.previewCard.hidden = false;
  }

  els.downloadZip.addEventListener("click", async () => {
    if (!state.lastKit || typeof window.JSZip !== "function") return;
    const originalLabel = els.downloadZip.textContent;
    els.downloadZip.disabled = true;
    els.downloadZip.textContent = "Building ZIP…";
    try {
      const zip = new window.JSZip();
      for (const p of state.lastKit.pages) {
        const pageNum = String(p.page).padStart(2, "0");
        zip.file(`page-${pageNum}.png`, base64ToBytes(p.base64));
      }
      const blob = await zip.generateAsync({ type: "blob" });
      triggerDownload(
        blob,
        state.lastKit.zipFilename || `${state.lastKit.kit || "media-kit"}.zip`
      );
    } catch (err) {
      showError(err.message || "Failed to build ZIP.");
    } finally {
      els.downloadZip.disabled = false;
      els.downloadZip.textContent = originalLabel;
    }
  });

  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    showError(null);

    if (!state.selectedKit) {
      showError("Pick a kit first.");
      return;
    }
    const file = els.logoInput.files && els.logoInput.files[0];
    if (!file) {
      showError("Select a logo file to upload.");
      return;
    }

    const formData = new FormData();
    formData.append("kit", state.selectedKit);
    formData.append("logo", file);

    els.generateBtn.setAttribute("aria-busy", "true");
    els.generateBtn.disabled = true;
    const originalLabel = els.generateBtn.textContent;
    els.generateBtn.textContent = "Generating…";

    try {
      const res = await fetch("/api/media-kits/generate-kit", {
        method: "POST",
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Generation failed (${res.status})`);
      }
      renderPreviews(data);
      els.previewCard.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      showError(err.message || "Failed to generate kit.");
    } finally {
      els.generateBtn.removeAttribute("aria-busy");
      els.generateBtn.textContent = originalLabel;
      updateGenerateBtn();
    }
  });

  loadKits();
})();
