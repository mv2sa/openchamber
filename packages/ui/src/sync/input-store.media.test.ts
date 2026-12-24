import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { opencodeClient } from "@/lib/opencode/client"
import { serverAttachmentSchema, toAttachedFile, toServerAttachment, withOriginalAttachment } from "@/stores/messageQueueAttachments"
import { useSessionDraftsStore } from "@/stores/useSessionDraftsStore"
import { restoredAttachedFile, useInputStore } from "./input-store"
import { attachmentFilePart, filesForModel } from "./model-attachment-paths"
import { useConfigStore } from "@/stores/useConfigStore"
import { pathNoteText } from "./attachment-files"

const originalFileReader = globalThis.FileReader
const originalFetch = globalThis.fetch
beforeEach(() => {
  class DataUrlReader {
    result: string | null = null
    onload: (() => void) | null = null
    readAsDataURL(file: File) {
      void file.arrayBuffer().then((bytes) => {
        this.result = `data:${file.type};base64,${Buffer.from(bytes).toString("base64")}`
        this.onload?.()
      })
    }
  }
  Object.assign(globalThis, { FileReader: DataUrlReader })
  useInputStore.setState({ attachmentDraftKey: null, attachmentDrafts: new Map(), attachedFiles: [] })
})
afterEach(() => {
  globalThis.FileReader = originalFileReader
  globalThis.fetch = originalFetch
})

const bytes = new Uint8Array([0, 1, 2, 3])

