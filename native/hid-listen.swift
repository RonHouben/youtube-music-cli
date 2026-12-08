// Reads key reports from a Bluetooth HID device (the Vidami Blue foot pedal by
// default) and prints one JSON object per press on stdout.
//
//   {"event":"connect","device":"Vidami Blue"}
//   {"event":"press","chord":"ctrl+[","usage":47,"mods":1}
//   {"event":"disconnect","device":"Vidami Blue"}
//
// Build:  swiftc -O native/hid-listen.swift -o native/hid-listen
// Usage:  hid-listen [--device <product substring>] [--list] [--raw] [--seize]
//
// --seize opens only the matching device(s) exclusively, so their key presses
// reach this process and nothing else (no app sees Ctrl+K, Ctrl+] ...). The
// device is released automatically when the process exits, even on a crash.
//
// --raw prints every input report, releases included, for calibration:
//   {"event":"report","id":1,"bytes":[1,0,47,0,0,0,0,0],"mods":1,"keys":[47],"chord":"ctrl+["}
//
// macOS gates device access behind Input Monitoring: the terminal (or the
// installed ytm binary) must be allowed in System Settings > Privacy & Security >
// Input Monitoring, otherwise no reports arrive at all.

import Foundation
import IOKit.hid

let names: [UInt32: String] = [
    0x28: "return", 0x29: "esc", 0x2a: "backspace", 0x2b: "tab", 0x2c: "space",
    0x2d: "-", 0x2e: "=", 0x2f: "[", 0x30: "]", 0x31: "\\", 0x33: ";",
    0x34: "'", 0x35: "`", 0x36: ",", 0x37: ".", 0x38: "/",
    0x39: "capslock",
    0x3a: "f1", 0x3b: "f2", 0x3c: "f3", 0x3d: "f4", 0x3e: "f5", 0x3f: "f6",
    0x40: "f7", 0x41: "f8", 0x42: "f9", 0x43: "f10", 0x44: "f11", 0x45: "f12",
    0x49: "insert", 0x4a: "home", 0x4b: "pageup", 0x4c: "del", 0x4d: "end",
    0x4e: "pagedown", 0x4f: "right", 0x50: "left", 0x51: "down", 0x52: "up",
]

func keyName(_ usage: UInt32) -> String {
    if usage >= 0x04 && usage <= 0x1d { return String(UnicodeScalar(usage - 0x04 + 0x61)!) }
    if usage >= 0x1e && usage <= 0x26 { return String(usage - 0x1e + 1) }  // 1…9
    if usage == 0x27 { return "0" }
    return names[usage] ?? String(format: "0x%x", usage)
}

func prop<T>(_ device: IOHIDDevice, _ key: String) -> T? {
    IOHIDDeviceGetProperty(device, key as CFString) as? T
}

func emit(_ event: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: event),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

// ---------------------------------------------------------------- arguments
var deviceMatch = "Vidami"
var listOnly = false
var rawMode = false
var seize = false
var args = Array(CommandLine.arguments.dropFirst())
var index = 0
while index < args.count {
    switch args[index] {
    case "--device":
        if index + 1 < args.count { deviceMatch = args[index + 1]; index += 1 }
    case "--list":
        listOnly = true
    case "--raw":
        rawMode = true
    case "--seize":
        seize = true
    default:
        break
    }
    index += 1
}

func isTarget(_ device: IOHIDDevice) -> Bool {
    let product: String = prop(device, kIOHIDProductKey) ?? ""
    return product.lowercased().contains(deviceMatch.lowercased())
}

func chordName(_ mods: UInt8, _ keys: [UInt32]) -> String {
    var parts: [String] = []
    if mods & 0x01 != 0 || mods & 0x10 != 0 { parts.append("ctrl") }
    if mods & 0x04 != 0 || mods & 0x40 != 0 { parts.append("alt") }
    if mods & 0x02 != 0 || mods & 0x20 != 0 { parts.append("shift") }
    if mods & 0x08 != 0 || mods & 0x80 != 0 { parts.append("cmd") }
    return (parts + keys.map(keyName)).joined(separator: "+")
}

// ---------------------------------------------------------------- callbacks
// A held pedal repeats its report; only the transition is a press.
var held: Set<String> = []

func log(_ text: String) {
    FileHandle.standardError.write("hid-listen: \(text)\n".data(using: .utf8)!)
}

