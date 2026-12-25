# Video metadata and compression

## Frame selection

- Auto aims for one frame every five seconds, between six and twelve. A custom count includes pins and caps at sixteen per clip. Pins take precedence within 100 ms. Short clips can have fewer samples than requested.
- The viewer toggles the nearest pin less than 100 ms from the playhead, even at the limit. Unpin removes that frame in Pins only. Auto and custom selections keep the image as an ordinary sample so the chosen count and other timestamps stay intact.
- A `timeupdate` interval can span the entire pin window. While a selection has pins, video frame callbacks also update the button on entry and exit. Browsers without those callbacks still use player time and seek events.
- One paused decoder seeks to the requested times in sequence. Closing the picker, changing the count, cancellation and the twenty-second deadline release it. A partial batch never replaces a completed selection. Pinning reads the displayed frame directly.
- Automatic draft selections use the local file, serialize across clips and release the decoder before the next clip starts. The viewer and outgoing message use the same JPEGs. The main player never seeks for automatic extraction.
- A seek can complete before the decoded image reaches the canvas. Check alpha on a fresh transparent canvas before JPEG encoding, which would flatten missing pixels to black. Opaque black is a valid frame. A missed draw gets two more attempts at the same timestamp on video presentation or a short deadline, then the whole batch fails.
- A transparent draw qualifies for server review only when the same canvas returns the exact opaque control pixel. Canvas denial, modified readback, encrypted playback and missing decoder data fail closed. The browser never relaxes its privacy settings or switches decoders on its own.
- After explicit upload, the picker keeps local playback. New pins and sample grids request JPEGs from the same temporary source. Preserve the requested playhead time alongside the resolved presentation timestamp so the same control can unpin a long frame. Deduplicate by presentation time. Unpin, remove and clear need no request. Only a complete response replaces the previous selection.
- Send fractional milliseconds for a server pin. Count whole frame steps and half-second steps from one paused origin. Adding and subtracting half a second from a fractional frame time can otherwise move a pin just before the frame boundary. Round only the local staged seek up to a whole microsecond and retain the exact target while the player reports the same readback. A scrub, playback, a changed clip or rate, or reaching a boundary starts a fresh sequence. The label remains an integer millisecond. The picker waits for the matching attachment ID and browser file to finish review before taking a copy of its selection.
- A frame step uses the container rate when available and observed playback timing otherwise. A variable-rate track can have different intervals from the average. Without timing information, the half-second controls and native scrubber still work.
- Frame images are JPEGs up to 1280 pixels on the long edge. Each path note identifies the group in its JPEG filenames so the transcript can match reordered and compacted images without relying on a unique video basename.

## Video narration

The composer offers transcription for local clips with a detected audio
track and a configured dictation model. The worker decodes only the primary
audio track. It downsamples and mixes to the dictation protocol's mono
16 kHz PCM16 format. A 60-second extraction deadline bounds decoder stalls.
Clips run sequentially. No socket opens until a whole recording is ready.
The worker transfers up to 28,800,000 bytes of PCM in one-second buffers.
Only the current upload window needs base64. Release the buffers before
waiting for the final transcript.

The 15-minute limit is 14,400,000 samples per clip. Count decoded frames
even if duration is absent or wrong. Reject the whole transcript on overflow,
except for codec padding where the video timeline and audio track timing
agree. Compare Opus timing in microseconds so the muxer's millisecond
rounding survives floating-point arithmetic at 900 seconds. Never send more
than the sample limit. Audio extraction and speech failures leave the video
on its usual delivery path.

## Ownership

The browser probe reads a local Blob. Sync owns delivery, path notes and restoration.

Compression selects a size target and re-encodes a local file. The composer
owns the choice, cancellation and attachment. Web, desktop and hosted mobile
share this path. Capacitor can use it when the host supplies a local `File`
and supports workers and WebCodecs. VS Code gets no offer: its webview cannot
start a worker from an extension resource URL. Capacitor uses `VideoTranscode`
with the same request, progress callback and abort signal
in place of the browser worker. Native share intake and sending do not start
compression.

## Invariants

### Metadata

- The original byte count survives every probe outcome. Unknown fields stay absent.
- Read at most 128 KiB of header and 512 KiB of MP4 movie data. Skip the media payload by box length. Stop WebM parsing before frame data.
- Browser and container reads run together with a one-second deadline. Release the object URL on completion, error and timeout. A failed probe never prevents Send.

### Compression

The composer checks for `Worker`, `VideoEncoder` and `VideoDecoder` before
offering browser compression. If any is missing, normal intake attaches the
original or reports the saved attachment limit. Text that the browser labels
as video, such as a TypeScript file, also takes normal intake. A native transcoder needs
none of these browser APIs.

When compression is available, the composer offers 1080p or cancellation
above the saved attachment ceiling (100 MiB). Above 20 MiB through 100 MiB,
it offers 720p and keeps the original as an option only when Send would
deliver video to the model directly. `isDirectVideoModel` and
`MAX_DIRECT_VIDEO_BYTES` in `sync/model-attachment-paths.ts` decide both the
offer and the delivery. The composer passes the limit in, so the worker never
imports sync or its stores.

On the local desktop a file with a native path attaches as a path without an
upload, so above 100 MiB it gets no offer. The direct model limit still
applies to it: from 20 MiB through 100 MiB it gets the same choice as
elsewhere, and the original attaches as a path.

Capacitor share sheets pass movie metadata to the composer and keep the
original on disk. The encoder takes a random name from the pending share.
HTML picks expose no native URL, so the adapter stages one 256 KiB slice
at a time after consent. The shell enforces a 1 GiB input ceiling. Android
uses Media3 Transformer, iOS uses AVAssetExportSession. Both write an MP4
to disk. Only a bounded result or chosen original becomes an attachment
through Capacitor's local file handler. These requests stay on the shell's
origin and carry no runtime credentials. iOS reads 2 MiB ranges because its
scheme handler otherwise loads the whole resource in one operation.
Abort releases the job. The share
stays alive until every choice and attachment read settles.

Each accepted browser compression gets a dedicated worker.
The worker loads Mediabunny on demand, reads the local file and transcodes
the primary tracks at up to 30 fps. It uses AVC/MP4 with AAC when available,
or VP9/WebM with Opus. Silent clips need no audio encoder. The worker drops
container tags and clears the track names and language codes that Mediabunny
copies separately. Progress reports the pass, fraction and muxed bytes.

The first pass budgets 85% of the limit and reserves 80 kbps for mono
audio when present. Clips that would need less than 400 kbps for video
must be trimmed. On overshoot, the worker retries once at a lower rate
if the floor allows it. Both the worker and the caller enforce the byte
ceiling. Completion, failure and cancellation terminate the worker. An
unreadable container, an undecodable track or a missing duration reports
`decode`. An unexpected error reports `failed`.

## Decisions

### Why read container headers alongside browser metadata

The browser reports display dimensions and duration but can lack track details or codec support. MP4 sample count divided by track duration gives an average even for variable frame rates. A 90 kHz clock alone says nothing about frame rate. WebM supplies frame timing only when the video track declares a default frame duration.

### Why audio and codec checks wait for Compress

Silent clips work on browsers with video support alone. The worker reads the
tracks to decide which codecs the clip needs, so picking a file loads no
Mediabunny code and starts no worker.

### Why WebM is the fallback for clips with sound

Some browsers can decode AAC but cannot encode it. Choosing VP9 and Opus
together keeps the sound and gives the browser a supported container for
both tracks. A source track the browser cannot decode stops the job.
