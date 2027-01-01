import CryptoKit
import Darwin
import Foundation

/// Offline manifest. Decoding and previewing do not look up any referenced file.
struct Project: Codable {
    // A binding is created only after validating the manifest and all its media,
    // or completing an atomic save. It lives only for this open workspace.
    struct Saved {
        let url: URL
        let bytes: Data
        let verified: [String: Item]
    }

    struct Document {
        let url: URL
        let bytes: Data
        let project: Project

        func binding(for sources: [Source]) -> Saved {
            let verified = Dictionary(uniqueKeysWithValues: zip(sources.map(\.id), project.files))
            return Saved(url: url, bytes: bytes, verified: verified)
        }
    }

    struct Item: Codable {
        let id: String
        let path: String?  // Built-in clips are identified by their stable IDs.
        let bytes: Int64
        let digest: String
        var label: String {
            if let path { return path }
            return motifText("内置示例 · ", "Built-in example · ") + (Source.takeFiles[id] ?? "SO-101")
        }
    }
    struct Mark: Codable {
        var id: String
        let start, end: Double
        let score: Int
        let skipped: Bool?
        var phase: [Float]? = nil
        var crossScene: Bool? = nil
        var kind: ReferenceKind? = nil
    }
    struct Pick: Codable {
        var range: Mark
        var original: Mark
        var reference: Mark?
    }
    struct RankedClip: Codable {
        let index: Int
        let score: Int
    }
    struct State: Codable {
        var ref: Mark
        var results: [Mark]?
        let floor: Int
        let sortByTime, showPicks, incomplete, lowMotion: Bool
        var picks: [Pick]
        var active: String
        let time, zoom, origin, speed: Double
        let focus: Int?
        let pairing, loop: Bool
        var phaseSync: Bool? = nil
        var otherOrder: [RankedClip]? = nil
        var colorFirst: Bool? = nil
    }
    let version: Int
    let files: [Item]
    let state: State
    static let sizeLimit = 4_194_304
    static let movieTypes = ["mp4", "m4v", "mov"]

