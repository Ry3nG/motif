import Foundation

struct Query {
    let ref: Hit
    let variation: Float
    private let example: Film

    init(_ film: Film, start: Double, end: Double) throws {
        let minimum = 3 * film.step
        guard start >= 0, end <= film.source.duration + 0.001,
              end - start + 0.001 >= minimum
        else {
            let seconds = String(format: "%.2f", minimum)
            throw Issue(motifText(
                "参考动作太短。请至少选取 \(seconds) 秒。",
                "Reference too short. Select at least \(seconds) seconds."))
        }
        precondition(Film.dims == Int(MotifFeatureSize))
        example = film
        ref = Hit(id: film.source.id, start: start, end: end, score: 100)
        variation = motif_variation(film.features, Int32(film.count), start / film.step, end / film.step)
    }

    func search(_ film: Film, token: Cancellation) throws -> [Hit] {
        try token.check()
        let step = film.step
        guard step == example.step else {
            throw Issue(motifText("请重新分析视频。", "Analyze the videos again."))
        }
        let capacity = 250
        var results = [MotifMatch](repeating: MotifMatch(), count: capacity)
        let count = withExtendedLifetime(token) {
            motif_find(
                example.features, Int32(example.count), ref.start / step, ref.end / step,
                film.features, Int32(film.count), film.source.duration / step, ref.id == film.source.id ? 1 : 0,
                &results, Int32(capacity),
                { context in
                    let token = Unmanaged<Cancellation>.fromOpaque(context!).takeUnretainedValue()
                    return (try? token.check()) == nil ? 1 : 0
                }, Unmanaged.passUnretained(token).toOpaque())
        }
        try token.check()
        guard count >= 0 else {
            throw Issue(motifText("无法匹配动作，请缩小选区或分批检索。", "Try a shorter example or a smaller batch."))
        }
        return results.prefix(Int(count)).map {
            Hit(id: film.source.id, start: Double($0.start) * step,
                end: min(film.source.duration, Double($0.end) * step), score: $0.score)
        }
    }
}
