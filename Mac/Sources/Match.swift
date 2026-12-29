import Accelerate
import Foundation

struct Hit {
    let id: String, start: Double, end: Double, score: Float
    var json: [String: Any] {
        ["id": id, "start": start, "end": end, "score": Int(score.rounded())]
    }
    func overlap(_ other: Hit) -> Double {
        guard id == other.id else { return 0 }
        return max(0, min(end, other.end) - max(start, other.start)) / min(end - start, other.end - other.start)
    }
}

struct Query {
    let ref: Hit
    let m: Int
    let weighted: [Float], weights: [Float], selfSim: [Float]
    let variation: Float

    // Emphasize tiles that change during the demonstration. Keep a global context channel.
    init(_ film: Film, start: Double, end: Double) throws {
        let d = Film.dims
        let b = Film.block
        let first = Int((start / film.step).rounded())
        let after = min(film.count, Int((end / film.step).rounded()))
        guard first >= 0, after - first >= 4 else {
            throw Issue(
                motifText(
                    "参考动作太短。请至少选取 \(String(format:"%.1f", 4*film.step)) 秒。",
                    "Reference too short. Select at least \(String(format:"%.1f", 4*film.step)) seconds."))
        }
        ref = Hit(id: film.source.id, start: start, end: end, score: 100)
        let count = min(28, after - first)
        m = count
        var frames = [Float]()
        for i in 0..<count {
            let j = first + Int((Double(i) * Double(after - first - 1) / Double(count - 1)).rounded())
            frames.append(contentsOf: film.features[(j * d)..<((j + 1) * d)])
        }
        var w = [Float](repeating: 0, count: d / b)
        for k in 1..<w.count {
            var mean = [Float](repeating: 0, count: b)
            for i in 0..<count {
                let a = i * d + k * b
                for p in 0..<b { mean[p] += frames[a + p] / Float(count) }
            }
            w[k] = powf(max(0.001, 1 - vDSP.sumOfSquares(mean)), 0.8)
        }
        let sum = w.reduce(0, +)
        for k in 1..<w.count { w[k] = 0.8 * (0.16 / 16 + 0.84 * w[k] / sum) }
        w[0] = 0.20
        weights = w
        var scaled = frames
        for i in 0..<count {
            for k in 0..<w.count {
                let a = i * d + k * b
                for p in a..<(a + b) { scaled[p] *= w[k] }
            }
        }
        weighted = scaled
        let sim = Query.compare(scaled, count, frames, count)
        selfSim = sim
        variation = max(0, 1 - sim.reduce(0, +) / Float(sim.count))
    }

    private static func compare(_ a: [Float], _ rows: Int, _ b: [Float], _ cols: Int) -> [Float] {
        let d = Int32(Film.dims)
        var matrix = [Float](repeating: 0, count: rows * cols)
        cblas_sgemm(
            CblasRowMajor, CblasNoTrans, CblasTrans, Int32(rows), Int32(cols), d, 1, a, d, b, d, 0, &matrix,
            Int32(cols))
        return matrix
    }

    func search(_ film: Film, token: Cancellation) throws -> [Hit] {
        let n = film.count
        let step = film.step
        let duration = ref.end - ref.start
        let base = duration / step
        let d = Film.dims
        let b = Film.block
        let sim = Query.compare(weighted, m, film.features, n)
        // For two phases i and j, the dot product of their displacement vectors
        // is Sii + Sjj - Sij - Sji. This rejects reversed actions and static lookalikes.
        let lags = [max(1, m / 4), max(2, m / 2)]
        var qEnergy: Float = 0
        for gap in lags {
            for i in 0..<(m - gap) { qEnergy += max(0, 1 - selfSim[i * m + i + gap]) }
        }
        let scales = [0.62, 0.70, 0.78, 0.86, 0.93, 1, 1.08, 1.17, 1.28, 1.4, 1.55, 1.7]
        let lengths = Set(scales.map { max(4, Int(($0 * base).rounded())) }).sorted()
        var distances = [Int: [Float]]()
        var hits = [Hit]()
        for length in lengths where length <= n {
            try token.check()
            let delta = (0..<m).map { Int((Double($0) * Double(length - 1) / Double(m - 1)).rounded()) }
            var pairs = [(Int, Int, [Float])]()
            for gap in lags {
                for i in 0..<(m - gap) {
                    let offset = delta[i + gap] - delta[i]
                    if distances[offset] == nil {
                        var vals = [Float](repeating: 0, count: n - offset)
                        film.features.withUnsafeBufferPointer { a in
                            let ptr = a.baseAddress!
                            for t in 0..<(n - offset) {
                                var dot: Float = 0
                                for k in 0..<weights.count {
                                    let p = ptr + t * d + k * b
                                    dot += weights[k] * cblas_sdot(Int32(b), p, 1, p + offset * d, 1)
                                }
                                vals[t] = max(0, 1 - dot)
                            }
                        }
                        distances[offset] = vals
                    }
                    pairs.append((i, i + gap, distances[offset]!))
                }
            }
            let penalty = Float(4 * abs(log(Double(length) / base)))
            var best: Float = -1
            var last: Hit?
            for t in 0...(n - length) {
                var like: Float = 0
                var cross: Float = 0
                var energy: Float = 0
                for i in 0..<m { like += sim[i * n + t + delta[i]] }
                for (i, j, dist) in pairs {
                    let u = t + delta[i]
                    let v = t + delta[j]
                    cross += sim[i * n + u] + sim[j * n + v] - sim[i * n + v] - sim[j * n + u]
                    energy += dist[u]
                }
                let motion = max(-1, min(1, cross / max(0.0001, qEnergy + energy)))
                let appearance = expf(-max(0, 1 - like / Float(m)) / (0.16 + 1.6 * variation))
                let score = max(0, min(100, (0.50 * appearance + 0.50 * motion) * 100 - penalty))
                if let h = last, h.score >= best && h.score > score { hits.append(h) }
                best = last?.score ?? -1
                last = Hit(
                    id: film.source.id, start: Double(t) * step,
                    end: min(film.source.duration, Double(t + length) * step), score: score)
            }
            if let h = last, h.score >= best { hits.append(h) }
        }
        var picked = [Hit]()
        for h in hits.sorted(by: { $0.score > $1.score }) where h.overlap(ref) < 0.16 {
            if picked.allSatisfy({ h.overlap($0) < 0.22 }) { picked.append(h) }
            if picked.count >= 250 { break }
        }
        return picked
    }
}
