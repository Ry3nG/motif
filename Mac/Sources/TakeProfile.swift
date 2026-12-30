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

/// A small, bright moving patch can be smaller than a descriptor tile.
/// Record peak chroma changes relative to the closing view, independent
/// of position. Stationary colors contribute no evidence.
enum MotionPalette {
    static func capture(_ pixels: UnsafePointer<Float16>, plane: Int) -> [Float] {
        func color(_ frame: Int, _ i: Int) -> SIMD3<Float> {
            let offset = frame * 3 * plane + i
            let red = Float(pixels[offset]) * 0.229 + 0.485
            let green = Float(pixels[offset + plane]) * 0.224 + 0.456
            let blue = Float(pixels[offset + plane * 2]) * 0.225 + 0.406
            return SIMD3(red - 0.5 * (green + blue), 0.8660254 * (green - blue), max(red, green, blue))
        }
        var peak = [Float](repeating: 0, count: 12)
        for i in 0..<plane {
            let rest = (color(13, i) + color(14, i) + color(15, i)) / 3
            for frame in 0..<16 {
                let c = color(frame, i)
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
        return ActionIndex.Signature.unit(peak)
    }
}
