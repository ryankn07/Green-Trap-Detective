/* Green Trap Detective card-art integration; no changes to game logic or role secrecy. */
(function () {
  "use strict";
  const compat = window.GreenTrapCompat || {};
  const onMediaChange = compat.onMediaChange || ((mql, fn) => {
    if (mql?.addEventListener) mql.addEventListener("change", fn);
    else if (mql?.addListener) mql.addListener(fn);
  });
  const openDlg = el => compat.openDialog ? compat.openDialog(el) : el.showModal();
  const closeDlg = el => compat.closeDialog ? compat.closeDialog(el) : el.close();
  const isConstrained = () => Boolean(compat.isConstrainedNetwork && compat.isConstrainedNetwork());

  const app = document.getElementById("app");
  if (!app || !window.MutationObserver) return;
  const scenery = document.querySelector("[data-landscape-parallax]");
  if (scenery) {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0, offsetX = 0, offsetY = 0;
    const resetScenery = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      scenery.removeAttribute("transform");
    };
    window.addEventListener("pointermove", event => {
      if (event.pointerType !== "mouse" || reducedMotion.matches || document.hidden || !document.getElementById("form-create")) return;
      offsetX = (event.clientX / window.innerWidth - .5) * 12;
      offsetY = (event.clientY / window.innerHeight - .5) * 6;
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        scenery.setAttribute("transform", `translate(${offsetX} ${offsetY})`);
      });
    }, { passive: true });
    document.documentElement.addEventListener("pointerleave", resetScenery);
    window.addEventListener("blur", resetScenery);
    document.addEventListener("visibilitychange", () => { if (document.hidden) resetScenery(); });
    onMediaChange(reducedMotion, resetScenery);
  }
  const cardCode = /^PROJ_(?:0[1-9]|1\d|2[0-5])$/;
  function markCardUnavailable(picture, unavailable) {
    const card = picture.closest(".gi-card-preview");
    if (!card) return;
    card.classList.toggle("gi-card-unavailable", unavailable);
    const project = card.closest("section.project");
    if (project) project.classList.toggle("gi-project-card-failed", unavailable);
    const button = card.querySelector("button");
    if (button) {
      if (unavailable) {
        if (!button.dataset.origLabel) button.dataset.origLabel = button.textContent || "";
        button.textContent = "Không tải được hình thẻ";
        button.disabled = true;
      } else if (button.disabled && button.textContent === "Không tải được hình thẻ") {
        button.textContent = button.dataset.origLabel || "";
        button.disabled = false;
      }
    }
  }
  function bindCardPicture(picture) {
    if (!picture || picture.dataset.cardFallbackBound) return;
    const image = picture.querySelector("img");
    if (!image) return;
    picture.dataset.cardFallbackBound = "1";
    image.addEventListener("load", () => {
      if (image.naturalWidth > 0) {
        delete picture.dataset.cardLoadFailed;
        markCardUnavailable(picture, false);
      }
    });
    image.addEventListener("error", () => {
      const failed = image.currentSrc || image.src;
      if (failed.includes("/cards-hd-webp/")) {
        picture.dataset.cardWebpFailed = "1";
        picture.querySelector('source[type="image/webp"]')?.remove();
        const png = picture.querySelector('source[type="image/png"]');
        const fallback = png?.getAttribute("srcset") || picture.dataset.fallback;
        if (fallback && new URL(fallback, location.href).href !== image.src) image.src = fallback;
        return;
      }
      if (failed.includes("/cards-hd/")) {
        picture.querySelector('source[type="image/png"]')?.remove();
        const fallback = picture.dataset.fallback;
        if (fallback && new URL(fallback, location.href).href !== image.src) {
          image.src = fallback;
          return;
        }
      }
      picture.dataset.cardLoadFailed = "1";
      markCardUnavailable(picture, true);
    });
  }
  function addWebpSource(picture, id, before = null) {
    const src = window.GREEN_TRAP_WEBP_CARDS?.[id];
    if (!src || picture.dataset.cardWebpFailed || picture.querySelector('source[type="image/webp"]')) return;
    const source = document.createElement("source");
    source.type = "image/webp";
    source.srcset = src;
    if (before?.parentNode === picture) picture.insertBefore(source, before);
    else picture.prepend(source);
  }
  function applyCardIdAttributes(picture, id) {
    if (!id || !cardCode.test(id)) return;
    picture.dataset.cardId = id;
    const cardHolder = picture.closest(".gi-card-preview, .welcome-card");
    if (cardHolder) cardHolder.dataset.cardId = id;
  }
  function enhanceExistingCardPictures(root) {
    if (!root || !root.querySelectorAll) return;
    const constrained = isConstrained();
    root.querySelectorAll("picture:not(.gi-brand-picture)").forEach(picture => {
      if (picture.dataset.cardFallbackBound) return;
      const image = picture.querySelector("img");
      const sideWebp = picture.dataset.sideWebp;
      if (sideWebp && image) {
        const fallbackPath = picture.dataset.fallback || image.getAttribute("src") || "";
        const id = fallbackPath.match(/^\/cards\/([A-Z0-9_]+)\.png$/)?.[1];
        if (id) applyCardIdAttributes(picture, id);
        if (fallbackPath && !picture.dataset.fallback) picture.dataset.fallback = fallbackPath;
        picture.dataset.cardImage = "1";
        bindCardPicture(picture);
        if (!constrained && !picture.dataset.cardWebpFailed) {
          const source = document.createElement("source");
          source.type = "image/webp";
          source.srcset = sideWebp;
          picture.prepend(source);
        }
        if (fallbackPath && image.getAttribute("src") !== fallbackPath) image.src = fallbackPath;
        return;
      }
      const hdSource = Array.from(picture.querySelectorAll("source")).find(source =>
        /^\/cards-hd\//.test(source.getAttribute("srcset") || "")
      );
      const hdPath = hdSource?.getAttribute("srcset") || "";
      const fallbackPath = picture.dataset.fallback || image?.getAttribute("src") || "";
      const id = (hdPath.match(/^\/cards-hd\/([A-Z0-9_]+)\.png$/)?.[1])
        || (fallbackPath.match(/^\/cards\/([A-Z0-9_]+)\.png$/)?.[1]);
      if (id) applyCardIdAttributes(picture, id);
      if (id && hdSource) {
        if (hdSource.type !== "image/png") hdSource.type = "image/png";
        addWebpSource(picture, id, hdSource);
      }
      if (image && !picture.dataset.fallback) picture.dataset.fallback = image.getAttribute("src") || "";
      picture.dataset.cardImage = "1";
      bindCardPicture(picture);
    });
  }
  app.addEventListener("click", e => {
    const link = e.target.closest("a[data-card-preview]");
    if (!link) return;
    const src = link.getAttribute("href");
    if (!/^\/cards(?:-hd)?\/PROJ_(?:0[1-9]|1\d|2[0-5])\.png$/.test(src || "")) return;
    e.preventDefault();
    openCard(src, link.querySelector("img")?.alt || "Thẻ dự án");
  });
  function openCard(src, title) {
    const dlg = document.createElement("dialog");
    dlg.className = "gi-card-dialog";
    dlg.setAttribute("aria-label", "Xem thẻ dự án: " + title);
    const top = document.createElement("div");
    top.className = "gi-card-dialog-top";
    const label = document.createElement("strong");
    label.textContent = title;
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Đóng ✕";
    close.addEventListener("click", () => closeDlg(dlg));
    top.append(label, close);
    const fullWrap = document.createElement("div");
    fullWrap.className = "gi-card-preview gi-card-full-wrap";
    const viewport = document.createElement("span");
    viewport.className = "gi-card-image-viewport";
    const picture = document.createElement("picture");
    const full = document.createElement("img");
    full.className = "gi-card-full";
    full.decoding = "async";
    const cardPath = new URL(src, location.href).pathname;
    const cardId = cardPath.match(/(PROJ_(?:0[1-9]|1\d|2[0-5]))\.(?:png|webp)$/)?.[1];
    const hdPath = cardId ? "/cards-hd/" + cardId + ".png" : cardPath;
    const original = cardId ? "/cards/" + cardId + ".png" : cardPath.replace("/cards-hd/", "/cards/");
    picture.dataset.cardImage = "1";
    picture.dataset.fallback = original;
    if (cardId) {
      picture.dataset.cardId = cardId;
      fullWrap.dataset.cardId = cardId;
    }
    addWebpSource(picture, cardId);
    const hdSource = document.createElement("source");
    hdSource.type = "image/png";
    hdSource.srcset = hdPath;
    picture.appendChild(hdSource);
    full.src = original;
    full.alt = "Thẻ dự án — " + title;
    picture.appendChild(full);
    bindCardPicture(picture);
    viewport.appendChild(picture);
    fullWrap.appendChild(viewport);
    dlg.append(top, fullWrap);
    dlg.addEventListener("close", () => dlg.remove(), { once: true });
    dlg.addEventListener("click", e => { if (e.target === dlg) closeDlg(dlg); });
    document.body.appendChild(dlg);
    openDlg(dlg);
  }
  function enhancePrivateRole() {
    app.querySelectorAll("#role, #mobile-role-value").forEach(holder => {
    if (!holder || holder.dataset.canvaRole) return;
    const code = holder.getAttribute("data-role");
    if (code !== "PROTECTOR" && code !== "SABOTEUR") return;
    const trigger = holder.id === "mobile-role-value" ? app.querySelector("#mobile-show-role") : holder.querySelector("#show-role");
    if (!trigger) return;
    holder.dataset.canvaRole = "1";
    const preview = document.createElement("div");
    preview.className = "gi-private-role-card" + (holder.id === "mobile-role-value" ? " gi-mobile-role-card" : "");
    preview.hidden = true;
    const picture = document.createElement("picture");
    picture.dataset.cardImage = "1";
    picture.dataset.fallback = "/cards/ROLE_" + code + ".png";
    if (!isConstrained()) {
      addWebpSource(picture, "ROLE_" + code);
    }
    const hdSource = document.createElement("source");
    hdSource.type = "image/png";
    hdSource.srcset = "/cards-hd/ROLE_" + code + ".png";
    const img = document.createElement("img");
    img.src = "/cards/ROLE_" + code + ".png";
    img.alt = "Thẻ vai trò riêng của bạn";
    img.loading = holder.id === "mobile-role-value" ? "eager" : "lazy";
    img.decoding = "async";
    if (!isConstrained()) picture.append(hdSource, img);
    else picture.append(img);
    bindCardPicture(picture);
    preview.appendChild(picture);
    holder.appendChild(preview);
    trigger.addEventListener("pointerdown", () => { preview.hidden = false; });
    trigger.addEventListener("pointerleave", hidePrivateRole);
    trigger.addEventListener("blur", hidePrivateRole);
    });
  }
  function hidePrivateRole() {
    app.querySelectorAll(".gi-private-role-card").forEach(preview => { preview.hidden = true; });
    const mobile = app.querySelector("#mobile-role-value");
    if (mobile) mobile.hidden = true;
    app.querySelector("#mobile-show-role")?.setAttribute("aria-pressed", "false");
  }
  document.addEventListener("pointerup", hidePrivateRole, true);
  document.addEventListener("pointercancel", hidePrivateRole, true);
  window.addEventListener("blur", hidePrivateRole);
  document.addEventListener("visibilitychange", () => { if (document.hidden) hidePrivateRole(); });
  window.addEventListener("online", () => {
    document.querySelectorAll('picture[data-card-load-failed="1"] img').forEach(img => {
      const pic = img.parentElement;
      const retrySrc = pic?.dataset.fallback || img.getAttribute("src");
      if (retrySrc) {
        delete pic.dataset.cardLoadFailed;
        img.src = retrySrc;
      }
    });
  });

  function enhance() {
    enhanceExistingCardPictures(app);
    enhancePrivateRole();
    const project = app.querySelector("section.project");
    if (!project || project.dataset.canvaCard) return;
    const raw = project.querySelector("small")?.textContent || "";
    const id = raw.match(/PROJ_\d{2}/)?.[0];
    if (!id || !cardCode.test(id)) return;
    project.dataset.canvaCard = "1";
    const title = project.querySelector("h2")?.textContent || id;
    const card = document.createElement("div");
    card.className = "gi-card-preview";
    card.dataset.cardId = id;
    const button = document.createElement("button");
    button.className = "gi-card-button";
    button.type = "button";
    button.title = "Nhấn để phóng to thẻ";
    button.setAttribute("aria-label", "Phóng to thẻ " + title);
    const viewport = document.createElement("span");
    viewport.className = "gi-card-image-viewport";
    const picture = document.createElement("picture");
    const url = "/cards/" + id + ".png";
    picture.dataset.cardImage = "1";
    picture.dataset.cardId = id;
    picture.dataset.fallback = url;
    const hdSource = document.createElement("source");
    hdSource.type = "image/png";
    hdSource.srcset = "/cards-hd/" + id + ".png";
    if (!isConstrained()) {
      addWebpSource(picture, id, hdSource);
    }
    const img = document.createElement("img");
    img.src = url;
    img.alt = "Thẻ dự án: " + title;
    img.loading = "eager";
    img.decoding = "async";
    img.setAttribute("fetchpriority", "high");
    if (!isConstrained()) picture.append(hdSource, img);
    else picture.append(img);
    bindCardPicture(picture);
    viewport.appendChild(picture);
    button.appendChild(viewport);
    button.addEventListener("click", () => openCard("/cards-hd/" + id + ".png", title));
    card.appendChild(button);
    const info = document.createElement("div");
    info.className = "gi-project-accessible-copy";
    const idLabel = project.querySelector("small");
    const titleNode = project.querySelector("h2");
    const descriptionNode = Array.from(project.querySelectorAll("p")).find(node => !node.classList.contains("rule"));
    const resultNode = project.querySelector(".rule");
    [idLabel, titleNode, descriptionNode].filter(Boolean).forEach(node => info.appendChild(node));
    project.replaceChildren(card, info);
    if (resultNode) project.appendChild(resultNode);
    project.classList.add("gi-project-canva");
    project.setAttribute("aria-label", "Thẻ dự án " + title);
  }
  let scheduled = false;
  const pendingCard = 'picture:not(.gi-brand-picture):not([data-card-fallback-bound]), #role:not([data-canva-role]), #mobile-role-value:not([data-canva-role]), section.project:not([data-canva-card])';
  new MutationObserver(records => {
    if (scheduled) return;
    // Clock/statement text changes need no image work. Only new card-bearing
    // elements from the renderer can introduce a picture or role to enhance.
    let addedCard = false;
    for (let i = 0; i < records.length && !addedCard; i++) {
      const added = records[i].addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node.nodeType !== 1 || !node.isConnected) continue;
        if (node.id === "skip-discussion" || node.classList.contains("gi-statement") || node.classList.contains("gi-clock-fire") || node.classList.contains("gi-clock-burn-layer")) continue;
        if (node.matches(pendingCard) || node.querySelector(pendingCard)) {
          addedCard = true;
          break;
        }
      }
    }
    if (!addedCard) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; enhance(); });
  }).observe(app, { childList: true, subtree: true });
  enhance();
})();
