import AppKit
import Combine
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

// MARK: - model

final class PlayerModel: ObservableObject {
    @Published var state: NowPlaying?
    @Published private(set) var available = true

    private let ytmPath: String
    private let queue = DispatchQueue(label: "com.ronhouben.ytmbar.cli")
    private var timer: Timer?
    private var polling = false

    init(start: Bool = true) {
        ytmPath = Self.resolveYtm()
        if start { startPolling() }
    }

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
                return
            }
            self.available = true
            self.state = next
        }
    }

    func send(_ args: [String]) {
        run(args) { [weak self] _, _ in self?.refresh() }
    }

    func setVolume(_ level: Double) {
        send(["volume", String(Int(level.rounded()))])
    }

    func toggleMute() {
        send([(state?.muted ?? false) ? "unmute" : "mute"])
    }

    func toggleLike() {
        send([(state?.liked ?? false) ? "unlike" : "like"])
    }

    /// Runs `ytm <args>` through a login shell so nvm's node is on PATH.
    private func run(_ args: [String], completion: @escaping (Int32, String) -> Void) {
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

    @State private var volume: Double = 100
    @State private var dragging = false

    private var state: NowPlaying? { model.state }

    private var fraction: Double {
        guard let elapsed = state?.elapsed, let total = state?.duration, total > 0 else { return 0 }
        return min(1, max(0, Double(elapsed) / Double(total)))
    }

    private var volumeIcon: String {
        if state?.muted == true || volume == 0 { return "speaker.slash.fill" }
        if volume < 34 { return "speaker.fill" }
        if volume < 67 { return "speaker.wave.1.fill" }
        return "speaker.wave.2.fill"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            header
            transport
            volumeRow
            Divider().opacity(0.5)
            footer
        }
        .padding(14)
        .frame(width: 320)
        .onReceive(model.$state) { incoming in
            if !dragging, let level = incoming?.volume { volume = Double(level) }
        }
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
            .frame(height: 56)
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
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.12))
                    Capsule()
                        .fill(accent)
                        .frame(width: max(0, geo.size.width * fraction))
                }
            }
            .frame(height: 3)
            Text("\(clock(state?.elapsed)) / \(clock(state?.duration))")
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

    // MARK: volume

    private var volumeRow: some View {
        HStack(spacing: 9) {
            Button(action: model.toggleMute) {
                Image(systemName: volumeIcon)
                    .font(.system(size: 11, weight: .medium))
                    .frame(width: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .help((state?.muted ?? false) ? "Unmute" : "Mute")

            Slider(value: $volume, in: 0...100) { editing in
                dragging = editing
                if !editing { model.setVolume(volume) }
            }
            .tint(accent)
            .controlSize(.small)

            Text("\(Int(volume.rounded()))%")
                .font(.system(size: 10, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .frame(width: 32, alignment: .trailing)
        }
    }

    // MARK: footer

    private var footer: some View {
        HStack(spacing: 6) {
            if !model.available {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(.orange)
                Text("ytm unavailable")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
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

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let model = PlayerModel()
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let popover = NSPopover()
    private var cancellables = Set<AnyCancellable>()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        popover.behavior = .transient
        popover.animates = false
        let host = NSHostingController(rootView: PlayerView(model: model))
        host.view.layoutSubtreeIfNeeded()
        popover.contentViewController = host
        popover.contentSize = host.view.fittingSize

        guard let button = statusItem.button else { return }
        button.image = symbol(playing: false, muted: false)
        button.imagePosition = .imageOnly
        button.target = self
        button.action = #selector(togglePopover)
        button.sendAction(on: [.leftMouseUp])

        model.$state
            .receive(on: RunLoop.main)
            .sink { [weak self] state in
                self?.statusItem.button?.image = self?.symbol(
                    playing: state?.playing ?? false,
                    muted: (state?.muted ?? false) || (state?.volume ?? 1) == 0
                )
            }
            .store(in: &cancellables)
    }

    private func symbol(playing: Bool, muted: Bool) -> NSImage? {
        let name = muted ? "speaker.slash" : (playing ? "music.note" : "pause.circle")
        let image = NSImage(systemSymbolName: name, accessibilityDescription: "YouTube Music")
        image?.isTemplate = true
        return image
    }

    @objc private func togglePopover() {
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        guard let button = statusItem.button else { return }
        model.refresh()
        NSApp.activate(ignoringOtherApps: true)
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
    }
}

// MARK: - entry point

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
    let content = PlayerView(model: model)
        .background(Color(nsColor: .windowBackgroundColor))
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
if let index = arguments.firstIndex(of: "--preview"), index + 1 < arguments.count {
    renderPreview(to: arguments[index + 1], dark: arguments.contains("--dark"))
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
