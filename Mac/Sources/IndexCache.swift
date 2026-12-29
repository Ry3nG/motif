import CryptoKit
import Foundation

// Only Library.worker accesses the cache. A file contains a revision digest,
// uncompressed Float32 features and a SHA-256 checksum. No media or paths.
struct IndexCache {
    static var location: URL {
        URL.cachesDirectory.appendingPathComponent("local.motif.studio/VisualIndex", isDirectory: true)
    }
    let directory: URL
    let limit: Int64
    private let files = FileManager.default
    private let chunk = 1 << 20

    private func location(_ source: Source) -> URL {
        let digest = SHA256.hash(data: Data(source.url.standardizedFileURL.path.utf8))
        let key = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(key + ".midx")
    }

    private func header(_ source: Source, _ step: Double) -> Data {
        // Bump the format version if sampling, model weights or preprocessing change.
        let spec =
            "motif-1/dinov2-s14/\(Film.dims)/\(source.revision)/\(source.duration.bitPattern)/\(step.bitPattern)"
        return Data(SHA256.hash(data: Data(spec.utf8)))
    }

    private func entries() throws -> [(url: URL, size: Int64, used: Date)] {
        guard files.fileExists(atPath: directory.path) else { return [] }
        let keys: Set<URLResourceKey> = [
            .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey,
        ]
        let urls = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
        return try urls.compactMap { url in
            guard url.pathExtension == "midx" || url.pathExtension == "partial" else { return nil }
            let v = try url.resourceValues(forKeys: keys)
            guard v.isRegularFile == true, v.isSymbolicLink != true else { return nil }
            return (url, Int64(v.fileSize ?? 0), v.contentModificationDate ?? .distantPast)
        }
    }

    func size() -> Int64 { (try? entries().reduce(Int64(0)) { $0 + $1.size }) ?? 0 }

    func clear() throws {
        for item in try entries() { try files.removeItem(at: item.url) }
    }

    func invalidate(_ source: Source) {
        try? files.removeItem(at: location(source))
    }

    func contains(_ film: Film) -> Bool {
        let file = location(film.source)
        guard let input = try? FileHandle(forReadingFrom: file) else { return false }
        defer { try? input.close() }
        return (try? input.read(upToCount: 32)) == header(film.source, film.step)
    }

    func load(_ source: Source, step: Double, token: Cancellation) throws -> Film? {
        let file = location(source)
        let count = Int(ceil(source.duration / step)) * Film.dims
        let bytes = count * MemoryLayout<Float>.stride
        guard
            let info = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
            info.isRegularFile == true, info.isSymbolicLink != true
        else { return nil }
        func miss() -> Film? {
            invalidate(source)
            return nil
        }
        guard info.fileSize == bytes + 64, bytes + 64 <= limit else { return miss() }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        guard try handle.read(upToCount: 32) == header(source, step) else { return miss() }
        var sha = SHA256()
        // Read into the final array in chunks so even a 10-hour index needs
        // just one large allocation and cancellation stays responsive.
        var values = [Float](repeating: 0, count: count)
        let complete = try values.withUnsafeMutableBytes { buffer -> Bool in
            var offset = 0
            while offset < bytes {
                try token.check()
                let address = buffer.baseAddress!.advanced(by: offset)
                let n = Darwin.read(handle.fileDescriptor, address, min(chunk, bytes - offset))
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { return false }
                sha.update(bufferPointer: UnsafeRawBufferPointer(start: address, count: n))
                offset += n
            }
            return true
        }
        guard complete, try handle.read(upToCount: 32) == Data(sha.finalize()) else { return miss() }
        try? files.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        return Film(source: source, step: step, features: values)
    }

    func save(_ film: Film, token: Cancellation) throws {
        let bytes = Int64(film.features.count * MemoryLayout<Float>.stride + 64)
        guard bytes <= limit else {
            throw Issue(motifText("索引超出缓存上限", "This index exceeds the storage limit."))
        }
        try token.check()
        try files.createDirectory(
            at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = location(film.source)
        let temp = directory.appendingPathComponent(UUID().uuidString + ".partial")
        let previous = try entries()
        var total = bytes
        for item in previous {
            if item.url.pathExtension == "partial" {
                try files.removeItem(at: item.url)
            } else if item.url.path != file.path {
                total += item.size
            }
        }
        for item in previous.sorted(by: { $0.used < $1.used })
        where total > limit && item.url.pathExtension == "midx" && item.url.path != file.path {
            try token.check()
            try files.removeItem(at: item.url)
            total -= item.size
        }
        guard files.createFile(atPath: temp.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw Issue(motifText("无法创建本机索引", "Could not create a local index."))
        }
        defer { try? files.removeItem(at: temp) }
        let handle = try FileHandle(forWritingTo: temp)
        do {
            try handle.write(contentsOf: header(film.source, film.step))
            var sha = SHA256()
            try film.features.withUnsafeBytes { buffer in
                for offset in stride(from: 0, to: buffer.count, by: chunk) {
                    try token.check()
                    let block = Data(
                        bytesNoCopy: UnsafeMutableRawPointer(mutating: buffer.baseAddress! + offset),
                        count: min(chunk, buffer.count - offset), deallocator: .none)
                    sha.update(data: block)
                    try handle.write(contentsOf: block)
                }
            }
            try handle.write(contentsOf: Data(sha.finalize()))
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
        try token.check()
        guard film.source.isCurrent, rename(temp.path, file.path) == 0 else {
            throw Issue(motifText("无法保存本机索引", "Could not save the local index."))
        }
    }
}