test("frame edits during upload keep copies adjacent and late transcripts with their own clips", async () => {
  const input = useInputStore.getState()
  for (const name of ["a.mp4", "b.mp4", "c.mp4"]) await input.addAttachedFile(new File([bytes], name, { type: "video/mp4" }))
  const clips = input.getAttachedFiles()
  const [a, b, c] = clips
  const selection = (ms: number) => ({ count: 1, frames: [{ ms, pinned: true, url: `data:image/jpeg;base64,${btoa(String(ms))}` }] })
  const transcripts = new Map<typeof a, string>()
  const replies = clips.map(() => {
    let resolve!: (text: string) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<string>((done, fail) => { resolve = done; reject = fail })
    return { promise, resolve, reject }
  })
  const completions = replies.map(({ promise }, i) => promise.then(text => transcripts.set(clips[i], text)))
  const results = Promise.allSettled(completions)
  replies[2].resolve("last arrived first")
  replies[1].reject(new Error("speech unavailable"))
  replies[0].resolve("first arrived last")
  expect((await results).map(result => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"])
  expect([...transcripts.keys()]).toEqual([c, a])
  input.setVideoFrames(b, selection(200))
  const write = spyOn(opencodeClient, "writeOpenCodeTempFiles").mockImplementation(async (_directory, [file]) => {
    if (file.filename === "c.mp4") {
      input.setVideoFrames(c, selection(300))
      input.setVideoFrames(b, { count: "pins", frames: [] })
      input.setVideoFrames(a, selection(100))
    }
    return [{ filename: file.filename, path: `/tmp/${file.filename}` }]
  })
  try {
    expect(await input.saveAttachmentsHeldForSend(null, "/repo", new Set(clips.map(file => file.id)), {
      mediaInputs: ["video", "image"], transcripts,
    })).toEqual([])
    const sent = input.getAttachedFiles()
    expect(sent.map(file => file.id)).toEqual([
      a.id, `${a.id}-saved-copy`, b.id, `${b.id}-saved-copy`, c.id, `${c.id}-saved-copy`,
      `${a.id}-transcript`, `${c.id}-transcript`,
    ])
    expect(sent.map(file => file.videoFrames?.frames[0].ms)).toEqual([100, undefined, undefined, undefined, 300, undefined, undefined, undefined])
    expect(sent.map(file => file.sourceDocumentId)).toEqual([a.id, a.id, undefined, undefined, c.id, c.id, a.id, c.id])
    expect(await sent[6].file.text()).toContain("first arrived last")
    expect(await sent[7].file.text()).toContain("last arrived first")
    const previous = useConfigStore.getState().getModelMetadata
    try {
      useConfigStore.setState({ getModelMetadata: () => ({ id: "vision", providerId: "fixture", modalities: { input: ["image", "text"] } }) })
      const parts = await filesForModel({ providerID: "fixture", modelID: "vision" }, sent.map(attachmentFilePart), "/repo", () => true)
      expect(parts.map(part => part.mime)).toEqual(["text/plain", "image/jpeg", "text/plain", "text/plain", "image/jpeg", "text/plain", "text/plain"])
      expect(parts.filter(part => part.mime === "image/jpeg").map(part => part.url)).toEqual([selection(100).frames[0].url, selection(300).frames[0].url])
      for (const [i, index] of [0, 2, 3].entries()) {
        expect(pathNoteText(parts[index].url)?.split("\n")[0]).toContain(`/tmp/${clips[i].filename}`)
      }
      expect(parts.slice(-2).map(part => part.filename)).toEqual(["a.mp4.transcript.txt", "c.mp4.transcript.txt"])
      expect(write).toHaveBeenCalledTimes(3)
    } finally { useConfigStore.setState({ getModelMetadata: previous }) }
  } finally { write.mockRestore() }
})

test("a shared video upload keeps the latest frames on the original and its saved copy immediately after it", async () => {
  const input = useInputStore.getState()
  for (const name of ["first.mp4", "second.mp4"]) await input.addAttachedFile(new File([bytes], name, { type: "video/mp4" }))
  const [first, second] = input.getAttachedFiles()
  const selection = { count: 1, frames: [{ ms: 1200, pinned: true, url: "data:image/jpeg;base64,AAAA" }] }
  input.setVideoFrames(first, selection)
  const write = spyOn(opencodeClient, "writeOpenCodeTempFiles").mockImplementation(async (_directory, [file]) => {
    input.setVideoFrames(first, { count: "pins", frames: [] })
    input.setVideoFrames(second, selection)
    return [{ filename: file.filename, path: `/tmp/${file.filename}` }]
  })
  try {
    expect(await input.saveAttachmentsHeldForSend(null, "/repo", new Set([first.id, second.id]), { mediaInputs: ["video", "image"] })).toEqual([])
    const sent = input.getAttachedFiles()
    expect(sent.map(item => item.id)).toEqual([first.id, `${first.id}-saved-copy`, second.id, `${second.id}-saved-copy`])
    expect(sent.map(item => item.videoFrames)).toEqual([undefined, undefined, selection, undefined])
  } finally { write.mockRestore() }
})

test("a frame selection stays on its local clip, skips draft sync and survives the held upload", async () => {
  const input = useInputStore.getState()
  const write = spyOn(opencodeClient, "writeOpenCodeTempFiles").mockResolvedValue([{ filename: "a.mp4", path: "/tmp/a.mp4" }])
  try {
    for (const name of ["a.mp4", "b.mp4"]) await input.addAttachedFile(new File([bytes], name, { type: "video/mp4" }))
    const [a, b] = input.getAttachedFiles()
    const selection = { count: 1, frames: [{ ms: 1000, pinned: true, url: "data:image/jpeg;base64,AAAA" }] }
    input.setVideoFrames(a, selection)
    input.setVideoFrames({ id: b.id, file: a.file }, selection)
    expect(input.getAttachedFiles().map(file => file.videoFrames)).toEqual([selection, undefined])
    let body = ""
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = String(init?.body)
      return new Response("{}")
    }, originalFetch)
    await useSessionDraftsStore.getState().save("draft-frames", {
      directory: "/repo", projectId: null, text: "[a.mp4]", mentions: [], attachments: input.getAttachedFiles(),
    })
    expect(body).toContain("a.mp4")
    expect(body).not.toContain("image/jpeg")
    expect(write).not.toHaveBeenCalled()
    expect(await input.saveAttachmentsHeldForSend(null, "/repo", new Set([a.id]), { mediaInputs: ["text", "image"] })).toEqual([])
    expect(write).toHaveBeenCalledTimes(1)
    expect(input.getAttachedFiles()[0]).toMatchObject({ id: a.id, videoFrames: selection, mimeType: "text/plain" })
    input.setVideoFrames(a, { count: "pins", frames: [] })
    expect(input.getAttachedFiles()[0].videoFrames).toEqual(selection)
    expect(input.getAttachedFiles()[1]).toBe(b)
  } finally { write.mockRestore() }
})

