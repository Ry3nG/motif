import AVFoundation
import CoreML
import Foundation

// V-JEPA 2 compares short takes whose backgrounds and objects can change.
// All inference and in-memory signature reuse happen on the library worker.
final class ActionIndex {
    private static let side = 160
    private static let plane = side * side
    private static let colors: [[Float16]] = zip([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]).map {
        mean, scale in (0...255).map { Float16((Double($0) / 255 - mean) / scale) }
    }
    private let url: URL
    private var model: MLModel?
    private var last = [String: (Double, Double, Signature)]()

    init(url: URL) { self.url = url }

    // Logits preserve relationships between actions. Compare both their
    // direction and their distribution, discounting uncertain predictions.
    struct Signature {
        let direction: [Float], density: [Float]
        let certainty: Float
        let pose: BodyMotion.Signature?
        let palette: MotionPalette

        init?(_ values: [Float], pose: BodyMotion.Signature?, palette: MotionPalette) {
            self.palette = palette
            self.pose = pose
            guard values.count == 174, values.allSatisfy(\.isFinite),
                let largest = values.max()
            else { return nil }
            let probability = values.map { expf($0 - largest) }
            certainty = 1 / probability.reduce(0, +)
            direction = Self.unit(values)
            density = Self.unit(values.map { expf(($0 - largest) / 3) })
        }

        static func dot(_ x: [Float], _ y: [Float]) -> Float {
            var s: Float = 0
            for i in x.indices { s += x[i] * y[i] }
            return s
        }
        static func unit(_ values: [Float]) -> [Float] {
            let norm = sqrtf(max(1e-8, dot(values, values)))
            return values.map { $0 / norm }
        }
        // A clear full-body take supplies position, motion range and speed.
        // Do not infer posture when either subject is only partly visible.
        func movementScore(_ other: Signature) -> Float? {
            guard let pose, let target = other.pose else { return nil }
            let distance = sqrtf(max(0, 1 - Self.dot(pose.vector, target.vector)))
            let agreement = 0.8 * (1 - distance) + 0.2 * Self.dot(direction, other.direction)
            // Pace helps separate gaits. Limit its influence when speed or
            // camera motion changes substantially between recordings.
            let pace = min(0.5, abs(logf((1 + pose.travelRate) / (1 + target.travelRate))))
            return min(98, max(0, 55 + 200 * (agreement - 0.80 + 0.20 * (0.15 - pace))))
        }
        func score(_ other: Signature) -> Float {
            guard min(certainty, other.certainty) >= 0.2 else { return 0 }
            let affinity = 0.55 * Self.dot(direction, other.direction) + 0.45 * Self.dot(density, other.density)
            return max(0, min(100, affinity * (70 + 30 * sqrtf(certainty * other.certainty))))
        }
    }

    // Sample complete tubelets, including the lead-in and recovery. Pixel
    // data is discarded immediately. A signature lives only in this workspace.
    func signature(of source: Source, start: Double, end: Double, token: Cancellation) throws -> Signature {
        try token.check()
        if let saved = last[source.id], saved.0 == start, saved.1 == end { return saved.2 }
        guard start >= 0, end > start, end <= source.duration + 0.001, source.isCurrent else {
            throw Issue(motifText("请重新打开视频。", "Reopen the source video."))
        }
        if model == nil {
            let config = MLModelConfiguration()
            config.computeUnits = .cpuAndGPU
            model = try MLModel(contentsOf: url, configuration: config)
        }
        let frames = try MLMultiArray(shape: [8, 6, 160, 160], dataType: .float16)
        let pixels = frames.dataPointer.bindMemory(to: Float16.self, capacity: frames.count)
        let reader = AVAssetImageGenerator(asset: Source.asset(source.url))
        reader.appliesPreferredTrackTransform = true
        reader.maximumSize = CGSize(width: 352, height: 352)
        reader.requestedTimeToleranceAfter = .zero
        reader.requestedTimeToleranceBefore = .zero
        let side = Self.side
        let area = Self.plane
        guard
            let context = CGContext(
                data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ), let bytes = context.data?.assumingMemoryBound(to: UInt8.self)
        else {
            throw Issue(motifText("无法读取视频画面。", "Could not read the video frames."))
        }
        context.interpolationQuality = .high
        var body = BodyMotion()
        for i in 0..<16 {
            try token.check()
            try autoreleasepool {
                let t = start + (Double(i) + 0.5) * (end - start) / 16
                let time = CMTime(seconds: t, preferredTimescale: 600000)
                let frame = try reader.copyCGImage(at: time, actualTime: nil)
                body.sample(frame)
                context.draw(frame, in: CGRect(x: 0, y: 0, width: side, height: side))
                for c in 0..<3 {
                    let colors = Self.colors[c]
                    let offset = (3 * i + c) * area
                    for j in 0..<area {
                        pixels[offset + j] = colors[Int(bytes[j * 4 + c])]
                    }
                }
            }
        }
        try token.check()
        let input = try MLDictionaryFeatureProvider(dictionary: ["frames": frames])
        guard let result = try model?.prediction(from: input).featureValue(for: "actions")?.multiArrayValue,
            result.count == 174,
            let value = Signature(
                (0..<result.count).map { result[$0].floatValue }, pose: body.signature(duration: end - start),
                palette: MotionPalette.capture(pixels, plane: area))
        else {
            throw Issue(motifText("无法匹配跨场景动作。", "Could not compare actions across scenes."))
        }
        try token.check()
        last[source.id] = (start, end, value)
        return value
    }
}

extension Film {
    // A small temporal mean of the full grid distinguishes a new view from
    // the same workspace with a different object. Keep geometry in charge there.
    func layout() -> [Float] {
        var values = [Float](repeating: 0, count: Film.dims)
        for i in 0..<8 {
            let start = ((2 * i + 1) * count / 16) * Film.dims
            for j in values.indices { values[j] += features[start + j] }
        }
        return ActionIndex.Signature.unit(values)
    }

    func mainAction() -> Hit? {
        var bounds = [Float](repeating: 0, count: 2)
        if motif_take(features, Int32(count), source.duration / step, &bounds) > 0 {
            return Hit(
                id: source.id, start: Double(bounds[0]) * step,
                end: min(source.duration, Double(bounds[1]) * step), score: 100)
        }
        return nil
    }
}
