import AppKit
import Combine
import MediaPlayer
import ServiceManagement
import SwiftUI

/// Mirrors the JSON printed by `ytm now --json`.
struct NowPlaying: Decodable, Equatable {
    let title: String?
    let byline: String?
    let time: String?
    let elapsed: Int?
    let duration: Int?
    let playing: Bool
    let liked: Bool
    let volume: Int?
    let muted: Bool
    let thumbnail: String?
}

let accent = Color(red: 0.95, green: 0.19, blue: 0.22)
let debugLog = CommandLine.arguments.contains("--diagnose")

// MARK: - model

final class PlayerModel: ObservableObject {
    @Published var state: NowPlaying?
    @Published private(set) var available = true
    @Published private(set) var lastError: String?

    private let ytmPath: String
    private let useShell: Bool
    private let queue = DispatchQueue(label: "com.ronhouben.ytmbar.cli")
    private var timer: Timer?
    private var polling = false

    init(start: Bool = true) {
        let resolved = Self.resolveYtm()
        ytmPath = resolved
        // The bundled CLI is an executable we can launch directly; a PATH
        // lookup still needs a login shell so nvm's node is available.
        useShell = !resolved.hasPrefix(Bundle.main.bundlePath)
        if start { startPolling() }
    }

    var cliPath: String { ytmPath }

    private func startPolling() {
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            self?.refresh()
        }
        timer?.tolerance = 0.4
    }

    func refresh() {
        guard !polling else { return }
        polling = true
        run(["now", "--json"]) { [weak self] code, output in
            guard let self else { return }
            self.polling = false
            guard code == 0,
                  let data = output.data(using: .utf8),
                  let next = try? JSONDecoder().decode(NowPlaying.self, from: data)
            else {
                self.available = false
                // `ytm` prints `error: ...` on failure; keep it for the footer.
                let firstLine = output
                    .split(separator: "\n")
                    .first(where: { $0.hasPrefix("error:") }) ?? output.split(separator: "\n").first
                self.lastError = firstLine.map(String.init) ?? "ytm did not respond"
                return
            }
            self.available = true
            self.lastError = nil
            self.state = next
        }
    }

    func send(_ args: [String]) {
        run(args) { [weak self] _, _ in self?.refresh() }
    }

    func toggleLike() {
        send([(state?.liked ?? false) ? "unlike" : "like"])
    }

    /// Jump to a position in seconds. No refresh during scrubbing: the CLI
    /// would race the drag. `refresh` is used on release instead.
    func seek(_ seconds: Double, refresh: Bool = false) {
        run(["seek", String(Int(seconds.rounded()))]) { [weak self] _, _ in
            if refresh { self?.refresh() }
        }
    }

    /// Relative seek, resolved by the CLI against the player's live position.
    /// Used for arrow keys so repeated presses accumulate instead of all
    /// computing from the same 2-second-old snapshot.
    func seek(by delta: Int, refresh: Bool = true) {
        let argument = delta >= 0 ? "+\(delta)" : "\(delta)"
        run(["seek", argument]) { [weak self] _, _ in
            if refresh { self?.refresh() }
        }
    }

    /// Runs `ytm <args>`, preferring the CLI shipped inside the app bundle.
    private func run(_ args: [String], completion: @escaping (Int32, String) -> Void) {
        let (path, shell) = (ytmPath, useShell)
        let commandLine = ([path] + args)
            .map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
            .joined(separator: " ")
        queue.async {
            let process = Process()
            if shell {
                process.executableURL = URL(fileURLWithPath: "/bin/zsh")
                process.arguments = ["-lc", commandLine]
            } else {
                process.executableURL = URL(fileURLWithPath: path)
                process.arguments = args
            }
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe
            do {
                try process.run()
            } catch {
                DispatchQueue.main.async { completion(-1, "") }
                return
            }
            // Never let a wedged player hang the app.
            DispatchQueue.global().asyncAfter(deadline: .now() + 15) {
                if process.isRunning { process.terminate() }
            }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            let text = String(decoding: data, as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let code = process.terminationStatus
            DispatchQueue.main.async { completion(code, text) }
        }
    }

    private static func resolveYtm() -> String {
        // Shipped inside YTMBar.app by menubar/package.sh: no Node/npm needed.
        if let bundled = Bundle.main.url(
            forResource: "ytm",
            withExtension: nil,
            subdirectory: "cli"
        ) {
            return bundled.path
        }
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

// MARK: - views

struct IconButton: View {
    let symbol: String
    let size: CGFloat
    var tint: Color?
    var help: String
    let action: () -> Void

    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size, weight: .semibold))
                .frame(width: size + 24, height: size + 14)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(tint ?? Color.primary.opacity(0.85))
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(hover ? Color.primary.opacity(0.08) : .clear)
        )
        .onHover { hover = $0 }
        .help(help)
    }
}

