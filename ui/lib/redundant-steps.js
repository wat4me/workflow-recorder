/**
 * Conservative redundant-step analyzer and user-confirmed cleanup dialog.
 *
 * Never deletes silently: identifies high-confidence duplicate/no-op steps and
 * lets the user inspect and choose which ones to remove via the existing
 * batch-delete path.
 */
(function () {
  if (globalThis.RecorderRedundantSteps) return;

  function sameTarget(a, b) {
    if (!a?.target || !b?.target) return false;
    if ((a.pageName || "page1") !== (b.pageName || "page1")) return false;
    if ((a.frameId ?? 0) !== (b.frameId ?? 0)) return false;
    if ((a.url || "") !== (b.url || "")) return false;
    const pathA = a.target.domPath;
    const pathB = b.target.domPath;
    if (typeof pathA === "string" && pathA && pathA === pathB) return true;
    return Boolean(
      a.target.tagName && a.target.tagName === b.target.tagName
      && a.target.id && a.target.id === b.target.id
    );
  }

  function filesKey(files) {
    return JSON.stringify((Array.isArray(files) ? files : []).map(file => [file?.name || "", file?.size ?? null, file?.type || ""]));
  }

  /**
   * Returns an array of `{ index, actionId, reasonKey, reasonFallback }` for
   * high-confidence redundant steps.
   */
  function findRedundantSteps(actions) {
    if (!Array.isArray(actions) || actions.length < 2) return [];
    const results = [];
    for (let i = 1; i < actions.length; i++) {
      const prev = actions[i - 1];
      const curr = actions[i];
      if (!prev?.id || !curr?.id) continue;

      if (curr.type === "click" && prev.type === "click" && sameTarget(prev, curr)) {
        const delta = Number(curr.timestamp) - Number(prev.timestamp);
        const rapid = Number.isFinite(delta) && delta >= 0 && delta <= 1500;
        const noStateChange = curr.checkedState === undefined && prev.checkedState === undefined;
        const noLifecycle = !prev.openedChildPage && !curr.openedChildPage
          && !prev.frameClosedAfterClick && !curr.frameClosedAfterClick
          && !prev.frameNavigatedAfterClick && !curr.frameNavigatedAfterClick;
        if (rapid && noStateChange && noLifecycle && !curr.customTargetName) {
          results.push({
            index: i,
            actionId: curr.id,
            reasonKey: "redundantReasonDuplicateClick",
            reasonFallback: "短时间内重复点击同一控件"
          });
          continue;
        }
      }

      if (curr.type === "hover" && prev.type === "hover" && sameTarget(prev, curr)) {
        results.push({
          index: i,
          actionId: curr.id,
          reasonKey: "redundantReasonDuplicateHover",
          reasonFallback: "连续重复悬停在同一控件"
        });
        continue;
      }

      if (curr.type === "select" && prev.type === "select" && sameTarget(prev, curr)
          && (curr.value ?? "") === (prev.value ?? "") && (curr.label ?? "") === (prev.label ?? "")) {
        results.push({
          index: i,
          actionId: curr.id,
          reasonKey: "redundantReasonDuplicateSelect",
          reasonFallback: "重复选择了相同选项"
        });
        continue;
      }

      if (curr.type === "upload" && prev.type === "upload" && sameTarget(prev, curr)
          && filesKey(curr.files) === filesKey(prev.files)) {
        results.push({
          index: i,
          actionId: curr.id,
          reasonKey: "redundantReasonDuplicateUpload",
          reasonFallback: "重复上传了相同文件"
        });
        continue;
      }

      if (curr.type === "type" && prev.type === "type" && sameTarget(prev, curr)
          && (curr.value ?? "") === (prev.value ?? "")) {
        results.push({
          index: i,
          actionId: curr.id,
          reasonKey: "redundantReasonDuplicateType",
          reasonFallback: "连续输入了相同内容"
        });
      }
    }
    return results;
  }

  function openCleanupDialog(candidates, actions) {
    const { t } = globalThis.RecorderI18n;
    const { escapeHtml } = globalThis.RecorderDom;
    const { openModal } = globalThis.RecorderDialogs;

    return new Promise(resolve => {
      const overlay = document.createElement("div");
      overlay.className = "confirm-overlay";
      overlay.setAttribute("role", "presentation");
      const itemsHtml = candidates.map(item => {
        const action = actions[item.index];
        const desc = globalThis.StepDocGenerator?.describeStep(action)?.desc || action?.type || "";
        const reason = t(item.reasonKey, [], item.reasonFallback);
        return `
          <label class="redundant-step-item">
            <input type="checkbox" class="selection-checkbox redundant-step-checkbox" value="${escapeHtml(item.actionId)}" checked>
            <span class="redundant-step-info">
              <strong>#${item.index + 1} · ${escapeHtml(desc)}</strong>
              <small>${escapeHtml(reason)}</small>
            </span>
          </label>`;
      }).join("");

      overlay.innerHTML = `
        <div class="confirm-dialog redundant-steps-dialog" role="dialog" aria-modal="true" aria-labelledby="redundant-steps-title">
          <div class="confirm-content">
            <h3 id="redundant-steps-title">${escapeHtml(t("cleanRedundantStepsTitle", [], "清理冗余步骤"))}</h3>
            <p>${escapeHtml(t("cleanRedundantStepsHint", [String(candidates.length)], `检测到 ${candidates.length} 个疑似冗余步骤，请勾选确认要删除的步骤。`))}</p>
            <div class="redundant-steps-list">${itemsHtml}</div>
          </div>
          <div class="confirm-actions">
            <button type="button" class="confirm-cancel">${escapeHtml(t("cancel", [], "取消"))}</button>
            <button type="button" class="confirm-submit confirm-danger">${escapeHtml(t("deleteSelectedSteps", [], "删除所选"))}</button>
          </div>
        </div>`;

      const submitBtn = overlay.querySelector(".confirm-submit");
      const getSelectedIds = () => [...overlay.querySelectorAll(".redundant-step-checkbox:checked")].map(el => el.value);
      const syncSubmit = () => { submitBtn.disabled = getSelectedIds().length === 0; };
      overlay.addEventListener("change", syncSubmit);
      syncSubmit();

      let closed = false;
      const finish = selectedIds => {
        if (closed) return;
        closed = true;
        close();
        resolve(selectedIds);
      };
      const close = openModal(overlay, { onDismiss: () => finish(null) });
      overlay.querySelector(".confirm-cancel").addEventListener("click", () => finish(null));
      submitBtn.addEventListener("click", () => finish(getSelectedIds()));
      submitBtn.focus();
    });
  }

  globalThis.RecorderRedundantSteps = Object.freeze({
    findRedundantSteps,
    openCleanupDialog
  });
})();
