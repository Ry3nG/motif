import Vision

/// A transient summary of one performer. Ignore ambiguous frames. No
/// landmarks or identifiers are included in disk indexes or handoff pages.
struct BodyMotion {
    private typealias Point = SIMD2<Float>
    private static let joints: [VNHumanBodyPoseObservation.JointName] = [
        .neck, .root, .leftShoulder, .rightShoulder, .leftElbow, .rightElbow,
        .leftWrist, .rightWrist, .leftHip, .rightHip, .leftKnee, .rightKnee,
        .leftAnkle, .rightAnkle,
    ]
    private let request = VNDetectHumanBodyPoseRequest()
    private var frames = [[Point?]]()

    mutating func sample(_ image: CGImage) {
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        let pose: [VNHumanBodyPoseObservation.JointName: VNRecognizedPoint]?
        do {
            try handler.perform([request])
            pose = request.results?.count == 1 ? try request.results?.first?.recognizedPoints(.all) : nil
        } catch { pose = nil }
        let aspect = Float(image.width) / Float(image.height)
        frames.append(
            Self.joints.map { joint -> Point? in
                guard let point = pose?[joint], point.confidence >= 0.12 else { return nil }
                return Point(Float(point.location.x) * aspect, Float(point.location.y))
            })
    }

    // Interpolate gaps between observations. Missing ends hold the nearest pose.
    private func track(_ joint: Int, fallback: [Point]) -> [Point] {
        let valid = frames.indices.filter { frames[$0][joint] != nil }
        guard let first = valid.first else { return fallback }
        var positions = [Point](repeating: frames[first][joint]!, count: frames.count)
        var a = first
        for b in valid.dropFirst() {
            for i in (a + 1)...b {
                let mix = Float(i - a) / Float(b - a)
                positions[i] = positions[a] * (1 - mix) + frames[b][joint]! * mix
            }
            a = b
        }
        for i in (a + 1)..<frames.count { positions[i] = positions[a] }
        return positions
    }

    struct Signature {
        let vector: [Float]
        let travelRate: Float
    }

    func signature(duration: Double) -> Signature? {
        let good = frames.indices.filter { i in
            let samples = frames[i]
            return samples[0] != nil && samples[1] != nil && samples[10...13].compactMap { $0 }.count >= 2
        }
        guard good.count >= 4, frames.count == 16 else { return nil }
        let scale = good.map { i -> Float in
            let v = frames[i][0]! - frames[i][1]!
            return hypotf(v.x, v.y)
        }.sorted()
        let torso = scale[scale.count / 2]
        guard torso > 0.055 else { return nil }
        let hips = track(1, fallback: [])
        let seconds = Float(duration)
        var vector = [Float]()
        // Torso-relative levels, range of motion and rate. Averaging the two
        // sides tolerates mirrored cameras without reversing time.
        for joint in stride(from: 2, to: Self.joints.count, by: 2) {
            let left = track(joint, fallback: hips)
            let right = track(joint + 1, fallback: hips)
            let path = frames.indices.map { i -> Point in
                let a = left[i] - hips[i]
                let b = right[i] - hips[i]
                return Point(abs(a.x) + abs(b.x), a.y + b.y) / (2 * torso)
            }
            for axis in 0...1 {
                let y = path.map { max(-3, min(3, $0[axis])) }
                let mean = y.reduce(0, +) / 16
                var variance: Float = 0
                var speed: Float = 0
                for i in y.indices {
                    let v = y[i] - mean
                    variance += v * v
                    if i >= 2 { speed += abs(y[i] - y[i - 2]) }
                }
                vector += [mean, sqrtf(variance / 16), speed * 8 / (14 * seconds)]
            }
        }
        var travel = Point.zero
        for (a, b) in zip(good, good.dropFirst()) {
            let step = hips[b] - hips[a]
            travel += Point(abs(step.x), abs(step.y))
        }
        let v = hips[good.last!] - hips[good.first!]
        for distance in [hypotf(v.x, v.y), travel.x, travel.y] {
            let speed = distance * 16 / (torso * seconds * Float(good.count))
            vector.append(0.7 * min(speed, 4))
        }
        // A least-squares slope is less sensitive than two endpoints to
        // a partial first step or an occluded final frame.
        let center = Float(good.reduce(0, +)) / Float(good.count)
        var movement: Float = 0
        var time: Float = 0
        for i in good {
            let t = Float(i) - center
            movement += t * hips[i].x
            time += t * t
        }
        let rate = abs(movement / time) * 16 / (torso * seconds)
        return Signature(vector: ActionIndex.Signature.unit(vector), travelRate: rate)
    }
}