struct PlayerView: View {
    @ObservedObject var model: PlayerModel

    @State private var scrub: Double?
    @State private var hoveringBar = false
    @State private var lastSeekAt = Date.distantPast

    private var state: NowPlaying? { model.state }

    private var duration: Int { state?.duration ?? 0 }

    private var fraction: Double {
        guard let elapsed = state?.elapsed, let total = state?.duration, total > 0 else { return 0 }
        return min(1, max(0, Double(elapsed) / Double(total)))
    }

    private var shownElapsed: Int? {
        guard let scrub, duration > 0 else { return state?.elapsed }
        return Int(Double(duration) * scrub)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            header
            transport
            Divider().opacity(0.5)
            footer
        }
        .padding(14)
        .frame(width: 320)
    }

    // MARK: header

    private var header: some View {
        HStack(alignment: .top, spacing: 12) {
            artwork
            VStack(alignment: .leading, spacing: 3) {
                Text(state?.title ?? "Nothing playing")
                    .font(.system(size: 13, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text(state?.byline ?? "")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 2)
                progress
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 62)
        }
    }

    private var artwork: some View {
        Group {
            if let raw = state?.thumbnail, let url = URL(string: raw) {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        artworkPlaceholder
                    }
                }
            } else {
                artworkPlaceholder
            }
        }
        .frame(width: 56, height: 56)
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08))
        )
        .shadow(color: .black.opacity(0.18), radius: 4, y: 2)
    }

    private var artworkPlaceholder: some View {
        ZStack {
            LinearGradient(
                colors: [accent.opacity(0.5), accent.opacity(0.9)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Image(systemName: "music.note")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(.white.opacity(0.92))
        }
    }

    private var progress: some View {
        VStack(alignment: .leading, spacing: 3) {
            GeometryReader { geo in
                let width = geo.size.width
                let position = min(1, max(0, scrub ?? fraction))
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.12)).frame(height: 3)
                    Capsule().fill(accent).frame(width: width * position, height: 3)
                    if hoveringBar || scrub != nil {
                        Circle()
                            .fill(accent)
                            .frame(width: 9, height: 9)
                            .offset(x: max(0, width * position - 4.5))
                            .shadow(color: .black.opacity(0.3), radius: 1.5, y: 0.5)
                    }
                }
                .frame(width: width, height: 3)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
                .onHover { hoveringBar = $0 }
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard duration > 0 else { return }
                            let target = min(1, max(0, value.location.x / width))
                            scrub = target
                            if debugLog { print("scrub \(String(format: "%.2f", target))") }
                            // Throttled while dragging so it audibly scratches
                            // without queueing a process per mouse move.
                            let now = Date()
                            if now.timeIntervalSince(lastSeekAt) > 0.25 {
                                lastSeekAt = now
                                model.seek(Double(duration) * target)
                            }
                        }
                        .onEnded { value in
                            guard duration > 0 else { return }
                            let target = min(1, max(0, value.location.x / width))
                            if debugLog { print("scrub end \(String(format: "%.2f", target))") }
                            model.seek(Double(duration) * target, refresh: true)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { scrub = nil }
                        }
                )
            }
            .frame(height: 12)

            Text("\(clock(shownElapsed)) / \(clock(duration))")
                .font(.system(size: 9.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(.tertiary)
        }
    }

    // MARK: transport

    private var transport: some View {
        ZStack {
            HStack(spacing: 26) {
                IconButton(symbol: "backward.fill", size: 14, help: "Previous") {
                    model.send(["prev"])
                }
                IconButton(
                    symbol: (state?.playing ?? false) ? "pause.fill" : "play.fill",
                    size: 20,
                    help: (state?.playing ?? false) ? "Pause" : "Play"
                ) {
                    model.send(["toggle"])
                }
                IconButton(symbol: "forward.fill", size: 14, help: "Next") {
                    model.send(["next"])
                }
            }
            .frame(maxWidth: .infinity)

            HStack {
                Spacer(minLength: 0)
                IconButton(
                    symbol: (state?.liked ?? false) ? "heart.fill" : "heart",
                    size: 13,
                    tint: (state?.liked ?? false) ? accent : nil,
                    help: (state?.liked ?? false) ? "Unlike" : "Like"
                ) {
                    model.toggleLike()
                }
            }
        }
        .frame(height: 34)
    }

    // MARK: footer

    private var footer: some View {
        HStack(spacing: 6) {
            if !model.available {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(.orange)
                Text(model.lastError ?? "ytm unavailable")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(model.lastError ?? "ytm unavailable")
            }
            Spacer(minLength: 0)
            Button("Quit") { NSApp.terminate(nil) }
                .buttonStyle(.plain)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .help("Quit YTMBar")
        }
    }

    private func clock(_ seconds: Int?) -> String {
        guard let seconds, seconds >= 0 else { return "0:00" }
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

// MARK: - app

func iconName(playing: Bool, muted: Bool) -> String {
    muted ? "speaker.slash" : (playing ? "music.note" : "pause.circle")
}

/// Draws the symbol into a fixed-size canvas so the status item's width never
/// changes when playback state (and therefore the symbol) changes. A resizing
/// status item makes the whole menu bar re-layout, which shows up as the icon
/// jittering sideways.
func statusSymbol(named name: String) -> NSImage? {
    guard let base = NSImage(systemSymbolName: name, accessibilityDescription: "YouTube Music")
    else { return nil }
    let canvas = NSSize(width: 20, height: 16)
    let image = NSImage(size: canvas, flipped: false) { rect in
        let size = base.size
        let scale = min(1, min(rect.width / size.width, rect.height / size.height))
        let drawn = NSSize(width: size.width * scale, height: size.height * scale)
        base.draw(
            in: NSRect(
                x: rect.midX - drawn.width / 2,
                y: rect.midY - drawn.height / 2,
                width: drawn.width,
                height: drawn.height
            )
        )
        return true
    }
    image.isTemplate = true
    return image
}

// MARK: - window

/// Borderless panel instead of NSPopover. NSPopover re-anchors itself to the
/// status item's window, and with "Automatically hide and show the menu bar"
/// enabled that window slides off-screen while the popover is open — which is
/// why the popover jumped to the screen origin after a transport click. This
/// panel is positioned once when it is shown and then simply stays put.
final class PlayerPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

func playerRoot(model: PlayerModel) -> some View {
    PlayerView(model: model)
        .background(
            .regularMaterial,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.12))
        )
}