for (const [name, type] of [["mix.wav", "audio/wav"], ["clip.mp4", "video/mp4"], ["map.zip", "application/zip"]]) {
  test(`${type} within the inline limit respects draft sync policy and retains bytes through Queue then Edit`, async () => {
    const write = spyOn(opencodeClient, "writeOpenCodeTempFiles").mockResolvedValue([{ filename: name, path: `/tmp/${name}` }])
    try {
      const input = useInputStore.getState()
      expect(await input.addAttachedFile(new File([bytes], name, { type }))).toBe(true)
      const [attached] = useInputStore.getState().attachedFiles
      const dataUrl = `data:${type};base64,AAECAw==`
      expect(attached.dataUrl).toBe(dataUrl)

      let body = ""
      globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = String(init?.body)
        return new Response("{}")
      }, originalFetch)
      await useSessionDraftsStore.getState().save(`draft-${name}`, {
        directory: "/repo", projectId: null, text: `[${name}]`, mentions: [], attachments: [attached],
      })
      const sent = JSON.parse(body)
      if (type === "video/mp4") {
        expect(sent.attachments).toEqual([])
        expect(sent.attachmentNotes).toMatchObject([{ filename: name, reason: "machine-bound" }])
        expect(body).not.toContain(dataUrl)
      } else {
        expect(sent.attachmentNotes).toBeUndefined()
        const [synced] = sent.attachments
        expect(synced).toMatchObject({ filename: name, mimeType: type, dataUrl })
        expect(restoredAttachedFile({ url: synced.dataUrl, mimeType: synced.mimeType, filename: synced.filename })).toMatchObject({ mimeType: type, dataUrl })
      }

      expect(await input.saveAttachmentsHeldForSend(null, "/repo", new Set([attached.id]), { mediaInputs: ["text"] })).toEqual([])
      const [note] = useInputStore.getState().attachedFiles
      expect(note.mimeType).toBe("text/plain")
      expect(note.agentPath).toBe(`/tmp/${name}`)
      const edited = withOriginalAttachment(toAttachedFile(serverAttachmentSchema.parse(toServerAttachment(note))))
      expect(edited).toMatchObject({ mimeType: type, dataUrl, saveOnSend: true })
      expect(new Uint8Array(await edited.file.arrayBuffer())).toEqual(bytes)
    } finally {
      write.mockRestore()
    }
  })
}

const har = (entries: unknown[]) => new File([JSON.stringify({ log: { entries } })], "capture.har", { type: "application/json" })
const secret = { name: "Authorization", value: "Bearer secret-token" }

test("a large HAR attaches its redacted text, inline when that is small and held for Send when it is not", async () => {
  const input = useInputStore.getState()
  const body = har([{ request: { headers: [secret] }, response: { content: { text: "x".repeat(11 * 1024 * 1024) } } }])
  expect(await input.addAttachedFile(body)).toBe(true)
  const [inline] = useInputStore.getState().attachedFiles
  expect(inline.saveOnSend).toBeUndefined()
  expect(inline.mimeType).toBe("text/plain")
  expect(atob(inline.dataUrl.split(",")[1])).toContain("[REDACTED]")
  expect(inline.size).toBeLessThan(1000)

  input.setAttachedFiles([])
  expect(await input.addAttachedFile(har([{ request: { headers: [secret] }, comment: "x".repeat(11 * 1024 * 1024) }]), undefined, undefined, { saveOnSend: "reference" })).toBe(true)
  const [held] = useInputStore.getState().attachedFiles
  expect(held).toMatchObject({ filename: "capture.har", dataUrl: "", saveOnSend: true })
  const text = await held.file.text()
  expect(text).toContain("[REDACTED]")
  expect(text).not.toContain("secret-token")
})

test("a large notebook is held as its readable text, and a large broken HAR is refused", async () => {
  const input = useInputStore.getState()
  const source = "x".repeat(11 * 1024 * 1024)
  const notebook = { cells: [{ cell_type: "code", source, outputs: [{ data: { "image/png": "cGl4ZWxz" } }] }] }
  expect(await input.addAttachedFile(new File([JSON.stringify(notebook)], "notes.ipynb"))).toBe(true)
  const [held] = useInputStore.getState().attachedFiles
  expect(held).toMatchObject({ dataUrl: "", saveOnSend: true })
  expect(await held.file.text()).not.toContain("cGl4ZWxz")
  expect(await input.addAttachedFile(new File([source], "broken.har"))).toBe(false)
  expect(useInputStore.getState().attachedFiles).toHaveLength(1)
})

test("a TypeScript file the browser calls video still attaches as text", async () => {
  await useInputStore.getState().addAttachedFile(new File(["export const a = 1\n"], "a.ts", { type: "video/mp2t" }))
  const [attached] = useInputStore.getState().attachedFiles
  expect(attached.mimeType).toBe("text/plain")
  expect(attached.saveOnSend).toBeUndefined()
})

test("large TypeScript labeled as video stays held as text even for a video model", async () => {
  const file = new File(["x".repeat(11 * 1024 * 1024)], "large.ts", { type: "video/mp2t" })
  expect(await useInputStore.getState().addAttachedFile(file)).toBe(true)
  const [attached] = useInputStore.getState().attachedFiles
  expect([attached.mimeType, attached.saveOnSend, attached.dataUrl.length]).toEqual(["text/plain", true, 0])
})
