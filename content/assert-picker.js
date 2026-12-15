/**
 * Point-and-assert element picker and assertion evidence collector.
 *
 * Uses a pointer-events:none Shadow DOM highlight box marked so page-stability
 * observers ignore it. Clicking in picker mode captures an assertion step
 * without letting the click reach the underlying page.
 */
(function () {
  if (globalThis.RecorderAssertPicker) return;

  const pickerMarker = Symbol.for("workflow-recorder.assert-picker");

  function cleanText(text, maxLength = 300) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, maxLength);
  }

  function isElementVisible(element) {
    if (!element?.isConnected) return false;
    try {
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (Number.parseFloat(style.opacity) === 0) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return true;
    }
  }

  function readAssertionEvidence(element) {
    if (!element) return null;
    const visible = isElementVisible(element);
    const analyzerText = window.SemanticElementAnalyzer?.getElementText
      ? window.SemanticElementAnalyzer.getElementText(element)
      : (element.innerText || element.textContent || "");
    const text = cleanText(analyzerText, 300);
    const tag = element.tagName?.toUpperCase?.() || "";
    let value;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const type = String(element.getAttribute?.("type") || "text").toLowerCase();
      if (!["checkbox", "radio", "file", "button", "submit", "reset"].includes(type)) {
        value = String(element.value ?? "").slice(0, 300);
      }
    } else if (tag === "SELECT") {
      const selected = element.options?.[element.selectedIndex];
      value = cleanText(selected?.text || element.value || "", 300);
    }
    const checked = globalThis.RecorderTargeting?.readCheckableState?.(element);
    const disabled = Boolean(element.disabled || element.getAttribute?.("aria-disabled") === "true");
    return {
      visible,
      ...(text ? { text } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(disabled ? { disabled: true } : {})
    };
  }

  const CHECK_MODES = Object.freeze(["visible", "text", "nonEmpty", "value", "state", "custom"]);

  function inferCheckSpec(evidence) {
    const info = evidence || {};
    const stateParts = [];
    if (info.checked === true) stateParts.push("checked");
    else if (info.checked === false) stateParts.push("unchecked");
    else if (info.checked === "mixed") stateParts.push("indeterminate");
    if (info.disabled) stateParts.push("disabled");

    if (stateParts.length > 0) {
      const stateText = stateParts.join(", ");
      return { mode: "state", expected: stateText, sample: stateText };
    }
    if (typeof info.value === "string" && info.value.length > 0) {
      return { mode: "value", expected: info.value, sample: info.value };
    }
    if (typeof info.text === "string" && info.text.length > 0) {
      return { mode: "text", expected: info.text, sample: info.text };
    }
    return { mode: "visible", expected: "", sample: "" };
  }

  function create({ onCapture, onCommit, onStateChange } = {}) {
    let active = false;
    let host = null;
    let box = null;
    let badge = null;
    let pinsLayer = null;
    let bar = null;
    let barCount = null;
    let undoBtn = null;
    let doneBtn = null;
    let currentElement = null;
    let picked = [];
    let repositionFrame = 0;

    const isTopFrame = (() => {
      try { return window === window.top; } catch { return false; }
    })();
    let isEn = !/^zh(?:-|_|$)/i.test(navigator.language || "zh");
    try {
      chrome?.storage?.local?.get?.("uiLanguage", stored => {
        if (stored?.uiLanguage === "en") isEn = true;
        else if (stored?.uiLanguage === "zh_CN") isEn = false;
        updateBar();
      });
    } catch { /* Content tests may run without chrome.storage. */ }

    const uiText = (key, subs, zhFallback, enFallback) => {
      if (globalThis.RecorderI18n?.t) return globalThis.RecorderI18n.t(key, subs, zhFallback);
      const tpl = isEn && enFallback ? enFallback : zhFallback;
      const list = Array.isArray(subs) ? subs : [subs];
      return String(tpl).replace(/\$(\d+)/g, (_, i) => String(list[Number(i) - 1] ?? ""));
    };

    function isOwnNode(node) {
      return !!(node && (node === host || node[pickerMarker] || node.getRootNode?.()?.host === host));
    }

    function updateBar() {
      if (!barCount || !undoBtn || !doneBtn) return;
      const count = picked.length;
      barCount.textContent = count > 0
        ? uiText("assertPickerSelectedCount", [String(count)], `已选 ${count} 项，可继续点选其他元素`, `${count} selected — click more or finish`)
        : uiText("assertPickerEmptyHint", [], "点选要验证的元素或数据（可连续多选）", "Click elements or data to verify (multi-select)");
      undoBtn.textContent = uiText("undo", [], "撤销", "Undo");
      undoBtn.disabled = count === 0;
      doneBtn.disabled = count === 0;
      doneBtn.textContent = count > 0
        ? uiText("assertPickerDoneCount", [String(count)], `完成 (${count})`, `Done (${count})`)
        : uiText("done", [], "完成", "Done");
    }

    function renderPins() {
      if (!pinsLayer) return;
      pinsLayer.replaceChildren();
      picked = picked.filter(el => el && el.isConnected);
      picked.forEach((el, index) => {
        const rect = el.getBoundingClientRect();
        if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
        const pin = document.createElement("div");
        pin.className = "wf-assert-pin";
        pin.style.left = `${rect.left}px`;
        pin.style.top = `${rect.top}px`;
        pin.style.width = `${Math.max(2, rect.width)}px`;
        pin.style.height = `${Math.max(2, rect.height)}px`;
        const num = document.createElement("span");
        num.className = "wf-assert-pin-num";
        num.textContent = String(index + 1);
        pin.append(num);
        pinsLayer.append(pin);
      });
      updateBar();
    }

    function scheduleReposition() {
      if (!active || repositionFrame) return;
      repositionFrame = requestAnimationFrame(() => {
        repositionFrame = 0;
        if (!active) return;
        renderPins();
        if (currentElement?.isConnected) positionHighlight(currentElement);
      });
    }

    function commitAndClose(notify = true) {
      const items = picked.filter(el => el && el.isConnected);
      picked = [];
      setActive(false, notify, { skipAutoCommit: true });
      if (items.length === 0) return;
      if (typeof onCommit === "function") {
        onCommit(items);
      } else {
        for (const el of items) onCapture?.(el);
      }
    }

    function ensureHighlight() {
      if (host && host.isConnected) return;
      host = document.createElement("div");
      host[pickerMarker] = true;
      host.setAttribute("data-workflow-assert-picker", "1");
      host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = [
        ".wf-assert-box{position:fixed;box-sizing:border-box;border:2px dashed #059669;background:rgba(16,185,129,.12);border-radius:3px;pointer-events:none;transition:opacity 80ms ease;}",
        ".wf-assert-box.flash{border-style:solid;background:rgba(16,185,129,.28);}",
        ".wf-assert-badge{position:fixed;max-width:min(420px,calc(100vw - 16px));padding:3px 8px;border-radius:4px;background:#065f46;color:#ecfdf5;font:600 11px/1.4 system-ui,-apple-system,sans-serif;white-space:normal;word-break:break-word;box-shadow:0 2px 6px rgba(0,0,0,.22);pointer-events:none;}",
        ".wf-assert-pins{position:fixed;inset:0;pointer-events:none;}",
        ".wf-assert-pin{position:fixed;box-sizing:border-box;border:2px solid #059669;background:rgba(16,185,129,.14);border-radius:3px;pointer-events:none;}",
        ".wf-assert-pin-num{position:absolute;top:-10px;left:-10px;min-width:18px;height:18px;padding:0 4px;box-sizing:border-box;border-radius:999px;background:#059669;color:#fff;font:700 11px/18px system-ui,-apple-system,sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.25);}",
        ".wf-assert-bar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:inline-flex;align-items:center;gap:8px;max-width:calc(100vw - 24px);padding:8px 12px;border-radius:10px;background:#0f172a;color:#f8fafc;border:1px solid rgba(255,255,255,.14);box-shadow:0 10px 28px rgba(15,23,42,.35);font:500 12.5px/1.4 system-ui,-apple-system,sans-serif;pointer-events:auto;}",
        ".wf-assert-bar-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px;}",
        ".wf-assert-bar-btn{border:1px solid rgba(255,255,255,.2);border-radius:6px;background:rgba(255,255,255,.08);color:#f8fafc;padding:4px 10px;font:600 12px/1.3 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;}",
        ".wf-assert-bar-btn:hover:not(:disabled){background:rgba(255,255,255,.18);}",
        ".wf-assert-bar-btn:disabled{opacity:.4;cursor:not-allowed;}",
        ".wf-assert-bar-btn.primary{background:#10b981;border-color:#10b981;color:#fff;}",
        ".wf-assert-bar-btn.primary:hover:not(:disabled){background:#059669;}"
      ].join("");
      pinsLayer = document.createElement("div");
      pinsLayer.className = "wf-assert-pins";
      box = document.createElement("div");
      box.className = "wf-assert-box";
      box.style.display = "none";
      badge = document.createElement("div");
      badge.className = "wf-assert-badge";
      badge.style.display = "none";
      bar = document.createElement("div");
      bar.className = "wf-assert-bar";
      barCount = document.createElement("span");
      barCount.className = "wf-assert-bar-text";
      undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "wf-assert-bar-btn";
      undoBtn.textContent = uiText("undo", [], "撤销");
      undoBtn.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!picked.length) return;
        picked.pop();
        renderPins();
      });
      doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "wf-assert-bar-btn primary";
      doneBtn.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        commitAndClose(true);
      });
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "wf-assert-bar-btn";
      cancelBtn.textContent = uiText("cancel", [], "取消", "Cancel");
      cancelBtn.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        picked = [];
        setActive(false, true, { skipAutoCommit: true });
      });
      bar.append(barCount, undoBtn, doneBtn, cancelBtn);
      if (isTopFrame) {
        shadow.append(style, pinsLayer, box, badge, bar);
      } else {
        shadow.append(style, pinsLayer, box, badge);
      }
      (document.documentElement || document.body)?.appendChild(host);
      updateBar();
    }

    function removeHighlight() {
      if (repositionFrame) {
        cancelAnimationFrame(repositionFrame);
        repositionFrame = 0;
      }
      if (host) {
        host.remove();
        host = null;
        box = null;
        badge = null;
        pinsLayer = null;
        bar = null;
        barCount = null;
        undoBtn = null;
        doneBtn = null;
      }
      currentElement = null;
    }

    function positionHighlight(element) {
      if (!element || !host || !box || !badge) return;
      const rect = element.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) {
        box.style.display = "none";
        badge.style.display = "none";
        return;
      }
      box.style.display = "block";
      box.style.left = `${Math.max(0, rect.left)}px`;
      box.style.top = `${Math.max(0, rect.top)}px`;
      box.style.width = `${Math.max(2, rect.width)}px`;
      box.style.height = `${Math.max(2, rect.height)}px`;

      const tag = element.tagName.toLowerCase();
      const preview = cleanText(element.innerText || element.textContent || element.getAttribute?.("aria-label") || "", 120);
      badge.textContent = preview ? `${tag} · "${preview}"` : tag;
      badge.style.display = "block";
      const badgeRect = badge.getBoundingClientRect();
      const badgeHeight = Math.max(22, badgeRect.height || 22);
      const badgeWidth = Math.max(80, badgeRect.width || 180);
      const badgeTop = rect.top >= badgeHeight + 6 ? rect.top - badgeHeight - 4 : Math.min(window.innerHeight - badgeHeight - 4, rect.bottom + 4);
      const badgeLeft = Math.max(4, Math.min(window.innerWidth - badgeWidth - 4, rect.left));
      badge.style.top = `${Math.max(4, badgeTop)}px`;
      badge.style.left = `${badgeLeft}px`;
    }

    function resolveCandidate(rawTarget) {
      if (!(rawTarget instanceof Element) || isOwnNode(rawTarget)) return null;
      if (rawTarget === document.documentElement || rawTarget === document.body) return null;
      return rawTarget;
    }

    function handleMouseMove(event) {
      if (!active) return;
      if (isOwnNode(event.target)) {
        if (box) box.style.display = "none";
        if (badge) badge.style.display = "none";
        return;
      }
      const candidate = resolveCandidate(event.target);
      if (!candidate) return;
      currentElement = candidate;
      ensureHighlight();
      positionHighlight(candidate);
    }

    function swallowEvent(event) {
      if (!active || isOwnNode(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function handleClick(event) {
      if (!active || !event.isTrusted || isOwnNode(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const target = resolveCandidate(event.target) || currentElement;
      if (!target) return;

      if (!isTopFrame) {
        picked = [target];
        commitAndClose(true);
        return;
      }

      const existingIndex = picked.indexOf(target);
      if (existingIndex >= 0) {
        picked.splice(existingIndex, 1);
      } else {
        picked.push(target);
        if (box) {
          box.classList.add("flash");
          setTimeout(() => box?.classList?.remove("flash"), 160);
        }
      }
      renderPins();
    }

    function handleKeyDown(event) {
      if (!active) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        picked = [];
        setActive(false, true, { skipAutoCommit: true });
      } else if (event.key === "Enter" && picked.length > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        commitAndClose(true);
      } else if ((event.key === "Backspace" || (event.key.toLowerCase() === "z" && (event.ctrlKey || event.metaKey))) && picked.length > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        picked.pop();
        renderPins();
      }
    }

    function attachListeners() {
      window.addEventListener("mousemove", handleMouseMove, true);
      window.addEventListener("pointerdown", swallowEvent, true);
      window.addEventListener("mousedown", swallowEvent, true);
      window.addEventListener("mouseup", swallowEvent, true);
      window.addEventListener("click", handleClick, true);
      window.addEventListener("dblclick", swallowEvent, true);
      window.addEventListener("contextmenu", swallowEvent, true);
      window.addEventListener("keydown", handleKeyDown, true);
      window.addEventListener("scroll", scheduleReposition, true);
      window.addEventListener("resize", scheduleReposition, true);
    }

    function detachListeners() {
      window.removeEventListener("mousemove", handleMouseMove, true);
      window.removeEventListener("pointerdown", swallowEvent, true);
      window.removeEventListener("mousedown", swallowEvent, true);
      window.removeEventListener("mouseup", swallowEvent, true);
      window.removeEventListener("click", handleClick, true);
      window.removeEventListener("dblclick", swallowEvent, true);
      window.removeEventListener("contextmenu", swallowEvent, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("scroll", scheduleReposition, true);
      window.removeEventListener("resize", scheduleReposition, true);
    }

    function setActive(next, notify = false, { skipAutoCommit = false } = {}) {
      const enabled = !!next;
      if (active === enabled) return;
      if (!enabled && !skipAutoCommit && picked.length > 0) {
        commitAndClose(notify);
        return;
      }
      active = enabled;
      if (active) {
        picked = [];
        ensureHighlight();
        attachListeners();
      } else {
        picked = [];
        detachListeners();
        removeHighlight();
      }
      if (notify) onStateChange?.(active);
    }

    return {
      isActive: () => active,
      setActive,
      dispose: () => setActive(false, false, { skipAutoCommit: true })
    };
  }

  globalThis.RecorderAssertPicker = { create, readAssertionEvidence, inferCheckSpec, CHECK_MODES };
})();
