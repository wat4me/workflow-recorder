/** Shared step cards for the side panel and saved-case previews. */
import { attachStepMedia } from "./step-media.js";
import { iconSvg } from "../lib/icons.js";
import { recordingTabLabel } from "../lib/recording-tab-label.js";
import { createVirtualWindow } from "../lib/virtual-window.js";

function hashText(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

if (!window.RecorderStepView) {
  let viewSequence = 0;
  function create(options) {
    const {
      stepsContainer, emptyState, stepCountBadge, selectAllSteps,
      deleteSelectedStepsBtn, downloadDocBtn, saveCurrentCaseBtn, onChanged,
      stepMarker = null, onStepMarkerEdit = null,
      readOnly = false,
      // The read-only preview can still select steps to annotate them.
      selectable = !readOnly
    } = options;
    let selectionListener = null;
    // Shift+click selects every step between the last toggled one and this one.
    let selectionAnchor = null;
    let shiftToggle = false;
    let selectionRevision = 0;
    let selectionGapTask = null;
    const { t } = globalThis.RecorderI18n;
    const { MESSAGE } = globalThis.WorkflowRecorderProtocol;
    const { getBlob, sendRuntimeMessage } = globalThis.RecorderBridge;
    const { confirmAction, notify, openModal, promptText, reportError } = globalThis.RecorderDialogs;
    const { confirmGapSelection } = globalThis.RecorderStepDisplaySettings;
    const { openImagePreview } = globalThis.RecorderImagePreview;
    const objectUrls = new Set();
    const cardEntries = new Map();
    const pendingLoads = new WeakMap();
    const mediaUrls = new WeakMap();
    const selectedActionIds = new Set();
    const pageSelections = new Map();
    const collapsedSegments = new Set();
    const intentSections = new Map();
    const intentExpansion = new Map();
    let intentSteps = [];
    let intentByIndex = [];
    let lastIntentGroup = null;
    let workspaceContext = {};
    const expansionOverrides = new Map();
    const viewId = ++viewSequence;
    let nextMediaId = 0;
    let screenshotsExpandedDefault = true;
    // Which card opens a test step, decided by the panel from the annotation.
    // Returns null for steps that start nothing, so a plain recording renders
    // exactly as it did before annotations existed.
    let markerProvider = stepMarker;
    let endMarkerProvider = null;
    let markerEditHandler = onStepMarkerEdit;
    let highlightedRange = null;
    let insertBeforeActionId = null;
    let openStepMenu = null;
    const STEP_DRAG_MIME = "application/x-workflow-recorder-step-id";
    const DRAG_IGNORE_SELECTOR = "button, input, a, select, textarea, .step-page-heading, .step-intent-marker, .step-intent-end, .step-more-menu";
    let dragState = null;
    let dragScrollFrame = 0;
    let dragScrollVelocity = 0;
    const closeOpenStepMenu = () => {
      if (!openStepMenu) return;
      openStepMenu.menu.hidden = true;
      openStepMenu.button.setAttribute("aria-expanded", "false");
      openStepMenu.card?.classList.remove("is-menu-open");
      openStepMenu = null;
    };
    const onDocumentClick = event => {
      if (openStepMenu && !openStepMenu.wrap.contains(event.target)) closeOpenStepMenu();
    };
    const onDocumentKeyDown = event => {
      if (event.key === "Escape") closeOpenStepMenu();
    };
    if (!readOnly) {
      document.addEventListener("click", onDocumentClick);
      document.addEventListener("keydown", onDocumentKeyDown);
    }
    const CAPTURE_LABELS = {
      pending: () => t("captureStateWaiting", [], "等待截图"),
      "capturing-auto": () => t("captureStateAuto", [], "系统截图中"),
      "capturing-manual": () => t("captureStateManual", [], "手动截图中"),
      captured: () => t("captureStateCaptured", [], "已截图"),
      // A skip is a decision, not a miss: the recorder chose not to take this
      // frame. A failure is a miss. They used to share one word.
      skipped: () => t("captureStateSkipped", [], "无需截图"),
      recapturing: () => t("captureStateRecapturing", [], "重拍中"),
      "recapture-failed": () => t("captureStateRecaptureFailed", [], "重拍失败，仍显示上次截图"),
      failed: () => t("captureStateFailed", [], "无截图")
    };
    const CAPTURE_REASON_LABELS = {
      pageClosed: () => t("captureReasonPageClosed", [], "录制页面已关闭"),
      workerRestart: () => t("captureReasonWorkerRestart", [], "后台重启中断"),
      nextAction: () => t("captureReasonNextAction", [], "下一步开始前未获得操作后画面"),
      captureFailed: () => t("captureReasonCaptureFailed", [], "未能读取页面画面")
    };
    // Causes for a deliberate skip. They are not error codes, so they have no
    // entry in CAPTURE_REASON_LABELS above.
    const SKIPPED_REASON_LABELS = {
      "opens-child-page": () => t("captureReasonOpensChildPage", [], "点击打开了新页面"),
      "browser-dialog": () => t("captureReasonBrowserDialog", [], "网页截图不包含浏览器原生弹窗")
    };
    // The saved-case preview mounts this view too and never records, so the panel
    // has to say when it is recording: only then is the newest step the one the
    // user is waiting for. It also scopes the "flow ends here" index highlight.
    let recording = false;
    let firstRender = true;
    let currentActions = [];
    let pageHueSeed = 0;
    let pageSegments = [];
    let visibleIndices = [];
    let currentCapture = {};
    let windowFrame = 0;
    stepsContainer.classList.toggle("steps-compact", !readOnly);
    const virtualWindow = createVirtualWindow(readOnly ? 6 : 0);
    const topSpacer = document.createElement("div");
    const bottomSpacer = document.createElement("div");
    topSpacer.className = bottomSpacer.className = "step-virtual-spacer";
    topSpacer.setAttribute("aria-hidden", "true");
    bottomSpacer.setAttribute("aria-hidden", "true");
    function scheduleWindow() {
      if (windowFrame) return;
      windowFrame = requestAnimationFrame(() => { windowFrame = 0; renderWindow(); });
    }
    let containerWidth = 0;
    const resizeObserver = new ResizeObserver(entries => {
      let changed = false;
      for (const item of entries) {
        if (item.target === stepsContainer) {
          const width = item.contentRect.width;
          if (width !== containerWidth) {
            containerWidth = width;
            virtualWindow.clear();
            resetStepWindow();
            changed = true;
          }
        } else if (item.target.dataset.virtualKey) {
          changed = virtualWindow.measure(item.target.dataset.virtualKey, item.target.getBoundingClientRect().height) || changed;
        }
      }
      if (changed && visibleIndices.length > 200) scheduleWindow();
    });
    stepsContainer.addEventListener("scroll", () => { if (visibleIndices.length > 200) scheduleWindow(); }, { passive: true });
    window.addEventListener("recorderLanguageChanged", scheduleWindow);
    function scrollToLatest() {
      requestAnimationFrame(() => { stepsContainer.scrollTop = stepsContainer.scrollHeight; });
    }
    function setRecording(value) {
      recording = !!value;
      stepsContainer.classList.toggle("is-recording", recording);
    }
    function syncIntentMarker(entry, index) {
      const group = intentByIndex[index];
      const spec = group?.start === index ? group : markerProvider?.(index);
      const current = entry.card.querySelector(":scope > .step-intent-marker");
      if (!spec) { current?.remove(); return; }
      const signature = JSON.stringify([spec.label, spec.detail, group?.title, group?.key, group?.end, isIntentCollapsed(group), index]);
      if (current?.dataset.signature === signature) return;
      const previousFocus = current?.contains(document.activeElement) ? document.activeElement.className : null;
      const node = current || document.createElement("div");
      node.dataset.signature = signature;
      if (!current) {
        node.className = "step-intent-marker";
        entry.card.prepend(node);
      }
      const parts = [];
      const label = document.createElement("span");
      label.className = "step-intent-marker-label";
      label.textContent = group ? group.title || group.heading : spec.label;
      label.title = label.textContent;
      parts.push(label);
      if (group) {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "step-intent-group-toggle";
        toggle.setAttribute("aria-expanded", String(!isIntentCollapsed(group)));
        const content = document.createElement("span");
        content.className = "step-intent-group-content";
        const meta = document.createElement("span");
        meta.className = "step-intent-group-meta";
        const range = t("intentStepRange", [String(group.start + 1), String(group.end + 1)],
          `第 ${group.start + 1}–${group.end + 1} 步`);
        meta.textContent = group.title ? `${group.heading} · ${range}` : range;
        content.append(label, meta);
        toggle.innerHTML = iconSvg("chevronRight", 14);
        toggle.append(content);
        toggle.addEventListener("click", () => {
          const top = entry.card.getBoundingClientRect().top;
          intentExpansion.set(group.key, isIntentCollapsed(group));
          renderAroundHeading(entry, top);
        });
        parts[0] = toggle;
      } else if (spec.detail) {
        const detail = document.createElement("span");
        detail.className = "step-intent-marker-detail";
        detail.textContent = spec.detail;
        detail.title = spec.detail;
        parts.push(detail);
      }
      if (markerEditHandler) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "icon-btn step-intent-marker-edit";
        edit.title = t("edit", [], "编辑");
        edit.setAttribute("aria-label", `${edit.title} ${spec.label}`);
        edit.setAttribute("aria-haspopup", "dialog");
        edit.innerHTML = iconSvg("pencil", 14);
        edit.addEventListener("click", event => {
          event.stopPropagation();
          markerEditHandler(group ? group.id : index);
        });
        parts.push(edit);
      }
      node.replaceChildren(...parts);
      if (previousFocus) [...node.querySelectorAll("button")].find(button => button.className === previousFocus)
        ?.focus({ preventScroll: true });
    }
    /**
     * Draws the closing rule of a test step, below its last recorded step.
     *
     * It only exists while the following steps have no annotation yet: once the
     * next test step starts there, its own marker is the divider, so two rules
     * would sit on top of each other.
     */
    function syncIntentEndMarker(entry, index) {
      const spec = endMarkerProvider ? endMarkerProvider(index) : null;
      const current = entry.card.querySelector(":scope > .step-intent-end");
      if (!spec) { current?.remove(); return; }
      const node = current || document.createElement("div");
      if (!current) {
        node.className = "step-intent-end";
        entry.card.append(node);
      }
      node.textContent = spec.label;
    }
    function describeStep(action) {
      return window.StepDocGenerator
        ? window.StepDocGenerator.describeStep(action)
        : {
            desc: t("stepGeneric", [action.type || "unknown"], `执行操作：${action.type || "unknown"}`),
            detail: String(action.type || "unknown"),
            context: []
          };
    }
    const ctx = {
      t, getBlob, openImagePreview, stepsContainer, readOnly, objectUrls, pendingLoads, mediaUrls,
      CAPTURE_LABELS, CAPTURE_REASON_LABELS, SKIPPED_REASON_LABELS,
      observer: null, describeStep, scrollToLatest,
      isRecording: () => recording,
      isMediaExpanded: (action, index) => readOnly || (!isSegmentCollapsed(index)
        && (expansionOverrides.get(actionKey(action, index)) ?? screenshotsExpandedDefault))
    };
    attachStepMedia(ctx);
    function setScreenshotsExpandedDefault(value) {
      if (readOnly || screenshotsExpandedDefault === !!value) return;
      screenshotsExpandedDefault = !!value;
      expansionOverrides.clear();
      virtualWindow.clear();
      resetStepWindow();
      renderWindow();
    }
    ctx.mediaSequence = () => currentActions.flatMap((action, index) => [
      action.screenshotBeforeKey ? { key: action.screenshotBeforeKey,
        alt: ctx.screenshotTitle(action, index, "before"), highlight: action.screenshotBeforeHighlight } : null,
      action.screenshotKey ? { key: action.screenshotKey, alt: ctx.screenshotTitle(action, index, "after") } : null
    ]).filter(Boolean);
    // The "this recording has no screenshots" note, kept so a re-render updates it
    // instead of stacking another one.
    let screenshotsDisabledNote = null;
    async function renameClickTarget(action) {
      const context = { ...workspaceContext };
      const name = await promptText({
        title: t("renameClickTarget", [], "设置点击目标名称"),
        label: t("clickTargetName", [], "自定义名称"),
        message: t("clickTargetNameHint", [], "名称会显示在此步骤和导出的文档中。留空可恢复自动识别的名称。"),
        value: action.customTargetName || "",
        confirmText: t("save", [], "保存")
      });
      if (name === null) return;
      const response = await sendRuntimeMessage({ action: MESSAGE.renameClickTarget, actionId: action.id, name, ...context });
      if (!response?.success) throw new Error(response?.error || t("clickTargetNameSaveFailed", [], "保存目标名称失败"));
      onChanged();
    }

    async function editInputValue(action) {
      const context = { ...workspaceContext };
      const value = await promptText({
        title: t("editInputValue", [], "编辑输入值"),
        label: t("inputValue", [], "输入值"),
        message: t("editInputValueHint", [], "保存后的值会用于步骤列表和导出。留空表示清空输入。"),
        value: action.value ?? "",
        multiline: true,
        maxLength: null,
        confirmText: t("save", [], "保存")
      });
      if (value === null) return;
      const response = await sendRuntimeMessage({ action: MESSAGE.editInputValue, actionId: action.id, value, ...context });
      if (!response?.success) throw new Error(response?.error || t("editInputValueFailed", [], "保存输入值失败"));
      onChanged();
    }

    function openAssertEditorDialog(action) {
      const { escapeHtml } = globalThis.RecorderDom;
      const initialChecks = (window.StepDocGenerator?.normalizeAssertChecks
        ? window.StepDocGenerator.normalizeAssertChecks(action)
        : [{ id: "legacy", mode: "visible", expected: "", sample: "", label: "", target: action.target || null, evidence: action.assertion || null }]
      ).map(item => ({ ...item }));
      const modeOptions = [
        ["visible", t("assertModeVisible", [], "元素存在 / 可见")],
        ["text", t("assertModeText", [], "文本内容匹配")],
        ["nonEmpty", t("assertModeNonEmpty", [], "有数据（非空）")],
        ["value", t("assertModeValue", [], "表单值匹配")],
        ["state", t("assertModeState", [], "控件状态")],
        ["custom", t("assertModeCustom", [], "自定义预期")]
      ];

      return new Promise(resolve => {
        const draftChecks = initialChecks.map(item => ({ ...item }));
        const overlay = document.createElement("div");
        overlay.className = "confirm-overlay";
        overlay.setAttribute("role", "presentation");
        overlay.innerHTML = `
          <div class="confirm-dialog prompt-text-dialog assert-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="assert-editor-title">
            <div class="confirm-content">
              <h3 id="assert-editor-title">${escapeHtml(t("editAssertNote", [], "编辑断言检查点"))}</h3>
              <p>${escapeHtml(t("editAssertNoteHint", [], "可为本检查点填写说明，并调整每一项的验证方式（元素存在、文本匹配、有数据非空等）或补充自定义预期。"))}</p>
              <label class="recording-name-field">
                <span>${escapeHtml(t("assertNoteLabel", [], "检查点总说明（可选）"))}</span>
                <input type="text" id="assert-editor-note" maxlength="300" autocomplete="off">
              </label>
              <div class="assert-checks-head">
                <span>${escapeHtml(t("assertChecksTitle", [], "验证项"))}</span>
                <button type="button" class="shortcut-reset-btn" id="assert-add-custom-btn">${escapeHtml(t("assertAddCustomCheck", [], "+ 添加自定义预期"))}</button>
              </div>
              <div class="assert-checks-list" id="assert-checks-list"></div>
              <p class="prompt-validation-error" id="assert-editor-error" role="alert" hidden></p>
            </div>
            <div class="confirm-actions">
              <button type="button" class="confirm-cancel">${escapeHtml(t("cancel", [], "取消"))}</button>
              <button type="button" class="confirm-submit">${escapeHtml(t("save", [], "保存"))}</button>
            </div>
          </div>`;

        const noteInput = overlay.querySelector("#assert-editor-note");
        noteInput.value = action.assertion?.note || "";
        const listEl = overlay.querySelector("#assert-checks-list");
        const errorEl = overlay.querySelector("#assert-editor-error");
        const setError = msg => {
          errorEl.textContent = msg || "";
          errorEl.hidden = !msg;
        };

        const renderList = () => {
          listEl.replaceChildren(...draftChecks.map((check, idx) => {
            const row = document.createElement("div");
            row.className = "assert-check-row";

            const top = document.createElement("div");
            top.className = "assert-check-row-head";
            const badge = document.createElement("span");
            badge.className = "assert-check-row-title";
            badge.textContent = check.mode === "custom"
              ? `${idx + 1}. ${t("assertModeCustom", [], "自定义预期")}`
              : `${idx + 1}. ${check.label || check.target?.tagName || t("assertChecksTitle", [], "验证项")}`;
            const select = document.createElement("select");
            select.className = "assert-check-mode-select";
            const allowedModes = check.target ? modeOptions.filter(([k]) => k !== "custom") : [["custom", t("assertModeCustom", [], "自定义预期")]];
            for (const [val, label] of allowedModes) {
              const opt = document.createElement("option");
              opt.value = val;
              opt.textContent = label;
              select.append(opt);
            }
            select.value = allowedModes.some(([k]) => k === check.mode) ? check.mode : allowedModes[0][0];
            check.mode = select.value;

            const removeBtn = document.createElement("button");
            removeBtn.type = "button";
            removeBtn.className = "assert-check-remove-btn";
            removeBtn.title = t("delete", [], "删除");
            removeBtn.setAttribute("aria-label", t("delete", [], "删除"));
            removeBtn.textContent = "×";
            removeBtn.disabled = draftChecks.length <= 1;

            top.append(badge, select, removeBtn);

            const expectedInput = document.createElement("input");
            expectedInput.type = "text";
            expectedInput.className = "assert-check-expected-input";
            expectedInput.maxLength = 300;
            expectedInput.placeholder = t("assertExpectedPlaceholder", [], "输入期望文本、值或业务预期…");
            expectedInput.value = check.expected || "";
            const syncInputVisibility = () => {
              const hideInput = check.mode === "visible" || check.mode === "nonEmpty";
              expectedInput.hidden = hideInput;
            };
            syncInputVisibility();

            select.addEventListener("change", () => {
              check.mode = select.value;
              if ((check.mode === "text" || check.mode === "value" || check.mode === "state") && !check.expected && check.sample) {
                check.expected = check.sample;
                expectedInput.value = check.expected;
              }
              syncInputVisibility();
              setError("");
            });
            expectedInput.addEventListener("input", () => {
              check.expected = expectedInput.value;
              setError("");
            });
            removeBtn.addEventListener("click", () => {
              if (draftChecks.length <= 1) return;
              draftChecks.splice(idx, 1);
              renderList();
            });

            row.append(top, expectedInput);
            if (check.sample) {
              const sampleNote = document.createElement("small");
              sampleNote.className = "assert-check-sample";
              sampleNote.textContent = t("assertSamplePrefix", [check.sample], `录制样本：${check.sample}`);
              row.append(sampleNote);
            }
            return row;
          }));
        };

        overlay.querySelector("#assert-add-custom-btn").addEventListener("click", () => {
          draftChecks.push({
            id: `chk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            mode: "custom",
            expected: "",
            sample: "",
            label: ""
          });
          renderList();
          listEl.querySelector(".assert-check-row:last-child .assert-check-expected-input")?.focus();
        });

        renderList();
        const finish = result => {
          close();
          resolve(result);
        };
        const close = openModal(overlay, { onDismiss: () => finish(null) });
        overlay.querySelector(".confirm-cancel").addEventListener("click", () => finish(null));
        overlay.querySelector(".confirm-submit").addEventListener("click", () => {
          const valid = draftChecks.filter(item => item.mode !== "custom" || item.expected.trim());
          if (!valid.length) {
            setError(t("assertChecksRequired", [], "请至少保留 1 条验证项"));
            return;
          }
          finish({ note: noteInput.value, checks: valid });
        });
        noteInput.focus();
      });
    }

    async function editAssertNote(action) {
      const context = { ...workspaceContext };
      const edited = await openAssertEditorDialog(action);
      if (edited === null) return;
      const response = await sendRuntimeMessage({
        action: MESSAGE.editAssertNote,
        actionId: action.id,
        note: edited.note,
        checks: edited.checks,
        ...context
      });
      if (!response?.success) throw new Error(response?.error || t("editAssertNoteFailed", [], "保存断言检查点失败"));
      onChanged();
    }

    async function moveStep(action, direction) {
      const context = { ...workspaceContext };
      const response = await sendRuntimeMessage({ action: MESSAGE.moveStep, actionId: action.id, direction, ...context });
      if (!response?.success) throw new Error(response?.error || t("moveStepFailed", [], "移动步骤失败"));
      onChanged();
    }

    async function reorderStep(actionId, targetActionId, position) {
      const context = { ...workspaceContext };
      const response = await sendRuntimeMessage({
        action: MESSAGE.reorderStep,
        actionId,
        targetActionId,
        position,
        ...context
      });
      if (!response?.success) throw new Error(response?.error || t("moveStepFailed", [], "移动步骤失败"));
      if (response.moved) onChanged();
    }

    function stopDragAutoScroll() {
      dragScrollVelocity = 0;
      if (dragScrollFrame) {
        cancelAnimationFrame(dragScrollFrame);
        dragScrollFrame = 0;
      }
    }

    function clearDropIndicator() {
      if (!dragState) return;
      dragState.targetCard?.classList.remove("is-drop-before", "is-drop-after");
      dragState.targetCard?.style.removeProperty("--step-drop-before-top");
      dragState.targetCard = null;
      dragState.targetActionId = null;
      dragState.position = null;
    }

    function clearDragState() {
      stopDragAutoScroll();
      if (!dragState) return;
      const hadHiddenCard = dragState.card?.hidden;
      if (dragState.dragClassFrame) cancelAnimationFrame(dragState.dragClassFrame);
      dragState.ghost?.remove();
      dragState.card?.classList.remove("is-dragging");
      clearDropIndicator();
      stepsContainer.classList.remove("is-reordering-steps");
      dragState = null;
      if (hadHiddenCard) scheduleWindow();
    }

    function isEntryDraggable(entry, index) {
      if (readOnly || !entry.actionId || currentActions.length < 2) return false;
      if (isIntentCollapsed(intentByIndex[index]) || isSegmentCollapsed(index)) return false;
      return true;
    }

    function isNoOpReorder(sourceId, targetId, position) {
      if (!sourceId || !targetId || sourceId === targetId) return true;
      const fromIndex = currentActions.findIndex(item => item.id === sourceId);
      const anchorIndex = currentActions.findIndex(item => item.id === targetId);
      if (fromIndex < 0 || anchorIndex < 0) return true;
      const targetIndex = position === "after"
        ? (fromIndex < anchorIndex ? anchorIndex : anchorIndex + 1)
        : (fromIndex < anchorIndex ? anchorIndex - 1 : anchorIndex);
      return targetIndex === fromIndex;
    }

    function stepContentTop(card, collapsed) {
      const cardRect = card.getBoundingClientRect();
      if (collapsed) return cardRect.top;
      let contentTop = cardRect.top;
      for (const selector of [":scope > .step-intent-marker", ":scope > .step-page-heading:not([hidden])"]) {
        const header = card.querySelector(selector);
        if (!header) continue;
        const headerRect = header.getBoundingClientRect();
        if (headerRect.height > 0 && headerRect.bottom > contentTop) contentTop = headerRect.bottom;
      }
      return contentTop;
    }

    function resolveDropTarget(targetCard, clientY) {
      const index = Number(targetCard?.dataset.stepIndex);
      if (!Number.isInteger(index) || index < 0 || index >= currentActions.length) return null;
      const targetAction = currentActions[index];
      if (!targetAction?.id) return null;

      const rect = targetCard.getBoundingClientRect();
      const group = intentByIndex[index];
      const collapsed = isIntentCollapsed(group) || isSegmentCollapsed(index);
      const contentTop = stepContentTop(targetCard, collapsed);
      const contentHeight = Math.max(1, rect.bottom - contentTop);
      const position = clientY < contentTop + contentHeight / 2 ? "before" : "after";
      let targetActionId = targetAction.id;
      if (position === "after") {
        // Dropping below a collapsed group/page puts the step after the whole
        // collapsed block rather than hiding it inside.
        if (isIntentCollapsed(group)) {
          targetActionId = currentActions[group.end]?.id || targetActionId;
        } else if (isSegmentCollapsed(index)) {
          const segment = pageSegments[index];
          const endIndex = segment ? Math.min(segment.start + segment.count - 1, currentActions.length - 1) : index;
          targetActionId = currentActions[endIndex]?.id || targetActionId;
        }
      }
      const headingOffset = !collapsed && contentTop > rect.top ? Math.round(contentTop - rect.top) : 0;
      return { card: targetCard, targetActionId, targetPage: stepPage(targetAction), position, headingOffset };
    }

    function findDropTargetForEvent(event) {
      const directCard = event.target instanceof Element ? event.target.closest(".step-card") : null;
      if (directCard && !directCard.hidden && stepsContainer.contains(directCard)) {
        return resolveDropTarget(directCard, event.clientY);
      }
      const cards = [...stepsContainer.querySelectorAll(".step-card:not([hidden])")];
      if (!cards.length) return null;
      let nearest = null;
      let minDistance = Infinity;
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (event.clientY >= rect.top && event.clientY <= rect.bottom) {
          return resolveDropTarget(card, event.clientY);
        }
        const distance = event.clientY < rect.top ? rect.top - event.clientY : event.clientY - rect.bottom;
        if (distance < minDistance) {
          minDistance = distance;
          nearest = card;
        }
      }
      return nearest ? resolveDropTarget(nearest, event.clientY) : null;
    }

    function updateDragAutoScroll(clientY) {
      const rect = stepsContainer.getBoundingClientRect();
      const edge = 44;
      let velocity = 0;
      if (clientY < rect.top + edge) {
        velocity = -Math.ceil(((rect.top + edge - clientY) / edge) * 14);
      } else if (clientY > rect.bottom - edge) {
        velocity = Math.ceil(((clientY - (rect.bottom - edge)) / edge) * 14);
      }
      dragScrollVelocity = velocity;
      if (!velocity) {
        stopDragAutoScroll();
        return;
      }
      if (dragScrollFrame) return;
      const step = () => {
        dragScrollFrame = 0;
        if (!dragState || !dragScrollVelocity) return;
        const before = stepsContainer.scrollTop;
        stepsContainer.scrollTop += dragScrollVelocity;
        if (stepsContainer.scrollTop !== before) {
          dragScrollFrame = requestAnimationFrame(step);
        }
      };
      dragScrollFrame = requestAnimationFrame(step);
    }

    function onContainerDragOver(event) {
      const sourceId = dragState?.actionId;
      if (!sourceId) return;
      event.preventDefault();
      updateDragAutoScroll(event.clientY);
      const target = findDropTargetForEvent(event);
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      if (!target || isNoOpReorder(sourceId, target.targetActionId, target.position)) {
        clearDropIndicator();
        return;
      }
      if (dragState.targetCard !== target.card || dragState.position !== target.position) {
        clearDropIndicator();
        dragState.targetCard = target.card;
        dragState.targetActionId = target.targetActionId;
        dragState.position = target.position;
        const sourceAction = currentActions.find(item => item.id === sourceId);
        if (target.position === "before" && target.headingOffset > 0 && sourceAction && stepPage(sourceAction) === target.targetPage) {
          target.card.style.setProperty("--step-drop-before-top", `${target.headingOffset}px`);
        }
        target.card.classList.add(target.position === "before" ? "is-drop-before" : "is-drop-after");
      }
    }

    function onContainerDragLeave(event) {
      if (!dragState) return;
      if (!stepsContainer.contains(event.relatedTarget)) {
        clearDropIndicator();
        stopDragAutoScroll();
      }
    }

    function onContainerDrop(event) {
      const sourceId = dragState?.actionId || event.dataTransfer?.getData(STEP_DRAG_MIME);
      if (!sourceId) return;
      event.preventDefault();
      const target = findDropTargetForEvent(event)
        || (dragState?.targetActionId ? { targetActionId: dragState.targetActionId, position: dragState.position } : null);
      clearDragState();
      if (!target || isNoOpReorder(sourceId, target.targetActionId, target.position)) return;
      reorderStep(sourceId, target.targetActionId, target.position).catch(error => reportError(error.message));
    }

    if (!readOnly) {
      stepsContainer.addEventListener("dragover", onContainerDragOver);
      stepsContainer.addEventListener("dragleave", onContainerDragLeave);
      stepsContainer.addEventListener("drop", onContainerDrop);
      document.addEventListener("dragend", clearDragState);
    }

    async function insertRecordingAfter(index) {
      const context = { ...workspaceContext };
      const nextAction = currentActions[index + 1];
      if (!nextAction?.id) {
        await sendRuntimeMessage({ action: MESSAGE.setInsertPoint, beforeActionId: null, ...context });
        notify(t("insertPointAppendEnd", [], "已是最后一步，继续录制将直接追加到末尾"));
        onChanged();
        return;
      }
      const response = await sendRuntimeMessage({ action: MESSAGE.setInsertPoint, beforeActionId: nextAction.id, ...context });
      if (!response?.success) throw new Error(response?.error || t("insertPointFailed", [], "设置插入位置失败"));
      notify(t("insertPointSet", [String(index + 1)], `已设置插入位置：点击“继续录制”后，新操作将插入到第 ${index + 1} 步之后`));
      onChanged();
    }

    async function deleteStep(index) {
      const context = { ...workspaceContext };
      const confirmed = await confirmAction({
        title: t("deleteStep", [], "删除步骤"),
        message: t("deleteStepMessage", [index + 1], `确定删除第 ${index + 1} 个操作步骤吗？`),
        confirmText: t("delete", [], "删除"), danger: true
      });
      if (!confirmed) return;
      const response = await sendRuntimeMessage({ action: MESSAGE.deleteStep, index, ...context });
      if (!response?.success) throw new Error(response?.error || t("deleteStepFailed", [], "删除步骤失败"));
      if (response.cleanupPending) notify(t("screenshotCleanupDeferred", [], "步骤已删除，截图将在后台重试清理"));
      onChanged();
    }
    function syncSelection(entry) {
      if (!entry.checkbox) return;
      entry.checkbox.checked = selectedActionIds.has(entry.actionId);
      entry.card.classList.toggle("is-selected", entry.checkbox.checked);
      if (!entry.pageHeading || entry.pageHeading.hidden) return;
      const segmentKey = pageSegments[entry.index]?.key;
      const selection = segmentKey ? pageSelections.get(segmentKey) : null;
      if (!selection) return;
      const { ids, selectedCount } = selection;
      entry.pageCheckbox.hidden = pageSelections.size < 2;
      entry.pageCheckbox.disabled = ids.length === 0;
      entry.pageCheckbox.checked = ids.length > 0 && selectedCount === ids.length;
      entry.pageCheckbox.indeterminate = selectedCount > 0 && selectedCount < ids.length;
    }
    function updateSelection() {
      if (!selectable) return;
      pageSelections.clear();
      let total = 0;
      let selectedCount = 0;
      currentActions.forEach((action, index) => {
        const segmentKey = pageSegments[index]?.key ?? stepPage(action);
        if (!pageSelections.has(segmentKey)) pageSelections.set(segmentKey, { ids: [], selectedCount: 0 });
        if (!action.id) return;
        const segment = pageSelections.get(segmentKey);
        segment.ids.push(action.id);
        total++;
        if (selectedActionIds.has(action.id)) {
          segment.selectedCount++;
          selectedCount++;
        }
      });
      if (!selectAllSteps || !deleteSelectedStepsBtn) return;
      selectAllSteps.checked = total > 0 && selectedCount === total;
      selectAllSteps.indeterminate = selectedCount > 0 && selectedCount < total;
      selectAllSteps.disabled = total === 0;
      deleteSelectedStepsBtn.disabled = selectedActionIds.size === 0;
      // The count badge doubles as the selection readout, so no separate label has
      // to share the row: "3/5" says both how many are picked and how many exist.
      if (stepCountBadge) {
        stepCountBadge.textContent = selectedCount > 0 ? `${selectedCount}/${total}` : String(total);
      }
      // The section head carries the selection state, so the batch action only takes
      // up room while it applies and the select-all control only appears once there
      // is something to select.
      const head = selectAllSteps.closest(".steps-section-head");
      head?.classList.toggle("is-selecting", selectedCount > 0);
      head?.classList.toggle("is-empty", total === 0);
    }
    /** Indices of the selected steps in the current list, ascending. */
    function selectedIndices() {
      return currentActions.flatMap((action, index) => (action.id && selectedActionIds.has(action.id) ? [index] : []));
    }
    /**
     * Rendering can move the selected indices. Listeners may re-render (to
     * highlight a range), so they hear about it once the render has finished.
     */
    let selectionNotifyQueued = false;
    function notifySelectionSoon() {
      if (!selectionListener || selectionNotifyQueued) return;
      selectionNotifyQueued = true;
      queueMicrotask(() => {
        selectionNotifyQueued = false;
        selectionListener?.(selectedIndices());
      });
    }
    function refreshSelection() {
      selectionRevision++;
      updateSelection();
      for (const entry of cardEntries.values()) syncSelection(entry);
      selectionListener?.(selectedIndices());
    }
    function fillSelectionGap(first, last) {
      const revision = selectionRevision;
      const { workspaceDraftId } = workspaceContext;
      const surroundingIds = currentActions.slice(first - 1, last + 2).map(action => action.id);
      const isCurrent = () => revision === selectionRevision && workspaceContext.workspaceDraftId === workspaceDraftId
        && surroundingIds.every((id, offset) => currentActions[first - 1 + offset]?.id === id);
      const task = confirmGapSelection(first + 1, last + 1, isCurrent).then(fill => {
        if (!fill || !isCurrent()) return;
        for (const action of currentActions.slice(first, last + 1)) {
          if (action.id) selectedActionIds.add(action.id);
        }
        refreshSelection();
      }).catch(error => reportError(error.message)).finally(() => {
        if (selectionGapTask === task) selectionGapTask = null;
      });
      selectionGapTask = task;
    }

    async function deleteSelectedSteps() {
      await selectionGapTask;
      const context = { ...workspaceContext };
      const indices = selectedIndices();
      const actionIds = indices.map(index => currentActions[index].id);
      if (actionIds.length === 0) return;
      const numbers = indices.length <= 6 ? indices.map(index => index + 1).join(t("listSeparator", [], "、")) : "";
      const confirmed = await confirmAction({
        title: t("deleteSelectedSteps", [], "删除所选"),
        message: numbers
          ? t("deleteSelectedStepsWithNumbers", [actionIds.length, numbers], `确定删除选中的 ${actionIds.length} 个步骤（第 ${numbers} 步）吗？此操作不可恢复。`)
          : t("deleteSelectedStepsMessage", [actionIds.length], `确定删除选中的 ${actionIds.length} 个步骤吗？此操作不可恢复。`),
        confirmText: t("delete", [], "删除"), danger: true
      });
      if (!confirmed) return;
      deleteSelectedStepsBtn.disabled = true;
      const response = await sendRuntimeMessage({ action: MESSAGE.deleteSteps, actionIds, ...context });
      if (!response?.success) throw new Error(response?.error || t("deleteStepsFailed", [], "批量删除步骤失败"));
      selectedActionIds.clear();
      if (response.cleanupPending) notify(t("screenshotCleanupDeferred", [], "步骤已删除，截图将在后台重试清理"));
      onChanged();
    }
    function actionKey(action, index) { return action.id ? `id:${action.id}` : `index:${index}`; }
    function stepPage(action) { return action.pageName || "page1"; }
    function updateIntentGroups() {
      intentByIndex = [];
      lastIntentGroup = null;
      const live = new Set();
      for (const [position, step] of intentSteps.entries()) {
        const start = step.start - 1;
        const end = Math.min(step.open ? currentActions.length : step.end,
          (intentSteps[position + 1]?.start ?? Infinity) - 1, currentActions.length) - 1;
        if (start < 0 || start > end) continue;
        const group = {
          id: step.id,
          key: JSON.stringify([step.id, currentActions[start].id ?? start]),
          start,
          end,
          title: step.title,
          heading: globalThis.RecorderIntentDialog.stepLabel(null, position),
          label: globalThis.RecorderIntentDialog.stepLabel(step, position)
        };
        for (let index = start; index <= end; index++) intentByIndex[index] = group;
        lastIntentGroup = group.key;
        live.add(group.key);
      }
      for (const id of intentExpansion.keys()) if (!live.has(id)) intentExpansion.delete(id);
      stepsContainer.classList.toggle("has-intent-groups", live.size > 0);
    }
    function isIntentCollapsed(group) {
      return Boolean(group && !(intentExpansion.get(group.key) ?? (group.key === lastIntentGroup)));
    }
    function updatePageSegments() {
      if (readOnly) return;
      const live = new Set();
      let segment;
      pageSegments = currentActions.map((action, index) => {
        const page = stepPage(action);
        if (segment?.page !== page || intentByIndex[index] !== intentByIndex[index - 1]) {
          const key = JSON.stringify([page, actionKey(action, index)]);
          segment = { key, page, start: index, count: 0 };
          live.add(key);
        }
        segment.count++;
        return segment;
      });
      for (const key of collapsedSegments) if (!live.has(key)) collapsedSegments.delete(key);
    }
    function isSegmentCollapsed(index) {
      return collapsedSegments.has(pageSegments[index]?.key);
    }
    function windowKey(action, index) {
      const key = actionKey(action, index);
      const group = intentByIndex[index];
      const boundary = group?.start === index ? `intent:${group.id}:${isIntentCollapsed(group)}:` : "";
      return `${boundary}${isSegmentCollapsed(index) ? "collapsed:" : ""}${key}`;
    }
    function resetStepWindow() {
      visibleIndices = [];
      const keys = [];
      currentActions.forEach((action, index) => {
        const group = intentByIndex[index];
        if (isIntentCollapsed(group) && group.start !== index) return;
        if (isSegmentCollapsed(index) && pageSegments[index].start !== index) return;
        visibleIndices.push(index);
        keys.push(windowKey(action, index));
      });
      const compact = stepsContainer.classList.contains("screenshots-disabled") || !screenshotsExpandedDefault;
      virtualWindow.reset(keys, readOnly ? 130 : compact ? 40 : 120);
    }
    function togglePageSegment(entry) {
      const { key } = pageSegments[entry.index];
      const top = entry.card.getBoundingClientRect().top;
      if (collapsedSegments.has(key)) collapsedSegments.delete(key);
      else collapsedSegments.add(key);
      renderAroundHeading(entry, top);
    }
    function renderAroundHeading(entry, top) {
      const offset = top - stepsContainer.getBoundingClientRect().top;
      resetStepWindow();
      // Keep the activated heading in view when the scroll range changes.
      const position = visibleIndices.indexOf(entry.index);
      const scrollTop = virtualWindow.offsetAt(position) + noteHeight() - offset;
      renderWindow(scrollTop);
      if (visibleIndices.length > 200) stepsContainer.scrollTop = scrollTop;
      stepsContainer.scrollTop += entry.card.getBoundingClientRect().top - top;
    }
    // The checkbox has no visible label, so it carries its name twice: aria-label for
    // assistive tech, and title so it shows the same hint as every other per-card
    // control on hover.
    function describeSelectionCheckbox(checkbox, index) {
      const label = t("selectStep", [index + 1], `选择第 ${index + 1} 个步骤`);
      checkbox.setAttribute("aria-label", label);
      checkbox.title = label;
    }
    function syncStepText(entry, action) {
      const { desc, summary, tooltip } = describeStep(action);
      const tabLabel = entry.pageTag ? recordingTabLabel(stepPage(action)) : "";
      const fullTooltip = tooltip || desc;
      const signature = [action.type || "", tabLabel, desc, fullTooltip].join("\u0001");
      if (entry.signature === signature) return;
      entry.typeBadge.className = `step-type-badge ${String(action.type || "unknown").toLowerCase()}`;
      entry.typeBadge.textContent = window.StepDocGenerator
        ? window.StepDocGenerator.getActionLabel(action.type)
        : t("actionGeneric", [], "操作");
      if (entry.pageTag) entry.pageTag.textContent = tabLabel;
      // The type badge already names the action, so both views show the short
      // summary and keep the full sentence in the tooltip.
      entry.description.textContent = summary || desc;
      entry.description.title = fullTooltip;
      entry.signature = signature;
    }
    function syncPageHeading(entry, index) {
      if (!entry?.pageHeading) return;
      const action = currentActions[index];
      const page = stepPage(action);
      const pageNumber = Number(/^page(\d+)$/.exec(page)?.[1]);
      // A golden-angle step keeps neighboring numbered tabs visibly distinct.
      const hueOffset = Number.isSafeInteger(pageNumber) && pageNumber > 0
        ? (pageNumber - 1) * 137.508 : hashText(page);
      entry.card.style.setProperty("--step-page-hue", String((pageHueSeed + hueOffset) % 360));
      const { start, count } = pageSegments[index];
      const collapsed = isSegmentCollapsed(index);
      entry.card.classList.toggle("is-page-collapsed", collapsed);
      entry.pageHeading.hidden = index !== start;
      if (entry.pageHeading.hidden) return;
      const tabLabel = recordingTabLabel(page);
      const toggleLabel = collapsed
        ? t("expandPageSteps", [tabLabel, count], `展开 ${tabLabel}（${count} 步）`)
        : t("collapsePageSteps", [tabLabel, count], `折叠 ${tabLabel}（${count} 步）`);
      entry.pageToggle.setAttribute("aria-expanded", String(!collapsed));
      entry.pageToggle.setAttribute("aria-label", toggleLabel);
      entry.pageToggle.title = toggleLabel;
      entry.pageCount.textContent = String(count);
      const title = String(action.title || "").trim();
      if (entry.pageName.textContent === tabLabel && entry.pageTitle.textContent === title) return;
      entry.pageName.textContent = tabLabel;
      entry.pageTitle.textContent = title;
      entry.pageTitle.hidden = !title;
      entry.pageHeading.title = title ? `${title} · ${tabLabel}` : tabLabel;
      const label = t("selectPageSteps", [tabLabel], `选择当前段 ${tabLabel} 的步骤`);
      entry.pageCheckbox.setAttribute("aria-label", label);
      entry.pageCheckbox.title = label;
    }
    function createCard(action, index) {
      const card = document.createElement("div");
      card.className = "step-card";
      const pageHeading = readOnly ? null : document.createElement("div");
      const pageCheckbox = pageHeading ? document.createElement("input") : null;
      const pageToggle = pageHeading ? document.createElement("button") : null;
      const pageCount = pageHeading ? document.createElement("span") : null;
      const pageName = pageHeading ? document.createElement("span") : null;
      const pageTitle = pageHeading ? document.createElement("span") : null;
      if (pageHeading) {
        pageHeading.className = "step-page-heading";
        const pageLabel = document.createElement("div");
        pageLabel.className = "step-page-label";
        pageLabel.setAttribute("role", "heading");
        pageLabel.setAttribute("aria-level", "3");
        pageCheckbox.type = "checkbox";
        pageCheckbox.className = "selection-checkbox step-page-checkbox";
        pageName.className = "step-page-name";
        pageTitle.className = "step-page-title";
        pageLabel.append(pageTitle, pageName);
        pageToggle.type = "button";
        pageToggle.className = "step-page-toggle";
        pageToggle.innerHTML = iconSvg("chevronRight", 14);
        pageToggle.prepend(pageCount);
        pageHeading.append(pageCheckbox, pageLabel, pageToggle);
        card.append(pageHeading);
      }
      const checkbox = selectable ? document.createElement("input") : null;
      if (checkbox) {
        card.classList.add("has-selection");
        checkbox.type = "checkbox";
        checkbox.className = "selection-checkbox step-select-checkbox";
        describeSelectionCheckbox(checkbox, index);
      }
      const stepIndex = document.createElement("div");
      stepIndex.className = "step-index";
      const details = document.createElement("div");
      details.className = "step-details";
      const header = document.createElement("div");
      header.className = "step-header";
      const meta = document.createElement("div");
      meta.className = "step-meta";
      const typeBadge = document.createElement("span");
      const pageTag = readOnly ? document.createElement("span") : null;
      const statusTag = document.createElement("span");
      statusTag.className = "step-status-tag";
      statusTag.hidden = true;
      meta.append(typeBadge);
      if (pageTag) {
        pageTag.className = "step-page-tag";
        meta.append(pageTag, statusTag);
      }
      const deleteButton = readOnly ? null : document.createElement("button");
      if (deleteButton) {
        deleteButton.className = "step-delete-btn";
        deleteButton.title = t("deleteStepTitle", [], "删除此步骤");
        deleteButton.innerHTML = iconSvg("trash", 14);
      }
      header.append(meta);
      const description = document.createElement("p");
      description.className = "step-description";
      if (!readOnly) header.append(description);
      const editStep = action.type === "type" ? editInputValue
        : action.type === "assert" ? editAssertNote : renameClickTarget;
      const renameButton = (["click", "dblclick", "rightClick", "type", "assert"].includes(action.type)) && action.id && !readOnly
        ? document.createElement("button") : null;
      const actions = readOnly ? null : document.createElement("div");
      let moreWrap = null;
      let moreButton = null;
      let moreMenu = null;
      let moveUpBtn = null;
      let moveDownBtn = null;
      let insertAfterBtn = null;
      if (actions) {
        actions.className = "step-card-actions";
        if (renameButton) {
          renameButton.type = "button";
          renameButton.className = "step-rename-btn";
          renameButton.title = action.type === "type"
            ? t("editInputValue", [], "编辑输入值")
            : action.type === "assert"
              ? t("editAssertNote", [], "编辑断言说明")
              : t("renameClickTarget", [], "设置点击目标名称");
          renameButton.setAttribute("aria-label", renameButton.title);
          renameButton.innerHTML = iconSvg("pencil", 14);
          actions.append(renameButton);
        }
        if (action.id) {
          moreWrap = document.createElement("div");
          moreWrap.className = "step-more-wrap";
          moreButton = document.createElement("button");
          moreButton.type = "button";
          moreButton.className = "step-more-btn";
          moreButton.title = t("stepMoreActions", [], "更多步骤操作");
          moreButton.setAttribute("aria-label", moreButton.title);
          moreButton.setAttribute("aria-haspopup", "menu");
          moreButton.setAttribute("aria-expanded", "false");
          moreButton.innerHTML = iconSvg("more", 14);
          moreMenu = document.createElement("div");
          moreMenu.className = "step-more-menu";
          moreMenu.setAttribute("role", "menu");
          moreMenu.hidden = true;
          moveUpBtn = document.createElement("button");
          moveUpBtn.type = "button";
          moveUpBtn.className = "step-more-item";
          moveUpBtn.setAttribute("role", "menuitem");
          moveUpBtn.textContent = t("moveUp", [], "上移");
          moveDownBtn = document.createElement("button");
          moveDownBtn.type = "button";
          moveDownBtn.className = "step-more-item";
          moveDownBtn.setAttribute("role", "menuitem");
          moveDownBtn.textContent = t("moveDown", [], "下移");
          insertAfterBtn = document.createElement("button");
          insertAfterBtn.type = "button";
          insertAfterBtn.className = "step-more-item";
          insertAfterBtn.setAttribute("role", "menuitem");
          insertAfterBtn.textContent = t("insertRecordingAfter", [], "在此后插入录制");
          moreMenu.append(moveUpBtn, moveDownBtn, insertAfterBtn);
          moreWrap.append(moreButton, moreMenu);
          actions.append(moreWrap);
        }
        actions.append(deleteButton);
        header.append(actions);
      }
      const mediaRow = document.createElement("div");
      mediaRow.className = "step-media-row";
      mediaRow.id = `step-media-${viewId}-${++nextMediaId}`;
      const mediaToggle = readOnly ? null : document.createElement("button");
      const mediaToggleCount = mediaToggle ? document.createElement("span") : null;
      if (mediaToggle) {
        mediaToggle.type = "button";
        mediaToggle.className = "step-screenshots-toggle";
        mediaToggle.hidden = true;
        mediaToggle.innerHTML = iconSvg("image", 14);
        mediaToggle.append(mediaToggleCount);
        deleteButton.before(mediaToggle);
        mediaToggle.setAttribute("aria-controls", mediaRow.id);
        mediaToggle.addEventListener("click", () => {
          const current = currentActions[entry.index];
          if (!current) return;
          expansionOverrides.set(actionKey(current, entry.index), !ctx.isMediaExpanded(current, entry.index));
          const state = globalThis.RecorderCaptureState.resolve(current, currentCapture);
          ctx.syncMedia(entry, current, entry.index, state);
          ctx.syncCaptureState(entry, current, state);
        });
      }
      const beforeWrap = document.createElement("div");
      beforeWrap.className = "step-media-slot is-hidden";
      const beforeCaption = document.createElement("span");
      beforeCaption.className = "step-media-caption is-hidden";
      beforeCaption.textContent = t("stepBeforeShot", [], "操作前");
      beforeWrap.appendChild(beforeCaption);
      const mediaArrow = document.createElement("span");
      mediaArrow.className = "step-media-arrow is-hidden";
      mediaArrow.innerHTML = iconSvg("arrowRight", 14);
      const afterWrap = document.createElement("div");
      afterWrap.className = "step-media-slot is-hidden";
      const afterCaption = document.createElement("span");
      afterCaption.className = "step-media-caption is-hidden";
      afterCaption.textContent = t("stepAfterShot", [], "操作后");
      afterWrap.appendChild(afterCaption);
      mediaRow.append(beforeWrap, mediaArrow, afterWrap);
      details.append(header, readOnly ? description : statusTag, mediaRow);
      if (checkbox) card.append(checkbox);
      card.append(stepIndex, details);
      const entry = {
        card, checkbox, stepIndex, details, description, typeBadge, pageTag, pageHeading, pageCheckbox, pageToggle, pageCount, pageName, pageTitle, statusTag,
        deleteButton, mediaRow, mediaToggle, mediaToggleCount, beforeWrap, afterWrap, mediaArrow, beforeCaption, afterCaption,
        index: -1, signature: null, beforeKey: undefined, afterKey: undefined, afterRenderKey: undefined,
        actionId: action.id || null, captureState: undefined, captureReason: undefined,
        beforeMedia: null, afterMedia: null, dragBlocked: false
      };
      if (!readOnly) {
        card.addEventListener("pointerdown", event => {
          entry.dragBlocked = event.target instanceof Element && Boolean(event.target.closest(DRAG_IGNORE_SELECTOR));
        });
        card.addEventListener("pointerup", () => { entry.dragBlocked = false; });
        card.addEventListener("dragstart", event => {
          const blocked = entry.dragBlocked;
          entry.dragBlocked = false;
          if (blocked || !isEntryDraggable(entry, entry.index)) {
            event.preventDefault();
            return;
          }
          closeOpenStepMenu();
          clearDragState();
          const state = {
            actionId: entry.actionId,
            card,
            ghost: null,
            targetCard: null,
            targetActionId: null,
            position: null,
            dragClassFrame: 0
          };
          dragState = state;
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData(STEP_DRAG_MIME, entry.actionId);
            event.dataTransfer.setData("text/plain", String(entry.index + 1));
            const cardRect = card.getBoundingClientRect();
            const contentTop = stepContentTop(card, false);
            if (typeof event.dataTransfer.setDragImage === "function" && contentTop > cardRect.top) {
              // Exclude the shared page/intent heading from the drag preview so
              // dragging the first step under a heading moves only that step row.
              const ghostWrap = document.createElement("div");
              ghostWrap.className = "steps-container steps-compact step-drag-ghost-wrap";
              ghostWrap.style.width = `${Math.round(cardRect.width)}px`;
              const ghost = card.cloneNode(true);
              ghost.classList.remove("is-dragging", "is-drop-before", "is-drop-after", "is-menu-open");
              ghost.classList.add("step-drag-ghost");
              ghost.removeAttribute("draggable");
              ghost.querySelectorAll(":scope > .step-page-heading, :scope > .step-intent-marker, :scope > .step-intent-end, .step-more-menu").forEach(node => node.remove());
              ghostWrap.append(ghost);
              document.body.append(ghostWrap);
              state.ghost = ghostWrap;
              const hasPointer = Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX || event.clientY);
              const offsetX = hasPointer ? Math.max(12, Math.min(cardRect.width - 12, event.clientX - cardRect.left)) : 24;
              const offsetY = hasPointer ? Math.max(10, Math.min(36, event.clientY - contentTop)) : 16;
              event.dataTransfer.setDragImage(ghost, offsetX, offsetY);
            }
          }
          stepsContainer.classList.add("is-reordering-steps");
          state.dragClassFrame = requestAnimationFrame(() => {
            state.dragClassFrame = 0;
            state.ghost?.remove();
            state.ghost = null;
            if (dragState === state) card.classList.add("is-dragging");
          });
        });
        card.addEventListener("dragend", clearDragState);
      }
      renameButton?.addEventListener("click", () => {
        const current = currentActions[entry.index];
        if (current?.type === action.type && current.id === entry.actionId) {
          editStep(current).catch(error => reportError(error.message));
        }
      });
      moreButton?.addEventListener("click", event => {
        event.stopPropagation();
        const opening = moreMenu.hidden;
        closeOpenStepMenu();
        if (!opening) return;
        moveUpBtn.disabled = entry.index <= 0;
        moveDownBtn.disabled = entry.index >= currentActions.length - 1;
        insertAfterBtn.disabled = recording;
        moreMenu.hidden = false;
        moreButton.setAttribute("aria-expanded", "true");
        card.classList.add("is-menu-open");
        openStepMenu = { wrap: moreWrap, button: moreButton, menu: moreMenu, card };
      });
      moveUpBtn?.addEventListener("click", event => {
        event.stopPropagation();
        closeOpenStepMenu();
        const current = currentActions[entry.index];
        if (current) moveStep(current, "up").catch(error => reportError(error.message));
      });
      moveDownBtn?.addEventListener("click", event => {
        event.stopPropagation();
        closeOpenStepMenu();
        const current = currentActions[entry.index];
        if (current) moveStep(current, "down").catch(error => reportError(error.message));
      });
      insertAfterBtn?.addEventListener("click", event => {
        event.stopPropagation();
        closeOpenStepMenu();
        insertRecordingAfter(entry.index).catch(error => reportError(error.message));
      });
      deleteButton?.addEventListener("click", event => {
        event.stopPropagation();
        deleteStep(entry.index).catch(error => reportError(error.message));
      });
      checkbox?.addEventListener("click", event => { shiftToggle = event.shiftKey; });
      checkbox?.addEventListener("change", () => {
        const extendRange = shiftToggle && Number.isInteger(selectionAnchor);
        const previous = checkbox.checked && !extendRange ? selectedIndices() : [];
        const from = extendRange ? Math.min(selectionAnchor, entry.index) : entry.index;
        const to = extendRange ? Math.max(selectionAnchor, entry.index) : entry.index;
        for (let index = from; index <= to; index++) {
          const id = currentActions[index]?.id;
          if (!id) continue;
          if (checkbox.checked) selectedActionIds.add(id);
          else selectedActionIds.delete(id);
        }
        shiftToggle = false;
        selectionAnchor = entry.index;
        refreshSelection();
        // Only fill the newly crossed gap. An earlier uncheck can be deliberate.
        if (!previous.length) return;
        if (entry.index < previous[0] - 1) fillSelectionGap(entry.index + 1, previous[0] - 1);
        else if (entry.index > previous.at(-1) + 1) fillSelectionGap(previous.at(-1) + 1, entry.index - 1);
      });
      pageCheckbox?.addEventListener("change", () => {
        const segmentKey = pageSegments[entry.index]?.key;
        const segment = segmentKey ? pageSelections.get(segmentKey) : null;
        if (!segment) return;
        for (const id of segment.ids) {
          if (pageCheckbox.checked) selectedActionIds.add(id);
          else selectedActionIds.delete(id);
        }
        refreshSelection();
      });
      pageToggle?.addEventListener("click", () => togglePageSegment(entry));
      return entry;
    }
    /**
     * A recording made with screenshots turned off has no frames to show, and two
     * empty slots on every card would say the same thing over and over. The list
     * as a whole is flagged instead: the frame rows are hidden and one note
     * explains why.
     *
     * A single step without a screenshot is a different case -- a click that opened
     * a child page, a capture that failed -- and keeps its own placeholder.
     */
    function syncScreenshotsDisabled(actions) {
      const { CAPTURE_DISABLED_REASON } = globalThis.RecorderCaptureState;
      const disabled = actions.length > 0 && actions.every(action =>
        !action.screenshotKey
        && !action.screenshotBeforeKey
        && action.screenshotSkippedReason === CAPTURE_DISABLED_REASON);
      stepsContainer.classList.toggle("screenshots-disabled", disabled);

      if (!disabled) {
        screenshotsDisabledNote?.remove();
        screenshotsDisabledNote = null;
        return;
      }
      if (!screenshotsDisabledNote) {
        screenshotsDisabledNote = document.createElement("p");
        screenshotsDisabledNote.className = "steps-screenshots-disabled";
        stepsContainer.prepend(screenshotsDisabledNote);
      }
      screenshotsDisabledNote.textContent = t("screenshotReasonCaptureDisabled", [], "录制时未启用截图");
    }

    function renderSteps(actions, capture = {}) {
      const count = actions.length;
      // Measured before this pass mutates the list, so it describes where the user
      // was looking, not where the new cards pushed them.
      const wasNearBottom = stepsContainer.scrollHeight - stepsContainer.scrollTop - stepsContainer.clientHeight <= 120;
      const appended = count > currentActions.length;
      currentActions = actions;
      pageHueSeed = hashText(workspaceContext.workspaceDraftId || actions[0]?.id || actions[0]?.url || "");
      currentCapture = capture;
      if (stepCountBadge) stepCountBadge.textContent = count;
      if (emptyState) emptyState.style.display = count > 0 ? "none" : "flex";
      if (downloadDocBtn) downloadDocBtn.disabled = count === 0;
      if (saveCurrentCaseBtn) saveCurrentCaseBtn.disabled = count === 0;
      syncScreenshotsDisabled(actions);
      const liveActionIds = new Set(actions.map(action => action.id).filter(Boolean));
      for (const id of selectedActionIds) if (!liveActionIds.has(id)) selectedActionIds.delete(id);
      const liveKeys = new Set(actions.map(actionKey));
      for (const key of expansionOverrides.keys()) if (!liveKeys.has(key)) expansionOverrides.delete(key);
      resizeObserver.observe(stepsContainer);
      updateIntentGroups();
      updatePageSegments();
      updateSelection();
      // Steps may have been added or removed, which moves the selected indices.
      notifySelectionSoon();
      resetStepWindow();
      renderWindow();
      if (appended && (recording || (!firstRender && wasNearBottom))) scrollToLatest();
      firstRender = false;
    }

    function noteHeight() { return screenshotsDisabledNote ? screenshotsDisabledNote.offsetHeight + 6 : 0; }
    function renderWindow(scrollTop = stepsContainer.scrollTop) {
      const actions = currentActions, capture = currentCapture;
      const count = visibleIndices.length;
      const range = count > 200 ? virtualWindow.range(scrollTop - noteHeight(), stepsContainer.clientHeight)
        : { start: 0, end: count, before: 0, after: 0 };
      const seen = new Set();
      const seenGroups = new Set();
      // The empty state anchors the first card; with screenshots off the note takes
      // that place, so cards can never end up above the explanation for them.
      let cursor = emptyState?.parentElement === stepsContainer
        ? emptyState
        : screenshotsDisabledNote;
      if (screenshotsDisabledNote) cursor = screenshotsDisabledNote;
      topSpacer.hidden = !range.before;
      bottomSpacer.hidden = !range.after;
      topSpacer.style.height = `${range.before}px`;
      bottomSpacer.style.height = `${range.after}px`;
      if (range.before) {
        if (cursor) cursor.after(topSpacer); else stepsContainer.prepend(topSpacer);
        cursor = topSpacer;
      } else topSpacer.remove();
      let groupCursor = null;
      for (let position = range.start; position < range.end; position++) {
        const index = visibleIndices[position];
        const action = actions[index];
        const group = intentByIndex[index];
        const key = actionKey(action, index);
        seen.add(key);
        let entry = cardEntries.get(key);
        if (!entry) {
          entry = createCard(action, index);
          cardEntries.set(key, entry);
          resizeObserver.observe(entry.card);
        }
        entry.card.dataset.virtualKey = windowKey(action, index);
        entry.card.dataset.stepIndex = String(index);
        entry.card.classList.toggle("is-insert-anchor",
          Boolean(insertBeforeActionId && currentActions[index + 1]?.id === insertBeforeActionId));
        syncStepText(entry, action);
        syncPageHeading(entry, index);
        entry.actionId = action.id || null;
        if (entry.index !== index) {
          entry.stepIndex.textContent = String(index + 1);
          entry.index = index;
        }
        if (entry.checkbox) describeSelectionCheckbox(entry.checkbox, index);
        syncSelection(entry);
        const resolvedCaptureState = globalThis.RecorderCaptureState.resolve(action, capture);
        ctx.syncMedia(entry, action, index, resolvedCaptureState);
        ctx.syncCaptureState(entry, action, resolvedCaptureState);
        if (group) {
          let section = intentSections.get(group.key);
          if (!section) {
            section = document.createElement("section");
            section.className = "step-intent-group";
            intentSections.set(group.key, section);
          }
          if (!seenGroups.has(group.key)) {
            seenGroups.add(group.key);
            section.setAttribute("aria-label", group.label);
            section.classList.toggle("is-intent-collapsed", isIntentCollapsed(group));
            section.classList.toggle("is-intent-start", index === group.start);
            if (section.parentElement !== stepsContainer || section.previousElementSibling !== cursor) {
              if (cursor) cursor.after(section); else stepsContainer.prepend(section);
            }
            groupCursor = null;
          }
          if (entry.card.parentElement !== section || entry.card.previousElementSibling !== groupCursor) {
            if (groupCursor) groupCursor.after(entry.card); else section.prepend(entry.card);
          }
          groupCursor = entry.card;
          const segment = pageSegments[index];
          const visibleEnd = isSegmentCollapsed(index) ? segment.start + segment.count - 1 : index;
          section.classList.toggle("is-intent-end", isIntentCollapsed(group) || visibleEnd === group.end);
          cursor = section;
        } else {
          if (entry.card.parentElement !== stepsContainer || entry.card.previousElementSibling !== cursor) {
            if (cursor) cursor.after(entry.card); else stepsContainer.prepend(entry.card);
          }
          cursor = entry.card;
        }
        entry.card.classList.toggle("is-last-step", index === actions.length - 1);
        entry.card.classList.toggle("is-intent-highlighted", Boolean(highlightedRange
          && index >= highlightedRange.start && index <= highlightedRange.end));
        if (!readOnly) {
          const reorderable = isEntryDraggable(entry, index);
          entry.card.draggable = reorderable;
          entry.card.classList.toggle("is-reorderable", reorderable);
          if (reorderable) entry.stepIndex.title = t("dragToReorderStep", [], "拖拽调整顺序");
          else entry.stepIndex.removeAttribute("title");
        }
        syncIntentMarker(entry, index);
        syncIntentEndMarker(entry, index);
      }
      if (range.after) {
        if (cursor) cursor.after(bottomSpacer); else stepsContainer.append(bottomSpacer);
      } else bottomSpacer.remove();
      const draggedKey = dragState ? `id:${dragState.actionId}` : null;
      for (const [key, entry] of cardEntries) {
        if (seen.has(key)) {
          entry.card.hidden = false;
          continue;
        }
        if (key === draggedKey) {
          entry.card.hidden = true;
          continue;
        }
        ctx.releaseMedia(entry.beforeMedia);
        ctx.releaseMedia(entry.afterMedia);
        resizeObserver.unobserve(entry.card);
        entry.card.remove();
        cardEntries.delete(key);
      }
      for (const [id, section] of intentSections) {
        if (seenGroups.has(id)) continue;
        section.remove();
        intentSections.delete(id);
      }
    }
    function updateCaptureState(capture) {
      const ids = new Set([currentCapture.activeActionId, capture.activeActionId]);
      for (const state of [currentCapture, capture]) {
        for (const item of state.activeCaptures || []) ids.add(item.actionId);
      }
      currentCapture = capture;
      for (const entry of cardEntries.values()) {
        if (!ids.has(entry.actionId)) continue;
        const action = currentActions[entry.index];
        if (action) ctx.syncCaptureState(entry, action, globalThis.RecorderCaptureState.resolve(action, capture));
      }
    }
    function patchSteps(actions, capture, changedIds) {
      const pageChanged = !readOnly && actions.some((action, index) =>
        changedIds.has(action.id) && stepPage(action) !== stepPage(currentActions[index]));
      currentActions = actions;
      updateCaptureState(capture);
      if (pageChanged) {
        updatePageSegments();
        updateSelection();
        notifySelectionSoon();
        resetStepWindow();
        renderWindow();
        return;
      }
      for (const id of changedIds) {
        const entry = cardEntries.get(`id:${id}`);
        if (!entry) continue;
        const action = actions[entry.index];
        if (!action) continue;
        const state = globalThis.RecorderCaptureState.resolve(action, capture);
        ctx.syncMedia(entry, action, entry.index, state);
        ctx.syncCaptureState(entry, action, state);
        syncStepText(entry, action);
      }
      if (!readOnly) for (const entry of cardEntries.values()) syncPageHeading(entry, entry.index);
    }
    function dispose() {
      closeOpenStepMenu();
      clearDragState();
      if (!readOnly) {
        document.removeEventListener("click", onDocumentClick);
        document.removeEventListener("keydown", onDocumentKeyDown);
        document.removeEventListener("dragend", clearDragState);
        stepsContainer.removeEventListener("dragover", onContainerDragOver);
        stepsContainer.removeEventListener("dragleave", onContainerDragLeave);
        stepsContainer.removeEventListener("drop", onContainerDrop);
      }
      selectionRevision++;
      if (windowFrame) cancelAnimationFrame(windowFrame);
      windowFrame = 0;
      resizeObserver.disconnect();
      topSpacer.remove();
      bottomSpacer.remove();
      virtualWindow.clear();
      currentActions = [];
      pageSegments = [];
      visibleIndices = [];
      intentByIndex = [];
      lastIntentGroup = null;
      stepsContainer.classList.remove("has-intent-groups");
      currentCapture = {};
      firstRender = true;
      highlightedRange = null;
      ctx.getObserver()?.disconnect();
      ctx.setObserver(null);
      for (const entry of cardEntries.values()) {
        ctx.releaseMedia(entry.beforeMedia);
        ctx.releaseMedia(entry.afterMedia);
        entry.card.remove();
      }
      cardEntries.clear();
      for (const section of intentSections.values()) section.remove();
      intentSections.clear();
      intentExpansion.clear();
      selectedActionIds.clear();
      pageSelections.clear();
      collapsedSegments.clear();
      expansionOverrides.clear();
      objectUrls.forEach(URL.revokeObjectURL);
      objectUrls.clear();
    }
    selectAllSteps?.addEventListener("change", () => {
      const checked = selectAllSteps.checked;
      for (const action of currentActions) {
        if (checked && action.id) selectedActionIds.add(action.id);
        else selectedActionIds.delete(action.id);
      }
      refreshSelection();
    });
    deleteSelectedStepsBtn?.addEventListener("click", () => {
      deleteSelectedSteps().catch(error => {
        reportError(error.message);
        refreshSelection();
      });
    });
    return { dispose, renderSteps, patchSteps, updateCaptureState, setRecording, setScreenshotsExpandedDefault,
      setInsertBeforeActionId(actionId) {
        const next = actionId || null;
        if (insertBeforeActionId === next) return;
        insertBeforeActionId = next;
        for (const entry of cardEntries.values()) {
          entry.card.classList.toggle("is-insert-anchor",
            Boolean(insertBeforeActionId && currentActions[entry.index + 1]?.id === insertBeforeActionId));
        }
      },
      selectedIndices, settleSelection: () => selectionGapTask,
      /** Selected step ids, for callers that must re-resolve them against fresh data. */
      selectedIds: () => selectedIndices().map(index => currentActions[index].id),
      clearSelection() {
        if (!selectedActionIds.size) return;
        selectedActionIds.clear();
        selectionAnchor = null;
        refreshSelection();
      },
      setSelectionListener(listener) {
        selectionListener = listener;
        listener?.(selectedIndices());
      },
      setIntentGroups(steps, onEdit) {
        intentSteps = steps;
        markerEditHandler = onEdit;
      },
      highlightRange(start, end, revealIndex) {
        highlightedRange = Number.isInteger(start) && Number.isInteger(end) ? { start, end } : null;
        const position = visibleIndices.indexOf(revealIndex);
        if (position >= 0 && visibleIndices.length > 200) {
          stepsContainer.scrollTop = virtualWindow.offsetAt(position) + noteHeight();
        }
        renderWindow();
        if (position >= 0) {
          const card = cardEntries.get(actionKey(currentActions[revealIndex], revealIndex))?.card;
          card?.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
        }
      },
      setStepMarker: (provider, onEdit = markerEditHandler) => {
        markerProvider = provider;
        markerEditHandler = onEdit;
        renderWindow();
      },
      setStepEndMarker: provider => {
        endMarkerProvider = provider;
        renderWindow();
      },
      setWorkspaceContext: value => {
        if (workspaceContext.workspaceDraftId !== value?.workspaceDraftId) {
          collapsedSegments.clear();
          intentExpansion.clear();
        }
        workspaceContext = value || {};
      } };
  }
  window.RecorderStepView = { create };
}
export {};
