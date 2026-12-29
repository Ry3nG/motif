import AppKit
import UniformTypeIdentifiers

extension App {
    func bindProject(_ saved: Project.Saved) {
        savedProject = saved
        window.representedURL = saved.url
        window.title = saved.url.lastPathComponent
        window.isDocumentEdited = false
    }

    func writeProject(_ state: Obj, saveAs: Bool = false, reply: @escaping Reply) {
        let files = sources
        let previous = savedProject
        func store(_ url: URL) {
            self.background({ token in
                try Project.save(to: url, sources: files, payload: state, previous: previous, token: token) {
                    self.progress($0, motifText("核对原片并保存工作区", "Verifying media and saving workspace"))
                }
            }) { result in
                switch result {
                case .success(let saved):
                    self.bindProject(saved)
                    reply(["name": saved.url.lastPathComponent], nil)
                case .failure(let error): reply(nil, error.localizedDescription)
                }
            }
        }
        if !saveAs, let previous {
            store(previous.url)
            return
        }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "motif")!]
        if let previous {
            panel.directoryURL = previous.url.deletingLastPathComponent()
            panel.nameFieldStringValue =
                previous.url.deletingPathExtension().lastPathComponent + motifText(" 副本.motif", " Copy.motif")
        } else {
            panel.nameFieldStringValue = "Motif.motif"
        }
        panel.prompt = motifText("保存", "Save")
        panel.message = motifText(
            "清单包含原视频的完整路径、内容指纹、参考动作与匹配结果。保留本地原视频，分享清单前请留意路径中的个人信息。",
            "The workspace stores full paths, fingerprints, your reference and matches. Keep the original videos. Check paths for personal information before sharing."
        )
        inPanel = true
        panel.beginSheetModal(for: window) { result in
            self.inPanel = false
            guard result == .OK, let url = panel.url else {
                reply(false, nil)
                return
            }
            store(url)
        }
    }

    func readProject(reply: @escaping Reply) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "motif")!]
        panel.prompt = motifText("预览", "Review")
        panel.message = motifText(
            "打开 .motif 工作区。下一步将预览素材清单。",
            "Choose a .motif workspace. You can review the media list before opening it.")
        panel.resolvesAliases = false
        inPanel = true
        panel.beginSheetModal(for: window) { result in
            self.inPanel = false
            guard result == .OK, let url = panel.url else {
                reply(false, nil)
                return
            }
            do {
                let project = try Project.read(url)
                self.confirm(project, reply: reply)
            } catch { reply(nil, error.localizedDescription) }
        }
    }

    func confirm(_ document: Project.Document, reply: @escaping Reply) {
        let project = document.project
        let alert = NSAlert()
        alert.messageText = motifText("打开这个工作区？", "Open this workspace?")
        alert.informativeText = motifText(
            "请确认清单中全部 \(project.files.count) 个视频都可信。继续后，Motif 会读取下列本地文件以核对内容，成功后替换当前工作区。",
            "Review all \(project.files.count) entries below. Only continue if you trust them. Motif will read these local files and replace your current workspace after verification."
        )
        let box = NSScrollView(
            frame: NSRect(x: 0, y: 0, width: 465, height: min(185, 52 * project.files.count + 30)))
        box.hasVerticalScroller = true
        box.borderType = .bezelBorder
        let list = NSTextView(frame: NSRect(origin: .zero, size: box.contentSize))
        list.isEditable = false
        list.isRichText = false
        list.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        list.isVerticallyResizable = true
        list.autoresizingMask = .width
        list.textContainer?.widthTracksTextView = true
        list.textContainerInset = NSSize(width: 5, height: 7)
        list.string = project.files.map(\.label).joined(separator: "\n\n")
        box.documentView = list
        alert.accessoryView = box
        alert.addButton(withTitle: motifText("核对并打开", "Verify and Open")).keyEquivalent = ""
        alert.addButton(withTitle: motifText("取消", "Cancel")).keyEquivalent = "\u{1b}"
        inPanel = true
        alert.beginSheetModal(for: window) { result in
            self.inPanel = false
            guard result == .alertFirstButtonReturn else {
                reply(false, nil)
                return
            }
            self.restore(document, reply: reply)
        }
    }

    // Check old and replacement files on the worker. Only publish a complete, verified batch.
    func restore(
        _ document: Project.Document, resolved: [Source] = [], replacement: URL? = nil,
        reply: @escaping Reply
    ) {
        let project = document.project
        let demo = library.root.appendingPathComponent("demo.mp4")
        background({ token -> ([Source], String?) in
            var files = resolved
            for i in resolved.count..<project.files.count {
                do {
                    let src = try project.resolve(
                        i, demo: demo, replacement: i == resolved.count ? replacement : nil, token: token
                    ) {
                        self.progress(
                            (Double(i) + $0) / Double(project.files.count),
                            motifText(
                                "核对原片 \(i+1) / \(project.files.count)",
                                "Verifying media \(i+1) / \(project.files.count)"))
                    }
                    guard !files.contains(where: { $0.url == src.url }) else {
                        throw Issue(motifText("这个视频已用于另一项。", "Another entry already uses this video."))
                    }
                    files.append(src)
                } catch {
                    try token.check()
                    return (files, error.localizedDescription)
                }
            }
            try token.check()
            return (files, nil)
        }) { result in
            do {
                let (files, problem) = try result.get()
                if let problem {
                    let old = project.files[files.count].label
                    let panel = NSOpenPanel()
                    panel.title = motifText("重新定位原视频", "Locate Original Video")
                    panel.message = motifText(
                        "\(problem)\n\(old)\n请选择相同内容的原件。取消会保留当前工作区。",
                        "\(problem)\n\(old)\nChoose an identical copy of the original. Cancel to keep your current workspace."
                    )
                    panel.prompt = motifText("核对原件", "Verify Original")
                    panel.allowedContentTypes = [
                        .mpeg4Movie, .quickTimeMovie, UTType(filenameExtension: "m4v")!,
                    ]
                    panel.resolvesAliases = false
                    self.inPanel = true
                    panel.beginSheetModal(for: self.window) { choice in
                        self.inPanel = false
                        guard choice == .OK, let url = panel.url else {
                            reply(false, nil)
                            return
                        }
                        self.restore(document, resolved: files, replacement: url, reply: reply)
                    }
                    return
                }
                let state = try project.restoredState(files)
                var output = try self.activate(files)
                self.bindProject(document.binding(for: files))
                output["state"] = state
                output["name"] = document.url.lastPathComponent
                reply(output, nil)
            } catch { reply(nil, error.localizedDescription) }
        }
    }
}
