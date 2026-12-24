import AVFoundation
import Capacitor
import Foundation

/// The share inbox owns shared sources. Each job owns only its picker copy and
/// export. A serial queue arbitrates cancellation, export completion and cleanup.
@objc(VideoTranscodePlugin)
public class VideoTranscodePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VideoTranscodePlugin"
    public let jsName = "VideoTranscode"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "begin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "append", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compress", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
    ]

    weak var shares: SharedFilesPlugin?
    private let queue = DispatchQueue(label: "com.openchamber.app.video", qos: .userInitiated)
    private let cache = FileManager.default.temporaryDirectory.appendingPathComponent("oc-video", isDirectory: true)
    private var jobs: [String: Job] = [:]

    private final class Job {
        let input: URL
        let size: Int
        let ownsInput: Bool
        var written = 0
        var session: AVAssetExportSession?
        var timer: DispatchSourceTimer?
        var pending: CAPPluginCall?
        var output: URL?

        init(input: URL, size: Int, ownsInput: Bool) {
            self.input = input
            self.size = size
            self.ownsInput = ownsInput
        }

        func release() {
            timer?.cancel()
            session?.cancelExport()
            pending?.resolve(["error": "failed"])
            pending = nil
            if let output { try? FileManager.default.removeItem(at: output) }
            if ownsInput { try? FileManager.default.removeItem(at: input) }
        }
    }

    override public func load() {
        queue.async { [cache] in
            try? FileManager.default.removeItem(at: cache)
            try? FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        }
    }

    deinit {
        for job in jobs.values { job.release() }
    }

    @objc func begin(_ call: CAPPluginCall) {
        queue.async {
            guard let id = call.getString("id"), UUID(uuidString: id) != nil, self.jobs[id] == nil,
                  self.jobs.count < 2, let size = call.getInt("size"), size > 0, Int64(size) <= ShareLimits.maxVideoBytes else {
                call.reject("Invalid video job")
                return
            }
            if let source = call.getString("source") {
                guard let input = self.shares?.pendingVideo(named: source),
                      (try? input.resourceValues(forKeys: [.fileSizeKey]))?.fileSize == size else {
                    call.reject("Missing video")
                    return
                }
                self.jobs[id] = Job(input: input, size: size, ownsInput: false)
            } else {
                let input = self.cache.appendingPathComponent(UUID().uuidString + ".mov")
                guard FileManager.default.createFile(atPath: input.path, contents: nil) else {
                    call.reject("Video storage unavailable")
                    return
                }
                self.jobs[id] = Job(input: input, size: size, ownsInput: true)
            }
            call.resolve()
        }
    }

    @objc func append(_ call: CAPPluginCall) {
        queue.async {
            guard let id = call.getString("id"), let job = self.jobs[id], job.ownsInput, job.session == nil,
                  let chunk = call.getString("chunk"), chunk.utf16.count <= 256 * 1024,
                  chunk.utf16.count <= job.size - job.written, chunk.utf16.allSatisfy({ $0 <= 255 }) else {
                call.reject("Invalid video chunk")
                return
            }
            do {
                let file = try FileHandle(forWritingTo: job.input)
                defer { try? file.close() }
                try file.seekToEnd()
                let bytes = Data(chunk.utf16.map { UInt8($0) })
                try file.write(contentsOf: bytes)
                job.written += bytes.count
                call.resolve()
            } catch {
                call.reject("Video storage unavailable")
            }
        }
    }

    @objc func compress(_ call: CAPPluginCall) {
        queue.async {
            guard let id = call.getString("id"), let job = self.jobs[id], job.session == nil,
                  !job.ownsInput || job.written == job.size, let limit = call.getInt("targetBytes"),
                  limit == 20 * 1024 * 1024 || limit == 100 * 1024 * 1024 else {
                call.reject("Invalid video job")
                return
            }
            let asset = AVURLAsset(url: job.input)
            let duration = asset.duration.seconds
            guard duration.isFinite, duration > 0, !asset.tracks(withMediaType: .video).isEmpty else {
                call.resolve(["error": "decode"])
                return
            }
            let audio = asset.tracks(withMediaType: .audio).isEmpty ? 0.0 : 80_000.0
            guard 0.85 * Double(limit) * 8 / duration - audio >= 400_000 else {
                call.resolve(["error": "tooLong"])
                return
            }
            job.pending = call
            self.encode(id: id, job: job, asset: asset, limit: limit, retry: false)
        }
    }

    private func encode(id: String, job: Job, asset: AVAsset, limit: Int, retry: Bool) {
        let direct = limit == 20 * 1024 * 1024
        let preset = retry
            ? (direct ? AVAssetExportPreset960x540 : AVAssetExportPreset1280x720)
            : (direct ? AVAssetExportPreset1280x720 : AVAssetExportPreset1920x1080)
        guard let session = AVAssetExportSession(asset: asset, presetName: preset),
              session.supportedFileTypes.contains(.mp4) else {
            job.pending?.resolve(["error": "unsupported"])
            job.pending = nil
            return
        }
        let output = cache.appendingPathComponent(UUID().uuidString + ".mp4")
        session.outputURL = output
        session.outputFileType = .mp4
        session.fileLengthLimit = Int64(limit)
        session.metadata = []
        session.metadataItemFilter = AVMetadataItemFilter.forSharing()
        if let track = asset.tracks(withMediaType: .video).first, track.nominalFrameRate > 30 {
            let composition = AVMutableVideoComposition(propertiesOf: asset)
            composition.frameDuration = CMTime(value: 1, timescale: 30)
            session.videoComposition = composition
        }
        job.output = output
        job.session = session
        let timer = DispatchSource.makeTimerSource(queue: queue)
        job.timer = timer
        timer.schedule(deadline: .now(), repeating: .milliseconds(200))
        timer.setEventHandler { [weak self] in
            guard let self, self.jobs[id]?.session === session,
                  let bridgeQueue = (self.bridge as? CapacitorBridge)?.dispatchQueue else { return }
            let fraction = min(0.99, Double(session.progress))
            bridgeQueue.async { self.notifyListeners("progress", data: ["id": id, "fraction": fraction, "retry": retry]) }
        }
        timer.resume()
        session.exportAsynchronously { [weak self] in
            guard let self else { return }
            self.queue.async {
                timer.cancel()
                guard let current = self.jobs[id], current.session === session, let call = current.pending else {
                    try? FileManager.default.removeItem(at: output)
                    return
                }
                let bytes = (try? output.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
                // A file length limit can stop an export early. Never attach a truncated movie.
                let exported = AVURLAsset(url: output)
                let complete = session.status == .completed && bytes > 0
                    && exported.duration.seconds + 0.1 >= asset.duration.seconds
                    && !exported.tracks(withMediaType: .video).isEmpty
                    && (asset.tracks(withMediaType: .audio).isEmpty || !exported.tracks(withMediaType: .audio).isEmpty)
                if complete && bytes <= limit {
                    current.pending = nil
                    call.resolve(["path": output.path, "size": bytes])
                    return
                }
                try? FileManager.default.removeItem(at: output)
                if !retry {
                    self.encode(id: id, job: current, asset: asset, limit: limit, retry: true)
                } else {
                    current.pending = nil
                    call.resolve(["error": bytes >= limit || session.status == .completed ? "tooLarge" : "decode"])
                }
            }
        }
    }

    @objc func release(_ call: CAPPluginCall) {
        queue.async {
            if let id = call.getString("id") { self.jobs.removeValue(forKey: id)?.release() }
            call.resolve()
        }
    }
}
