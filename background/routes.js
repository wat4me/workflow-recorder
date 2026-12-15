import "../shared/protocol.js";
import * as intentStore from "./store/intent.js";
import { sanitizeIntent } from "./store/case-store.js";

const { MESSAGE } = globalThis.WorkflowRecorderProtocol;

/** Builds the message boundary from application services. */
export function createApplicationRoutes({
  recordingDebug,
  accessibility,
  actionLog,
  actionStore,
  cases,
  drafts,
  mediaCleanup,
  notifyStepsUpdated,
  queueAction,
  queueRecordingTransition,
  queueTabRegistration,
  scope,
  screenshots,
  session,
  sidePanel,
  storeReady,
  loadLocaleMessages
}) {
  const guarded = (request, callback) => request.workspaceDraftId && drafts
    ? queueRecordingTransition(async () => { await drafts.assertActive(request.workspaceDraftId); return callback(); })
    : callback();

  async function readWorkspace(request, includeIntent) {
    if (Number.isInteger(request.scopeTabId) && drafts) {
      const state = await drafts.read(request.scopeTabId);
      if (request.workspaceDraftId && request.workspaceDraftId !== state.draftId) throw new Error("草稿已切换，请重试");
      return { success: true, actions: state.actions, draftId: state.draftId,
        ...(includeIntent ? { intent: sanitizeIntent(state.state?.workspaceIntent, state.actions.length) } : {}) };
    }
    if (drafts) await drafts.assertActive(request.workspaceDraftId);
    const actions = await actionStore.readActions();
    return { success: true, actions,
      ...(includeIntent ? { intent: await intentStore.readIntent(actions.length) } : {}) };
  }

  return {
    ...(globalThis.WorkflowRecorderProtocol.RECORDING_DEBUG_ENABLED ? {
      [MESSAGE.recordingDebugEvent]: (request, sender) => recordingDebug.append({
        ...request.entry, tabId: sender.tab?.id, frameId: sender.frameId, browserDocumentId: sender.documentId
      }).then(() => ({ success: true })),
      [MESSAGE.exportRecordingDebug]: async () => ({ success: true, log: await recordingDebug.read() }),
      [MESSAGE.clearRecordingDebug]: async () => { await recordingDebug.clear(); return { success: true }; },
    } : {}),
    [MESSAGE.setSidePanelLayout]: async request => {
      const result = await sidePanel.setLayout(request);
      if (result.success && request.open && drafts) return queueRecordingTransition(() => drafts.activate(request.tabId));
      return result;
    },
    [MESSAGE.getDraftState]: request => queueRecordingTransition(() => drafts.read(request.tabId)),
    [MESSAGE.joinRecordingPage]: (request, sender) => {
      const { tabId, url, workspaceDraftId } = request;
      if (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL("ui/popup.html")
          || !workspaceDraftId || !Number.isInteger(tabId) || typeof url !== "string") return { success: false };
      return guarded(request, async () => {
        if (!await scope.prepareJoinedTab(tabId, url)) return { success: false };
        return queueTabRegistration(async () => {
          const result = await queueAction(async () => {
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            if (!tab || tab.url !== url) return { success: false };
            return drafts.joinRecordingPage(tabId, workspaceDraftId);
          });
          if (result.success) await scope.startTabCapture(tabId);
          return result;
        });
      });
    },
    [MESSAGE.selectDraft]: request => queueRecordingTransition(() => drafts.activate(request.tabId, request.draftId)),
    [MESSAGE.getActions]: request => queueRecordingTransition(() => request.includeIntent
      ? queueAction(() => readWorkspace(request, true))
      : readWorkspace(request, false)),
    [MESSAGE.getSchemaState]: async () => ({ success: true, ...(await storeReady) }),
    [MESSAGE.getLocaleMessages]: async request => ({
      success: true,
      messages: await loadLocaleMessages(request.language)
    }),
    [MESSAGE.manualScreenshot]: request => guarded(request, () => screenshots.handleManual(request.tabId)),
    [MESSAGE.assertPickerStateChanged]: async (request, sender) => {
      const tabId = sender.tab?.id;
      if (request.active !== false || !Number.isInteger(tabId)) return { success: false };
      // A local commit or Escape ends picking in every frame of this tab.
      // Other frames must discard their pending selection without committing it.
      await chrome.tabs.sendMessage(tabId, {
        action: MESSAGE.setAssertPicker, active: false, discard: true
      }).catch(() => null);
      return { success: true };
    },
    [MESSAGE.toggleAssertPicker]: request => guarded(request, async () => {
      const tabId = Number.isInteger(request.tabId) ? request.tabId : null;
      const { isRecording, recordingTabIds = [] } = await chrome.storage.local.get(["isRecording", "recordingTabIds"]);
      if (!isRecording) return { success: false, error: "当前未在录制" };
      if (!tabId || !recordingTabIds.includes(tabId)) {
        return { success: false, error: "当前网页未在录制范围内" };
      }
      const active = !!request.active;
      const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
      const targets = Array.isArray(frames) && frames.length
        ? frames.map(frame => (frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId }))
        : [{ frameId: 0 }];
      await Promise.allSettled(targets.map(target =>
        chrome.tabs.sendMessage(tabId, { action: MESSAGE.setAssertPicker, active }, target)
      ));
      return { success: true, active };
    }),
    [MESSAGE.getScreenshotState]: () => screenshots.getState(),
    [MESSAGE.toggleRecording]: (request, sender) => queueRecordingTransition(async () => {
      if (request.start && Number.isInteger(request.rootTabId) && drafts) await drafts.activate(request.rootTabId);
      if (drafts) await drafts.assertActive(request.workspaceDraftId);
      return session.toggle(request.start, sender.tab, request.rootTabId, request.recordingMode);
    }),

    [MESSAGE.newCase]: () => cases.createNew(),
    [MESSAGE.clearSteps]: request => guarded(request, () => cases.clearWorkspace()),
    [MESSAGE.saveCase]: request => guarded(request, () => cases.save(request.name, !!request.snapshot, request.folderId)),
    [MESSAGE.getIntent]: request => queueRecordingTransition(() =>
      queueAction(async () => ({ success: true, intent: (await readWorkspace(request, true)).intent }))),
    [MESSAGE.saveIntent]: request => queueRecordingTransition(async () => {
      if (drafts) await drafts.assertActive(request.workspaceDraftId);
      return queueAction(() => cases.saveWorkspaceIntent(request.intent, request));
    }),
    [MESSAGE.updateCaseIntent]: request => queueAction(() =>
      cases.updateIntent(request.caseId, request.intent, request.expectedIntent)),
    [MESSAGE.loadCase]: request => queueRecordingTransition(async () => {
      if (Number.isInteger(request.tabId) && drafts) await drafts.activate(request.tabId);
      return cases.load(request.caseId);
    }),
    [MESSAGE.renameCase]: request => cases.rename(request.caseId, request.name),
    [MESSAGE.deleteCase]: request => cases.remove(request.caseId),
    [MESSAGE.deleteCases]: request => cases.removeMany(request.caseIds),
    [MESSAGE.previewCaseDeletion]: request => cases.previewRemoval(request.caseIds),
    [MESSAGE.listCases]: () => cases.list(),
    [MESSAGE.getCaseDetails]: request => cases.getDetails(request.caseId),
    [MESSAGE.importCases]: request => cases.importMany(request.cases),
    [MESSAGE.listCaseFolders]: () => cases.listFolders(),
    [MESSAGE.createCaseFolder]: request => cases.createFolder(request.name, request.parentId),
    [MESSAGE.updateCaseFolder]: request => cases.updateFolder(request.folderId, request.changes),
    [MESSAGE.deleteCaseFolder]: request => cases.removeFolder(request.folderId),
    [MESSAGE.moveCasesToFolder]: request => cases.moveToFolder(request.caseIds, request.folderId),

    [MESSAGE.renameClickTarget]: request => guarded(request,
      () => queueAction(() => actionLog.renameClickTarget(request.actionId, request.name))),
    [MESSAGE.editInputValue]: request => guarded(request,
      () => queueAction(() => actionLog.editInputValue(request.actionId, request.value))),
    [MESSAGE.editAssertNote]: request => guarded(request,
      () => queueAction(() => actionLog.editAssertNote(request.actionId, request.note, request.checks))),
    [MESSAGE.setInsertPoint]: request => guarded(request,
      () => queueAction(() => actionLog.setInsertPoint(request.beforeActionId ?? null))),
    [MESSAGE.moveStep]: request => guarded(request,
      () => queueAction(() => actionLog.moveStep(request.actionId, request.direction))),
    [MESSAGE.reorderStep]: request => guarded(request, () => queueAction(() => actionLog.reorderStep(
      request.actionId,
      Number.isInteger(request.toIndex)
        ? request.toIndex
        : { targetActionId: request.targetActionId, position: request.position }
    ))),
    [MESSAGE.deleteStep]: request => guarded(request, () => queueAction(() => actionLog.deleteStep(request.index))),
    [MESSAGE.deleteSteps]: request => guarded(request, () => queueAction(() => actionLog.deleteSteps(request.actionIds))),
    [MESSAGE.cleanupScreenshots]: request => mediaCleanup.cleanupOrphans({ force: !!request.force }),
    [MESSAGE.logAction]: (request, sender) => {
      const capture = screenshots?.observeAction(sender.tab?.id, request.payload?.timestamp, request.captureTiming);
      const captured = accessibility?.captureAction(request.payload, sender);
      return queueAction(async () => {
        await actionLog.log(captured ? await captured : request.payload, sender.tab, { ...capture,
          frameId: sender.frameId, documentId: sender.documentId });
        notifyStepsUpdated();
        return { success: true };
      });
    },
    [MESSAGE.logClickAction]: (request, sender) => {
      const capture = screenshots?.observeAction(sender.tab?.id, request.payload?.timestamp);
      // Observe immediately; only committing the result belongs on the action
      // queue. Otherwise a rapid sequence starts each 1.2s window seconds late.
      const validation = actionLog.logClick(request, sender, { ...capture, deferCommit: true });
      validation.catch(() => {}); // The reserved queue slot reports any failure.
      const captured = accessibility?.captureAction(request.payload, sender);
      captured?.catch(() => {}); // A filtered click does not need its AX result.
      return queueAction(async () => {
        const result = await validation;
        if (!result.commit) return result;
        return result.commit(captured ? await captured : request.payload);
      });
    }
  };
}