final class PlayerWindow {
    let model: PlayerModel
    private let panel: PlayerPanel
    private var monitors: [Any?] = []
    private weak var anchorButton: NSStatusBarButton?

    var window: NSWindow { panel }
    var isVisible: Bool { panel.isVisible }

    init(model: PlayerModel) {
        self.model = model
        let host = NSHostingView(rootView: playerRoot(model: model))
        host.setFrameSize(host.fittingSize)
        panel = PlayerPanel(
            contentRect: NSRect(origin: .zero, size: host.fittingSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.contentView = host
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.isReleasedWhenClosed = false
    }

    func toggle(relativeTo button: NSStatusBarButton?) {
        if panel.isVisible { hide() } else { show(relativeTo: button) }
    }

    func show(relativeTo button: NSStatusBarButton?) {
        model.refresh()
        anchorButton = button
        let size = panel.frame.size
        let screen = button?.window?.screen ?? NSScreen.main ?? NSScreen.screens[0]
        let anchor = Self.anchor(button: button, screen: screen)
        let bounds = screen.frame

        var x = anchor.midX - size.width / 2
        var y = anchor.minY - size.height - 6
        x = min(max(x, bounds.minX + 8), bounds.maxX - size.width - 8)
        if y + size.height > bounds.maxY { y = bounds.maxY - size.height - 8 }
        if y < bounds.minY + 8 { y = bounds.minY + 8 }

        panel.setFrameOrigin(NSPoint(x: x, y: y))
        // Key events (space to toggle, escape to close) only reach a key window
        // in the active app, so take focus while the window is open.
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        installMonitors()
    }

    func hide() {
        panel.orderOut(nil)
        removeMonitors()
        if NSApp.isActive { NSApp.hide(nil) }
    }

    /// The status item lives in a system window hugging the top of the screen.
    /// When the menu bar is auto-hidden that window can sit just above the
    /// visible area, so clamp to the top edge rather than trusting its origin.
    private static func anchor(button: NSStatusBarButton?, screen: NSScreen) -> NSRect {
        if let button, let window = button.window {
            let rect = window.convertToScreen(button.convert(button.bounds, to: nil))
            if abs(rect.minY - screen.frame.maxY) < 80 {
                return NSRect(
                    x: rect.midX,
                    y: min(rect.minY, screen.frame.maxY),
                    width: rect.width,
                    height: 0
                )
            }
        }
        return NSRect(x: screen.frame.maxX - 40, y: screen.frame.maxY, width: 30, height: 0)
    }

    private func installMonitors() {
        removeMonitors()
        monitors.append(
            NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) {
                [weak self] event in
                guard let self else { return event }
                if event.window === self.panel { return event }
                // Let the status item's own click through: its action toggles
                // the panel, so dismissing here would close-then-reopen it.
                if let anchor = self.anchorButton, event.window === anchor.window {
                    return event
                }
                self.hide()
                return event
            }
        )
        monitors.append(
            NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) {
                [weak self] _ in self?.hide()
            }
        )
        monitors.append(
            NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self else { return event }
                switch event.keyCode {
                case 49:  // space
                    self.model.send(["toggle"])
                    return nil
                case 123:  // left arrow
                    if debugLog { print("key left, elapsed", self.model.state?.elapsed ?? -1) }
                    self.model.seek(by: -5)
                    return nil
                case 124:  // right arrow
                    if debugLog { print("key right, elapsed", self.model.state?.elapsed ?? -1) }
                    self.model.seek(by: 5)
                    return nil
                case 53:  // escape
                    self.hide()
                    return nil
                default:
                    return event
                }
            }
        )
    }

    private func removeMonitors() {
        for monitor in monitors {
            if let monitor { NSEvent.removeMonitor(monitor) }
        }
        monitors.removeAll()
    }
}

