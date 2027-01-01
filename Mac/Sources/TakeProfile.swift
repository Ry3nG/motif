import Foundation

/// Among short takes from a shared viewpoint, a moving region's appearance
/// and its start-to-end change are often more useful than the entire frame.
struct TakeProfile {
    private let activity: [Float]
    private let foreground: [Float]
    private let transition: [Float]

    init(_ film: Film) {
        let width = Film.dims
        let dims = FeatureEngine.blockSize
        let edge = max(2, film.count / 5)
        var mean = [Float](repeating: 0, count: width)
        var change = mean
        for t in 0..<film.count {
            let direction: Float = t < edge ? -1 : (t >= film.count - edge ? 1 : 0)
            let offset = t * width
            for k in 0..<width {
                let v = film.features[offset + k]
                mean[k] += v
                change[k] += direction * v
            }
        }
        var motion = [Float]()
        var subject = [Float](repeating: 0, count: dims)
        for tile in stride(from: 0, to: width, by: dims) {
            var length: Float = 0
            for i in tile..<(tile + dims) {
                mean[i] /= Float(film.count)
                length += mean[i] * mean[i]
            }
            // Every patch embedding has unit length. Its variance is
            // one minus the squared length of its temporal mean.
            let amount = sqrtf(max(0, 1 - length))
            motion.append(amount)
            for i in 0..<dims { subject[i] += amount * mean[tile + i] }
        }
        activity = ActionIndex.Signature.unit(motion)
        foreground = ActionIndex.Signature.unit(subject)
        transition = ActionIndex.Signature.unit(change)
    }

    static func scores(
        reference: Film, peers: [Film], palette: (Film) throws -> [Float]
    ) rethrows -> [String: Float] {
        guard peers.count >= 4 else { return [:] }
        let base = TakeProfile(reference)
        let comparisons = peers.map(TakeProfile.init)
        let group = [base] + comparisons
        func residuals(_ values: [[Float]]) -> [[Float]] {
            var mean = values[0]
            for v in values.dropFirst() {
                for i in mean.indices { mean[i] += v[i] }
            }
            for i in mean.indices { mean[i] /= Float(values.count) }
            return values.map { v in ActionIndex.Signature.unit(zip(v, mean).map(-)) }
        }
        // Centering is useful only if the recorded movements vary. Otherwise
        // the average motion is precisely the signal we want to preserve.
        let spread = group.reduce(Float(0)) { $0 + (1 - ActionIndex.Signature.dot(base.activity, $1.activity)) }
        guard spread / Float(group.count) >= 0.03 else { return [:] }
        let movement = residuals(group.map(\.activity))
        let subject = residuals(group.map(\.foreground))
        let color = residuals(try ([reference] + peers).map(palette))
        var out = [String: Float]()
        for (i, other) in comparisons.enumerated() {
            let look = ActionIndex.Signature.dot(subject[0], subject[i + 1])
            let whereMoved = ActionIndex.Signature.dot(movement[0], movement[i + 1])
            let change = ActionIndex.Signature.dot(base.transition, other.transition)
            let evidence = 0.4 * look + 0.2 * whereMoved + 0.4 * change
            let pigment = ActionIndex.Signature.dot(color[0], color[i + 1])
            let score = (evidence + 0.20 * pigment) / 1.20
            out[peers[i].source.id] = max(0, min(98, 55 + 64 * (score - 0.19)))
        }
        return out
    }
}

// A compact record of moving color. Compare instantaneous
// coverage with the total footprint in the shot to discount occlusion.
struct MotionPalette {
    let peak: [Float]
    let movement: [Float]
    let confidence: Float

    static func capture(_ pixels: UnsafePointer<Float16>, plane: Int) -> MotionPalette {
        func color(_ frame: Int, _ i: Int) -> SIMD3<Float> {
            let offset = frame * 3 * plane + i
            let red = Float(pixels[offset]) * 0.229 + 0.485
            let green = Float(pixels[offset + plane]) * 0.224 + 0.456
            let blue = Float(pixels[offset + plane * 2]) * 0.225 + 0.406
            return SIMD3(red - 0.5 * (green + blue), 0.8660254 * (green - blue), max(red, green, blue))
        }
        var chroma = [SIMD2<Float>](repeating: .zero, count: 16 * plane)
        var peak = [Float](repeating: 0, count: 12)
        for i in 0..<plane {
            let rest = (color(13, i) + color(14, i) + color(15, i)) / 3
            for frame in 0..<16 {
                let c = color(frame, i)
                if c.z > 0.105 { chroma[frame * plane + i] = SIMD2(c.x, c.y) / (c.z + 0.18) }
                let strength = sqrtf(c.x * c.x + c.y * c.y)
                if strength < 0.04 { continue }
                let offset = c - rest
                let shift = sqrtf(offset.x * offset.x + offset.y * offset.y)
                if shift < 0.02 { continue }
                let weight = min(1, (strength - 0.04) / 0.30) * min(0.15, shift - 0.02) / max(0.25, c.z)
                let bin = Int(atan2f(c.y, c.x) * (12 / Float.pi) + 24.5) % 24 / 2
                peak[bin] = max(peak[bin], weight)
            }
        }
        return measure(chroma, side: Int(sqrt(Double(plane))), peak: ActionIndex.Signature.unit(peak))
    }

