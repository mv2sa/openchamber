# Private video frame extraction

The composer owns the decision to offer extraction, the per-clip consent and the selected JPEGs. These routes accept an explicit upload and never fetch a caller's path or URL. They do not create a session, send a prompt, extract audio or contact a provider.

## Access and lifetime

`setupBaseRoutes` installs `/api/video-frames` behind the API authentication gate and before machine, space and OpenCode forwarding. A direct web UI session or a verified browser or mobile client can use a ready, locally managed web server sharing the OpenCode filesystem. Passwordless cookies, open-issued clients, desktop, tunnels, relay, isolated spaces, remote directories, WSL and external or shared OpenCode services cannot authorize extraction. An explicit bearer takes precedence over any cookie. A UI session is identified by a digest of its verified cookie. No credential or media path goes into a URL.

`GET /capability` checks that both tools start in the sandbox and support seekable descriptor input. The runtime ID is specific to the managed process. The client repeats that ID, draft ID, clip ID, exact directory and original session ID on every operation. An unsent draft supplies a null session ID. The opaque stage ID is useful only with that original scope and the authenticated owner. The source, index and references live for at most 30 minutes from the start of the upload. They cannot be restored from draft or queue storage.

`POST /stage` streams one octet-stream body of at most 100 MiB. The `X-OpenChamber-Video` header contains percent-encoded JSON with the scope, filename and byte count. The server unlinks the private file before writing the first byte. Only its open descriptor keeps it alive, including across seeks. A failed request, interrupted upload or disconnected initial extraction closes the descriptor. `POST /release` retires the stage and cancels outstanding work. Expiry, server shutdown and a change of managed process do the same. No persistent cleanup list is needed after a crash.

## Frame selection

The initial response and `POST /extract` supply JPEG data URLs. The latter takes 1 to 16 finite timestamps in `timesMs`, including fractional milliseconds from the playhead. Each result echoes the target in `requestedMs`. The integer `ms` label is the first whole millisecond displaying the selected picture. Selecting a label again seeks inside that same picture.

The lookup compares the unrounded target with the source presentation time. The server subtracts the origin in integer time-base units before converting to fractional milliseconds. When FFprobe's microsecond container start matches the rounded video start, the exact stream start supplies the origin. This preserves fractional boundaries on videos starting away from zero. The comparison allows two machine epsilons relative to the target for floating-point division and conversion from seconds. A pin just before a boundary still returns the previous frame. Targets before or after the video track use its first or last picture. Negative audio preroll does not shift the video grid. The grid ends at the last video picture even when audio continues. Repeated targets preserve request order. A failed pin or resample leaves the original stage usable.

The probe sorts video packets by presentation time, skips discarded packets and rejects missing or ambiguous timestamps and signaled encryption. An input seek starts just before the requested picture. FFmpeg then selects the exact source PTS with `-copyts`, since a decimal seek alone can advance to the next picture on variable-rate video. FFmpeg applies the display matrix before scaling to at most 1280 pixels on the long edge. Black is a valid picture. The client sends the reviewed JPEG bytes, so commit needs no extraction pass.

## Resource bounds

The supported host uses unprivileged Linux, trusted system FFmpeg and FFprobe binaries, `prlimit` and Bubblewrap. Each invocation checks the installation, starts with an empty environment and runs in a private network and PID namespace with a read-only root. Only system libraries and the tool are mounted. The decoder receives a fresh read-only descriptor on standard input and can use only the `fd` input protocol. Demuxers and codecs are allowlisted. MOV-family and Matroska/WebM inputs may contain common audio tracks for probing. Output maps the first real video stream only. Missing isolation or unsupported input fails closed.

At most 16 sources and 2 concurrent upload, extraction or commit operations are admitted. Capability probes share a single in-flight check. Each process has 1 GiB address space, 12 CPU seconds, 64 file descriptors and no core dump. Media work has a 45 second deadline within a 120 second upload deadline. The index is limited to 4 MiB and 36,000 packets. JPEGs are limited to 2 MiB each and 10 MiB of data URLs per response. Decoder diagnostics and user metadata stay out of error responses.

## First Send and retries

`POST /commit` takes the original scope, stage ID and `confirmedSessionId`. The managed host must confirm that exact session ID and location, and the directory must pass OpenCode trust checks. A prepared No project directory alone authorizes nothing. A new draft needs a session created since staging. The first confirmed session binds subsequent retries, even after a failed write. Existing sessions are checked at upload and again at commit.

The server copies the original into a fresh private folder under the managed server's `paths.tmp/openchamber`, checks the session again and rolls back a failed confirmation. The response contains the saved path. Concurrent mutations of a stage return `busy`. A lost acknowledgment can be retried with the same reference until release or expiry. A retry verifies the saved file identity and returns the same path. Changing the destination or replacing the file fails. Released and expired stages leave the committed file under the normal OpenCode temp-file lifetime. The server does not promise retry recovery across a process restart.