enum LaunchAtLogin {
    static var isEnabled: Bool {
        if #available(macOS 13.0, *) { return SMAppService.mainApp.status == .enabled }
        return false
    }

    static func set(_ enabled: Bool) {
        guard #available(macOS 13.0, *) else { return }
        do {
            if enabled {
                if SMAppService.mainApp.status != .enabled {
                    try SMAppService.mainApp.register()
                }
            } else if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            NSLog("YTMBar: launch at login \(enabled ? "enable" : "disable") failed: \(error)")
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let model = PlayerModel()
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var playerWindow: PlayerWindow!
    private var cancellables = Set<AnyCancellable>()
    private var lastIcon = ""
    private let nowPlaying = MPNowPlayingInfoCenter.default()
    private var artworkCache: [String: MPMediaItemArtwork] = [:]
    private var artworkRequest: String?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        playerWindow = PlayerWindow(model: model)
        configureStatusItem()
        configureRemoteCommands()

        model.$state
            .receive(on: RunLoop.main)
            .sink { [weak self] state in self?.apply(state) }
            .store(in: &cancellables)
    }

    private func apply(_ state: NowPlaying?) {
        let name = iconName(
            playing: state?.playing ?? false,
            muted: (state?.muted ?? false) || (state?.volume ?? 1) == 0
        )
        // Only touch the image when the symbol changes: reassigning it makes the
        // status item re-layout for no reason.
        if name != lastIcon {
            lastIcon = name
            statusItem.button?.image = statusSymbol(named: name)
        }
        updateNowPlaying(state)
    }

    private func configureStatusItem() {
        guard let button = statusItem.button else { return }
        lastIcon = iconName(playing: false, muted: false)
        button.image = statusSymbol(named: lastIcon)
        button.imagePosition = .imageOnly
        button.target = self
        button.action = #selector(statusClicked)
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    // MARK: media keys / Control Center

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()

        center.playCommand.isEnabled = true
        center.playCommand.addTarget { [weak self] _ in
            self?.model.send(["resume"])
            return .success
        }
        center.pauseCommand.isEnabled = true
        center.pauseCommand.addTarget { [weak self] _ in
            self?.model.send(["pause"])
            return .success
        }
        center.togglePlayPauseCommand.isEnabled = true
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.model.send(["toggle"])
            return .success
        }
        center.nextTrackCommand.isEnabled = true
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.model.send(["next"])
            return .success
        }
        center.previousTrackCommand.isEnabled = true
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.model.send(["prev"])
            return .success
        }
        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self?.model.seek(event.positionTime, refresh: true)
            return .success
        }
    }

    private func updateNowPlaying(_ state: NowPlaying?) {
        guard let state, let title = state.title, !title.isEmpty else {
            nowPlaying.nowPlayingInfo = nil
            return
        }

        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: Double(state.elapsed ?? 0),
            MPNowPlayingInfoPropertyPlaybackRate: state.playing ? 1.0 : 0.0,
        ]
        if let duration = state.duration {
            info[MPMediaItemPropertyPlaybackDuration] = Double(duration)
        }
        if let byline = state.byline, !byline.isEmpty {
            // "Artist • Album • Year"
            let parts = byline.components(separatedBy: " • ")
            if let artist = parts.first { info[MPMediaItemPropertyArtist] = artist }
            if parts.count > 1 { info[MPMediaItemPropertyAlbumTitle] = parts[1] }
        }
        if let thumbnail = state.thumbnail {
            prefetchArtwork(thumbnail)
            if let artwork = artworkCache[thumbnail] {
                info[MPMediaItemPropertyArtwork] = artwork
            }
        }

        nowPlaying.playbackState = state.playing ? .playing : .paused
        nowPlaying.nowPlayingInfo = info
    }

    private func prefetchArtwork(_ urlString: String) {
        guard artworkCache[urlString] == nil, artworkRequest != urlString else { return }
        guard let url = URL(string: urlString) else { return }
        artworkRequest = urlString
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self, let data, let image = NSImage(data: data) else { return }
            let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            DispatchQueue.main.async {
                self.artworkCache[urlString] = artwork
                if self.artworkRequest == urlString { self.artworkRequest = nil }
                self.updateNowPlaying(self.model.state)
            }
        }.resume()
    }

    // MARK: status item

    @objc private func statusClicked() {
        if NSApp.currentEvent?.type == .rightMouseUp {
            showContextMenu()
        } else {
            playerWindow.toggle(relativeTo: statusItem.button)
        }
    }

    private func showContextMenu() {
        let menu = NSMenu()
        let login = NSMenuItem(
            title: "Launch at Login",
            action: #selector(toggleLaunchAtLogin),
            keyEquivalent: ""
        )
        login.target = self
        login.state = LaunchAtLogin.isEnabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        let quitItem = NSMenuItem(
            title: "Quit YTMBar",
            action: #selector(quit),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        menu.delegate = self
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
    }

    func menuDidClose(_ menu: NSMenu) {
        statusItem.menu = nil
    }

    @objc private func toggleLaunchAtLogin() {
        LaunchAtLogin.set(!LaunchAtLogin.isEnabled)
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}

// MARK: - entry point

/// Exercises the login item: `YTMBar --login-test` toggles it on, reports,
/// then turns it back off so it leaves no trace.
func loginTest() {
    _ = NSApplication.shared
    print("before:", LaunchAtLogin.isEnabled)
    LaunchAtLogin.set(true)
    print("after enable:", LaunchAtLogin.isEnabled)
    LaunchAtLogin.set(false)
    print("after disable:", LaunchAtLogin.isEnabled)
}

/// Reproduces the anchor bug without UI clicks: show the panel, synthesize
/// clicks on the transport buttons, and print the window frame after each step.
func diagnose() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    let model = PlayerModel(start: false)
    let player = PlayerWindow(model: model)
    print("cli:", model.cliPath)

    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    guard let button = item.button else { exit(1) }
    button.image = statusSymbol(named: iconName(playing: false, muted: false))
    button.imagePosition = .imageOnly

    func frame() -> String { NSStringFromRect(player.window.frame) }

    func send(_ type: NSEvent.EventType, at point: NSPoint) {
        let window = player.window
        guard
            let event = NSEvent.mouseEvent(
                with: type,
                location: point,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 1,
                pressure: 1
            )
        else { return }
        NSApp.sendEvent(event)
    }

    func press(x: CGFloat, y: CGFloat) {
        player.window.makeKey()
        send(.leftMouseDown, at: NSPoint(x: x, y: y))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            send(.leftMouseUp, at: NSPoint(x: x, y: y))
        }
    }

    func drag(from x1: CGFloat, to x2: CGFloat, y: CGFloat) {
        player.window.makeKey()
        send(.leftMouseDown, at: NSPoint(x: x1, y: y))
        let steps = 6
        for step in 1...steps {
            let x = x1 + (x2 - x1) * CGFloat(step) / CGFloat(steps)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06 * Double(step)) {
                send(.leftMouseDragged, at: NSPoint(x: x, y: y))
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06 * Double(steps + 1)) {
            send(.leftMouseUp, at: NSPoint(x: x2, y: y))
        }
    }

    func postKey(_ code: UInt16, _ characters: String) {
        guard
            let event = NSEvent.keyEvent(
                with: .keyDown,
                location: .zero,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: player.window.windowNumber,
                context: nil,
                characters: characters,
                charactersIgnoringModifiers: characters,
                isARepeat: false,
                keyCode: code
            )
        else { return }
        NSApp.postEvent(event, atStart: false)
    }

    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
        print("screen:", NSStringFromRect(NSScreen.main?.frame ?? .zero))
        print(
            "button window:", NSStringFromRect(button.window?.frame ?? .zero),
            "anchor:", NSStringFromRect(button.convert(button.bounds, to: nil))
        )
        player.show(relativeTo: button)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
            print("shown:", frame())
            // Play/pause sits on the transport row; prev/next are ±67pt away.
            let row = player.window.frame.height - 106
            let bar = player.window.frame.height - 56
            let steps: [(String, CGFloat, CGFloat)] = [
                ("play", 160, row),
                ("next", 227, row),
                ("prev", 93, row),
            ]
            var delay = 0.0
            for step in steps {
                delay += 0.2
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                    print("click \(step.0):", frame())
                    press(x: step.1, y: step.2)
                }
                delay += 2.5
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                    model.refresh()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                        print(
                            "after \(step.0):", frame(),
                            "playing:", model.state?.playing ?? false,
                            "title:", model.state?.title ?? "-"
                        )
                    }
                }
            }
            delay += 0.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                print("drag on bar:", frame())
                drag(from: 100, to: 250, y: bar)
            }
            delay += 3.0
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                model.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    print(
                        "after drag:", frame(),
                        "elapsed:", model.state?.elapsed ?? -1,
                        "duration:", model.state?.duration ?? -1
                    )
                }
            }
            delay += 2.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                print("before space:", frame(), "playing:", model.state?.playing ?? false)
                postKey(49, " ")
            }
            delay += 2.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                model.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    print(
                        "after space:", frame(),
                        "playing:", model.state?.playing ?? false,
                        "title:", model.state?.title ?? "-"
                    )
                }
            }
            delay += 2.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                print("before right arrow:", model.state?.elapsed ?? -1)
                postKey(124, "\u{f703}")
                // Twice, to prove repeated presses accumulate.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                    postKey(124, "\u{f703}")
                }
            }
            delay += 2.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                model.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    print("after right arrow:", frame(), "elapsed:", model.state?.elapsed ?? -1)
                }
            }
            delay += 2.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                postKey(53, "\u{1b}")
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    print("after escape, visible:", player.isVisible)
                    app.terminate(nil)
                }
            }
        }
    }
    app.run()
}