/// Exact product names of the connected devices that match --device.
func findProducts() -> [String] {
    let probe = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
    IOHIDManagerSetDeviceMatching(probe, nil)
    IOHIDManagerOpen(probe, IOOptionBits(kIOHIDOptionsTypeNone))
    defer { IOHIDManagerClose(probe, IOOptionBits(kIOHIDOptionsTypeNone)) }
    guard let devices = IOHIDManagerCopyDevices(probe) as? Set<IOHIDDevice> else { return [] }
    var names = Set<String>()
    for device in devices where isTarget(device) {
        if let name: String = prop(device, kIOHIDProductKey) { names.insert(name) }
    }
    return Array(names).sorted()
}

// Seizing must never touch another keyboard, so the exclusive manager matches
// the pedal's exact product name only. Wait for the pedal to show up first.
var seizeNames: [String] = []
if seize && !listOnly {
    var announced = false
    while true {
        seizeNames = findProducts()
        if !seizeNames.isEmpty { break }
        if !announced { log("waiting for \"\(deviceMatch)\" to connect"); announced = true }
        Thread.sleep(forTimeInterval: 2)
    }
}

let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
if seizeNames.isEmpty {
    IOHIDManagerSetDeviceMatching(manager, nil)
} else {
    let matching = seizeNames.map { [kIOHIDProductKey: $0] as NSDictionary }
    IOHIDManagerSetDeviceMatchingMultiple(manager, matching as CFArray)
}

IOHIDManagerRegisterDeviceMatchingCallback(manager, { _, _, sender, device in
    guard isTarget(device) else { return }
    let product: String = prop(device, kIOHIDProductKey) ?? "?"
    if listOnly {
        emit(["event": "device", "product": product])
        return
    }
    emit(["event": "connect", "device": product])
}, nil)

IOHIDManagerRegisterDeviceRemovalCallback(manager, { _, _, sender, device in
    guard isTarget(device) else { return }
    let product: String = prop(device, kIOHIDProductKey) ?? "?"
    held.removeAll()
    emit(["event": "disconnect", "device": product])
}, nil)

IOHIDManagerRegisterInputReportCallback(manager, { _, _, sender, _, reportID, report, length in
    let device = Unmanaged<IOHIDDevice>.fromOpaque(sender!).takeUnretainedValue()
    guard isTarget(device), !listOnly else { return }
    let bytes = Array(UnsafeBufferPointer(start: report, count: length))
    if rawMode {
        // Keyboard reports (id 1: modifiers, reserved, six keycodes) get a chord;
        // anything else is passed through as bytes so nothing is hidden.
        var event: [String: Any] = ["event": "report", "id": Int(reportID), "bytes": bytes.map { Int($0) }]
        if reportID == 1, bytes.count >= 3 {
            let keys = bytes[2...].map { UInt32($0) }.filter { $0 != 0 }
            event["mods"] = Int(bytes[0])
            event["keys"] = keys.map { Int($0) }
            event["chord"] = chordName(bytes[0], keys)
        }
        emit(event)
        return
    }
    // The Vidami sends keyboard reports (id 1: modifiers, reserved, six keycodes).
    guard reportID == 1, bytes.count >= 3 else { return }
    let mods = bytes[0]
    let keys = bytes[2...].map { UInt32($0) }.filter { $0 != 0 }
    guard !keys.isEmpty else {
        held.removeAll()
        return
    }

    let chord = chordName(mods, keys)

    let alreadyDown = held.contains(chord)
    held.insert(chord)
    guard !alreadyDown else { return }

    emit(["event": "press", "chord": chord, "usage": Int(keys[0]), "mods": Int(mods)])
}, nil)

IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue)
let openOptions = seizeNames.isEmpty ? kIOHIDOptionsTypeNone : kIOHIDOptionsTypeSeizeDevice
let status = IOHIDManagerOpen(manager, IOOptionBits(openOptions))
if !seizeNames.isEmpty {
    emit(["event": "seize", "devices": seizeNames, "ok": status == kIOReturnSuccess,
          "status": String(format: "0x%x", status)])
}
if status != kIOReturnSuccess {
    FileHandle.standardError.write("hid-listen: cannot open HID manager (\(status)); allow Input Monitoring\n".data(using: .utf8)!)
    exit(2)
}

if listOnly {
    RunLoop.current.run(until: Date().addingTimeInterval(1.0))
    exit(0)
}

FileHandle.standardError.write("hid-listen: watching for \"\(deviceMatch)\"\n".data(using: .utf8)!)
RunLoop.current.run()
