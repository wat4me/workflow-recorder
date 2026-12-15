/** Side-panel recorder and current-workspace actions. */
import { savedCaseIdFor } from "../../background/store/workspace-origin.js";

(function () {
  function create(options) {
    const {
      elements,
      stepView,
      // A new recording attaches to the tab whose layout the side panel owns.
      resolveRootTabId,
      resolveCaptureTabId = resolveRootTabId,
      // Runs after every state refresh so a page can update its own extras.
      onStateRendered = () => {}
    } = options;

    const {
      recordBtn, recordBtnLabel, assertPickBtn, manualScreenshotBtn,
      clearStepsBtn, moreActionsBtn, moreActionsMenu,
      captureSettingsBtn, downloadDocBtn, cleanRedundantStepsBtn,
      insertPointBanner, insertPointText, clearInsertPointBtn,
      copyTaskBtn, copyTaskMenuBtn, copyTaskMenu, saveCurrentCaseBtn, intentBtn,
      intentSummary, intentSummaryBtn, intentSummaryMeta,
    } = elements;

    const { t } = globalThis.RecorderI18n;
    const { MESSAGE } = globalThis.WorkflowRecorderProtocol;
    const { readActions, sendRuntimeMessage: sendMessage } = globalThis.RecorderBridge;
    const { confirmAction, notify, promptDocumentExport, promptText, reportError } = globalThis.RecorderDialogs;
    const { ensureRecordingConsent } = globalThis.RecorderConsent;
    const { exportWorkflow } = globalThis.RecorderExport;
    const { CAPTURE_SETTINGS_KEY, SESSION_CAPTURE_SETTINGS_KEY, recordingCapturePlanFor } = globalThis.RecorderCaptureSettings;
    const { openCaptureSettings } = globalThis.RecorderSettingsDialog;
    const { STEP_DISPLAY_SETTINGS_KEY, normalize: normalizeDisplaySettings } = globalThis.RecorderStepDisplaySettings;

    let isRecording = false;
    let assertPickerActive = false;
    let recordingRequestPending = false;
    let editingIntent = false;
    let stopRequestPending = false;
    let copyRequestPending = false;
    const COPY_TEMPLATE_KEY = "copyTaskTemplate";
    let copyTemplate = "agent";
    let downloadPending = false;
    let screenshotsEnabled = true;
    // Named workspaces can be downloaded without asking for a name again.
    let caseName = "";
    let workspaceNameKey = "";
    // Kept so a capture-progress change can repaint the status tags without
    // re-reading every step: capture state is published several times per
    // screenshot, and each read is a message plus a lookup per stored step.
    let renderedActions = [];
    let renderedCaptureState = {};
    // The tester's annotation for the open workspace, as stored (already
    // normalised by the background). Read with the rest of the panel state.
    let renderedIntent = null;
    let renderedStored = null;
    let refreshPromise = null;
    let refreshVersion = 0;
    let lastStorageUpdateAt = 0;
    let recoveringDraftId = null;
    let dismissRecoveryError = null;
    const { recoverRecordingsBtn, closeRecoveryBtn, recoveryPanel, recoveryList } = elements;

    function closeRecovery(returnFocus = false) {
      if (recoveryPanel) recoveryPanel.hidden = true;
      recoverRecordingsBtn?.setAttribute("aria-expanded", "false");
      if (returnFocus) recoverRecordingsBtn?.focus();
    }

    function updateRecoveryProgress() {
      recoveryPanel.setAttribute("aria-busy", String(!!recoveringDraftId));
      for (const button of recoveryList.querySelectorAll(".recording-recovery-item")) {
        const recovering = button.dataset.draftId === recoveringDraftId;
        button.disabled = recordingRequestPending;
        button.classList.toggle("is-recovering", recovering);
        button.querySelector(".recording-recovery-action").textContent = recovering
          ? t("recoveringRecording", [], "恢复中…") : t("recoverRecordingAction", [], "恢复");
      }
    }

    function renderRecovery(stored, actions) {
      if (!recoverRecordingsBtn || !recoveryPanel || !recoveryList) return;
      // Keep the clicked row in place while storage notifications refresh the
      // panel. Rebuilding it here would erase the user's in-progress feedback.
      recoverRecordingsBtn.disabled = recordingRequestPending && !recoveringDraftId;
      if (recoveringDraftId) {
        updateRecoveryProgress();
        return;
      }
      const available = (stored.drafts || []).map(draft => draft.id === stored.draftId
        ? { ...draft, stepCount: actions.length,
          hasUnsavedChanges: actions.length > 0 && !savedCaseIdFor(stored, actions) } : draft)
        .filter(draft => draft.stepCount > 0 && draft.hasUnsavedChanges);
      recoverRecordingsBtn.hidden = available.length < 2;
      if (available.length < 2) closeRecovery();
      const candidates = available.filter(draft => draft.id !== stored.draftId);
      const signature = JSON.stringify(candidates.map(draft => [draft.id, draft.title, draft.url, draft.stepCount]));
      if (recoveryList.dataset.signature === signature) {
        updateRecoveryProgress();
        return;
      }
      recoveryList.dataset.signature = signature;
      recoveryList.replaceChildren(...candidates.map(draft => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "recording-recovery-item";
        button.dataset.draftId = draft.id;
        button.disabled = recordingRequestPending;
        const name = document.createElement("strong");
        name.textContent = draft.title || draft.url || t("unnamedRecording", [], "未命名录制");
        name.title = name.textContent;
        const count = document.createElement("span");
        count.className = "recording-recovery-count";
        count.textContent = t("recoveryStepCount", [draft.stepCount], `${draft.stepCount} 个步骤`);
        const url = document.createElement("small");
        url.textContent = draft.url || "";
        url.title = url.textContent;
        const action = document.createElement("span");
        action.className = "recording-recovery-action";
        button.append(name, count, url, action);
        return button;
      }));
      updateRecoveryProgress();
    }
    async function sendRuntimeMessage(message, timeoutMs) {
      return sendMessage({
        ...(renderedStored?.draftId ? { workspaceDraftId: renderedStored.draftId } : {}),
        ...(message.action === MESSAGE.getActions ? { scopeTabId: await resolveRootTabId() } : {}),
        ...message
      }, timeoutMs);
    }

    function closeMoreActions() {
      if (!moreActionsMenu || !moreActionsBtn) return;
      moreActionsMenu.hidden = true;
      moreActionsBtn.setAttribute("aria-expanded", "false");
    }

    function closeCopyMenu() {
      if (!copyTaskMenu || !copyTaskMenuBtn) return;
      copyTaskMenu.hidden = true;
      copyTaskMenuBtn.setAttribute("aria-expanded", "false");
      copyTaskMenu.closest(".copy-task-control")?.classList.remove("is-menu-open");
    }

    const TEMPLATE_LABELS = {
      agent: ["copyTemplateAgent", "浏览器 Agent 执行"],
      automation: ["copyTemplateAutomation", "生成自动化测试脚本"],
      bugReport: ["copyTemplateBugReport", "Bug 复现与排查报告"],
      sop: ["copyTemplateSop", "可读操作手册（SOP）"]
    };

    function syncCopyTemplateMenu() {
      if (!copyTaskMenu) return;
      for (const option of copyTaskMenu.querySelectorAll(".copy-task-option[data-template]")) {
        const selected = option.dataset.template === copyTemplate;
        option.setAttribute("aria-checked", String(selected));
        option.classList.toggle("is-selected", selected);
      }
    }

    chrome.storage.local.get(COPY_TEMPLATE_KEY).then(stored => {
      const value = stored?.[COPY_TEMPLATE_KEY];
      if (TEMPLATE_LABELS[value]) {
        copyTemplate = value;
        syncCopyTemplateMenu();
      }
    }).catch(() => {});

    /** The confirmation flash shared by the save button and a saving download. */
    function flashSaved() {
      saveCurrentCaseBtn.classList.add("success");
      saveCurrentCaseBtn.querySelector(".btn-label").textContent = t("saved", [], "已保存");
      saveCurrentCaseBtn.setAttribute("aria-label", t("saved", [], "已保存"));
      saveCurrentCaseBtn.title = t("saved", [], "已保存");
      setTimeout(() => {
        saveCurrentCaseBtn.classList.remove("success");
        saveCurrentCaseBtn.querySelector(".btn-label").textContent = t("saveCaseAction", [], "保存用例");
        saveCurrentCaseBtn.title = t("saveCaseAction", [], "保存用例");
        saveCurrentCaseBtn.setAttribute("aria-label", saveCurrentCaseBtn.title);
      }, 1400);
    }

    function updateSecondaryActions(canContinue) {
      if (moreActionsBtn) {
        moreActionsBtn.hidden = !canContinue;
        moreActionsBtn.disabled = recordingRequestPending;
        if (!canContinue) closeMoreActions();
      }
      downloadDocBtn.hidden = !canContinue;
      downloadDocBtn.disabled = recordingRequestPending || downloadPending || !canContinue;
      if (cleanRedundantStepsBtn) {
        cleanRedundantStepsBtn.hidden = !canContinue;
        cleanRedundantStepsBtn.disabled = recordingRequestPending || !canContinue || renderedActions.length < 2;
      }
      if (clearStepsBtn) {
        clearStepsBtn.hidden = !canContinue;
        clearStepsBtn.disabled = recordingRequestPending || !canContinue;
      }
    }

    function updateAssertPickAction() {
      if (!assertPickBtn) return;
      if (!isRecording || stopRequestPending) assertPickerActive = false;
      assertPickBtn.hidden = stopRequestPending || !isRecording;
      assertPickBtn.disabled = recordingRequestPending || !isRecording;
      assertPickBtn.classList.toggle("is-active", assertPickerActive);
      assertPickBtn.setAttribute("aria-pressed", String(assertPickerActive));
    }

    function updateManualScreenshotAction(captureState = {}) {
      if (!manualScreenshotBtn) return;
      // A recording that is not saving screenshots has nothing for a manual
      // capture to do, so the action is not offered at all.
      manualScreenshotBtn.hidden = stopRequestPending || !isRecording || !screenshotsEnabled;
      manualScreenshotBtn.disabled = recordingRequestPending
        || !isRecording
        || !screenshotsEnabled
        || renderedActions.length === 0
        || !!captureState.busy
        || Number(captureState.pendingCount) > 0;
    }

    function acceptCaptureState(captureState = {}) {
      const currentAt = Number(renderedCaptureState.updatedAt) || 0;
      const nextAt = Number(captureState.updatedAt) || 0;
      if (nextAt < currentAt) return renderedCaptureState;
      renderedCaptureState = captureState;
      return renderedCaptureState;
    }

    function intentSteps() {
      return Array.isArray(renderedIntent?.steps) ? renderedIntent.steps : [];
    }

    const editIntentGroup = stepId => editIntent({ stepId });

    /** Annotation progress and entry point for editing existing test steps. */
    function renderInsertPointBanner(stored, actions) {
      if (!insertPointBanner || !insertPointText) return;
      const beforeId = stored?.insertBeforeActionId || null;
      const beforeIndex = beforeId ? actions.findIndex(action => action.id === beforeId) : -1;
      const active = beforeIndex > 0;
      insertPointBanner.hidden = !active;
      stepView.setInsertBeforeActionId?.(active ? beforeId : null);
      if (active) {
        insertPointText.textContent = t(
          "insertPointActiveBanner",
          [String(beforeIndex)],
          `插入模式：新录制将插入到第 ${beforeIndex} 步之后`
        );
      }
      if (clearInsertPointBtn) clearInsertPointBtn.disabled = recordingRequestPending;
    }

    function renderIntentSummary(actions) {
      if (!intentSummary) return;
      // Hidden until the case has an annotation at all: an unannotated recording
      // keeps exactly the layout it had before, and the header button is the
      // entry point for the first one.
      intentSummary.hidden = actions.length === 0 || !renderedIntent;
      if (intentSummary.hidden) return;
      const steps = intentSteps();
      const pending = steps.filter(step => step.start > actions.length).length;
      const started = steps.length - pending;
      const checks = steps.reduce((total, step) => total + (step.checks || []).length, 0);
      if (intentSummaryMeta) {
        intentSummaryMeta.textContent = [
          t("intentSummarySteps", [String(started)], `已划分 ${started} 个测试步骤`),
          checks ? t("intentSummaryChecks", [String(checks)], `${checks} 个验证点`) : "",
          pending ? t("intentSummaryPending", [String(pending)], `${pending} 个等待录制`) : ""
        ].filter(Boolean).join(" · ");
      }
    }

    function updateIntentButton(indices = stepView.selectedIndices?.() || []) {
      if (!intentBtn) return;
      const { selectionRange, annotateRangeLabel } = globalThis.RecorderIntentDialog;
      const range = selectionRange(indices);
      const rangeLabel = intentBtn.querySelector(".intent-btn-range");
      intentBtn.querySelector(".intent-btn-label").hidden = Boolean(range);
      rangeLabel.hidden = !range;
      rangeLabel.textContent = range?.gaps ? t("intentAnnotateSelected", [], "标注所选")
        : range ? annotateRangeLabel(range) : "";
      intentBtn.title = range?.gaps ? t("intentAnnotateGapHint", [], "所选步骤不连续") : "";
      intentBtn.classList.toggle("btn-primary", Boolean(range));
      intentBtn.classList.toggle("btn-secondary", !range);
    }

    async function editIntent({ stepId = null, manage = false, selectedIds = null } = {}) {
      if (editingIntent) return;
      editingIntent = true;
      const workspaceDraftId = renderedStored?.draftId;
      const { selectedAnnotationRange, overlappingSteps, confirmReplace } = globalThis.RecorderIntentDialog;
      try {
        const response = await sendRuntimeMessage({ action: MESSAGE.getActions, workspaceDraftId, includeIntent: true });
        if (!response?.success) throw new Error(response?.error || t("intentSaveFailed", [], "保存标注失败"));
        const { actions, intent } = response;
        const stepIndex = stepId === null ? null : intent?.steps?.findIndex(step => step.id === stepId);
        if (!actions.length || (stepId !== null && !(stepIndex >= 0))) {
          throw new Error(t("intentActionsChanged", [], "录制步骤已变化，请重新打开标注后再试"));
        }
        // Checked steps are resolved against the steps just read, so a step
        // recorded or deleted meanwhile cannot shift the range.
        let initialRange = null;
        const confirmed = new Set();
        const replaceOptions = { allSteps: intent?.steps || [], stepCount: actions.length, confirmed };
        if (selectedIds?.length) {
          const indices = selectedIds.map(id => actions.findIndex(action => action.id === id));
          if (indices.some(index => index < 0)) {
            throw new Error(t("intentActionsChanged", [], "录制步骤已变化，请重新打开标注后再试"));
          }
          initialRange = selectedAnnotationRange(indices);
          if (!initialRange) return;
          const overlapping = overlappingSteps(intent?.steps, initialRange, actions.length);
          if (!(await confirmReplace(overlapping, replaceOptions))) return;
        }
        const edited = await globalThis.RecorderIntentDialog.open({
          intent,
          stepCount: actions.length,
          stepIndex,
          manage,
          actions,
          initialRange: initialRange && { start: initialRange.start, end: initialRange.end },
          resolveOverlap: initialRange
            ? steps => confirmReplace(steps, { ...replaceOptions, confirmText: t("intentOverlapDiscardSave", [], "丢弃并保存") })
            : null,
          save: next => sendMessage({
            action: MESSAGE.saveIntent,
            workspaceDraftId: response.draftId || workspaceDraftId,
            expectedActionIds: actions.map(action => action.id),
            expectedIntent: intent,
            intent: next
          })
        });
        if (!edited) return;
        if (selectedIds?.length) stepView.clearSelection?.();
        notify(t("intentSaved", [], "已保存标注"));
        // Storage is the source of truth for the markers; repaint from it rather
        // than from the form so the panel shows exactly what was stored.
        await refreshState();
      } catch (error) {
        reportError(error.message || t("intentSaveFailed", [], "保存标注失败"));
      } finally {
        editingIntent = false;
      }
    }

    function refreshState() {
      ++refreshVersion;
      if (refreshPromise) return refreshPromise;
      refreshPromise = (async () => {
        // Coalesce callers and serialize reads. A storage change during a read
        // invalidates that snapshot, so an older response cannot replace newer UI.
        await new Promise(resolve => setTimeout(resolve, 16));
        let version;
        do {
          version = refreshVersion;
          const tabId = await resolveRootTabId();
          const [stored, workspace] = await Promise.all([
            chrome.storage.local.get(["isRecording", "activeCaseId", "workspaceOrigin", "screenshotCaptureState", CAPTURE_SETTINGS_KEY, SESSION_CAPTURE_SETTINGS_KEY, STEP_DISPLAY_SETTINGS_KEY, "workspaceIntent", "insertBeforeActionId"]),
            Number.isInteger(tabId) ? sendMessage({ action: MESSAGE.getDraftState, tabId }) : readActions().then(actions => actions ? { actions } : { success: false })
          ]);
          if (workspace.success === false) throw new Error(workspace.error || "草稿读取失败");
          if (version === refreshVersion) renderState({ ...stored, ...(workspace.state || {}),
            draftId: workspace.draftId || null, draftActive: workspace.active !== false, drafts: workspace.drafts || [] }, workspace.actions);
        } while (version !== refreshVersion);
      })().finally(() => { refreshPromise = null; });
      return refreshPromise;
    }

    function renderState(stored, actions, changedIds = null) {
      renderedStored = stored;
      renderedIntent = stored.workspaceIntent || null;
      stepView.setWorkspaceContext?.({ workspaceDraftId: stored.draftId || null });
      stepView.setIntentGroups(intentSteps(), editIntentGroup);
      renderRecovery(stored, actions);
      renderIntentSummary(actions);
      renderInsertPointBanner(stored, actions);
      // Names belong to a workspace, not the lifetime of this side-panel page.
      // The origin survives edits; root recordings are identified by their first step.
      const origin = stored.workspaceOrigin;
      const nameKey = actions.length === 0 ? "" : origin?.caseId
        ? JSON.stringify([origin.caseId, origin.loadedAt, origin.caseNameSnapshot]) : actions[0].id;
      if (nameKey !== workspaceNameKey) {
        workspaceNameKey = nameKey;
        caseName = actions.length ? origin?.caseNameSnapshot || "" : "";
      }
      isRecording = !!stored.isRecording;
      // Read on the same round trip as the rest of the panel state: this decides
      // whether the screenshot actions are offered at all.
      screenshotsEnabled = recordingCapturePlanFor(stored).screenshots;
      stepView.setScreenshotsExpandedDefault(normalizeDisplaySettings(stored[STEP_DISPLAY_SETTINGS_KEY]).screenshotsExpanded);
      renderedActions = actions;
      const canContinue = !isRecording && actions.length > 0;
      if (copyTaskBtn) copyTaskBtn.disabled = copyRequestPending || actions.length === 0;
      if (copyTaskMenuBtn) copyTaskMenuBtn.disabled = copyRequestPending || actions.length === 0;
      if (actions.length === 0) closeCopyMenu();
      // Annotating needs steps to slice and is the tester's own input, so it
      // stays available while recording is paused and while it runs.
      if (intentBtn) intentBtn.disabled = actions.length === 0 || recordingRequestPending;

      recordBtn.disabled = recordingRequestPending;
      setRecordButtonState(isRecording, canContinue);
      updateSecondaryActions(canContinue);
      const captureState = acceptCaptureState(stored.screenshotCaptureState || {});
      updateAssertPickAction();
      updateManualScreenshotAction(captureState);
      if (changedIds && stepView.patchSteps) stepView.patchSteps(actions, captureState, changedIds);
      else stepView.renderSteps(actions, captureState);
      onStateRendered({ isRecording, actions });
    }

    /** Repaints capture status only. Deliberately does not re-read the steps. */
    function refreshCaptureState(captureState) {
      const acceptedState = acceptCaptureState(captureState || {});
      updateManualScreenshotAction(acceptedState);
      if (renderedActions.length === 0) return;
      stepView.updateCaptureState(acceptedState);
    }

    function setRecordButtonState(recording, canContinue = false) {
      const labelKey = stopRequestPending ? "stoppingRecording"
        : recording ? "stopRecording" : canContinue ? "continueRecording" : "startRecording";
      const label = t(labelKey);
      recordBtn.title = label;
      recordBtn.setAttribute("aria-label", label);
      recordBtn.dataset.i18nTitle = labelKey;
      recordBtn.dataset.i18nAriaLabel = labelKey;
      recordBtnLabel.dataset.i18n = labelKey;
      recordBtnLabel.textContent = label;
      const recordBtnIcon = recordBtn.querySelector(".btn-icon");
      if (stopRequestPending) {
        recordBtn.className = "btn btn-primary stopping-state";
        recordBtn.dataset.recordingMode = "";
        if (recordBtnIcon) recordBtnIcon.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="12" cy="12" r="9" opacity=".25"></circle><path d="M12 3a9 9 0 0 1 9 9"></path>
          </svg>`;
        return;
      }
      if (recording) {
        recordBtn.className = "btn btn-primary recording-state";
        recordBtn.dataset.recordingMode = "";
        if (recordBtnIcon) {
          recordBtnIcon.innerHTML = `
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10"></circle>
              <rect x="8.5" y="8.5" width="7" height="7" rx="1.5" fill="currentColor"></rect>
            </svg>
          `;
        }
        return;
      }

      recordBtn.className = "btn btn-primary start-state";
      recordBtn.dataset.recordingMode = canContinue ? "continue" : "restart";
      if (recordBtnIcon) {
        recordBtnIcon.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5v14l11-7z"></path>
          </svg>
        `;
      }
    }

    async function startRecording(recordingMode) {
      if (recordingRequestPending) return;
      // Asked before anything is captured, and before the button flips to a
      // recording state, so declining leaves the panel untouched.
      if (!(await ensureRecordingConsent())) return;
      recordingRequestPending = true;
      recordBtn.disabled = true;
      setRecordButtonState(true);

      const response = await sendRuntimeMessage({
        action: MESSAGE.toggleRecording,
        start: true,
        recordingMode,
        rootTabId: await resolveRootTabId()
      }, 30000);
      isRecording = !!response?.success;
      if (!response?.success) {
        reportError(response?.error || t(
          "startRecordingFailed",
          [],
          "无法开始录制。请确保当前处于有效的网页上（不可在 chrome:// 页面录制）。"
        ));
      }
      recordingRequestPending = false;
      refreshState();
    }

    async function stopRecording() {
      if (recordingRequestPending) return;
      recordingRequestPending = true;
      stopRequestPending = true;
      recordBtn.disabled = true;
      setRecordButtonState(isRecording);
      updateAssertPickAction();
      updateManualScreenshotAction(renderedCaptureState);
      let response;
      try {
        response = await sendRuntimeMessage({ action: MESSAGE.toggleRecording, start: false }, 30000);
      } finally {
        stopRequestPending = false;
        recordingRequestPending = false;
        recordBtn.disabled = false;
        setRecordButtonState(isRecording, !isRecording && renderedActions.length > 0);
      }
      isRecording = !response?.success;
      if (!response?.success) {
        reportError(response?.error || t("stopRecordingFailed", [], "停止当前录制失败"));
      }
      refreshState();
    }

    function bindEvents() {
      closeRecoveryBtn?.addEventListener("click", () => closeRecovery(true));
      recoverRecordingsBtn?.addEventListener("click", () => {
        recoveryPanel.hidden = !recoveryPanel.hidden;
        recoverRecordingsBtn.setAttribute("aria-expanded", String(!recoveryPanel.hidden));
        if (!recoveryPanel.hidden) recoveryList.querySelector("button")?.focus();
      });
      recoveryList?.addEventListener("click", async event => {
        const button = event.target.closest("button[data-draft-id]");
        if (!button || !recoveryList.contains(button) || recordingRequestPending) return;
        const draftId = button.dataset.draftId;
        const recordingName = button.querySelector("strong").textContent;
        dismissRecoveryError?.();
        dismissRecoveryError = null;
        let recovered = false;
        recordingRequestPending = true;
        recoveringDraftId = draftId;
        recordBtn.disabled = true;
        renderRecovery(renderedStored, renderedActions);
        try {
          const response = await sendMessage({ action: MESSAGE.selectDraft, draftId, tabId: await resolveRootTabId() }, 30000);
          if (!response?.success) throw new Error(response?.error || t("recoverRecordingFailed", [], "恢复录制失败"));
          recovered = true;
        } catch (error) {
          dismissRecoveryError = reportError(error.message);
        } finally {
          recordingRequestPending = false;
          recoveringDraftId = null;
          recordBtn.disabled = false;
          renderRecovery(renderedStored, renderedActions);
          try {
            await refreshState();
            if (recovered) {
              closeRecovery();
              notify(t("recordingRecovered", [recordingName, renderedActions.length],
                `已恢复「${recordingName}」（${renderedActions.length} 个步骤），点击“继续录制”即可接着录。`));
              recordBtn.focus();
            }
          } catch (error) {
            dismissRecoveryError = reportError(error.message);
          }
        }
      });
      captureSettingsBtn?.addEventListener("click", async () => {
        // Offered next to the recording controls rather than inside the more-actions
        // menu: that menu only appears once there are steps, and the capture policy
        // has to be settable before the first recording starts.
        if (await openCaptureSettings()) {
          await refreshState();
          notify(t("captureSettingsSaved", [], "设置已保存。截图显示立即生效，采集设置在下次录制时生效。"));
        }
      });

      recordBtn.addEventListener("click", () => {
        if (recordingRequestPending) return;
        if (isRecording) stopRecording();
        else startRecording(recordBtn.dataset.recordingMode || "restart");
      });

      assertPickBtn?.addEventListener("click", async () => {
        if (!isRecording || recordingRequestPending) return;
        const nextActive = !assertPickerActive;
        assertPickBtn.disabled = true;
        try {
          const response = await sendRuntimeMessage({
            action: MESSAGE.toggleAssertPicker,
            tabId: await resolveCaptureTabId(),
            active: nextActive
          }, 10000);
          if (!response?.success) {
            reportError(response?.error || t("assertPickFailed", [], "切换点选断言模式失败"));
            assertPickerActive = false;
          } else {
            assertPickerActive = !!response.active;
          }
        } finally {
          updateAssertPickAction();
        }
      });

      manualScreenshotBtn?.addEventListener("click", async () => {
        manualScreenshotBtn.disabled = true;
        try {
          const response = await sendRuntimeMessage({
            action: MESSAGE.manualScreenshot,
            tabId: await resolveCaptureTabId()
          }, 30000);
          if (!response?.success) {
            reportError(response?.error || t("manualScreenshotFailed", [], "更新操作后截图失败"));
          }
        } finally {
          refreshState();
        }
      });

      moreActionsBtn?.addEventListener("click", event => {
        event.stopPropagation();
        const opening = moreActionsMenu.hidden;
        moreActionsMenu.hidden = !opening;
        moreActionsBtn.setAttribute("aria-expanded", String(opening));
        if (opening) moreActionsMenu.querySelector("button:not([hidden]):not(:disabled)")?.focus();
      });

      clearStepsBtn?.addEventListener("click", async () => {
        const workspaceDraftId = renderedStored?.draftId;
        closeMoreActions();
        const confirmed = await confirmAction({
          title: t("clearSteps", [], "清空步骤"),
          message: t(
            "clearStepsMessage",
            [],
            "将删除当前工作区的全部步骤和未被用例引用的截图，不会自动保存，已保存用例不受影响。清空后不会开始录制。此操作不可恢复，确定继续吗？"
          ),
          confirmText: t("clearSteps", [], "清空步骤"),
          danger: true
        });
        if (!confirmed) return;

        clearStepsBtn.disabled = true;
        const response = await sendRuntimeMessage({ action: MESSAGE.clearSteps, workspaceDraftId });
        if (!response?.success) {
          reportError(response?.error || t("clearStepsFailed", [], "清空步骤失败"));
        } else if (response.cleanupPending) {
          notify(t("screenshotCleanupDeferred", [], "操作已完成，截图将在后台重试清理"));
        }
        refreshState();
      });

      saveCurrentCaseBtn.addEventListener("click", async () => {
        const workspaceDraftId = renderedStored?.draftId;
        if (saveCurrentCaseBtn.disabled) return;
        saveCurrentCaseBtn.disabled = true;
        try {
          const [folderResponse, caseResponse, workspace] = await Promise.all([
            sendRuntimeMessage({ action: MESSAGE.listCaseFolders }),
            sendRuntimeMessage({ action: MESSAGE.listCases }),
            chrome.storage.local.get(["activeCaseId", "workspaceOrigin"])
          ]);
          if (!folderResponse?.success || !caseResponse?.success) {
            throw new Error(folderResponse?.error || caseResponse?.error || t("saveCaseFailed", [], "保存用例失败"));
          }
          const folders = folderResponse.folders || [];
          const byId = new Map(folders.map(folder => [folder.id, folder]));
          const folderOptions = [];
          const visited = new Set();
          const addFolder = (folder, ancestors = []) => {
            if (visited.has(folder.id)) return;
            visited.add(folder.id);
            const path = [...ancestors, folder.name];
            folderOptions.push({ value: folder.id, name: folder.name, label: path.join(" / "), depth: ancestors.length });
            for (const child of folders.filter(item => item.parentId === folder.id)) {
              addFolder(child, path);
            }
          };
          folders.filter(folder => !byId.has(folder.parentId)).forEach(folder => addFolder(folder));
          folders.forEach(folder => addFolder(folder));
          const originId = workspace.activeCaseId || workspace.workspaceOrigin?.caseId;
          const currentCase = (caseResponse.cases || []).find(item => item.id === originId);
          const answer = await promptText({
            title: t("saveCaseAction", [], "保存用例"),
            message: t("saveCaseHint", [], "保存后可在工作台查看全部用例。"),
            label: t("caseName", [], "用例名称"),
            value: caseName,
            confirmText: t("save", [], "保存"),
            validate: (name, folderId) => name && (caseResponse.cases || []).some(item =>
              (item.folderId || null) === (folderId || null)
              && item.name.trim().toLowerCase() === name.toLowerCase())
              ? t("errorCaseNameExists", [], "当前文件夹已存在同名用例，请换一个名称") : "",
            selection: {
              label: t("saveCaseFolder", [], "保存分类"),
              value: byId.has(currentCase?.folderId) ? currentCase.folderId : "",
              options: [
                { value: "", label: t("unfiledCases", [], "未分类") },
                ...folderOptions
              ]
            }
          });
          if (answer === null) return;

          const response = await sendRuntimeMessage({
            action: MESSAGE.saveCase, name: answer.text,
            workspaceDraftId,
            snapshot: isRecording, folderId: answer.selection || null
          });
          if (response?.success) {
            // The worker generates a name when this one is empty and files the case
            // under that, so remember what it actually used.
            caseName = response.case?.name || caseName;
            const targetFolderId = answer.selection || null;
            // An already-running worker may still use the old save route, which
            // ignores folderId. Verify its result before reporting a successful save.
            if ((response.case?.folderId || null) !== targetFolderId) {
              if (!response.case?.id) throw new Error(t("saveCaseFailed", [], "保存用例失败"));
              const moved = await sendRuntimeMessage({
                action: MESSAGE.moveCasesToFolder,
                caseIds: [response.case.id], folderId: targetFolderId
              });
              if (!moved?.success) {
                throw new Error(moved?.error || t("moveCasesFailed", [], "移动用例失败"));
              }
            }
            flashSaved();
            if (answer.text.trim() && caseName !== answer.text.trim()) {
              notify(t("caseSavedAs", [caseName], `已保存为“${caseName}”`));
            }
          } else {
            reportError(response?.error || t("saveCaseFailed", [], "保存用例失败"));
          }
        } catch (error) {
          reportError(error.message || t("saveCaseFailed", [], "保存用例失败"));
        } finally {
          saveCurrentCaseBtn.disabled = renderedActions.length === 0;
        }
      });

      async function downloadRecording() {
        if (downloadPending) return;
        downloadPending = true;
        updateSecondaryActions(!isRecording && renderedActions.length > 0);
        const workspaceDraftId = renderedStored?.draftId;
        const workspaceKey = workspaceNameKey;
        let name = caseName;
        try {
          // Editing a step clears activeCaseId, so an edited workspace needs a new saved case.
          const { activeCaseId, workspaceOrigin } = workspaceDraftId
            ? renderedStored : await chrome.storage.local.get(["activeCaseId", "workspaceOrigin"]);
          const options = await promptDocumentExport({
            title: t("exportResult", [], "下载录制结果"),
            message: activeCaseId
              ? t("exportAlreadySavedHint", [], "当前录制已保存为用例，可在工作台查看。")
              : t("exportSaveCaseHint", [], "下载会同时把当前录制保存为用例，之后可在工作台查看全部用例。"),
            value: name ? null : ""
          });
          if (!options) return;
          name ||= options.name;

          if (!activeCaseId) {
            const history = await sendRuntimeMessage({ action: MESSAGE.listCases });
            if (!history?.success) throw new Error(history?.error || t("listCasesFailed", [], "读取历史用例失败"));
            const source = (history.cases || []).find(item => item.id === workspaceOrigin?.caseId);
            const saved = await sendRuntimeMessage({
              action: MESSAGE.saveCase, name, snapshot: isRecording, folderId: source?.folderId || null,
              workspaceDraftId
            });
            if (!saved?.success) {
              // The archive would be the only copy of steps the workbench never
              // sees, so a refused save stops the download rather than hiding it.
              reportError(saved?.error || t("saveCaseFailed", [], "保存用例失败"));
              return;
            }
            name = saved.case?.name || name;
            if (workspaceNameKey === workspaceKey) {
              caseName = name;
              flashSaved();
            }
          }
          const response = await sendRuntimeMessage({ action: MESSAGE.getActions, workspaceDraftId, includeIntent: true });
          if (!response?.success) throw new Error(response?.error || "草稿读取失败");
          await exportWorkflow(response.actions, name, options.includeScreenshots, response.intent);
        } catch (error) {
          reportError(error.message || t("exportFailed", [], "导出失败"));
        } finally {
          downloadPending = false;
          updateSecondaryActions(!isRecording && renderedActions.length > 0);
        }
      }

      intentBtn?.addEventListener("click", async () => {
        await stepView.settleSelection();
        const selectedIds = stepView.selectedIds?.() || [];
        editIntent(selectedIds.length ? { selectedIds } : { manage: true });
      });
      stepView.setSelectionListener?.(indices => updateIntentButton(indices));
      window.addEventListener("recorderLanguageChanged", () => updateIntentButton());
      intentSummaryBtn?.addEventListener("click", () => editIntent({ manage: true }));

      downloadDocBtn.addEventListener("click", async () => {
        closeMoreActions();
        await downloadRecording();
      });

      clearInsertPointBtn?.addEventListener("click", async () => {
        const workspaceDraftId = renderedStored?.draftId;
        clearInsertPointBtn.disabled = true;
        try {
          const response = await sendRuntimeMessage({ action: MESSAGE.setInsertPoint, beforeActionId: null, workspaceDraftId });
          if (!response?.success) throw new Error(response?.error || t("insertPointFailed", [], "设置插入位置失败"));
          notify(t("insertPointCleared", [], "已恢复在末尾追加录制"));
          await refreshState();
        } catch (error) {
          reportError(error.message || t("insertPointFailed", [], "设置插入位置失败"));
        } finally {
          clearInsertPointBtn.disabled = false;
        }
      });

      cleanRedundantStepsBtn?.addEventListener("click", async () => {
        closeMoreActions();
        const workspaceDraftId = renderedStored?.draftId;
        try {
          const response = await sendRuntimeMessage({ action: MESSAGE.getActions, workspaceDraftId });
          if (!response?.success || !Array.isArray(response.actions)) {
            throw new Error(response?.error || t("deleteStepsFailed", [], "批量删除步骤失败"));
          }
          const candidates = globalThis.RecorderRedundantSteps?.findRedundantSteps(response.actions) || [];
          if (!candidates.length) {
            notify(t("noRedundantStepsFound", [], "未发现明显冗余步骤"));
            return;
          }
          const selectedIds = await globalThis.RecorderRedundantSteps.openCleanupDialog(candidates, response.actions);
          if (!selectedIds?.length) return;
          const deleted = await sendRuntimeMessage({ action: MESSAGE.deleteSteps, actionIds: selectedIds, workspaceDraftId });
          if (!deleted?.success) throw new Error(deleted?.error || t("deleteStepsFailed", [], "批量删除步骤失败"));
          notify(t("redundantStepsDeleted", [String(deleted.deletedCount || selectedIds.length)], `已清理 ${deleted.deletedCount || selectedIds.length} 个冗余步骤`));
          await refreshState();
        } catch (error) {
          reportError(error.message || t("deleteStepsFailed", [], "批量删除步骤失败"));
        }
      });

      async function copyTaskWithTemplate(template = copyTemplate) {
        if (copyRequestPending) return;
        const activeTemplate = TEMPLATE_LABELS[template] ? template : "agent";
        copyRequestPending = true;
        if (copyTaskBtn) copyTaskBtn.disabled = true;
        if (copyTaskMenuBtn) copyTaskMenuBtn.disabled = true;
        try {
          // Rendering can lag behind a storage update. Copy the committed steps
          // and surface read failures rather than silently copying stale data.
          const response = await sendRuntimeMessage({ action: MESSAGE.getActions, includeIntent: true });
          if (!response?.success || !Array.isArray(response.actions)) {
            throw new Error(response?.error || t("copyFailed", [], "复制失败"));
          }
          const actions = response.actions;
          if (!actions.length) throw new Error(t("noSteps", [], "暂无录制步骤"));
          const sameWorkspace = actions[0].id === renderedActions[0]?.id;
          const name = (sameWorkspace && caseName) || t("unnamedCase", [], "未命名用例");
          const language = globalThis.RecorderI18n.getLanguage?.() || "zh_CN";
          await navigator.clipboard.writeText(
            globalThis.StepDocGenerator.generateTask(name, actions, language, response.intent, activeTemplate)
          );
          const labelEntry = TEMPLATE_LABELS[activeTemplate];
          const templateName = labelEntry ? t(labelEntry[0], [], labelEntry[1]) : "";
          notify(activeTemplate === "agent"
            ? t("copyTaskCopied", [], "任务说明已复制")
            : t("copyTaskTemplateCopied", [templateName], `已复制（${templateName}）`));
        } catch (error) {
          reportError(error.message || t("copyFailed", [], "复制失败"));
        } finally {
          copyRequestPending = false;
          if (copyTaskBtn) copyTaskBtn.disabled = renderedActions.length === 0;
          if (copyTaskMenuBtn) copyTaskMenuBtn.disabled = renderedActions.length === 0;
        }
      }

      copyTaskBtn?.addEventListener("click", () => {
        closeCopyMenu();
        copyTaskWithTemplate(copyTemplate);
      });

      copyTaskMenuBtn?.addEventListener("click", event => {
        event.stopPropagation();
        const opening = copyTaskMenu.hidden;
        copyTaskMenu.hidden = !opening;
        copyTaskMenuBtn.setAttribute("aria-expanded", String(opening));
        copyTaskMenu.closest(".copy-task-control")?.classList.toggle("is-menu-open", opening);
        if (opening) {
          syncCopyTemplateMenu();
          copyTaskMenu.querySelector(".copy-task-option.is-selected, .copy-task-option")?.focus();
        }
      });

      copyTaskMenu?.addEventListener("click", event => {
        const option = event.target.closest(".copy-task-option[data-template]");
        if (!option) return;
        const selected = option.dataset.template;
        if (TEMPLATE_LABELS[selected]) {
          copyTemplate = selected;
          syncCopyTemplateMenu();
          chrome.storage.local.set({ [COPY_TEMPLATE_KEY]: selected }).catch(() => {});
        }
        closeCopyMenu();
        copyTaskWithTemplate(copyTemplate);
      });

      document.addEventListener("click", event => {
        if (recoveryPanel && !recoveryPanel.hidden && !recoveryPanel.contains(event.target)
            && !recoverRecordingsBtn.contains(event.target)) closeRecovery();
        if (copyTaskMenu && !copyTaskMenu.hidden && !copyTaskMenu.contains(event.target)
            && !copyTaskMenuBtn?.contains(event.target)) closeCopyMenu();
        if (!moreActionsMenu || moreActionsMenu.hidden) return;
        if (!moreActionsBtn.parentElement.contains(event.target)) closeMoreActions();
      });
      document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          closeMoreActions();
          closeCopyMenu();
          if (recoveryPanel && !recoveryPanel.hidden) closeRecovery(true);
        }
      });

      // The worker announces changes, and storage events cover a notification
      // missed while Chrome suspends it.
      chrome.runtime.onMessage.addListener(request => {
        if (request.action === MESSAGE.stepsUpdated && Date.now() - lastStorageUpdateAt > 500) refreshState();
        if (request.action === MESSAGE.assertPickerStateChanged) {
          assertPickerActive = !!request.active;
          updateAssertPickAction();
        }
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.activeRecordingDraftId || changes.recordingDraftIndex || changes.caseIndex ||
            (renderedStored?.draftId && renderedStored.draftActive === false &&
              Object.keys(changes).some(key => key.startsWith("recordingDraft:")))) {
          refreshState();
          return;
        }
        if (renderedStored?.draftActive === false) return;
        if (changes[STEP_DISPLAY_SETTINGS_KEY]) {
          refreshState();
          return;
        }
        // The annotation is written from the dialog (or the workbench); repaint
        // the markers from storage so the list and the document cannot disagree.
        if (changes.workspaceIntent || changes.insertBeforeActionId) {
          refreshState();
          return;
        }
        const stateKeys = ["isRecording", "activeCaseId", "workspaceOrigin", "screenshotCaptureState", "insertBeforeActionId", CAPTURE_SETTINGS_KEY, SESSION_CAPTURE_SETTINGS_KEY];
        const changedRecords = Object.keys(changes).filter(key => key.startsWith("action:"));
        // actionOrder changes on append and delete; an `action:` key changes
        // when a screenshot binds to an existing step.
        const touchedActions = changes.actionOrder || changes.isRecording || changes.activeCaseId || changes.workspaceOrigin ||
          Object.keys(changes).some(key => key.startsWith("action:"));
        if (touchedActions) {
          lastStorageUpdateAt = Date.now();
          if (!renderedStored || refreshPromise) { refreshState(); return; }
          const stored = { ...renderedStored };
          for (const key of stateKeys) if (changes[key]) stored[key] = changes[key].newValue;
          const byId = new Map(renderedActions.map(action => [action.id, action]));
          for (const key of changedRecords) {
            const id = key.slice(7);
            if (changes[key].newValue) byId.set(id, changes[key].newValue);
            else byId.delete(id);
          }
          const order = changes.actionOrder?.newValue || renderedActions.map(action => action.id);
          if (order.some(id => !byId.has(id))) { refreshState(); return; }
          renderState(stored, order.map(id => byId.get(id)), changes.actionOrder || changes.isRecording || changes.workspaceOrigin
            ? null : new Set(changedRecords.map(key => key.slice(7))));
          return;
        }
        // Progress only: which step is capturing changed, the steps did not.
        if (changes.screenshotCaptureState) {
          refreshCaptureState(changes.screenshotCaptureState.newValue);
        }
      });
    }

    bindEvents();
    return { refreshState };
  }

  window.RecorderPanel = { create };
})();
