import AppKit
import UniformTypeIdentifiers
import WebKit

typealias Obj = [String: Any]
typealias Reply = (Any?, String?) -> Void

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandlerWithReply,
    WKNavigationDelegate
{
    var window: NSWindow!
    var view: Viewer!
    let media = Media(), library = Library()
    var sources = [Source]()
    var ticket: Cancellation?
    var lastExport: URL?
    var savedProject: Project.Saved?
    private var ready = false
    private var launchURLs = [URL]()

    func application(_ application: NSApplication, open urls: [URL]) {
        if ready { dropped(urls) } else { launchURLs.append(contentsOf: urls) }
    }
    var inPanel = false, quitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.appearance = NSAppearance(named: .darkAqua)
        let frame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1320, height: 850)
        let rect = NSRect(x: 0, y: 0, width: min(1330, frame.width - 46), height: min(855, frame.height - 36))
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .miniaturizable, .closable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.title = "Motif"
        window.delegate = self
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.backgroundColor = NSColor(white: 0.09, alpha: 1)
        window.minSize = NSSize(width: 970, height: 648)
        window.center()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.setURLSchemeHandler(media, forURLScheme: "motif")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "bridge")
        view = Viewer(frame: rect, configuration: config)
        view.underPageBackgroundColor = window.backgroundColor
        view.navigationDelegate = self
        view.registerForDraggedTypes([.fileURL])
        view.onDrop = { [weak self] urls in self?.dropped(urls) }
        window.contentView = view
        let html = library.root.appendingPathComponent("UI/index.html")
        view.loadFileURL(html, allowingReadAccessTo: html.deletingLastPathComponent())
        window.makeKeyAndOrderFront(nil)
        buildMenu()
        NSApp.activate(ignoringOtherApps: true)
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        decisionHandler(
            action.request.url?.isFileURL == true
                && action.request.url?.path == library.root.appendingPathComponent("UI/index.html").path
                ? .allow : .cancel)
    }

    // Manual review is expensive. A cancelled file dialog must not mark
    // the current workspace as saved. Only a completed save or load can do so.
    func confirmReplacement() -> Bool {
        guard window.isDocumentEdited else { return true }
        let alert = NSAlert()
        alert.messageText = motifText("有尚未保存的复核记录", "Unsaved review decisions")
        alert.informativeText = motifText(
            "继续会丢弃当前工作区的修改。选择返回可继续编辑或按 ⌘S 保存。",
            "Continuing discards your edits. Go back to keep reviewing or press ⌘S to save.")
        alert.addButton(withTitle: motifText("返回编辑", "Go Back"))
        alert.addButton(withTitle: motifText("丢弃修改", "Discard Changes")).hasDestructiveAction = true
        return alert.runModal() == .alertSecondButtonReturn
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !inPanel, confirmReplacement() else { return false }
        sender.isDocumentEdited = false
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !inPanel, confirmReplacement() else { return .terminateCancel }
        if ticket != nil {
            quitting = true
            ticket?.cancel()
            return .terminateLater
        }
        return .terminateNow
    }
    func buildMenu() {
        let bar = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let item = bar.addItem(withTitle: name, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: name)
            item.submenu = menu
            return menu
        }
        let app = menu("Motif")
        app.addItem(withTitle: motifText("偏好设置…", "Settings…"), action: #selector(settings), keyEquivalent: ",")
        app.addItem(withTitle: motifText("关于 Motif", "About Motif"), action: #selector(help), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(
            withTitle: motifText("隐藏 Motif", "Hide Motif"), action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h")
        app.addItem(
            withTitle: motifText("退出 Motif", "Quit Motif"), action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q")
        let file = menu(motifText("文件", "File"))
        file.addItem(
            withTitle: motifText("打开视频…", "Open Videos…"), action: #selector(openMedia), keyEquivalent: "o")
        file.addItem(
            withTitle: motifText("追加视频…", "Add Videos…"), action: #selector(appendMedia), keyEquivalent: "a"
        ).keyEquivalentModifierMask = [.command, .shift]
        file.addItem(
            withTitle: motifText("打开机械臂示例", "Open Robot Example"), action: #selector(demo), keyEquivalent: "")
        file.addItem(
            withTitle: motifText("打开同色物体示例", "Open Color Example"), action: #selector(colorDemo),
            keyEquivalent: "")
        file.addItem(.separator())
        file.addItem(
            withTitle: motifText("打开工作区…", "Open Workspace…"), action: #selector(openProject),
            keyEquivalent: "o"
        ).keyEquivalentModifierMask = [.command, .shift]
        file.addItem(
            withTitle: motifText("保存工作区…", "Save Workspace…"), action: #selector(saveProject),
            keyEquivalent: "s")
        file.addItem(
            withTitle: motifText("另存工作区…", "Save Workspace As…"), action: #selector(saveProjectAs),
            keyEquivalent: "s"
        ).keyEquivalentModifierMask = [.command, .shift]
        file.addItem(.separator())
        file.addItem(
            withTitle: motifText("导出已选…", "Export Selection…"), action: #selector(save), keyEquivalent: "e")
        file.addItem(.separator())
        file.addItem(
            withTitle: motifText("关闭窗口", "Close Window"), action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "w")
        let edit = menu(motifText("编辑", "Edit"))
        for (text, key, action) in [
            (motifText("剪切", "Cut"), "x", "cut:"), (motifText("拷贝", "Copy"), "c", "copy:"),
            (motifText("粘贴", "Paste"), "v", "paste:"), (motifText("全选", "Select All"), "a", "selectAll:"),
        ] {
            edit.addItem(withTitle: text, action: Selector(action), keyEquivalent: key)
        }
        let helpMenu = menu(motifText("帮助", "Help"))
        helpMenu.addItem(
            withTitle: motifText("使用指南与快捷键", "Guide and Shortcuts"), action: #selector(help), keyEquivalent: "/"
        )
        NSApp.mainMenu = bar
    }
    @objc func settings() { send("settings") }
    @objc func help() { send("help") }
    @objc func openMedia() { send("open") }
    @objc func appendMedia() { send("append") }
    @objc func openProject() { send("openProject") }
    @objc func saveProject() { send("saveProject") }
    @objc func saveProjectAs() { send("saveProjectAs") }
    @objc func demo() { send("demo") }
    @objc func colorDemo() { send("colorDemo") }
    @objc func save() { send("export") }

    func send(_ event: String, _ data: Any = [:]) {
        view.callAsyncJavaScript(
            "window.receive?.(event,data)", arguments: ["event": event, "data": data], in: nil, in: .page,
            completionHandler: nil)
    }
    func dropped(_ urls: [URL]) {
        guard ticket == nil, !inPanel else {
            send("error", motifText("请先结束当前任务", "Finish the current task first."))
            return
        }
        guard confirmReplacement() else { return }
        if urls.count == 1, let file = urls.first, file.pathExtension.lowercased() == "motif" {
            do {
                let project = try Project.read(file)
                send("prepareProject")
                confirm(project) { data, problem in
                    self.send("project", data as? Obj ?? ["problem": problem ?? ""])
                }
            } catch { send("error", error.localizedDescription) }
            return
        }
        send("prepareVideos")
        install(urls) { data, problem in
            self.send("files", data as? Obj ?? ["problem": problem ?? ""])
        }
    }

    private static func additions(_ urls: [URL], to previous: [Source]) throws -> [URL] {
        guard !urls.isEmpty, urls.count <= 48 else {
            throw Issue(motifText("请一次打开 1 到 48 个视频。", "Choose between 1 and 48 videos."))
        }
        guard urls.allSatisfy({ $0.isFileURL && Project.movieTypes.contains($0.pathExtension.lowercased()) })
        else {
            throw Issue(motifText("请选择 MP4、MOV 或 M4V 视频。", "Choose MP4, MOV or M4V videos."))
        }
        var known = Set(previous.map { $0.url.standardizedFileURL })
        let added = urls.filter { known.insert($0.standardizedFileURL).inserted }
        guard !added.isEmpty else {
            throw Issue(motifText("所选视频已在当前批次中。", "These videos are already in this workspace."))
        }
        guard previous.count + added.count <= 48 else {
            throw Issue(motifText("每个工作区最多可放 48 个视频。", "A workspace can contain up to 48 videos."))
        }
        return added
    }

    // Read metadata away from AppKit. The existing workspace remains intact
    // until every requested source is local, valid and ready to play.
    func install(_ urls: [URL], append: Bool = false, sample: Bool = false, reply: @escaping Reply) {
        let previous = append ? sources : []
        background({ token in
            let added = try Self.additions(urls, to: previous)
            var imported = [Source]()
            for (i, file) in added.enumerated() {
                try token.check()
                self.progress(
                    Double(i) / Double(added.count),
                    motifText("准备视频 ", "Opening ") + file.lastPathComponent)
                try Source.prepare(file, token: token)
                imported.append(try Source(file, sample: sample))
            }
            try token.check()
            return previous + imported
        }) { result in
            do { reply(try self.activate(result.get(), append: append), nil) } catch {
                reply(nil, error.localizedDescription)
            }
        }
    }

    func activate(_ new: [Source], append: Bool = false) throws -> Obj {
        let step = Library.interval(new)
        guard step <= 2 else {
            throw Issue(
                motifText(
                    "这批素材超过 10 小时。请分批打开，保留足够的采样密度。",
                    "The total exceeds 10 hours. Open fewer videos to retain enough detail for matching."))
        }
        let keepIndex = append && step == Library.interval(sources)
        if !append {
            savedProject = nil
            window.representedURL = nil
            window.title = "Motif"
            window.isDocumentEdited = false
        }
        media.set(new)
        sources = new
        if !keepIndex { library.worker.async { self.library.reset() } }
        return ["items": new.map { $0.json }, "step": step]
    }

    func choose(folder: Bool, append: Bool = false, completion: @escaping ([URL]) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !folder
        panel.canChooseDirectories = folder
        panel.allowsMultipleSelection = !folder
        panel.canCreateDirectories = folder
        panel.prompt = folder ? motifText("导出到此处", "Export Here") : motifText("打开", "Open")
        panel.message =
            folder
            ? motifText("将在此处新建一个 Motif 文件夹。", "Motif will create a new folder here.")
            : append
                ? motifText("追加视频，保留当前素材和参考动作。", "Add videos to the current workspace and keep your reference.")
                : motifText(
                    "可多选，在整批视频中查找同一动作。将替换当前素材。",
                    "Choose one or more videos to search together. This replaces the current workspace.")
        if !folder {
            panel.allowedContentTypes = [.mpeg4Movie, .quickTimeMovie, UTType(filenameExtension: "m4v")!]
        }
        inPanel = true
        panel.beginSheetModal(for: window) { result in
            self.inPanel = false
            completion(result == .OK ? panel.urls : [])
        }
    }
    func progress(_ amount: Double, _ title: String) {
        DispatchQueue.main.async { self.send("progress", ["amount": amount, "title": title]) }
    }
    func task(_ reply: @escaping Reply, _ work: @escaping (Cancellation) throws -> Obj) {
        background(work) { result in
            switch result {
            case .success(let obj): reply(obj, nil)
            case .failure(let e): reply(nil, e.localizedDescription)
            }
        }
    }
    func background<T>(
        _ work: @escaping (Cancellation) throws -> T, completion: @escaping (Result<T, Error>) -> Void
    ) {
        let token = Cancellation()
        ticket = token
        library.worker.async {
            let result = Result { try work(token) }
            DispatchQueue.main.async {
                self.ticket = nil
                if self.quitting {
                    NSApp.reply(toApplicationShouldTerminate: true)
                    return
                }
                completion(result)
            }
        }
    }
    func hit(_ body: Obj?) throws -> Hit {
        guard let body = body, let id = body["id"] as? String, let f = sources.first(where: { $0.id == id }),
            let a = body["start"] as? Double, let b = body["end"] as? Double, a >= 0, b > a,
            b <= f.duration + 0.001
        else { throw Issue(motifText("片段范围无效", "Invalid clip range.")) }
        let phase = (body["phase"] as? [NSNumber])?.map(\.floatValue)
        return Hit(
            id: id, start: a, end: min(b, f.duration), score: (body["score"] as? NSNumber)?.floatValue ?? 100,
            phase: Hit.validPhase(phase) ? phase : nil,
            kind: (body["kind"] as? String).flatMap(ReferenceKind.init(rawValue:)))
    }
    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler reply: @escaping Reply
    ) {
        guard message.frameInfo.isMainFrame, let body = message.body as? Obj, let op = body["op"] as? String
        else {
            reply(nil, motifText("请求无效", "Invalid request."))
            return
        }
        do {
            switch op {
            case "ready":
                ready = true
                reply(true, nil)
                if !launchURLs.isEmpty {
                    let urls = launchURLs
                    launchURLs.removeAll()
                    DispatchQueue.main.async { self.dropped(urls) }
                }
            case "edits":
                window.isDocumentEdited = body["value"] as? Bool ?? true
                reply(true, nil)
            case "cancel":
                ticket?.cancel()
                reply(true, nil)
            case "show":
                if let url = lastExport { NSWorkspace.shared.open(url) }
                reply(true, nil)
            case "drag":
                if let e = NSApp.currentEvent, e.type == .leftMouseDown || e.type == .leftMouseDragged {
                    window.performDrag(with: e)
                }
                reply(true, nil)
            case "photos":
                guard let id = body["id"] as? String, let f = sources.first(where: { $0.id == id }) else {
                    throw Issue(motifText("视频不可用。", "Video unavailable."))
                }
                if let r = body["range"] as? Obj, let start = r["start"] as? Double,
                    let end = r["end"] as? Double
                {
                    DispatchQueue.global(qos: .userInitiated).async {
                        let images = f.boundaries(start: start, end: end)
                        DispatchQueue.main.async { reply(images, nil) }
                    }
                    return
                }
                guard let times = body["times"] as? [Double], times.count <= 50 else {
                    throw Issue(motifText("缩略图参数无效", "Invalid preview settings."))
                }
                let exact = times.count == 1 && body["exact"] as? Bool == true
                DispatchQueue.global(qos: .userInitiated).async {
                    let images = f.photos(times, size: exact ? 1680 : 248, exact: exact)
                    DispatchQueue.main.async { reply(images, nil) }
                }
            default:
                guard ticket == nil, !inPanel else {
                    throw Issue(motifText("请先结束当前任务", "Finish the current task first."))
                }
                if ["open", "demo", "colorDemo", "openProject"].contains(op), !confirmReplacement() {
                    reply(false, nil)
                    return
                }
                switch op {
                case "language":
                    if let language = body["language"] as? String, ["zh", "en"].contains(language) {
                        UserDefaults.standard.set(language, forKey: "motifLanguage")
                        buildMenu()
                    }
                    reply(["language": motifText("zh", "en")], nil)
                case "preferences":
                    let value = body["enabled"] as? Bool
                    let scenes = body["scenes"] as? Bool
                    let clear = body["clear"] as? Bool == true
                    task(reply) { _ in
                        if let value { self.library.cacheEnabled = value }
                        if let scenes { self.library.crossSceneEnabled = scenes }
                        if clear { try self.library.clearCache() }
                        return [
                            "enabled": self.library.cacheEnabled, "size": self.library.cacheSize(),
                            "limit": Library.cacheLimit, "scenes": self.library.crossSceneEnabled,
                            "actionModel": self.library.hasActions,
                        ]
                    }
                case "external":
                    let links = [
                        "site": "https://ry3ng.github.io/motif/",
                        "feedback": "https://github.com/Ry3nG/motif/issues",
                    ]
                    guard let key = body["link"] as? String, let address = links[key],
                        let url = URL(string: address),
                        NSWorkspace.shared.open(url)
                    else { throw Issue(motifText("无法在浏览器中打开链接。", "Could not open this link in a browser.")) }
                    reply(true, nil)
                case "colorDemo":
                    let takes = Source.takeFiles.values.sorted().map { Source.takeURL($0, in: library.root) }
                    install(takes, sample: true, reply: reply)
                case "demo":
                    reply(
                        try activate([Source(library.root.appendingPathComponent("demo.mp4"), sample: true)]),
                        nil)
                case "saveProject", "saveProjectAs":
                    guard let state = body["state"] as? Obj else {
                        throw Issue(motifText("请先打开视频。", "Open a video first."))
                    }
                    writeProject(state, saveAs: op == "saveProjectAs", reply: reply)
                case "openProject":
                    readProject(reply: reply)
                case "open", "append":
                    choose(folder: false, append: op == "append") { urls in
                        guard !urls.isEmpty else {
                            reply(false, nil)
                            return
                        }
                        self.install(urls, append: op == "append", reply: reply)
                    }
                case "search":
                    let ref = try hit(body["ref"] as? Obj)
                    let files = sources
                    let choice = body["discoverIn"] as? String
                    task(reply) { token in
                        try self.library.search(
                            files, ref: ref, discoverIn: choice, token: token, progress: self.progress)
                    }
                case "export":
                    let rows = try (body["rows"] as? [Obj] ?? []).map { record in
                        let query = try (record["reference"] as? Obj).map { try hit($0) }
                        return try Exporter.Entry(
                            range: hit(record["range"] as? Obj),
                            original: hit(record["original"] as? Obj), reference: query)
                    }
                    guard !rows.isEmpty else {
                        throw Issue(motifText("请先勾选片段", "Select at least one clip."))
                    }
                    let files = sources
                    let clips = body["clips"] as? Bool ?? false
                    choose(folder: true) { urls in
                        guard let dir = urls.first else {
                            reply(false, nil)
                            return
                        }
                        self.task(reply) { token in
                            let out = try Exporter.write(
                                rows: rows, sources: files, directory: dir, clips: clips, token: token
                            ) { self.progress($0, motifText("正在导出", "Exporting")) }
                            DispatchQueue.main.async { self.lastExport = out }
                            return ["name": out.lastPathComponent]
                        }
                    }
                default: throw Issue(motifText("无法识别此操作", "Unknown action."))
                }
            }
        } catch { reply(nil, error.localizedDescription) }
    }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