    private static func measure(_ chroma: [SIMD2<Float>], side: Int, peak: [Float]) -> MotionPalette {
        let plane = side * side
        func squared(_ v: SIMD2<Float>) -> Float { v.x * v.x + v.y * v.y }
        var contrast = SIMD16<Float>.zero
        var activity = SIMD16<Float>.zero
        var footprint = SIMD16<Float>.zero
        var exposure = [SIMD16<Float>](repeating: .zero, count: 16)
        // Suppress broad, uniformly colored surfaces using a local surround.
        let r = 6
        for row in r..<(side - r) {
            for col in r..<(side - r) {
                let i = row * side + col
                var mean = SIMD2<Float>.zero
                for t in 0..<16 { mean += chroma[t * plane + i] }
                mean *= 1.0 / 16
                var seen = SIMD16<Float>.zero
                for t in 0..<16 {
                    let j = t * plane + i
                    let v = chroma[j]
                    let sat = squared(v)
                    guard sat > 0.01 else { continue }
                    let bin = Int(12.5 + atan2f(v.y, v.x) * (6 / Float.pi)) % 12
                    seen[bin] = max(seen[bin], sat)
                    exposure[t][bin] += sat
                    let ring = chroma[j + r] + chroma[j - r] + chroma[j + r * side] + chroma[j - r * side]
                    let edge = min(1, max(0, sqrtf(squared(v - ring * 0.25)) / 0.23 - 0.25))
                    let weight = sat * edge * edge
                    contrast[bin] += weight
                    let moving = min(1, max(0, sqrtf(squared(v - mean)) / 0.18 - 0.25))
                    activity[bin] += moving * weight
                }
                footprint += seen
            }
        }
        var volume = [Float](repeating: 0, count: 12)
        var support: Float = 0
        for bin in volume.indices {
            // Covering an object can change its area and centroid. Transport
            // also leaves color in places it never occupied in a single frame.
            let largest = exposure.map { $0[bin] }.max() ?? 0
            let travel = min(1, max(0, (footprint[bin] / (largest + 0.5) - 1.25) / 0.75))
            let area = contrast[bin] / 16 + 0.6
            volume[bin] = travel * (activity[bin] / 16) / area
            support = max(support, volume[bin] * sqrtf(area))
        }
        return MotionPalette(
            peak: peak, movement: ActionIndex.Signature.unit(volume),
            confidence: min(1, max(0, (support - 1.5) / 2)))
    }

    func refine(_ hits: inout [Hit], peers: [String: MotionPalette]) {
        let affinity = peers.compactMapValues { other -> Float? in
            guard other.confidence > 0 else { return nil }
            return ActionIndex.Signature.dot(movement, other.movement)
        }
        guard affinity.count >= 4 else { return }
        let values = affinity.values.sorted()
        let mean = values.reduce(0, +) / Float(affinity.count)
        let spread = sqrtf(values.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Float(affinity.count))
        guard spread > 0.04 else { return }
        let scale = min(1, spread / 0.20) * 20
        // A distinct color can resolve a close call between plausible
        // motions. It cannot propose an action or extend the review list.
        let accepted = Set(hits.filter { $0.score.rounded() >= 55 }.map(\.id))
        var promotions = [String: (index: Int, score: Float)]()
        var freed = 0.0
        for i in hits.indices {
            let h = hits[i]
            guard !h.crossScene, let sim = affinity[h.id], let other = peers[h.id] else { continue }
            let contrast = max(-1, min(1, (sim - mean) / max(0.14, spread)))
            let score = max(0, min(100, h.score + scale * contrast * min(confidence, other.confidence)))
            if h.score.rounded() >= 55 {
                if score.rounded() < 55 { freed += h.end - h.start }
                hits[i].score = score
            } else if !accepted.contains(h.id), score.rounded() >= 55, score > (promotions[h.id]?.score ?? 0) {
                promotions[h.id] = (i, score)
            }
        }
        let remaining = Set(hits.filter { $0.score.rounded() >= 55 }.map(\.id))
        var slots = accepted.count - remaining.count
        for p in promotions.values.sorted(by: {
            $0.score == $1.score ? $0.index < $1.index : $0.score > $1.score
        }) {
            guard slots > 0 else { break }
            let duration = hits[p.index].end - hits[p.index].start
            guard duration <= freed else { continue }
            hits[p.index].score = p.score
            slots -= 1
            freed -= duration
        }
    }
}
