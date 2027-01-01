import AVFoundation
import Accelerate
import CoreImage
import ImageIO
import UniformTypeIdentifiers

// The same choice drives native dialogs, progress messages and the local web view.
func motifText(_ zh: String, _ en: String) -> String {
    UserDefaults.standard.string(forKey: "motifLanguage") == "en" ? en : zh
}

struct Issue: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct Source {
    let url: URL, id: String
    let duration: Double, fps: Double
    let width: Int, height: Int
    // Track changes to the source even when its file name and byte count are unchanged.
    let revision: String
    var isCurrent: Bool { Self.version(url) == revision }
    private static func version(_ url: URL) -> String? {
        var data = stat()
        guard stat(url.path, &data) == 0 else { return nil }
        return
            "\(data.st_dev)/\(data.st_ino)/\(data.st_size)/\(data.st_mtimespec.tv_sec)/\(data.st_mtimespec.tv_nsec)/\(data.st_ctimespec.tv_sec)/\(data.st_ctimespec.tv_nsec)"
    }
    // Do not resolve external tracks embedded in a local movie.
    static func asset(_ url: URL) -> AVURLAsset {
        AVURLAsset(
            url: url,
            options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
    }
    // Only these names are valid for the packaged color example.
    static let takeFiles = Dictionary(
        uniqueKeysWithValues: (1...12).map {
            (String(format: "take%02d", $0), String(format: "Take %02d.mp4", $0))
        })
    static func takeURL(_ name: String, in root: URL) -> URL {
        root.appendingPathComponent("Motif Takes").appendingPathComponent(name)
    }
    var demo: Bool { id == "demo" }
    var colorExample: Bool { Self.takeFiles[id] != nil }
    var name: String {
        demo ? motifText("SO-101 · 机械臂抓取", "SO-101 · Robot pick and place") : url.lastPathComponent
    }
    var mediaURL: String { "motif://media/\(id).\(url.pathExtension.lowercased())" }

    // A placeholder can change its revision as iCloud materializes it.
    // Capture the revision only after that transfer is complete.
    static func prepare(_ url: URL, token: Cancellation) throws {
        var info = stat()
        func offline() -> Bool {
            stat(url.path, &info) == 0 && info.st_flags & UInt32(SF_DATALESS) != 0
        }
        guard offline() else { return }
        let manager = FileManager.default
        let unavailable = Issue(
            motifText(
                "「\(url.lastPathComponent)」尚未下载。请在访达中确认下载完成后重试。",
                "“\(url.lastPathComponent)” isn't local yet. Check the download in Finder, then try again."))
        guard manager.isUbiquitousItem(at: url) else { throw unavailable }
        do { try manager.startDownloadingUbiquitousItem(at: url) } catch { throw unavailable }
        let deadline = ProcessInfo.processInfo.systemUptime + 180
        while offline() {
            try token.check()
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw unavailable }
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    init(_ url: URL, sample: Bool = false) throws {
        guard url.isFileURL, let stamp = Self.version(url) else {
            throw Issue(
                motifText(
                    "无法读取「\(url.lastPathComponent)」，请检查文件位置和访问权限。",
                    "Cannot read “\(url.lastPathComponent)”. Check its location and permissions."))
        }
        revision = stamp
        let asset = Self.asset(url)
        guard let track = asset.tracks(withMediaType: .video).first, asset.isPlayable,
            asset.duration.seconds.isFinite, asset.duration.seconds >= 0.4
        else {
            throw Issue(
                motifText(
                    "无法打开「\(url.lastPathComponent)」。请选择至少 0.4 秒的可播放视频。",
                    "Cannot open “\(url.lastPathComponent)”. Choose a playable video at least 0.4 seconds long."
                ))
        }
        self.url = url
        if sample {
            id = Self.takeFiles.first { $0.value == url.lastPathComponent }?.key ?? "demo"
        } else {
            id = UUID().uuidString
        }
        duration = asset.duration.seconds
        let size = track.naturalSize.applying(track.preferredTransform)
        width = Int(abs(size.width).rounded())
        height = Int(abs(size.height).rounded())
        let rate = Double(track.nominalFrameRate)
        fps = rate.isFinite && rate > 0 ? rate : 30
    }

    var json: [String: Any] {
        [
            "id": id, "name": name, "src": mediaURL, "duration": duration, "width": width, "height": height,
            "fps": fps, "demo": demo, "colorExample": colorExample,
        ]
    }

    // Use the same half-open media interval for the trim preview and the writer.
    func interval(_ start: Double, _ end: Double, track: AVAssetTrack) -> CMTimeRange {
        let base = max(1, track.naturalTimeScale)
        let scale = base * max(1, 600_000_000 / base)
        func time(_ seconds: Double) -> CMTime {
            CMTime(value: Int64((seconds * Double(scale)).rounded()), timescale: scale)
        }
        return CMTimeRange(start: time(start), end: time(min(end, duration)))
    }

    // A nominal frame rate cannot tell us where a variable-rate recording cuts.
    // Read compressed timestamps around both ends; decode only the two stills.
    func boundaryTimes(start: Double, end: Double) -> [CMTime] {
        guard isCurrent, start >= 0, end <= duration + 0.001, start < end else { return [] }
        let asset = Self.asset(url)
        guard let track = asset.tracks(withMediaType: .video).first else { return [] }
        let span = interval(start, end, track: track)
        func edge(_ first: Bool) -> CMTime? {
            var width = CMTime(seconds: 0.6, preferredTimescale: 60000)
            while true {
                guard let reader = try? AVAssetReader(asset: asset) else { return nil }
                defer { reader.cancelReading() }
                let out = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
                out.alwaysCopiesSampleData = false
                guard reader.canAdd(out) else { return nil }
                reader.add(out)
                let lo = first ? span.start : max(span.start, span.end - width)
                let hi = first ? min(span.end, span.start + width) : span.end
                let lead = CMTime(value: 1, timescale: 4)
                reader.timeRange = CMTimeRange(
                    start: max(.zero, lo - lead), end: min(asset.duration, hi + lead))
                guard reader.startReading() else { return nil }
                var best: CMTime?
                while let sample = out.copyNextSampleBuffer() {
                    guard sample.numSamples > 0 else { continue }
                    let t = sample.outputPresentationTimeStamp
                    guard t.isNumeric, t >= lo, t < hi else { continue }
                    if let old = best { best = first ? min(t, old) : max(t, old) } else { best = t }
                }
                if let best { return best }
                if width >= span.duration || reader.status == .failed { return nil }
                width = CMTimeMultiply(width, multiplier: 4)
            }
        }
        guard let lo = edge(true), let hi = edge(false), lo <= hi else { return [] }
        return [lo, hi]
    }

    func boundaries(start: Double, end: Double) -> [String] {
        let images = photos(at: boundaryTimes(start: start, end: end), size: 480, exact: true)
        return images.contains("") ? [] : images
    }

    func photos(_ times: [Double], size: Int, exact: Bool = false) -> [String] {
        let samples = times.map { time in
            CMTime(seconds: max(0, min(duration - min(0.5 / fps, 0.04), time)), preferredTimescale: 60000)
        }
        return photos(at: samples, size: size, exact: exact)
    }

    private func photos(at times: [CMTime], size: Int, exact: Bool) -> [String] {
        let g = AVAssetImageGenerator(asset: Self.asset(url))
        g.appliesPreferredTrackTransform = true
        g.maximumSize = CGSize(width: size, height: size)
        g.requestedTimeToleranceBefore = exact ? .zero : CMTime(seconds: 0.12, preferredTimescale: 600)
        g.requestedTimeToleranceAfter = g.requestedTimeToleranceBefore
        return times.map { t in
            autoreleasepool {
                guard let cg = try? g.copyCGImage(at: t, actualTime: nil) else { return "" }
                let data = NSMutableData()
                guard
                    let dest = CGImageDestinationCreateWithData(
                        data, UTType.jpeg.identifier as CFString, 1, nil)
                else { return "" }
                CGImageDestinationAddImage(
                    dest, cg, [kCGImageDestinationLossyCompressionQuality: exact ? 0.94 : 0.76] as CFDictionary)
                guard CGImageDestinationFinalize(dest) else { return "" }
                return "data:image/jpeg;base64," + (data as Data).base64EncodedString()
            }
        }
    }
}

final class Cancellation {
    private var flag = false
    private let lock = NSLock()
    func cancel() {
        lock.lock()
        flag = true
        lock.unlock()
    }
    func check() throws {
        lock.lock()
        defer { lock.unlock() }
        if flag { throw Issue(motifText("已取消", "Canceled")) }
    }
}

// Keep the intent of an automatic reference across a repeat search and a
// workspace round-trip. Moving its handles creates a new, precise time range.
enum ReferenceKind: String, Codable { case take, repetition }

struct Hit {
    let id: String, start: Double, end: Double
    var score: Float
    var phase: [Float]? = nil
    var crossScene = false
    var kind: ReferenceKind? = nil

    static func validPhase(_ values: [Float]?) -> Bool {
        guard let values else { return true }
        return values.count == 33 && values.first == 0 && values.last == 1
            && zip(values, values.dropFirst()).allSatisfy { $0.isFinite && $0 <= $1 }
    }
    var json: [String: Any] {
        var row: [String: Any] = ["id": id, "start": start, "end": end, "score": Int(score.rounded())]
        if let phase { row["phase"] = phase }
        if crossScene { row["crossScene"] = true }
        if let kind { row["kind"] = kind.rawValue }
        return row
    }
    func overlap(_ other: Hit) -> Double {
        guard id == other.id else { return 0 }
        return max(0, min(end, other.end) - max(start, other.start)) / min(end - start, other.end - other.start)
    }
}

struct Film {
    let source: Source
    let step: Double
    let features: [Float]
    static let dims = FeatureEngine.dimension
    var count: Int { features.count / Film.dims }

    static func scan(
        _ source: Source, step: Double, engine: FeatureEngine, token: Cancellation,
        progress: (Double) -> Void
    ) throws -> Film {
        let asset = Source.asset(source.url)
        guard let track = asset.tracks(withMediaType: .video).first else {
            throw Issue(motifText("找不到画面轨道", "No video track found."))
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(
            track: track,
            outputSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
            ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else {
            throw Issue(motifText("系统不支持解码这个视频", "This Mac cannot decode the video."))
        }
        reader.add(output)
        guard reader.startReading() else {
            throw reader.error ?? Issue(motifText("读取视频失败", "Could not read the video."))
        }
        defer { reader.cancelReading() }
        // AVFoundation stores this matrix in display coordinates (Y down).
        // Applying it in Core Image (Y up) requires conjugating the Y axis.
        let t = track.preferredTransform
        let transform = CGAffineTransform(a: t.a, b: -t.b, c: -t.c, d: t.d, tx: 0, ty: 0)
        let ctx = CIContext(options: [.cacheIntermediates: false])
        let n = Int(ceil(source.duration / step))
        var features = [Float]()
        features.reserveCapacity(n * dims)
        var index = 0
        var lastTime = -1.0
        var lastFrame = [Float]()
        func append(_ frame: [Float], before end: Double) throws {
            while index < n && Double(index) * step < end {
                if index.isMultiple(of: 64) { try token.check() }
                features.append(contentsOf: frame)
                index += 1
            }
        }
        while index < n {
            try token.check()
            let more: Bool = try autoreleasepool {
                guard let sample = output.copyNextSampleBuffer() else { return false }
                let time = CMSampleBufferGetPresentationTimeStamp(sample).seconds
                guard time.isFinite else { return true }
                let duration = CMSampleBufferGetDuration(sample).seconds
                let held = duration.isFinite && duration > step ? duration : 0
                // Preserve nearest-frame sampling for ordinary video. A frame
                // held for multiple intervals (low FPS or VFR) stays visible
                // until its end rather than advancing to the next frame early.
                let until = held > 0 ? time + held - 1e-8 : time + 0.5 / source.fps + 1e-8
                if until <= Double(index) * step { return true }
                if !lastFrame.isEmpty && time - Double(index) * step > step {
                    try append(lastFrame, before: time - 1e-8)
                    if index >= n { return false }
                }
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { return true }
                let im = CIImage(cvPixelBuffer: buffer).transformed(by: transform)
                let s = min(1.0, 352 / max(im.extent.width, im.extent.height))
                let small = im.transformed(by: CGAffineTransform(scaleX: s, y: s))
                guard let cg = ctx.createCGImage(small, from: small.extent) else {
                    throw Issue(motifText("读取视频帧失败", "Could not read a video frame."))
                }
                let desc = try engine.extract(cg)
                guard desc.count == dims else {
                    throw Issue(motifText("模型输出与索引不兼容", "The model output is incompatible with this index."))
                }
                lastFrame = desc
                try append(desc, before: until)
                if time > lastTime + max(0.333, source.duration / 300) {
                    progress(time / source.duration)
                    lastTime = time
                }
                return true
            }
            if !more { break }
        }
        if reader.status == .failed {
            throw reader.error ?? Issue(motifText("视频解码中断", "Video decoding was interrupted."))
        }
        try token.check()
        guard !lastFrame.isEmpty else {
            throw Issue(motifText("「\(source.name)」能读取的画面太少", "Too few readable frames in “\(source.name)”."))
        }
        try append(lastFrame, before: .infinity)
        progress(1)
        try token.check()
        return Film(source: source, step: step, features: features)
    }
}
