import AppKit

/// Mirrors the JSON printed by `ytm now --json`.
struct NowPlaying: Decodable {
    let title: String?
    let byline: String?
    let time: String?
    let playing: Bool
    let liked: Bool
    let volume: Int?
    let muted: Bool
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let queue = DispatchQueue(label: "com.ronhouben.ytmbar.cli")

    private let nowItem = NSMenuItem(title: "Nothing playing", action: nil, keyEquivalent: "")
    private let bylineItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let timeItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let playItem = NSMenuItem(title: "Play", action: nil, keyEquivalent: "")
    private let prevItem = NSMenuItem(title: "Previous", action: nil, keyEquivalent: "")
    private let nextItem = NSMenuItem(title: "Next", action: nil, keyEquivalent: "")
    private let muteItem = NSMenuItem(title: "Mute", action: nil, keyEquivalent: "")
    private let volumeSlider = NSSlider(value: 100, minValue: 0, maxValue: 100, target: nil, action: nil)

    private var ytmPath = "ytm"
    private var polling = false
    private var menuOpen = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        ytmPath = Self.resolveYtm()
        buildMenu()
        statusItem.menu = menu
        menu.delegate = self
        setIcon(playing: false, muted: false)
        refresh()
        Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    // MARK: - menu

    private func buildMenu() {
        for item in [nowItem, bylineItem, timeItem] {
            item.isEnabled = false
        }
        bylineItem.attributedTitle = NSAttributedString(
            string: "",
            attributes: [.font: NSFont.systemFont(ofSize: 11)]
        )

        playItem.target = self
        playItem.action = #selector(togglePlay)
        prevItem.target = self
        prevItem.action = #selector(previousTrack)
        nextItem.target = self
        nextItem.action = #selector(nextTrack)
        muteItem.target = self
        muteItem.action = #selector(toggleMute)

        volumeSlider.target = self
        volumeSlider.action = #selector(volumeChanged(_:))
        volumeSlider.isContinuous = false
        volumeSlider.controlSize = .small
        volumeSlider.frame = NSRect(x: 14, y: 0, width: 220, height: 24)
        let volumeItem = NSMenuItem()
        volumeItem.view = volumeSlider

        let volumeLabel = NSMenuItem(title: "Volume", action: nil, keyEquivalent: "")
        volumeLabel.isEnabled = false

        let quitItem = NSMenuItem(
            title: "Quit YTMBar",
            action: #selector(quit),
            keyEquivalent: "q"
        )
        quitItem.target = self

        menu.addItem(nowItem)
        menu.addItem(bylineItem)
        menu.addItem(timeItem)
        menu.addItem(.separator())
        menu.addItem(prevItem)
        menu.addItem(playItem)
        menu.addItem(nextItem)
        menu.addItem(.separator())
        menu.addItem(volumeLabel)
        menu.addItem(volumeItem)
        menu.addItem(muteItem)
        menu.addItem(.separator())
        menu.addItem(quitItem)
    }

    func menuWillOpen(_ menu: NSMenu) {
        menuOpen = true
        refresh()
    }

    func menuDidClose(_ menu: NSMenu) {
        menuOpen = false
    }

    // MARK: - state

    private func refresh() {
        guard !polling else { return }
        polling = true
        run(["now", "--json"]) { [weak self] code, output in
            guard let self else { return }
            self.polling = false
            guard code == 0,
                  let data = output.data(using: .utf8),
                  let state = try? JSONDecoder().decode(NowPlaying.self, from: data)
            else { return }
            self.apply(state)
        }
    }

    private func apply(_ state: NowPlaying) {
        nowItem.title = state.title ?? "Nothing playing"
        bylineItem.attributedTitle = NSAttributedString(
            string: state.byline ?? "",
            attributes: [.font: NSFont.systemFont(ofSize: 11)]
        )
        timeItem.title = state.time ?? ""
        playItem.title = state.playing ? "Pause" : "Play"
        muteItem.title = state.muted ? "Unmute" : "Mute"
        if !menuOpen, let volume = state.volume {
            volumeSlider.integerValue = volume
        }
        setIcon(playing: state.playing, muted: state.muted || state.volume == 0)
    }

    private func setIcon(playing: Bool, muted: Bool) {
        let symbol = muted ? "speaker.slash" : (playing ? "music.note" : "pause.circle")
        guard let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "YouTube Music")
        else { return }
        image.isTemplate = true
        statusItem.button?.image = image
    }

    // MARK: - actions

    @objc private func togglePlay() {
        command(["toggle"])
    }

    @objc private func previousTrack() {
        command(["prev"])
    }

    @objc private func nextTrack() {
        command(["next"])
    }

    @objc private func toggleMute() {
        // One command for both directions: mute state comes from `now`, so flip it.
        run(["now", "--json"]) { [weak self] code, output in
            guard let self, code == 0,
                  let data = output.data(using: .utf8),
                  let state = try? JSONDecoder().decode(NowPlaying.self, from: data)
            else { return }
            self.command([state.muted ? "unmute" : "mute"])
        }
    }

    @objc private func volumeChanged(_ sender: NSSlider) {
        command(["volume", String(sender.integerValue)])
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    // MARK: - CLI

    private func command(_ args: [String]) {
        run(args) { [weak self] _, _ in
            self?.refresh()
        }
    }

    /// Runs `ytm <args>` through a login shell so nvm's node is on PATH.
    private func run(_ args: [String], completion: ((Int32, String) -> Void)? = nil) {
        let commandLine = ([ytmPath] + args)
            .map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
            .joined(separator: " ")
        queue.async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/zsh")
            process.arguments = ["-lc", commandLine]
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe
            do {
                try process.run()
            } catch {
                DispatchQueue.main.async { completion?(-1, "") }
                return
            }
            // Never let a wedged player hang the menu bar app.
            DispatchQueue.global().asyncAfter(deadline: .now() + 15) {
                if process.isRunning { process.terminate() }
            }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            let code = process.terminationStatus
            DispatchQueue.main.async { completion?(code, text) }
        }
    }

    private static func resolveYtm() -> String {
        if let override = ProcessInfo.processInfo.environment["YTM_BIN"], !override.isEmpty {
            return override
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = ["-lc", "command -v ytm"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let path = String(decoding: data, as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !path.isEmpty { return path }
        } catch {}
        return "ytm"
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
