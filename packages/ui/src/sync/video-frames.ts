import type { FrameSelection } from "@/lib/video/keyframes"
import type { AttachedFile } from "@/stores/types/sessionTypes"

type Files = { attachedFiles: AttachedFile[]; attachmentDraftKey: string | null; attachmentDrafts: Map<string, AttachedFile[]> }

const owners = new WeakMap<AttachedFile, AttachedFile>()
export const videoOwner = (clip: AttachedFile) => owners.get(clip) ?? clip

export function videoFrameActions(set: (update: (state: Files) => Partial<Files>) => void) {
  return {
    setVideoFrames: (clip: Pick<AttachedFile, "id" | "file">, selection: FrameSelection | 'failed', draftKey?: string | null) => set(state => {
      const other = draftKey && draftKey !== state.attachmentDraftKey ? draftKey : null
      const files = other ? state.attachmentDrafts.get(other) ?? [] : state.attachedFiles
      const index = files.findIndex(file => file.id === clip.id && file.file === clip.file)
      if (index < 0) return state
      if (draftKey !== undefined && files[index] !== clip) return state
      const attachedFiles = files.slice()
      const videoFrames = selection !== 'failed' && selection.frames.length ? selection : undefined
      attachedFiles[index] = { ...files[index], videoFrames, videoFrameState: videoFrames ? undefined : selection === 'failed' ? 'failed' : 'cleared' }
      owners.set(attachedFiles[index], videoOwner(files[index]))
      if (other) return { attachmentDrafts: new Map(state.attachmentDrafts).set(other, attachedFiles) }
      return { attachedFiles }
    }),
  }
}

export function heldGroup(file: AttachedFile, replacement?: AttachedFile[]) {
  if (!replacement) return [file]
  if (!file.videoFrames && !replacement[0].videoFrames && !file.videoFrameState) return replacement
  const [sent, ...copies] = replacement
  return [{ ...sent, videoFrames: file.videoFrames, videoFrameState: file.videoFrameState }, ...copies]
}
