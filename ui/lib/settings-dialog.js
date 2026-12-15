/**
 * Recording settings dialog.
 *
 * Capture changes apply to the next recording. Side-panel display preferences
 * apply immediately, and document exports use the latest saved preference.
 */
(function () {
  if (globalThis.RecorderSettingsDialog) return;

  const { t } = globalThis.RecorderI18n;
  const { escapeHtml } = globalThis.RecorderDom;
  const settings = globalThis.RecorderCaptureSettings;
  const displaySettings = globalThis.RecorderStepDisplaySettings;
  const { openModal } = globalThis.RecorderDialogs;

  /**
   * Resolves true when settings were saved, false when the user backed out.
   */
  async function openCaptureSettings() {
    const { EXPORT_SCREENSHOTS_KEY, readIncludeScreenshots } = globalThis.RecorderExport;
    const { GAP_PREFERENCE_KEY, readGapPreference } = displaySettings;
    const shortcutsHelper = globalThis.RecorderShortcuts;
    const shortcutsKey = shortcutsHelper?.SHORTCUTS_KEY || "recordingShortcuts";
    const [current, storedDisplay, includeScreenshots, gapPreference, storedShortcuts, storedTheme] = await Promise.all([
      settings.readCaptureSettings(),
      chrome.storage.local.get(displaySettings.STEP_DISPLAY_SETTINGS_KEY),
      readIncludeScreenshots(),
      readGapPreference(),
      chrome.storage.local.get(shortcutsKey),
      chrome.storage.local.get("uiTheme")
    ]);
    const currentTheme = storedTheme?.uiTheme === "dark" ? "dark" : "light";
    const currentLanguage = globalThis.RecorderI18n.getLanguage?.() === "en" ? "en" : "zh_CN";
    const currentDisplay = displaySettings.normalize(storedDisplay[displaySettings.STEP_DISPLAY_SETTINGS_KEY]);
    const currentShortcuts = shortcutsHelper
      ? shortcutsHelper.normalizeShortcuts(storedShortcuts[shortcutsKey])
      : { hover: "Alt+H", assert: "Alt+A" };
    return new Promise(resolve => {
      const overlay = document.createElement("div");
      overlay.className = "confirm-overlay";
      overlay.setAttribute("role", "presentation");
      overlay.innerHTML = `
        <div class="confirm-dialog capture-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="capture-settings-title">
          <div class="confirm-content">
            <h3 id="capture-settings-title">${escapeHtml(t("captureSettingsTitle", [], "录制设置"))}</h3>
            <div class="settings-appearance-row">
              <label class="recording-name-field">
                <span>${escapeHtml(t("settingsThemeLabel", [], "界面主题"))}</span>
                <select id="settings-ui-theme">
                  <option value="light">${escapeHtml(t("themeLight", [], "浅色"))}</option>
                  <option value="dark">${escapeHtml(t("themeDark", [], "深色"))}</option>
                </select>
              </label>
              <label class="recording-name-field">
                <span>${escapeHtml(t("settingsLanguageLabel", [], "界面语言"))}</span>
                <select id="settings-ui-language">
                  <option value="zh_CN">简体中文</option>
                  <option value="en">English</option>
                </select>
              </label>
            </div>
            <p id="capture-settings-message">${escapeHtml(t(
              "captureSettingsMessage",
              [],
              "步骤截图是录制里最占资源的部分。这里的取舍只影响截图，不影响操作步骤的记录。"
            ))}</p>
            <label class="capture-screenshots-toggle">
              <input type="checkbox" id="capture-screenshots-enabled">
              <span>${escapeHtml(t("captureScreenshotsLabel", [], "录制时保存步骤截图"))}</span>
            </label>
            <p class="capture-settings-hint">${escapeHtml(t(
              "captureScreenshotsHint",
              [],
              "关闭后不采集或保存截图，操作步骤和浏览器可访问性信息仍会记录；Chrome 仍可能显示调试提示。"
            ))}</p>
            <label class="capture-screenshots-toggle">
              <input type="checkbox" id="sidebar-screenshots-expanded">
              <span>${escapeHtml(t("sidebarScreenshotsExpanded", [], "侧边栏截图默认展开"))}</span>
            </label>
            <p class="capture-settings-hint">${escapeHtml(t(
              "sidebarScreenshotsExpandedHint", [],
              "关闭后，侧边栏截图默认折叠，可逐步展开查看。保存后立即生效，不影响截图采集、保存和导出。"
            ))}</p>
            <label class="capture-screenshots-toggle">
              <input type="checkbox" id="export-screenshots-enabled" aria-describedby="export-screenshots-hint">
              <span>${escapeHtml(t("exportScreenshotsLabel", [], "导出文档时附带截图"))}</span>
            </label>
            <p class="capture-settings-hint" id="export-screenshots-hint">${escapeHtml(t(
              "exportScreenshotsHint", [],
              "适用于侧边栏下载和工作台导出。关闭后，ZIP 仅包含 Markdown 文档。"
            ))}</p>
            <p class="capture-settings-footnote">${escapeHtml(t(
              "captureSettingsFootnote",
              [],
              "截图始终按标签页当前的原生分辨率保存，不做缩放。截图采集设置在下次开始或继续录制时生效；侧边栏显示设置保存后立即生效。"
            ))}</p>
            <label class="recording-name-field">
              <span>${escapeHtml(t("stepGapSetting", [], "勾选不连续的步骤"))}</span>
              <select id="step-selection-gap-preference" aria-describedby="step-gap-setting-hint">
                <option value="ask">${escapeHtml(t("stepGapAsk", [], "先询问"))}</option>
                <option value="always">${escapeHtml(t("stepGapAlways", [], "以后自动补齐"))}</option>
                <option value="manual">${escapeHtml(t("stepGapManual", [], "以后手动选择"))}</option>
              </select>
            </label>
            <p class="capture-settings-hint" id="step-gap-setting-hint">${escapeHtml(t(
              "stepGapSettingHint", [], "补齐时会勾选中间步骤。标注和批量删除都按勾选执行。"
            ))}</p>
            <div class="shortcut-settings-group">
              <div class="shortcut-settings-head">
                <span class="shortcut-settings-title">${escapeHtml(t("recordingShortcutsTitle", [], "录制快捷键"))}</span>
                <button type="button" class="shortcut-reset-btn" id="reset-shortcuts-btn">${escapeHtml(t("resetShortcuts", [], "恢复默认"))}</button>
              </div>
              <div class="shortcut-row">
                <label for="shortcut-assert-input">${escapeHtml(t("shortcutAssertLabel", [], "点选断言 / 取证"))}</label>
                <div class="shortcut-input-wrap">
                  <input type="text" id="shortcut-assert-input" class="shortcut-capture-input" readonly
                    placeholder="${escapeHtml(t("shortcutCapturePlaceholder", [], "按下组合键…"))}">
                  <button type="button" class="shortcut-clear-btn" data-clear-shortcut="assert"
                    title="${escapeHtml(t("clearShortcut", [], "清空快捷键"))}" aria-label="${escapeHtml(t("clearShortcut", [], "清空快捷键"))}">×</button>
                </div>
              </div>
              <div class="shortcut-row">
                <label for="shortcut-hover-input">${escapeHtml(t("shortcutHoverLabel", [], "手动记录悬停"))}</label>
                <div class="shortcut-input-wrap">
                  <input type="text" id="shortcut-hover-input" class="shortcut-capture-input" readonly
                    placeholder="${escapeHtml(t("shortcutCapturePlaceholder", [], "按下组合键…"))}">
                  <button type="button" class="shortcut-clear-btn" data-clear-shortcut="hover"
                    title="${escapeHtml(t("clearShortcut", [], "清空快捷键"))}" aria-label="${escapeHtml(t("clearShortcut", [], "清空快捷键"))}">×</button>
                </div>
              </div>
              <p class="capture-settings-hint" id="shortcut-settings-hint">${escapeHtml(t(
                "recordingShortcutsHint", [], "点击输入框后按下包含 Alt / Ctrl / Meta 的组合键即可修改，保存后立即生效。"
              ))}</p>
              <p class="shortcut-error" id="shortcut-settings-error" hidden role="alert"></p>
            </div>
            ${globalThis.WorkflowRecorderProtocol.RECORDING_DEBUG_ENABLED ? `
            <div class="recording-debug-tools">
              <p class="capture-settings-hint">${escapeHtml(t("recordingDebugHint", [], "调试版：保留近期点击判定、页面尺寸和 DOM 变化，不包含输入内容。复现后可导出日志。"))}</p>
              <button type="button" class="btn btn-secondary" id="export-recording-debug">${escapeHtml(t("exportRecordingDebug", [], "导出调试日志"))}</button>
              <button type="button" class="btn btn-secondary" id="clear-recording-debug">${escapeHtml(t("clearRecordingDebug", [], "清空调试日志"))}</button>
            </div>` : ""}
          </div>
          <div class="confirm-actions">
            <button type="button" class="confirm-cancel">${escapeHtml(t("cancel", [], "取消"))}</button>
            <button type="button" class="confirm-submit">${escapeHtml(t("save", [], "保存"))}</button>
          </div>
        </div>`;

      const themeSelect = overlay.querySelector("#settings-ui-theme");
      themeSelect.value = currentTheme;
      const languageSelect = overlay.querySelector("#settings-ui-language");
      languageSelect.value = currentLanguage;
      const toggle = overlay.querySelector("#capture-screenshots-enabled");
      toggle.checked = current.screenshots;
      const expandedToggle = overlay.querySelector("#sidebar-screenshots-expanded");
      expandedToggle.checked = currentDisplay.screenshotsExpanded;
      const exportToggle = overlay.querySelector("#export-screenshots-enabled");
      exportToggle.checked = includeScreenshots;
      const gapSelect = overlay.querySelector("#step-selection-gap-preference");
      gapSelect.value = gapPreference;
      const shortcutDraft = { ...currentShortcuts };
      const shortcutInputs = {
        assert: overlay.querySelector("#shortcut-assert-input"),
        hover: overlay.querySelector("#shortcut-hover-input")
      };
      const shortcutError = overlay.querySelector("#shortcut-settings-error");
      const syncShortcutInputs = () => {
        for (const [key, input] of Object.entries(shortcutInputs)) {
          if (input) input.value = shortcutDraft[key] || "";
        }
      };
      const showShortcutError = message => {
        if (!shortcutError) return;
        shortcutError.textContent = message || "";
        shortcutError.hidden = !message;
      };
      const hasShortcutConflict = () => Boolean(shortcutDraft.assert && shortcutDraft.hover && shortcutDraft.assert === shortcutDraft.hover);
      syncShortcutInputs();

      for (const [name, input] of Object.entries(shortcutInputs)) {
        input?.addEventListener("keydown", event => {
          if (event.key === "Tab") return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") {
            input.blur();
            return;
          }
          if ((event.key === "Backspace" || event.key === "Delete") && !event.ctrlKey && !event.metaKey && !event.altKey) {
            shortcutDraft[name] = "";
            syncShortcutInputs();
            showShortcutError("");
            return;
          }
          const captured = shortcutsHelper?.shortcutFromEvent(event);
          if (!captured?.valid) {
            if (captured?.reason === "modifier-required") {
              showShortcutError(t("shortcutModifierRequired", [], "快捷键需包含 Alt、Ctrl 或 Meta 修饰键"));
            }
            return;
          }
          shortcutDraft[name] = captured.shortcut;
          syncShortcutInputs();
          showShortcutError(hasShortcutConflict() ? t("shortcutConflict", [], "两个快捷键不能相同，请重新设置") : "");
        });
      }
      for (const btn of overlay.querySelectorAll("[data-clear-shortcut]")) {
        btn.addEventListener("click", () => {
          shortcutDraft[btn.dataset.clearShortcut] = "";
          syncShortcutInputs();
          showShortcutError("");
        });
      }
      overlay.querySelector("#reset-shortcuts-btn")?.addEventListener("click", () => {
        Object.assign(shortcutDraft, shortcutsHelper?.DEFAULT_SHORTCUTS || { hover: "Alt+H", assert: "Alt+A" });
        syncShortcutInputs();
        showShortcutError("");
      });
      for (const [id, action] of [["export-recording-debug", "exportRecordingDebug"], ["clear-recording-debug", "clearRecordingDebug"]]) {
        const button = overlay.querySelector(`#${id}`);
        button?.addEventListener("click", async () => {
          button.disabled = true;
          try {
            const response = await globalThis.RecorderBridge.sendRuntimeMessage({ action: globalThis.WorkflowRecorderProtocol.MESSAGE[action] });
            if (!response?.success) throw new Error(response?.error || t("recordingDebugFailed", [], "调试日志操作失败"));
            if (response.log) {
              globalThis.RecorderExport.triggerDownload(new Blob([JSON.stringify(response.log, null, 2)], { type: "application/json" }),
                `workflow-recorder-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
            } else globalThis.RecorderDialogs.notify(t("recordingDebugCleared", [], "调试日志已清空"));
          } catch (error) {
            globalThis.RecorderDialogs.reportError(error.message);
          } finally { button.disabled = false; }
        });
      }

      let finishing = false;
      const finish = async saved => {
        if (finishing) return;
        if (saved && hasShortcutConflict()) {
          showShortcutError(t("shortcutConflict", [], "两个快捷键不能相同，请重新设置"));
          return;
        }
        finishing = true;
        const submit = overlay.querySelector(".confirm-submit");
        submit.disabled = true;
        try {
          if (saved) {
            await chrome.storage.local.set({
              [settings.CAPTURE_SETTINGS_KEY]: settings.normalizeCaptureSettings({ screenshots: toggle.checked }),
              [displaySettings.STEP_DISPLAY_SETTINGS_KEY]: displaySettings.normalize({ screenshotsExpanded: expandedToggle.checked }),
              [EXPORT_SCREENSHOTS_KEY]: exportToggle.checked,
              [shortcutsKey]: shortcutsHelper ? shortcutsHelper.normalizeShortcuts(shortcutDraft) : shortcutDraft,
              ...(themeSelect.value !== currentTheme ? { uiTheme: themeSelect.value } : {}),
              ...(gapSelect.value !== gapPreference ? { [GAP_PREFERENCE_KEY]: gapSelect.value } : {})
            });
            if (languageSelect.value !== currentLanguage) {
              await globalThis.RecorderI18n.setLanguage(languageSelect.value);
            }
          }
          close();
          resolve(saved);
        } catch (error) {
          finishing = false;
          submit.disabled = false;
          globalThis.RecorderDialogs.reportError(error.message);
        }
      };
      const onKeyDown = event => {
        if (event.key === "Enter" && !event.target?.closest?.("button, select, .recording-debug-tools, .shortcut-capture-input")) {
          event.preventDefault();
          finish(true);
        }
      };
      const close = openModal(overlay, { onDismiss: () => finish(false), onKeyDown });

      overlay.querySelector(".confirm-cancel").addEventListener("click", () => finish(false));
      overlay.querySelector(".confirm-submit").addEventListener("click", () => finish(true));
      toggle.focus();
    });
  }

  globalThis.RecorderSettingsDialog = { openCaptureSettings };
})();
