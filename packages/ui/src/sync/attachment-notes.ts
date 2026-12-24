import { assignFileAttachmentFilenames } from "@/lib/attachmentIdentity"
import { formatFileSize } from "@/lib/fileSize"
import type { VideoMetadata } from "@/lib/video/metadata"
import type { AttachedFile } from "@/stores/types/sessionTypes"
import { fileReferenceNoteText, PATH_NOTE_MEDIA_TYPE, SAVED_COPY_DETAIL, savedFileNoteText } from "./attachment-files"

export const readFileAsDataUrl = (file: File, mime: string): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => {
    const value = typeof reader.result === "string" ? reader.result : ""
    const commaIndex = value.indexOf(",")
    resolve(commaIndex === -1 ? value : `data:${mime};base64,${value.slice(commaIndex + 1)}`)
  }
  reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"))
  reader.onabort = () => reject(new Error("File read aborted"))
  reader.readAsDataURL(file)
})

export const prepareFileReference = async (file: File, path: string, video?: VideoMetadata): Promise<AttachedFile> => {
  const note = new File([fileReferenceNoteText(path, formatFileSize(file.size), video)], file.name, { type: "text/plain" })
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    file: note,
    dataUrl: await readFileAsDataUrl(note, PATH_NOTE_MEDIA_TYPE),
    mimeType: "text/plain",
    filename: file.name,
    size: file.size,
    source: "local",
    agentPath: path,
    serverPath: path,
  }
}

export const prepareSavedCopyNote = async (attached: AttachedFile, path: string, video?: VideoMetadata): Promise<AttachedFile> => {
  const note = new File(
    [savedFileNoteText(attached.filename, path, SAVED_COPY_DETAIL, video)],
    attached.filename,
    { type: "text/plain" },
  )
  return {
    id: `${attached.id}-saved-copy`,
    file: note,
    dataUrl: await readFileAsDataUrl(note, PATH_NOTE_MEDIA_TYPE),
    mimeType: "text/plain",
    filename: attached.filename,
    size: video?.sizeBytes ?? note.size,
    source: "local",
    agentPath: path,
    serverPath: path,
  }
}

export const transcriptId = (clip: AttachedFile) => `${clip.id}-transcript`

export function prepareTranscriptNotes(files: readonly AttachedFile[], transcripts?: ReadonlyMap<AttachedFile, string>) {
  const notes = new Map<AttachedFile, AttachedFile>()
  if (!transcripts?.size) return notes
  const names = files.map((file) => file.filename)
  for (const clip of files) {
    const text = transcripts.get(clip)
    if (!text) continue
    const [filename] = assignFileAttachmentFilenames([{ name: `${clip.filename}.transcript.txt` }], names)
    names.push(filename)
    const bytes = new TextEncoder().encode(`Audio transcript of ${JSON.stringify(clip.filename)}:\n${text}\n`)
    const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    notes.set(clip, {
      id: transcriptId(clip), sourceDocumentId: clip.sourceDocumentId ?? clip.id,
      file: new File([bytes], filename, { type: "text/plain" }),
      dataUrl: `data:text/plain;base64,${data}`, mimeType: "text/plain",
      filename, size: bytes.byteLength, source: "local",
    })
  }
  return notes
}
