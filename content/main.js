/**
 * Workflow Recorder Content Script
 * Captures clicks, double-clicks, context menus, keystrokes, selections,
 * file uploads, and page loading events, and communicates them to background.js.
 */

(function () {
  // Prevent duplicate injections
  if (window.hasPlaywrightRecorderInjected) return;
  window.hasPlaywrightRecorderInjected = true;

  const { MESSAGE, CLICK_SKIP_REASON, reportClickSkipped } = globalThis.WorkflowRecorderProtocol;
  const shortcutsHelper = globalThis.RecorderShortcuts;
  const SHORTCUTS_KEY = shortcutsHelper?.SHORTCUTS_KEY || "recordingShortcuts";
  const DEFAULT_SHORTCUTS = shortcutsHelper?.DEFAULT_SHORTCUTS || { hover: "Alt+H", assert: "Alt+A" };
  const {
    getEditableTarget,
    getInteractableTarget,
    isMeaningfulClickTarget,
    makeTopViewportPointer,
    readCheckableState
  } = globalThis.RecorderTargeting;

  /**
   * A short, plain description of an element for the skip diagnostics.
   *
   * Deliberately not an analyzer snapshot: the point is to identify the element
   * that was passed over in a console line, and a full analysis of every stray
   * click would cost more than the recording it is meant to explain.
   */
  function describeTarget(element) {
    if (!(element instanceof Element)) return String(element ?? "");
    const id = element.id ? `#${element.id}` : "";
    const classes = element.classList?.length
      ? `.${Array.from(element.classList).slice(0, 2).join(".")}`
      : "";
    return `${element.tagName.toLowerCase()}${id}${classes}`;
  }

  function buildHitTarget(rawTarget, target) {
    if (!rawTarget || rawTarget === target || !(rawTarget instanceof Element)) return undefined;
    let distance = 0;
    for (let node = rawTarget; node && node !== target; node = node.parentElement) distance++;
    return {
      tagName: rawTarget.tagName.toLowerCase(),
      id: rawTarget.id || null,
      className: rawTarget.getAttribute("class") || null,
      ancestorDistance: distance
    };
  }

  const STANDALONE_MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "OS", "Dead", "Process", "Unidentified"]);
  const EDITABLE_SKIP_MOD_KEYS = new Set(["a", "c", "v", "x"]);
  const NON_EDITABLE_NAV_KEYS = new Set([
    "Delete", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown", "F2"
  ]);
  const NO_REPEAT_KEYS = new Set(["Enter", "Escape", "F2", "Delete", "Backspace"]);

  /**
   * Formats a recordable keyboard shortcut or special key, or returns null
   * for ordinary typing / ignored system chords.
   */
  function formatShortcutKey(event, isEditable) {
    if (event.isComposing || event.keyCode === 229) return null;
    const rawKey = typeof event.key === "string" ? event.key : "";
    if (!rawKey || STANDALONE_MODIFIERS.has(rawKey)) return null;
    // AltGr on Windows/European keyboards sets both ctrlKey and altKey to type symbols.
    if (event.ctrlKey && event.altKey && !event.metaKey) return null;

    const lower = rawKey.toLowerCase();
    // Skip browser DevTools shortcuts so inspecting a page does not pollute recordings.
    if (rawKey === "F12") return null;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && ["i", "j", "c"].includes(lower)) return null;

    const normalizedKey = rawKey === " " ? "Space" : rawKey.length === 1 && /^[a-z]$/.test(rawKey) ? rawKey.toUpperCase() : rawKey;
    const modifiers = [];
    if (event.ctrlKey) modifiers.push("Ctrl");
    if (event.metaKey) modifiers.push("Meta");
    if (event.altKey) modifiers.push("Alt");
    if (event.shiftKey) modifiers.push("Shift");
    const hasPrimaryModifier = !!(event.ctrlKey || event.metaKey);

    if (rawKey === "Enter" || rawKey === "Tab" || rawKey === "Escape") {
      if (event.repeat && NO_REPEAT_KEYS.has(rawKey)) return null;
      return modifiers.length ? `${modifiers.join("+")}+${normalizedKey}` : normalizedKey;
    }

    if (hasPrimaryModifier) {
      if (event.repeat) return null;
      if (isEditable && !event.shiftKey && EDITABLE_SKIP_MOD_KEYS.has(lower)) return null;
      return `${modifiers.join("+")}+${normalizedKey}`;
    }

    if (!event.altKey && !isEditable && NON_EDITABLE_NAV_KEYS.has(rawKey)) {
      if (event.repeat && NO_REPEAT_KEYS.has(rawKey)) return null;
      return modifiers.length ? `${modifiers.join("+")}+${normalizedKey}` : normalizedKey;
    }

    return null;
  }

  let isRecording = false;
  let shortcuts = { ...DEFAULT_SHORTCUTS };
  const pendingActions = new Set();
  let hasRecordedNavigation = false;
  const inputRecorder = globalThis.RecorderInputRecorder.create({ recordAction });
  const pageStability = globalThis.RecorderPageStability.create({ beforeInteraction: inputRecorder.flushClickClear });
  const framePrimer = globalThis.RecorderScreencastFramePrimer.create();
  const assertPicker = globalThis.RecorderAssertPicker?.create({
    onCapture: element => recordAssertion([element]),
    onCommit: elements => recordAssertion(elements),
    onStateChange: active => {
      try {
        chrome.runtime.sendMessage({ action: MESSAGE.assertPickerStateChanged, active }, () => {
          void chrome.runtime.lastError;
        });
      } catch { /* Extension may be reloading. */ }
    }
  });
  const dragRecorder = globalThis.RecorderDragRecorder.create({
    isRecording: () => isRecording,
    recordAction,
    getInteractableTarget
  });

  function updateShortcuts(raw) {
    shortcuts = shortcutsHelper ? shortcutsHelper.normalizeShortcuts(raw) : { ...DEFAULT_SHORTCUTS };
  }

  function assertCheckLabel(target, evidence) {
    const candidates = [
      target?.accessibleName,
      target?.ariaLabel,
      target?.label,
      target?.placeholder,
      target?.title,
      evidence?.text,
      target?.text,
      target?.id,
      target?.tagName
    ];
    for (const item of candidates) {
      const text = String(item || "").replace(/\s+/g, " ").trim();
      if (text) return text.slice(0, 80);
    }
    return "element";
  }

  function recordAssertion(elementOrList) {
    if (!isRecording || !window.SemanticElementAnalyzer) return false;
    const rawList = Array.isArray(elementOrList) ? elementOrList : [elementOrList];
    const elements = rawList.filter(el => el instanceof Element);
    if (!elements.length) return false;
    inputRecorder.flush();

    const picker = globalThis.RecorderAssertPicker;
    const checks = elements.map((element, index) => {
      const target = window.SemanticElementAnalyzer.analyze(element);
      const evidence = picker?.readAssertionEvidence?.(element) || { visible: true };
      const spec = picker?.inferCheckSpec
        ? picker.inferCheckSpec(evidence)
        : { mode: evidence.text ? "text" : "visible", expected: evidence.text || "", sample: evidence.text || "" };
      return {
        id: `chk_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
        mode: spec.mode,
        expected: spec.expected,
        ...(spec.sample ? { sample: spec.sample } : {}),
        label: assertCheckLabel(target, evidence),
        target,
        evidence
      };
    });

    const primary = checks[0];
    const assertion = {
      ...(primary.evidence || { visible: true }),
      checks
    };
    recordAction({ type: "assert", target: primary.target, assertion });
    return true;
  }

  // Hover tracking states
  let lastHoveredElement = null;

  // Initialize session state
  chrome.storage.local.get(["isRecording", SHORTCUTS_KEY], result => {
    updateShortcuts(result?.[SHORTCUTS_KEY]);
    isRecording = !!result?.isRecording;
    if (isRecording) {
      attachEventListeners();
      // Re-injection into a page of an ongoing recording: the previous document's
      // port went with it. Navigation recording is controlled only by the explicit
      // startRecording message, so redirects and reloads cannot become user steps.
      openKeepalive();
    }
  });

  /**
   * Keeps the Service Worker alive for the length of a recording.
   *
   * A Manifest V3 worker is terminated after 30 seconds without events, and a
   * screencast only pushes frames on paint -- so a user who clicks once and then
   * spends half a minute reading the result produces no events at all. Losing the
   * worker there loses the capture queue and every CDP session with it, and the
   * steps that were waiting get failed on the next start. An open port is the
   * documented way to say "not yet".
   *
   * Top frame only: one port per tab, not one per iframe.
   */
  let keepalivePort = null;
  let keepaliveRetry = null;
  let pageSuspended = false;

  function openKeepalive() {
    if (window.top !== window || keepalivePort) return;
    if (!isRecording || pageSuspended) return;
    clearTimeout(keepaliveRetry);
    keepaliveRetry = null;
    try {
      keepalivePort = chrome.runtime.connect({ name: "recording-keepalive" });
    } catch (error) {
      // The extension was reloaded or removed. Nothing schedules a retry from
      // here, so this stops rather than spinning.
      keepalivePort = null;
      return;
    }
    const port = keepalivePort;
    port.onDisconnect.addListener(() => {
      // Chrome reports BFCache disconnections through lastError. Read it in
      // this callback so an expected navigation is not an unchecked API error.
      void chrome.runtime.lastError;
      if (keepalivePort !== port) return;
      keepalivePort = null;
      if (isRecording && !pageSuspended) {
        keepaliveRetry = setTimeout(() => {
          keepaliveRetry = null;
          openKeepalive();
        }, 1000);
      }
    });
  }

  function closeKeepalive() {
    clearTimeout(keepaliveRetry);
    keepaliveRetry = null;
    if (!keepalivePort) return;
    const port = keepalivePort;
    keepalivePort = null;
    try {
      port.disconnect();
    } catch (error) {
      // Already gone with the worker.
    }
  }

  function endLocalRecording() {
    isRecording = false;
    assertPicker?.dispose();
    inputRecorder.reset();
    lastHoveredElement = null;
    closeKeepalive();
    hasRecordedNavigation = false;
    framePrimer.dispose();
    removeEventListeners();
  }

  window.addEventListener("pagehide", () => {
    pageSuspended = true;
    closeKeepalive();
  });
  window.addEventListener("pageshow", event => {
    pageSuspended = false;
    if (!event.persisted) return;
    // A cached document missed messages while frozen. Recheck whether the
    // recording still exists before reconnecting or accepting more actions.
    isRecording = false;
    chrome.storage.local.get(["isRecording"], result => {
      if (chrome.runtime.lastError || pageSuspended) return;
      isRecording = !!result.isRecording;
      if (isRecording) {
        attachEventListeners();
        openKeepalive();
      } else {
        endLocalRecording();
      }
    });
  });

  // Listen to messages from popup or background
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === MESSAGE.pingRecorder) {
      sendResponse({ status: "ready" });
    } else if (request.action === MESSAGE.startRecording) {
      isRecording = true;
      attachEventListeners();
      if (request.recordNavigate) {
        recordCurrentNavigationOnce();
      } else {
        // A continued session deliberately has no opening step: it resumes a
        // workspace that already has one. Latch it as done, because the
        // re-injection paths (DOM load, tab activation, window focus) always ask
        // for the navigation and would otherwise add one behind the session's back.
        hasRecordedNavigation = true;
      }
      openKeepalive();
      sendResponse({ status: "started" });
    } else if (request.action === MESSAGE.stopRecording) {
      // Commit pending input while recordAction can still send it. The worker
      // drains those messages before releasing the capture sessions.
      inputRecorder.flush();
      endLocalRecording();
      // sendMessage delivery can arrive after this stop handler's reply. Wait
      // for committed actions (especially the flushed input) before allowing
      // the worker to drain/replace this workspace with another tab's draft.
      Promise.allSettled([...pendingActions]).then(() => sendResponse({ status: "stopped" }));
      return true;
    } else if (request.action === MESSAGE.waitForPageStable && window.top === window) {
      pageStability.waitForPageStable(request.options).then(sendResponse);
      return true;
    } else if (request.action === MESSAGE.cancelPageStableWait && window.top === window) {
      pageStability.cancelWait();
      sendResponse({ status: "cancelled" });
    } else if (request.action === MESSAGE.waitForClickEffect) {
      pageStability.waitForClickEffect(request.baseline, request.timeoutMs, request.debugClickId).then(sendResponse);
      return true;
    } else if (request.action === MESSAGE.primeScreencastFrame && window.top === window) {
      framePrimer.primeFrame().then(primed => sendResponse({ status: "primed", primed }));
      return true;
    } else if (request.action === MESSAGE.setAssertPicker) {
      if (request.discard) assertPicker?.dispose();
      else assertPicker?.setActive(!!request.active && isRecording, false);
      sendResponse({ status: "ok", active: !!assertPicker?.isActive() });
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[SHORTCUTS_KEY]) {
      updateShortcuts(changes[SHORTCUTS_KEY].newValue);
    }
    if (!changes.isRecording) return;
    if (!changes.isRecording.newValue) {
      // A renderer blocked by a native dialog may miss the explicit stop.
      if (isRecording) endLocalRecording();
    } else if (window.top === window) {
      isRecording = true;
      openKeepalive();
    }
  });

  function attachEventListeners() {
    pageStability.start();
    document.addEventListener("click", handleClickEvent, true); // Use capture phase
    document.addEventListener("dblclick", handleDblClickEvent, true);
    document.addEventListener("contextmenu", handleContextMenuEvent, true);
    document.addEventListener("beforeinput", inputRecorder.handleBeforeInput, true);
    document.addEventListener("focusin", inputRecorder.handleFocus, true);
    document.addEventListener("input", inputRecorder.handleInput, true);
    document.addEventListener("change", inputRecorder.handleChange, true);
    document.addEventListener("keydown", handleKeyDownEvent, true);
    document.addEventListener("blur", inputRecorder.handleBlur, true);
    document.addEventListener("mousemove", handleMouseMoveEvent, true);
    document.addEventListener("pointerdown", dragRecorder.handlePointerDown, true);
    document.addEventListener("pointermove", dragRecorder.handlePointerMove, true);
    document.addEventListener("pointerup", dragRecorder.handlePointerUp, true);
    document.addEventListener("pointercancel", dragRecorder.handlePointerCancel, true);
    document.addEventListener("mousedown", dragRecorder.handleMouseDown, true);
    document.addEventListener("mouseup", dragRecorder.handleMouseUp, true);
    document.addEventListener("dragstart", dragRecorder.handleNativeDragStart, true);
    document.addEventListener("dragover", dragRecorder.handleNativeDragOver, true);
    document.addEventListener("drop", dragRecorder.handleNativeDrop, true);
    document.addEventListener("dragend", dragRecorder.handleNativeDragEnd, true);
    console.log("[Workflow Recorder] Event listeners attached to tab.");
  }

  /**
   * Emits the one opening page step requested by a fresh recording session.
   * Redirects, reloads, child pages and focus re-injection all start with
   * `recordNavigate: false`, so they never become standalone workflow steps.
   */
  function recordCurrentNavigationOnce() {
    if (
      window.top !== window ||
      hasRecordedNavigation ||
      !window.location.href ||
      window.location.href === "about:blank"
    ) {
      return;
    }

    hasRecordedNavigation = true;
    recordAction({
      type: "navigate",
      url: window.location.href,
      title: document.title
    });
  }

  function removeEventListeners() {
    document.removeEventListener("click", handleClickEvent, true);
    document.removeEventListener("dblclick", handleDblClickEvent, true);
    document.removeEventListener("contextmenu", handleContextMenuEvent, true);
    document.removeEventListener("beforeinput", inputRecorder.handleBeforeInput, true);
    document.removeEventListener("focusin", inputRecorder.handleFocus, true);
    document.removeEventListener("input", inputRecorder.handleInput, true);
    document.removeEventListener("change", inputRecorder.handleChange, true);
    document.removeEventListener("keydown", handleKeyDownEvent, true);
    document.removeEventListener("blur", inputRecorder.handleBlur, true);
    document.removeEventListener("mousemove", handleMouseMoveEvent, true);
    document.removeEventListener("pointerdown", dragRecorder.handlePointerDown, true);
    document.removeEventListener("pointermove", dragRecorder.handlePointerMove, true);
    document.removeEventListener("pointerup", dragRecorder.handlePointerUp, true);
    document.removeEventListener("pointercancel", dragRecorder.handlePointerCancel, true);
    document.removeEventListener("mousedown", dragRecorder.handleMouseDown, true);
    document.removeEventListener("mouseup", dragRecorder.handleMouseUp, true);
    document.removeEventListener("dragstart", dragRecorder.handleNativeDragStart, true);
    document.removeEventListener("dragover", dragRecorder.handleNativeDragOver, true);
    document.removeEventListener("drop", dragRecorder.handleNativeDrop, true);
    document.removeEventListener("dragend", dragRecorder.handleNativeDragEnd, true);
    dragRecorder.reset();
    pageStability.stop();
    console.log("[Workflow Recorder] Event listeners removed.");
  }

  function handleMouseMoveEvent(event) {
    lastHoveredElement = event.target;
    dragRecorder.handleMouseMove(event);
  }

  /**
   * Standardized Event Dispatcher to Background script
   */
  function recordAction(actionDetails, messageAction = MESSAGE.logAction, messageDetails = {}) {
    if (!isRecording) {
      reportClickSkipped(CLICK_SKIP_REASON.notRecording, { action: actionDetails?.type || null });
      return;
    }

    const payload = {
      timestamp: Date.now(),
      url: window.location.href,
      title: document.title,
      ...actionDetails
    };

    console.log("[Workflow Recorder] Sending action to background:", payload.type);
    let finishDelivery;
    const delivery = new Promise(resolve => { finishDelivery = resolve; });
    pendingActions.add(delivery);
    try {
      chrome.runtime.sendMessage({
        action: messageAction,
        payload: payload,
        ...messageDetails
      }, (response) => {
        pendingActions.delete(delivery);
        finishDelivery();
        if (chrome.runtime.lastError) {
          console.error("[Workflow Recorder] sendMessage error:", chrome.runtime.lastError.message);
        } else if (response && !response.success) {
          console.error("[Workflow Recorder] Background returned error:", response.error);
        }
      });
    } catch (error) {
      pendingActions.delete(delivery);
      finishDelivery();
      console.error("[Workflow Recorder] sendMessage error:", error.message);
    }
  }

  /**
   * Handle Click actions
   */
  function handleClickEvent(event) {
    // Each gate below drops the click on purpose. They say so through
    // reportClickSkipped, because a click the user meant to record and a stray
    // one are indistinguishable after the fact -- which is exactly how a missing
    // step became unexplainable.
    if (dragRecorder.shouldSuppressClick()) {
      reportClickSkipped(CLICK_SKIP_REASON.dragSuppressed, { target: describeTarget(event.target) });
      return;
    }
    // Page code can call element.click() or dispatch a synthetic MouseEvent while
    // handling one real login click. Those events bubble like user clicks but are
    // explicitly marked untrusted by the browser; recording them produces the
    // characteristic duplicate where the second target is often an unnamed helper
    // button. Keyboard activation performed by the user still emits a trusted click.
    if (!event.isTrusted) return reportClickSkipped(
      CLICK_SKIP_REASON.untrustedEvent,
      { target: describeTarget(event.target) }
    );
    const rawTarget = event.target;
    const target = getInteractableTarget(rawTarget);
    if (!target || !isMeaningfulClickTarget(target)) {
      reportClickSkipped(CLICK_SKIP_REASON.meaninglessTarget, { target: describeTarget(rawTarget) });
      return;
    }
    // Skip clicks on text inputs and textareas; typing records their final value.
    const editableTarget = getEditableTarget(target);
    if (editableTarget) {
      reportClickSkipped(CLICK_SKIP_REASON.editableTarget, { target: describeTarget(editableTarget) });
      inputRecorder.markUserTouched(editableTarget);
      return;
    }

    // Analyze target
    if (window.SemanticElementAnalyzer) {
      const analysis = window.SemanticElementAnalyzer.analyze(target);
      console.log("[Workflow Recorder] Click captured:", analysis);
      const effectBaseline = pageStability.getEffectVersion();
      const debugClickId = pageStability.traceClick(event, target, effectBaseline);
      inputRecorder.scheduleCommittedCheck(() => pageStability.confirmClickInputClear(debugClickId));
      const hitTarget = buildHitTarget(rawTarget, target);
      const initialCheckedState = readCheckableState(target);
      recordAction({
        type: "click",
        target: analysis,
        ...(hitTarget ? { hitTarget } : {}),
        ...(initialCheckedState !== undefined ? { checkedState: initialCheckedState } : {}),
        pointer: makeTopViewportPointer(event, target, analysis.boundingBox)
      }, MESSAGE.logClickAction, {
        effectBaseline,
        debugClickId,
        expectNewPage: target.matches("a[href]") && ((target.getAttribute("target") || "").toLowerCase() === "_blank" ||
          event.ctrlKey || event.metaKey || event.shiftKey),
        // An authored label identifies the intended action even when a drawer
        // closes using only CSS. Keep effect validation for navigation and frames.
        namedButtonIntent: target.matches("button[aria-label]:enabled") && Boolean(target.getAttribute("aria-label").trim()),
        // Native links (including downloads/new tabs) and explicit handlers are
        // meaningful intents even when navigation delays message delivery.
        forceValid: target.tagName === "CANVAS" ||
          target.matches('input[type="file"], a[href]') ||
          target.hasAttribute("onclick")
      });
    } else {
      console.warn("[Workflow Recorder] SemanticElementAnalyzer not available");
    }
  }

  /**
   * Handle Double-Click actions (e.g. opening table rows or inline editors).
   */
  function handleDblClickEvent(event) {
    if (dragRecorder.shouldSuppressClick()) return;
    if (!event.isTrusted) return;
    const rawTarget = event.target;
    const target = getInteractableTarget(rawTarget);
    if (!target || !isMeaningfulClickTarget(target)) return;
    // Double-clicking inside a text box selects words rather than invoking a workflow step.
    if (getEditableTarget(target)) return;
    if (!window.SemanticElementAnalyzer) return;

    const analysis = window.SemanticElementAnalyzer.analyze(target);
    const effectBaseline = pageStability.getEffectVersion();
    const debugClickId = pageStability.traceClick(event, target, effectBaseline);
    const hitTarget = buildHitTarget(rawTarget, target);
    recordAction({
      type: "dblclick",
      target: analysis,
      ...(hitTarget ? { hitTarget } : {}),
      pointer: makeTopViewportPointer(event, target, analysis.boundingBox)
    }, MESSAGE.logClickAction, {
      effectBaseline,
      debugClickId,
      forceValid: target.tagName === "CANVAS" ||
        target.hasAttribute("ondblclick") ||
        target.hasAttribute("onclick")
    });
  }

  /**
   * Handle Right-Click actions that open a custom web context menu.
   * Native browser context menus (no preventDefault and no DOM effect) are filtered out.
   */
  function handleContextMenuEvent(event) {
    if (dragRecorder.shouldSuppressClick()) return;
    if (!event.isTrusted) return;
    const rawTarget = event.target;
    const target = getInteractableTarget(rawTarget);
    if (!target || !isMeaningfulClickTarget(target)) return;
    if (!window.SemanticElementAnalyzer) return;

    const analysis = window.SemanticElementAnalyzer.analyze(target);
    const effectBaseline = pageStability.getEffectVersion();
    const debugClickId = pageStability.traceClick(event, target, effectBaseline);
    const hitTarget = buildHitTarget(rawTarget, target);
    const pointer = makeTopViewportPointer(event, target, analysis.boundingBox);
    const timestamp = Date.now();
    const hasInlineHandler = target.hasAttribute("oncontextmenu");

    // Wait one microtask so synchronous page handlers can call preventDefault().
    queueMicrotask(() => {
      if (!isRecording) return;
      recordAction({
        type: "rightClick",
        timestamp,
        target: analysis,
        ...(hitTarget ? { hitTarget } : {}),
        pointer
      }, MESSAGE.logClickAction, {
        effectBaseline,
        debugClickId,
        forceValid: Boolean(event.defaultPrevented || hasInlineHandler)
      });
    });
  }

  /**
   * Handle keyboard shortcuts, special keys, and manual hover shortcut (Alt + H)
   */
  function handleKeyDownEvent(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    const key = typeof event.key === "string" ? event.key : "";
    if (!key) return;

    inputRecorder.markUserTouched(target);

    // Keydown can be dispatched at the document when nothing is focused, and the
    // analyzer only understands elements.
    const elementTarget = target instanceof Element ? target : null;
    if (assertPicker?.isActive()) return;

    const matchCustom = (shortcut, fallback) => shortcutsHelper
      ? shortcutsHelper.matchesShortcut(event, shortcut)
      : fallback();

    // Manual Hover Shortcut (default: Alt + H, customizable in settings)
    if (matchCustom(shortcuts.hover, () => event.altKey && !event.ctrlKey && !event.metaKey && key.toLowerCase() === "h")) {
      const hoverTarget = lastHoveredElement || elementTarget;
      const interactableHoverTarget = hoverTarget
        ? getInteractableTarget(hoverTarget) || hoverTarget
        : null;
      // Only swallow the chord when a hover step is actually produced, so pages
      // that bind the shortcut keep working whenever the recorder has nothing to log.
      if (!interactableHoverTarget || !window.SemanticElementAnalyzer) return;

      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      recordAction({
        type: "hover",
        target: window.SemanticElementAnalyzer.analyze(interactableHoverTarget)
      });
      console.log("[Workflow Recorder] Manually recorded hover step for:", interactableHoverTarget);
      return;
    }

    // Point-and-Assert Shortcut (default: Alt + A, customizable in settings)
    if (matchCustom(shortcuts.assert, () => event.altKey && !event.ctrlKey && !event.metaKey && key.toLowerCase() === "a")) {
      const assertTarget = (lastHoveredElement instanceof Element && lastHoveredElement !== document.body && lastHoveredElement !== document.documentElement)
        ? lastHoveredElement
        : (elementTarget && elementTarget !== document.body && elementTarget !== document.documentElement ? elementTarget : null);
      if (!assertTarget || !window.SemanticElementAnalyzer) return;

      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      recordAssertion(assertTarget);
      console.log("[Workflow Recorder] Recorded assertion step for:", assertTarget);
      return;
    }

    const isEditable = !!(elementTarget && getEditableTarget(elementTarget));
    const shortcut = formatShortcutKey(event, isEditable);
    if (!shortcut) return;

    // Flush active typing before capturing shortcuts and submit keys.
    inputRecorder.flush();

    if (!elementTarget || !window.SemanticElementAnalyzer) return;
    recordAction({
      type: "pressKey",
      target: window.SemanticElementAnalyzer.analyze(elementTarget),
      key: shortcut
    });

    inputRecorder.scheduleCommittedCheck();
  }

  // Export pure helper for unit testing without exposing internal state.
  globalThis.RecorderKeyFormatting = { formatShortcutKey };

  // Force clean up debounce timers on window unload
  window.addEventListener("beforeunload", () => {
    inputRecorder.flush();
  });

})();