/// Offscreen render used while designing: `YTMBar --preview out.png [--dark]`
func renderPreview(to path: String, dark: Bool) {
    _ = NSApplication.shared
    let model = PlayerModel(start: false)
    model.state = NowPlaying(
        title: "Blackbird (Remastered 2009)",
        byline: "The Beatles • The Beatles (Remastered 2009) • 1968",
        time: "0:27 / 2:19",
        elapsed: 27,
        duration: 139,
        playing: true,
        liked: false,
        volume: 50,
        muted: false,
        thumbnail: nil
    )
    let content = playerRoot(model: model)
    let host = NSHostingView(rootView: content)
    host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    host.frame = NSRect(origin: .zero, size: host.fittingSize)
    host.layoutSubtreeIfNeeded()
    guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
    host.cacheDisplay(in: host.bounds, to: rep)
    if let data = rep.representation(using: .png, properties: [:]) {
        try? data.write(to: URL(fileURLWithPath: path))
    }
}

let arguments = CommandLine.arguments
if arguments.contains("--login-test") {
    loginTest()
    exit(0)
}
if arguments.contains("--diagnose") {
    diagnose()
    exit(0)
}
if let index = arguments.firstIndex(of: "--preview"), index + 1 < arguments.count {
    renderPreview(to: arguments[index + 1], dark: arguments.contains("--dark"))
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