    private static func validPath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), !path.contains("//"), path.utf8.count < Int(PATH_MAX),
            !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
            path.unicodeScalars.allSatisfy({
                ![.control, .format, .lineSeparator, .paragraphSeparator].contains(
                    $0.properties.generalCategory)
            })
        else { return false }
        return true
    }

    // Check the mount table without traversing any user-provided path or
    // triggering automounts. Never follow symlinks or materialize cloud stubs.
    private static func localPath(_ path: String) -> Bool {
        guard validPath(path) else { return false }
        var mounts: UnsafeMutablePointer<statfs>?
        let count = getmntinfo_r_np(&mounts, MNT_NOWAIT)
        guard count > 0, let mounts else { return false }
        defer { free(mounts) }
        let prefix = path.lowercased()
        let forbidden = ["/net", "/home", "/network", "/dev", "/private/var/run/automount"]
        if forbidden.contains(where: { prefix == $0 || prefix.hasPrefix($0 + "/") }) { return false }
        for var mount in UnsafeBufferPointer(start: mounts, count: Int(count))
        where mount.f_flags & UInt32(MNT_LOCAL) == 0 {
            let root = withUnsafeBytes(of: &mount.f_mntonname) {
                String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self)).lowercased()
            }
            if prefix == root || prefix.hasPrefix(root + "/") { return false }
        }
        return true
    }

    // Foundation can shorten /private/tmp and /private/var even after calling
    // resolvingSymlinksInPath. Expand just the two macOS aliases lexically.
    private static func diskPath(_ url: URL) throws -> String {
        let path = url.path
        let disk = path.hasPrefix("/tmp/") || path.hasPrefix("/var/") ? "/private" + path : path
        guard url.isFileURL, (url.host ?? "").isEmpty, localPath(disk) else {
            throw Issue(motifText("工作区仅支持本机磁盘上的文件。", "Workspaces support local files only."))
        }
        return disk
    }

    private static func openLocal(_ url: URL, prepare: Cancellation? = nil) throws -> (FileHandle, stat) {
        let path = try diskPath(url)
        let flags = O_NOFOLLOW_ANY | O_CLOEXEC | O_NONBLOCK
        if let prepare {
            // Inspect metadata without following links or reading media. Only
            // a confirmed local placeholder can request an iCloud transfer.
            let probe = Darwin.open(path, O_EVTONLY | flags)
            if probe >= 0 {
                defer { close(probe) }
                var info = stat()
                if fstat(probe, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
                    info.st_flags & UInt32(SF_DATALESS) != 0
                {
                    try Source.prepare(url, token: prepare)
                }
            }
        }
        let fd = Darwin.open(path, O_RDONLY | flags)
        guard fd >= 0 else {
            throw Issue(
                motifText(
                    "找不到本地原件，或路径中包含符号链接。", "The local file is missing or its path contains a symbolic link."))
        }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        var fs = statfs()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
            info.st_flags & UInt32(SF_DATALESS) == 0, fstatfs(fd, &fs) == 0,
            fs.f_flags & UInt32(MNT_LOCAL) != 0
        else {
            try? file.close()
            throw Issue(motifText("请先将原件完整下载到本机磁盘。", "Download the complete original to this Mac first."))
        }
        return (file, info)
    }

    static func stamp(_ url: URL) -> String? {
        guard let (handle, info) = try? openLocal(url) else { return nil }
        try? handle.close()
        return stamp(info)
    }

    private static func stamp(_ s: stat) -> String {
        "\(s.st_dev)-\(s.st_ino)-\(s.st_size)-\(s.st_mtimespec.tv_sec)-\(s.st_mtimespec.tv_nsec)"
    }

    /// SHA-256 is used for content identity, including renamed and moved originals.
    private static func fingerprint(
        _ url: URL, expectedSize: Int64? = nil, token: Cancellation,
        progress: (Double) -> Void
    ) throws -> (Int64, String) {
        try token.check()
        let (file, info) = try openLocal(url, prepare: token)
        defer { try? file.close() }
        guard info.st_size > 0, expectedSize == nil || info.st_size == expectedSize else {
            throw Issue(motifText("文件大小与保存时不同。", "The file size has changed since you saved the workspace."))
        }
        var digest = SHA256()
        var offset: Int64 = 0
        var next = 0.0
        while offset < info.st_size {
            try token.check()
            guard let data = try file.read(upToCount: 2 * 1024 * 1024), !data.isEmpty else {
                throw Issue(
                    motifText("读取原视频时文件发生了变化。", "The original video changed while Motif was reading it."))
            }
            offset += Int64(data.count)
            digest.update(data: data)
            let fraction = Double(offset) / Double(info.st_size)
            if fraction >= next {
                progress(fraction)
                next = fraction + 0.015
            }
        }
        guard offset == info.st_size, stamp(url) == stamp(info) else {
            throw Issue(motifText("读取原视频时文件发生了变化。", "The original video changed while Motif was reading it."))
        }
        return (offset, Data(digest.finalize()).base64EncodedString())
    }

    @discardableResult static func save(
        to url: URL, sources: [Source], payload: [String: Any],
        previous: Saved? = nil, token: Cancellation, progress: (Double) -> Void
    ) throws -> Saved {
        let path = try diskPath(url)
        guard url.pathExtension.lowercased() == "motif", !sources.isEmpty
        else { throw Issue(motifText("请选择本机上的 .motif 文件。", "Choose a local .motif file.")) }
        let parent = Darwin.open(
            (path as NSString).deletingLastPathComponent,
            O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard parent >= 0 else {
            throw Issue(motifText("请选择本机上的普通目录。", "Choose a local folder without symbolic links."))
        }
        close(parent)
        let data = try JSONSerialization.data(withJSONObject: payload)
        let state = try JSONDecoder().decode(State.self, from: data)
        var items = [Item]()
        for (i, src) in sources.enumerated() {
            guard src.isCurrent else {
                throw Issue(
                    motifText(
                        "「\(src.name)」自打开后已变更或不可用。请重新打开原片后再保存。",
                        "“\(src.name)” has changed or is unavailable. Reopen the original before saving."))
            }
            let proof: (Int64, String)
            if let verified = previous?.verified[src.id] {
                // ID is unique to the live Source; isCurrent includes inode, size, mtime and ctime.
                proof = (verified.bytes, verified.digest)
            } else {
                proof = try fingerprint(src.url, token: token) {
                    progress((Double(i) + $0) / Double(sources.count))
                }
            }
            items.append(
                Item(
                    id: src.id, path: src.demo || src.colorExample ? nil : src.url.path, bytes: proof.0,
                    digest: proof.1))
        }
        let project = Project(version: 1, files: items, state: state)
        _ = try project.restoredState(sources)
        let encoded = try JSONEncoder().encode(project)
        guard encoded.count <= sizeLimit else {
            throw Issue(motifText("工作区清单超出大小上限。", "This workspace exceeds the file size limit."))
        }
        try token.check()
        let expected = previous.flatMap {
            $0.url.standardizedFileURL == url.standardizedFileURL ? $0.bytes : nil
        }
        if let expected {
            // Coordinate only the small manifest, never the multi-gigabyte originals.
            let coordinator = NSFileCoordinator()
            var accessError: NSError?
            var result: Result<Void, Error>?
            coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: &accessError) { target in
                result = Result {
                    try token.check()
                    guard let current = try? readBytes(target), current == expected else {
                        throw Issue(
                            motifText(
                                "磁盘上的工作区已变更或移走。请按 ⇧⌘S 另存一份。",
                                "The workspace on disk changed or moved. Press ⇧⌘S to save a copy."))
                    }
                    try encoded.write(to: target, options: .atomic)
                }
            }
            if let accessError { throw accessError }
            guard let result else { throw Issue(motifText("无法写入工作区。", "Cannot write the workspace.")) }
            try result.get()
        } else {
            try encoded.write(to: url, options: .atomic)
        }
        return Document(url: url, bytes: encoded, project: project).binding(for: sources)
    }

    private static func readBytes(_ url: URL) throws -> Data {
        let (file, info) = try openLocal(url)
        defer { try? file.close() }
        guard info.st_size <= sizeLimit, let bytes = try file.read(upToCount: sizeLimit + 1),
            bytes.count == Int(info.st_size)
        else {
            throw Issue(motifText("工作区为空、已更改或超过 4 MB。", "The workspace is empty, changed, or exceeds 4 MB."))
        }
        return bytes
    }

    static func read(_ url: URL) throws -> Document {
        guard url.pathExtension.lowercased() == "motif" else {
            throw Issue(motifText("请选择 .motif 工作区。", "Choose a .motif workspace."))
        }
        let data = try readBytes(url)
        guard let doc = try? JSONDecoder().decode(Project.self, from: data),
            doc.version == 1, (1...48).contains(doc.files.count),
            Set(doc.files.map(\.id)).count == doc.files.count,
            Set(doc.files.compactMap(\.path)).count == doc.files.compactMap(\.path).count,
            doc.files.allSatisfy({ item in
                guard item.bytes > 0, Data(base64Encoded: item.digest)?.count == 32 else { return false }
                guard let path = item.path else { return item.id == "demo" || Source.takeFiles[item.id] != nil }
                return UUID(uuidString: item.id) != nil && validPath(path)
                    && movieTypes.contains((path as NSString).pathExtension.lowercased())
            }), doc.validState()
        else {
            throw Issue(
                motifText(
                    "工作区格式无效、版本不兼容，或清单超过 4 MB。",
                    "Invalid workspace, unsupported version or file larger than 4 MB."))
        }
        return Document(url: url, bytes: data, project: doc)
    }

    private func validState() -> Bool {
        let ids = Set(files.map(\.id))
        let s = state
        let rows = s.results ?? []
        let activeList = s.showPicks ? s.picks.map(\.range) : rows
        guard rows.count <= 500, s.picks.count <= 2000, (0...100).contains(s.floor), ids.contains(s.active),
            (0...36000).contains(s.time), (1...32768).contains(s.zoom), (0...36000).contains(s.origin),
            [0.25, 0.5, 0.75, 1, 1.5, 2].contains(s.speed),
            s.focus.map({ activeList.indices.contains($0) && activeList[$0].id == s.active }) ?? true
        else { return false }
        if let other = s.otherOrder {
            guard !rows.isEmpty, other.count == rows.count,
                Set(other.map(\.index)) == Set(rows.indices),
                other.allSatisfy({ (0...100).contains($0.score) })
            else { return false }
        } else if s.colorFirst == true {
            return false
        }
        func valid(_ mark: Mark) -> Bool {
            ids.contains(mark.id) && mark.start >= 0 && mark.start < mark.end
                && mark.end <= 36000.001 && (0...100).contains(mark.score) && Hit.validPhase(mark.phase)
        }
        return valid(s.ref) && rows.allSatisfy(valid)
            && s.picks.allSatisfy { pick in
                pick.range.id == pick.original.id && valid(pick.original) && valid(pick.range)
                    && (pick.reference.map(valid) ?? true)
            }
    }

    // This is called only after native confirmation or a manual relink selection.
    func resolve(
        _ index: Int, demo: URL, replacement: URL? = nil, token: Cancellation,
        progress: (Double) -> Void
    ) throws -> Source {
        let item = files[index]
        let bundled =
            Source.takeFiles[item.id].map { Source.takeURL($0, in: demo.deletingLastPathComponent()) } ?? demo
        let url = replacement ?? item.path.map { URL(fileURLWithPath: $0, isDirectory: false) } ?? bundled
        guard Self.movieTypes.contains(url.pathExtension.lowercased()) else {
            throw Issue(motifText("请选择原视频。", "Choose the original video."))
        }
        let (_, digest) = try Self.fingerprint(url, expectedSize: item.bytes, token: token, progress: progress)
        guard digest == item.digest else {
            throw Issue(motifText("文件内容与原视频不同。", "This file does not match the original video."))
        }
        return try Source(url, sample: item.path == nil && replacement == nil)
    }

    func restoredState(_ sources: [Source]) throws -> [String: Any] {
        guard files.count == sources.count, validState(), Set(sources.map(\.url)).count == sources.count,
            sources.allSatisfy({ $0.isCurrent })
        else {
            throw Issue(motifText("工作区引用的素材重复或状态无效。", "Duplicate media or invalid workspace state."))
        }
        let lookup = Dictionary(uniqueKeysWithValues: zip(files.map(\.id), sources))
        func remap(_ mark: Mark) throws -> Mark {
            guard let file = lookup[mark.id], mark.end <= file.duration + 0.001 else {
                throw Issue(motifText("工作区中的片段超出视频范围。", "A saved clip is outside the video duration."))
            }
            var result = mark
            result.id = file.id
            return result
        }
        var restored = state
        restored.ref = try remap(state.ref)
        restored.results = try state.results?.map(remap)
        restored.picks = try state.picks.map {
            Pick(
                range: try remap($0.range), original: try remap($0.original),
                reference: try $0.reference.map(remap))
        }
        restored.active = lookup[state.active]!.id
        let data = try JSONEncoder().encode(restored)
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
}
