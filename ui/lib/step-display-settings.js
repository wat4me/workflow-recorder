/** Step-list preferences shared by the recorder and workbench. */
(function () {
  if (globalThis.RecorderStepDisplaySettings) return;
  const { t } = globalThis.RecorderI18n;
  const STEP_DISPLAY_SETTINGS_KEY = "stepDisplaySettings";
  const GAP_PREFERENCE_KEY = "stepSelectionGapPreference";
  const LEGACY_GAP_PREFERENCE_KEY = "intentRangeGapPreference";
  const normalize = value => ({ screenshotsExpanded: value?.screenshotsExpanded !== false });

  async function readGapPreference() {
    const stored = await chrome.storage.local.get([GAP_PREFERENCE_KEY, LEGACY_GAP_PREFERENCE_KEY]);
    // The old automatic choice applied only to annotations. Ask again before
    // extending a general selection that can also be used for deletion.
    const value = stored[GAP_PREFERENCE_KEY] ?? (stored[LEGACY_GAP_PREFERENCE_KEY] === "manual" ? "manual" : "ask");
    return value === "always" || value === "manual" ? value : "ask";
  }

  async function confirmGapSelection(first, last, isCurrent) {
    const preference = await readGapPreference();
    if (!isCurrent() || preference === "manual") return false;
    if (preference === "always") return true;
    const label = first === last ? String(first) : `${first}–${last}`;
    const detail = t("stepGapPromptSteps", [label], `补齐后会勾选第 ${label} 步。`);
    const decision = await globalThis.RecorderDialogs.confirmAction({
      title: t("stepGapPromptTitle", [], "补齐中间步骤？"),
      message: `${detail} ${t("stepGapPromptHint", [], "标注和批量删除都按勾选执行。可在录制设置中更改偏好。")}`,
      choices: [
        { value: "skipOnce", label: t("stepGapSkipOnce", [], "本次不补齐") },
        { value: "fillOnce", label: t("stepGapFillOnce", [], "本次自动补齐") },
        { value: "always", label: t("stepGapAlways", [], "以后自动补齐") },
        { value: "manual", label: t("stepGapManual", [], "以后手动选择") }
      ]
    });
    if (!decision || !isCurrent()) return false;
    if (decision === "always" || decision === "manual") {
      await chrome.storage.local.set({ [GAP_PREFERENCE_KEY]: decision });
    }
    return decision === "always" || decision === "fillOnce";
  }

  globalThis.RecorderStepDisplaySettings = { STEP_DISPLAY_SETTINGS_KEY, GAP_PREFERENCE_KEY, normalize, readGapPreference, confirmGapSelection };
})();
