import Foundation

enum Exporter {
    struct Entry {
        let range: Hit
        let original: Hit
        let reference: Hit?  // A manual range has no model score or reference.
    }
    // A handoff may compare two cuts that used the same reference. Only
    // include anonymous group numbers and normalized times for unedited cuts.
    private static func timing(_ rows: [Entry]) -> [[Int]]? {
        guard rows.contains(where: { $0.range.phase != nil }) else { return nil }
        struct Reference: Hashable {
            let id: String
            let start, end: Double
        }
        var groups = [Reference: Int]()
        return rows.map { row in
            guard row.range.start == row.original.start, row.range.end == row.original.end,
                Hit.validPhase(row.range.phase)
            else { return [] }
            let ref = row.reference ?? row.original
            let key = Reference(id: ref.id, start: ref.start, end: ref.end)
            if groups[key] == nil { groups[key] = groups.count }
            let curve = row.range.phase?.map { Int(($0 * 10000).rounded()) } ?? []
            return [groups[key]!] + curve
        }
    }

    static func write(
        rows: [Entry], sources: [Source], directory: URL,
        clips: Bool, token: Cancellation,
        reviewTemplate: URL? = Bundle.main.url(forResource: "Review", withExtension: "html"),
        progress: (Double) -> Void
    ) throws -> URL {
        try token.check()
        guard !rows.isEmpty else { throw Issue(motifText("请先选择要导出的片段。", "Select clips to export first.")) }
        let lookup = Dictionary(sources.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        func source(for hit: Hit) throws -> Source {
            guard let source = lookup[hit.id] else {
                throw Issue(motifText("找不到片段对应的原视频。", "The source video is unavailable."))
            }
            guard hit.start >= 0, hit.start < hit.end, hit.end <= source.duration + 0.001,
                hit.score.isFinite
            else {
                throw Issue(
                    motifText(
                        "「\(source.name)」的片段时间或分数无效。", "Invalid clip range or score for “\(source.name)”."))
            }
            return source
        }
        let numbers = Dictionary(
            sources.enumerated().map { ($0.element.id, String($0.offset + 1)) }, uniquingKeysWith: { a, _ in a }
        )
        let used = Set(rows.map(\.range.id) + rows.compactMap { $0.reference?.id })
        func verifyFiles() throws {
            guard used.allSatisfy({ lookup[$0]?.isCurrent == true }) else {
                throw Issue(motifText("素材已变更，请重新打开原视频。", "The media changed. Reopen the original videos."))
            }
        }
        try verifyFiles()
        let files = FileManager.default
        let staging = directory.appendingPathComponent(".Motif-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: staging, withIntermediateDirectories: false)
        var published = false
        defer { if !published { try? files.removeItem(at: staging) } }

        var csv = motifText(
            "\u{FEFF}序号,来源文件名,开始秒,结束秒,时长秒,原始相似分,参考文件名,参考开始秒,参考结束秒,素材序号,参考序号,初始起点秒,初始终点秒,导出文件\r\n",
            "\u{FEFF}Number,Source file,Start seconds,End seconds,Duration seconds,Original similarity,Reference file,Reference start seconds,Reference end seconds,Source number,Reference number,Original start seconds,Original end seconds,Exported file\r\n"
        )
        let unit = 0.99 / Double(rows.count)
        progress(0)
        for (index, row) in rows.enumerated() {
            let hit = row.range
            guard row.original.id == hit.id else { throw Issue(motifText("素材不匹配", "Mismatched source.")) }
            _ = try source(for: row.original)
            try token.check()
            let src = try source(for: hit)
            let name = clips ? String(format: "%03d.mp4", index + 1) : ""
            var fields = [
                String(index + 1), filename(src), seconds(hit.start), seconds(hit.end),
                seconds(hit.end - hit.start),
            ]
            if let origin = row.reference {
                let original = try source(for: origin)
                fields += [
                    String(format: "%.2f", row.original.score), filename(original), seconds(origin.start),
                    seconds(origin.end),
                ]
            } else {
                fields += ["", "", "", ""]
            }
            fields += [numbers[hit.id] ?? "", row.reference.flatMap { numbers[$0.id] } ?? ""]
            fields += [seconds(row.original.start), seconds(row.original.end)]
            csv += (fields + [name]).joined(separator: ",") + "\r\n"
            if clips {
                try autoreleasepool {
                    try ClipWriter.write(src, hit, to: staging.appendingPathComponent(name), token: token) {
                        progress((Double(index) + $0) * unit)
                    }
                }
            }
            progress(Double(index + 1) * unit)
        }
        try token.check()
        try verifyFiles()
        try Data(csv.utf8).write(to: staging.appendingPathComponent("Motif.csv"))
        if clips {
            // Original names, paths, scores and edit positions stay in the CSV.
            guard let template = reviewTemplate else {
                throw Issue(motifText("缺少离线复核页模板。", "The offline review template is missing."))
            }
            let review = try String(contentsOf: template, encoding: .utf8)
            var metadata: [String: Any] = [
                "durations": rows.map { max(1, Int((($0.range.end - $0.range.start) * 1000).rounded())) },
                "demo": rows.contains { lookup[$0.range.id]?.demo == true },
                "chinese": motifText("zh", "en") == "zh",
            ]
            if let curves = timing(rows) { metadata["timing"] = curves }
            let json = String(
                decoding: try JSONSerialization.data(withJSONObject: metadata, options: [.sortedKeys]),
                as: UTF8.self)
            guard review.contains("__MOTIF_CLIPS__") else {
                throw Issue(motifText("复核页不可用。", "Invalid review template."))
            }
            let page = review.replacingOccurrences(of: "__MOTIF_CLIPS__", with: json)
            try Data(page.utf8).write(to: staging.appendingPathComponent("index.html"))
        }
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.dateFormat = "yyyyMMdd-HHmmss"
        let stem = "Motif-" + date.string(from: Date())
        var number = 1
        while true {
            try token.check()
            let name = number == 1 ? stem : "\(stem)-\(number)"
            let output = directory.appendingPathComponent(name, isDirectory: true)
            do {
                try files.moveItem(at: staging, to: output)
                published = true
                progress(1)
                return output
            } catch CocoaError.fileWriteFileExists {
                number += 1
            }
        }
    }

    private static func seconds(_ value: Double) -> String { String(format: "%.6f", value) }

    private static func filename(_ source: Source) -> String {
        var value = source.url.lastPathComponent
        // Keep spreadsheet applications from evaluating filenames as formulas.
        if let first = value.trimmingCharacters(in: .whitespacesAndNewlines).first,
            "=+-@".contains(first)
        {
            value = "'" + value
        }
        return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }
}
