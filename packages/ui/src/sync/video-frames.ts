import type { FrameSelection } from "@/lib/video/keyframes"
import type { AttachedFile } from "@/stores/types/sessionTypes"

type Files = { attachedFiles: AttachedFile[] }

const owners = new WeakMap<AttachedFile, AttachedFile>()
export const videoOwner = (clip: AttachedFile) => owners.get(clip) ?? clip

export function videoFrameActions(set: (update: (state: Files) => Files) => void) {
  return {
    setVideoFrames: (clip: Pick<AttachedFile, "id" | "file">, selection: FrameSelection) => set(state => {
      const index = state.attachedFiles.findIndex(file => file.id === clip.id && file.file === clip.file)
      if (index < 0) return state
      const attachedFiles = state.attachedFiles.slice()
      attachedFiles[index] = { ...attachedFiles[index], videoFrames: selection.frames.length ? selection : undefined }
      owners.set(attachedFiles[index], videoOwner(state.attachedFiles[index]))
      return { attachedFiles }
    }),
  }
}

export function heldGroup(file: AttachedFile, replacement?: AttachedFile[]) {
  if (!replacement) return [file]
  if (!file.videoFrames && !replacement[0].videoFrames) return replacement
  const [sent, ...copies] = replacement
  return [{ ...sent, videoFrames: file.videoFrames }, ...copies]
}
