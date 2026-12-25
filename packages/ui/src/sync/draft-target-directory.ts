import type { StoreApi } from 'zustand';
import { noteDraftSendWaiting, waitForPendingDraftWorktreeRequest } from '@/lib/worktrees/pendingDraftWorktree';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import type { NewSessionDraftState, SessionUIState } from './session-ui-store';
import { matchesFrameDraft } from './staged-video';

const chosenDirectory = (draft: NewSessionDraftState) => draft.target === 'chat'
    ? draft.preparedChatDirectory : draft.bootstrapPendingDirectory ?? draft.directoryOverride;

function checkVideoDestination(draft: NewSessionDraftState, live: NewSessionDraftState, staged: AttachedFile[]) {
    const expected = chosenDirectory(draft);
    if (!live.open || live.draftId !== draft.draftId || live.target !== draft.target
        || live.selectedProjectId !== draft.selectedProjectId || live.pendingWorktreeRequestId || draft.pendingWorktreeRequestId
        || !expected || expected !== chosenDirectory(live)
        || !staged.every(file => matchesFrameDraft(file, draft.draftId, expected))) throw new Error('Video destination changed');
}

export async function resolveDraftTargetDirectory(
    store: StoreApi<SessionUIState>, draft: NewSessionDraftState, staged: AttachedFile[] = [],
): Promise<string | null> {
    const state = store.getState();
    if (staged.length) checkVideoDestination(draft, state.newSessionDraft, staged);
    let directory = draft.bootstrapPendingDirectory ?? draft.directoryOverride ?? null;
    if (draft.pendingWorktreeRequestId) {
        const requestId = draft.pendingWorktreeRequestId;
        noteDraftSendWaiting(requestId, true);
        try {
            directory = await waitForPendingDraftWorktreeRequest(requestId);
        } finally {
            noteDraftSendWaiting(requestId, false);
        }
        state.resolvePendingDraftWorktreeTarget(requestId, directory);
    }
    if (draft.target !== 'chat') return directory;

    const live = store.getState().newSessionDraft;
    if (!live.open || live.target !== 'chat' || live.draftId !== draft.draftId
        || (draft.preparedChatDirectory && draft.preparedChatDirectory !== live.preparedChatDirectory)) {
        throw new Error('Chat draft changed');
    }
    directory = await state.prepareChatDraftDirectory();
    if (!directory) throw new Error('Failed to prepare chat directory');
    const current = store.getState().newSessionDraft;
    if (!current.open || current.target !== 'chat' || current.draftId !== draft.draftId
        || current.preparedChatDirectory !== directory) throw new Error('Chat draft changed');
    if (staged.length) checkVideoDestination(draft, current, staged);
    store.setState({ newSessionDraft: { ...current, preparedChatDirectory: null } });
    return directory;
}
