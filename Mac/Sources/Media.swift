import AppKit
import UniformTypeIdentifiers
import WebKit

// Only media explicitly opened in this session can be addressed by the web view.
final class Media: NSObject, WKURLSchemeHandler {
    private var catalog = [String: Source]()
    private var active = Set<ObjectIdentifier>()
    func set(_ sources: [Source]) { catalog = Dictionary(uniqueKeysWithValues: sources.map { ($0.id, $0) }) }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let u = task.request.url, u.host == "media",
            let source = catalog[u.deletingPathExtension().lastPathComponent], source.isCurrent
        else {
            task.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        do {
            let file = try FileHandle(forReadingFrom: source.url)
            let size = Int(try file.seekToEnd())
            let range = task.request.value(forHTTPHeaderField: "Range")
            var from = 0
            var to = size - 1
            if let r = range, r.hasPrefix("bytes=") {
                let parts = r.dropFirst(6).components(separatedBy: "-")
                if parts.count == 2 {
                    if parts[0].isEmpty {
                        from = max(0, size - (Int(parts[1]) ?? size))
                    } else {
                        from = Int(parts[0]) ?? 0
                        to = min(to, Int(parts[1]) ?? to)
                    }
                }
            }
            guard from >= 0, to >= from, to < size else { throw URLError(.badServerResponse) }
            let mime = UTType(filenameExtension: source.url.pathExtension)?.preferredMIMEType ?? "video/mp4"
            var fields = [
                "Content-Type": mime, "Content-Length": String(to - from + 1), "Accept-Ranges": "bytes",
                "Cache-Control": "no-store",
            ]
            if range != nil { fields["Content-Range"] = "bytes \(from)-\(to)/\(size)" }
            let response = HTTPURLResponse(
                url: u, statusCode: range == nil ? 200 : 206, httpVersion: "HTTP/1.1", headerFields: fields)!
            try file.seek(toOffset: UInt64(from))
            let key = ObjectIdentifier(task)
            active.insert(key)
            task.didReceive(response)
            let remaining = task.request.httpMethod == "HEAD" ? 0 : to - from + 1
            send(file, remaining: remaining, task: task, key: key)
        } catch { task.didFailWithError(error) }
    }
    // Read one chunk at a time. All task callbacks run on the main queue, so
    // a seek can stop an in-flight response without draining a large movie.
    private func send(_ file: FileHandle, remaining: Int, task: WKURLSchemeTask, key: ObjectIdentifier) {
        guard active.contains(key) else { return }
        guard remaining > 0 else {
            active.remove(key)
            task.didFinish()
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let data = try? file.read(upToCount: min(remaining, 524288))
            DispatchQueue.main.async {
                guard self.active.contains(key) else { return }
                guard let data, !data.isEmpty else {
                    self.active.remove(key)
                    task.didFailWithError(URLError(.cannotDecodeContentData))
                    return
                }
                task.didReceive(data)
                self.send(file, remaining: remaining - data.count, task: task, key: key)
            }
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        active.remove(ObjectIdentifier(task))
    }
}

final class Viewer: WKWebView {
    var onDrop: (([URL]) -> Void)?
    private func files(_ sender: NSDraggingInfo) -> [URL] {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        return
            (sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL] ?? [])
    }
    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard !files(sender).isEmpty else { return [] }
        evaluateJavaScript("document.body.classList.add('drop');void 0")
        return .copy
    }
    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        files(sender).isEmpty ? [] : .copy
    }
    override func draggingExited(_ sender: NSDraggingInfo?) {
        evaluateJavaScript("document.body.classList.remove('drop');void 0")
    }
    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool { true }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        draggingExited(sender)
        let urls = files(sender)
        guard !urls.isEmpty else { return false }
        onDrop?(urls)
        return true
    }
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) { menu.removeAllItems() }
}
