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
    private var actions: ActionIndex?
    var hasActions: Bool {
        FileManager.default.fileExists(atPath: root.appendingPathComponent("Actions.mlmodelc").path)
    }
    var crossSceneEnabled: Bool {
        didSet {
            preferences?.set(crossSceneEnabled, forKey: "crossSceneSearch")
            if !crossSceneEnabled { actions = nil }
        }
    }
    func reset() {
        films.removeAll()
        actions = nil
    }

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
        crossSceneEnabled = preferences?.object(forKey: "crossSceneSearch") as? Bool ?? true
    }

    func cacheSize() -> Int64 { cache.size() }
    func clearCache() throws { try cache.clear() }

    static func interval(_ files: [Source]) -> Double {
        let seconds = files.reduce(0) { $0 + $1.duration }
        return max(1.0 / 6, seconds / 18000.0)
    }

    // Store just the time correspondence with each result. Reopening a project
    // then works without the visual index, including with disk caching off.
    private func alignment(_ hit: Hit, to reference: Hit) -> [Float]? {
        guard let x = films[hit.id], let y = films[reference.id] else { return nil }
        var map = [Float](repeating: 0, count: Int(MotifPhaseCount))
        let found = motif_align(
            x.features, Int32(x.count), hit.start / x.step, hit.end / x.step,
            y.features, Int32(y.count), reference.start / y.step, reference.end / y.step, &map)
        return found == 1 ? map.map { ($0 * 10000).rounded() / 10000 } : nil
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

    // Use complete takes only for short recordings. A pose can corroborate
    // or weaken an existing hit. A semantic fallback contributes at most one
    // result per new scene and never displaces a visual match.
    private func searchScenes(
        _ files: [Source], reference: Film, example: Hit, singleTake: Bool, hits: inout [Hit],
        colorHits: inout [Hit]?,
        token: Cancellation,
        progress: (Double, String) -> Void
    ) throws -> Bool {
        let source = reference.source
        guard crossSceneEnabled, files.count > 1, hasActions,
            (1...30).contains(source.duration), example.end - example.start >= 0.75
        else { return true }
        let targets = files.compactMap { file -> Film? in
            guard file.id != example.id, (1...30).contains(file.duration),
                let film = films[file.id], film.count >= 6
            else { return nil }
            return film
        }
        guard !targets.isEmpty else { return true }
        let index = actions ?? ActionIndex(url: root.appendingPathComponent("Actions.mlmodelc"))
        actions = index
        let primary = reference.mainAction()
        let whole =
            example.end - example.start >= 0.5 * source.duration
            || primary.map {
                $0.overlap(example) > 0.85 && example.end - example.start >= 0.6 * ($0.end - $0.start)
            } == true
        progress(0.94, motifText("识别参考动作", "Reading the reference action"))
        let query: ActionIndex.Signature
        do {
            query = try index.signature(
                of: source, start: whole ? 0 : example.start,
                end: whole ? source.duration : example.end, token: token)
        } catch {
            try token.check()
            return false
        }
        try checkSource(source)
        let comparePose = whole && query.pose != nil
        let layout = reference.layout()
        let peers = targets.filter { ActionIndex.Signature.dot(layout, $0.layout()) >= 0.80 }
        let sharedIDs = Set(peers.map { $0.source.id })
        let alreadyFound = Set(hits.filter { $0.score.rounded() >= 55 }.map(\.id))
        let matchedPeers = sharedIDs.intersection(alreadyFound).count
        var sceneScores = [String: Float]()
        var complete = true
        // An already common match is a poor negative reference for the batch.
        if singleTake && !comparePose && matchedPeers * 2 < peers.count {
            var done = 0
            do {
                sceneScores = try TakeProfile.scores(reference: reference, peers: peers) { film in
                    try token.check()
                    progress(
                        0.94 + 0.025 * Double(done) / Double(peers.count + 1),
                        motifText("比较运动区域 ", "Comparing moving regions in ") + film.source.name)
                    done += 1
                    let result = try index.signature(
                        of: film.source, start: 0, end: film.source.duration, token: token)
                    try checkSource(film.source)
                    return result.palette.peak
                }
            } catch {
                try token.check()
                complete = false
            }
        }
        for (i, film) in targets.enumerated() {
            try token.check()
            let target = film.source
            try checkSource(target)
            let strong = hits.indices.filter { hits[$0].id == target.id && hits[$0].score.rounded() >= 55 }
            let newScene = strong.isEmpty && !sharedIDs.contains(target.id) && query.certainty >= 0.2
            let sharedScore = sceneScores[target.id]
            guard comparePose || newScene || sharedScore != nil else { continue }
            progress(
                0.965 + 0.025 * Double(i) / Double(targets.count),
                motifText("跨场景匹配 ", "Comparing scenes in ") + target.name)
            let focus = film.mainAction()
            guard focus != nil || target.duration <= 8 || !strong.isEmpty,
                motif_variation(film.features, Int32(film.count), 0, target.duration / film.step) >= 0.0015
            else { continue }
            var score: Float
            var semantic = false
            if let sharedScore {
                score = sharedScore
            } else {
                let other: ActionIndex.Signature
                do {
                    other = try index.signature(of: target, start: 0, end: target.duration, token: token)
                } catch {
                    try token.check()
                    complete = false
                    continue
                }
                try checkSource(target)
                if comparePose, let bodyScore = query.movementScore(other) {
                    score = bodyScore
                } else if newScene {
                    score = query.score(other)
                    semantic = true
                } else {
                    continue
                }
            }
            if !strong.isEmpty {
                let weight: Float = sharedScore == nil ? 0.85 : 0.70
                for j in strong {
                    let delta = weight * (score - hits[j].score)
                    hits[j].score += sharedScore == nil ? delta : max(-7, delta)
                }
                continue
            }
            guard score.rounded() >= 55 else { continue }
            let match = Hit(
                id: target.id, start: focus?.start ?? 0, end: focus?.end ?? target.duration,
                score: score, crossScene: semantic)
            hits.removeAll { $0.overlap(match) > 0.2 }
            hits.append(match)
        }
        if singleTake, whole, !comparePose, query.palette.confidence > 0, peers.count >= 4, hits.count <= 500,
            hits.contains(where: { sharedIDs.contains($0.id) && $0.score.rounded() >= 55 })
        {
            do {
                var colors = [String: MotionPalette]()
                for (i, film) in peers.enumerated() {
                    try token.check()
                    let target = film.source
                    progress(
                        0.99 + 0.009 * Double(i) / Double(peers.count),
                        motifText("核对移动物体 ", "Checking moving objects in ") + target.name)
                    colors[target.id] = try index.signature(
                        of: target, start: 0, end: target.duration, token: token
                    ).palette
                    try checkSource(target)
                }
                var byColor = hits
                query.palette.refine(&byColor, peers: colors)
                colorHits = byColor
            } catch {
                try token.check()
                complete = false
            }
        }
        return complete
    }

    private var noRepetition: Issue {
        Issue(
            motifText(
                "没有发现清晰的重复动作。请在时间轴上框选一次动作。",
                "No clear repeat found. Mark one movement on the timeline."))
    }

    func search(
        _ files: [Source], ref: Hit, discoverIn: String? = nil, token: Cancellation,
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
            let persistent = cacheEnabled && !f.demo && !f.colorExample
            if films[f.id]?.step != step {
                films.removeValue(forKey: f.id)
                if persistent {
                    progress(finished / seconds * 0.90, motifText("检查本机索引 ", "Checking index for ") + f.name)
                    // A cache I/O failure should never prevent analysis of the source.
                    films[f.id] = try? cache.load(f, step: step, token: token)
                    try token.check()
                    if films[f.id] != nil { reused += 1 }
                }
                if films[f.id] == nil {
                    progress(finished / seconds * 0.90, motifText("分析 ", "Analyzing ") + f.name)
                    films[f.id] = try analyze(f, step: step, token: token) { part in
                        progress(
                            (finished + part * f.duration) / seconds * 0.90,
                            motifText("分析 ", "Analyzing ") + f.name)
                    }
                }
                try checkSource(f)
            }
            if persistent, let film = films[f.id], !cache.contains(film) {
                progress((finished + f.duration) / seconds * 0.90, motifText("保存本机索引", "Saving local index"))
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
        guard let film = films[discoverIn ?? ref.id] else {
            throw Issue(motifText("请重新选择参考片段", "Select your reference again."))
        }
        var example = ref
        if ref.start <= 0.001 && ref.end >= film.source.duration - 0.001 {
            example.kind = .take
        }
        if discoverIn != nil {
            progress(0.90, motifText("发现重复动作", "Finding repeated movements"))
            var bounds = [Float](repeating: 0, count: 2)
            let found = withExtendedLifetime(token) {
                motif_discover(
                    film.features, Int32(film.count), film.source.duration / step, &bounds,
                    { raw in
                        let token = Unmanaged<Cancellation>.fromOpaque(raw!).takeUnretainedValue()
                        return (try? token.check()) == nil ? 1 : 0
                    }, Unmanaged.passUnretained(token).toOpaque())
            }
            try token.check()
            guard found >= 0 else {
                throw Issue(motifText("无法分析这段视频。", "Could not analyze the recording."))
            }
            if found > 0 {
                example = Hit(
                    id: film.source.id, start: Double(bounds[0]) * step,
                    end: min(film.source.duration, Double(bounds[1]) * step), score: 100)
            } else if files.count > 1, let take = film.mainAction() {
                example = take
            } else if files.count > 1, (1...8).contains(film.source.duration), film.count >= 3 {
                example = Hit(id: film.source.id, start: 0, end: film.source.duration, score: 100)
            } else {
                throw noRepetition
            }
            example.kind = found == 0 ? .take : .repetition
        }
        let compareTakes = example.kind != nil && crossSceneEnabled
        let query = try Query(film, start: example.start, end: example.end)
        progress(0.92, motifText("匹配动作顺序与速度", "Matching movement and speed"))
        var hits = [Hit]()
        for f in files {
            try token.check()
            try checkSource(f)
            if let indexed = films[f.id], indexed.count >= 3 {
                hits += try query.search(indexed, token: token, compareTakes: compareTakes)
            }
        }
        var colorHits: [Hit]?
        var complete = true
        if compareTakes && query.variation >= 0.0015 {
            complete = try searchScenes(
                files, reference: film, example: example, singleTake: example.kind == .take,
                hits: &hits, colorHits: &colorHits, token: token, progress: progress)
        }
        if discoverIn != nil && !hits.contains(where: { $0.score.rounded() >= 55 }) {
            throw noRepetition
        }
        func order(_ matches: [Hit]) -> [Int] {
            matches.indices.sorted { i, j in
                let a = matches[i]
                let b = matches[j]
                let fallbackA = a.crossScene || a.score.rounded() < 55
                let fallbackB = b.crossScene || b.score.rounded() < 55
                return fallbackA == fallbackB ? a.score > b.score : !fallbackA
            }
        }
        try token.check()
        // Reserve the best hit in every source before a long recording
        // consumes all the available slots.
        var quota = 500 - Set(hits.map(\.id)).count
        var seen = Set<String>()
        let ranked = order(hits).filter { i in
            if seen.insert(hits[i].id).inserted { return true }
            guard quota > 0 else { return false }
            quota -= 1
            return true
        }
        let rows = try ranked.map { i in
            try token.check()
            let hit = hits[i]
            var match = hit
            match.phase = alignment(hit, to: example)
            return match.json
        }
        var response: [String: Any] = [
            "sceneIncomplete": !complete, "example": example.json, "hits": rows,
            "static": query.variation < 0.0015,
            "total": hits.count, "cacheHits": reused, "cacheSaved": saved, "cacheFailures": failures,
        ]
        // The same intervals and timing curves serve both choices. Only send
        // an alternative order when the visible motion evidence changes.
        if let colorHits, colorHits.count == ranked.count {
            let byColor = order(colorHits)
            let changed = zip(ranked, byColor).contains { i, j in
                let a = hits[i].score.rounded()
                let b = colorHits[j].score.rounded()
                return max(a, b) >= 55 && (i != j || a != b)
            }
            if changed {
                var position = [Int](repeating: 0, count: ranked.count)
                for (i, index) in ranked.enumerated() { position[index] = i }
                response["otherOrder"] = byColor.map {
                    ["index": position[$0], "score": Int(colorHits[$0].score.rounded())]
                }
            }
        }
        return response
    }
}
