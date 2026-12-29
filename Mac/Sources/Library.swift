import Foundation

// A single serial worker owns the model, settings and indexes.
final class Library {
    var engine: FeatureEngine?
    var films = [String: Film]()
    let worker = DispatchQueue(label: "local.motif.analysis", qos: .userInitiated)
    let root: URL
    static let cacheLimit: Int64 = 1 << 30
    private let cache: IndexCache
    private let preferences: UserDefaults?
    var cacheEnabled: Bool {
        didSet { preferences?.set(cacheEnabled, forKey: "saveVisualIndex") }
    }

    init(
        root: URL = Bundle.main.resourceURL!, cacheDirectory: URL = IndexCache.location,
        cacheLimit: Int64 = Library.cacheLimit, preferences: UserDefaults? = .standard
    ) {
        self.root = root
        cache = IndexCache(directory: cacheDirectory, limit: cacheLimit)
        self.preferences = preferences
        cacheEnabled = preferences?.bool(forKey: "saveVisualIndex") ?? false
    }

    func cacheSize() -> Int64 { cache.size() }
    func clearCache() throws { try cache.clear() }

    static func interval(_ files: [Source]) -> Double {
        let seconds = files.reduce(0) { $0 + $1.duration }
        return max(1.0 / 6, seconds / 18000.0)
    }

    private func checkSource(_ source: Source) throws {
        guard source.demo || source.isCurrent else {
            films.removeValue(forKey: source.id)
            if cacheEnabled { cache.invalidate(source) }
            throw Issue(
                motifText(
                    "「\(source.name)」已更改或移走，请重新打开素材。", "“\(source.name)” changed or moved. Reopen the video."))
        }
    }

    private func analyze(
        _ source: Source, step: Double, token: Cancellation,
        progress: (Double) -> Void
    ) throws -> Film {
        if source.demo, let data = try? Data(contentsOf: root.appendingPathComponent("demo.bin")),
            data.count == Int(ceil(source.duration / step)) * Film.dims * 4
        {
            return Film(
                source: source, step: step,
                features: data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) })
        }
        if engine == nil { engine = try FeatureEngine(modelURL: root.appendingPathComponent("Dino.mlmodelc")) }
        try token.check()
        return try Film.scan(source, step: step, engine: engine!, token: token, progress: progress)
    }

    func search(
        _ files: [Source], ref: Hit, token: Cancellation,
        progress: (Double, String) -> Void
    ) throws -> [String: Any] {
        let step = Library.interval(files)
        let seconds = files.reduce(0) { $0 + $1.duration }
        guard step <= 2 else {
            throw Issue(motifText("这批素材超过 10 小时，请分批打开。", "Open fewer videos to stay under the 10-hour limit."))
        }
        var finished = 0.0
        var reused = 0
        var saved = 0
        var failures = 0
        for f in files {
            try token.check()
            try checkSource(f)
            let persistent = cacheEnabled && !f.demo
            if films[f.id]?.step != step {
                films.removeValue(forKey: f.id)
                if persistent {
                    progress(finished / seconds * 0.96, motifText("检查本机索引 ", "Checking index for ") + f.name)
                    // A cache I/O failure should never prevent analysis of the source.
                    films[f.id] = try? cache.load(f, step: step, token: token)
                    try token.check()
                    if films[f.id] != nil { reused += 1 }
                }
                if films[f.id] == nil {
                    progress(finished / seconds * 0.96, motifText("分析 ", "Analyzing ") + f.name)
                    films[f.id] = try analyze(f, step: step, token: token) { part in
                        progress(
                            (finished + part * f.duration) / seconds * 0.96,
                            motifText("分析 ", "Analyzing ") + f.name)
                    }
                }
                try checkSource(f)
            }
            if persistent, let film = films[f.id], !cache.contains(film) {
                progress((finished + f.duration) / seconds * 0.96, motifText("保存本机索引", "Saving local index"))
                do {
                    try cache.save(film, token: token)
                    saved += 1
                } catch {
                    try token.check()
                    failures += 1
                }
            }
            finished += f.duration
        }
        try token.check()
        guard let film = films[ref.id] else {
            throw Issue(motifText("请重新选择参考片段", "Select your reference again."))
        }
        let query = try Query(film, start: ref.start, end: ref.end)
        progress(0.97, motifText("匹配动作顺序与速度", "Matching movement and speed"))
        var hits = [Hit]()
        for f in files {
            try token.check()
            try checkSource(f)
            if let indexed = films[f.id], indexed.count >= 3 {
                hits += try query.search(indexed, token: token)
            }
        }
        hits.sort { $0.score > $1.score }
        try token.check()
        // Reserve the best hit in every source before a long recording
        // consumes all the available slots.
        var quota = 500 - Set(hits.map(\.id)).count
        var seen = Set<String>()
        let ranked = hits.filter { hit in
            if seen.insert(hit.id).inserted { return true }
            guard quota > 0 else { return false }
            quota -= 1
            return true
        }
        return [
            "hits": ranked.map { $0.json }, "static": query.variation < 0.0015,
            "total": hits.count, "cacheHits": reused, "cacheSaved": saved, "cacheFailures": failures,
        ]
    }
}
