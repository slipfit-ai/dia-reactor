// Reads Dia's sidebar through the macOS accessibility tree.
//
// This runs as its own launchd agent because macOS checks the Accessibility
// permission of the process launchd started, not of the program making the
// call. Spawned from the Node server, it would need the grant on `node` itself.
//
// Rebuilding the binary is expected to void its grant (it is signed ad hoc), so
// it stays dumb: it reports raw elements, and the Node side interprets them.
//
// Protocol: one connection per request on a Unix socket only this user can open.
// The client sends one JSON line, {"op":"read"}, and gets one JSON line back.

import AppKit
import ApplicationServices

let diaBundleID = "company.thebrowser.dia"
let axTimeoutSeconds: Float = 3

func log(_ message: String) {
  FileHandle.standardError.write(Data("\(ISO8601DateFormatter().string(from: Date())) \(message)\n".utf8))
}

func die(_ message: String) -> Never {
  log("error: \(message)")
  exit(1)
}

// MARK: - Accessibility tree

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func string(_ element: AXUIElement, _ name: String) -> String {
  attribute(element, name) as? String ?? ""
}

func children(_ element: AXUIElement) -> [AXUIElement] {
  attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

func children(_ element: AXUIElement, role: String) -> [AXUIElement] {
  children(element).filter { string($0, kAXRoleAttribute) == role }
}

/// Position and size in screen points, or nil when the element reports none.
func frame(_ element: AXUIElement) -> [String: Double]? {
  guard let position = attribute(element, kAXPositionAttribute),
    let size = attribute(element, kAXSizeAttribute)
  else { return nil }
  var point = CGPoint.zero
  var extent = CGSize.zero
  AXValueGetValue(position as! AXValue, .cgPoint, &point)
  AXValueGetValue(size as! AXValue, .cgSize, &extent)
  return ["x": point.x, "y": point.y, "width": extent.width, "height": extent.height]
}

/// Action names. Custom ones arrive as "Name:Copy Link\nTarget:…"; keep the label.
func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
  return (names as? [String] ?? []).map { name in
    guard name.hasPrefix("Name:") else { return name }
    return String(name.dropFirst("Name:".count).prefix { $0 != "\n" })
  }
}

func describe(_ element: AXUIElement) -> [String: Any] {
  var item: [String: Any] = [
    "role": string(element, kAXRoleAttribute),
    "title": string(element, kAXTitleAttribute),
    "actions": actions(element),
    "childCount": children(element).count,
  ]
  item["selected"] = (attribute(element, kAXValueAttribute) as? NSNumber)?.boolValue
  item["frame"] = frame(element)
  return item
}

/// The sidebar is the window's only scroll area whose list holds tab buttons.
func sidebar(of window: AXUIElement) -> AXUIElement? {
  children(window, role: kAXScrollAreaRole)
    .flatMap { children($0, role: kAXListRole) }
    .first { !children($0, role: kAXRadioButtonRole).isEmpty }
}

func readSidebars() -> [String: Any] {
  guard AXIsProcessTrusted() else {
    return ["ok": false, "error": "not_trusted"]
  }
  guard let dia = NSRunningApplication.runningApplications(withBundleIdentifier: diaBundleID).first else {
    return ["ok": false, "error": "dia_not_running"]
  }
  let app = AXUIElementCreateApplication(dia.processIdentifier)
  AXUIElementSetMessagingTimeout(app, axTimeoutSeconds)

  var value: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  guard status == .success else {
    return ["ok": false, "error": "ax_error", "code": status.rawValue]
  }
  let windows = (value as? [AXUIElement] ?? []).map { window -> [String: Any] in
    let list = sidebar(of: window)
    return [
      "title": string(window, kAXTitleAttribute),
      "sidebarFound": list != nil,
      "items": list.map { children($0).map(describe) } ?? [],
    ]
  }
  return ["ok": true, "windows": windows]
}

// MARK: - Socket

/// Binds the socket, replacing one a previous run left behind.
func listen(at path: String) -> Int32 {
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else {
    die("socket path too long: \(path)")
  }
  withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }

  unlink(path)
  let server = socket(AF_UNIX, SOCK_STREAM, 0)
  umask(0o077)  // owner-only from the moment the socket exists
  let bound = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  guard server >= 0, bound == 0, Darwin.listen(server, 8) == 0 else {
    die("cannot listen on \(path): \(String(cString: strerror(errno)))")
  }
  return server
}

/// Reads one request line, at most 4 KB.
func readLine(from client: Int32) -> Data {
  var data = Data()
  var buffer = [UInt8](repeating: 0, count: 1024)
  while data.count < 4096, !data.contains(UInt8(ascii: "\n")) {
    let count = read(client, &buffer, buffer.count)
    if count <= 0 { break }
    data.append(contentsOf: buffer[0..<count])
  }
  return data
}

func respond(to client: Int32) {
  // A stalled client must not block the next one, nor a vanished one kill us.
  var timeout = timeval(tv_sec: 2, tv_usec: 0)
  var on: Int32 = 1
  let timeoutSize = socklen_t(MemoryLayout<timeval>.size)
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, timeoutSize)
  setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, timeoutSize)
  setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))

  let request = try? JSONSerialization.jsonObject(with: readLine(from: client)) as? [String: Any]
  let response =
    request?["op"] as? String == "read"
    ? readSidebars() : ["ok": false, "error": "unknown_op"]

  guard var payload = try? JSONSerialization.data(withJSONObject: response) else { return }
  payload.append(UInt8(ascii: "\n"))
  payload.withUnsafeBytes { bytes in
    var sent = 0
    while sent < bytes.count {
      let count = write(client, bytes.baseAddress! + sent, bytes.count - sent)
      if count <= 0 { return }
      sent += count
    }
  }
}

// MARK: - Main

guard CommandLine.arguments.count == 2 else { die("usage: dia-reactor-sidebar <socket-path>") }
let server = listen(at: CommandLine.arguments[1])

// Asking with the prompt option adds this binary to the Accessibility list, so
// the user only has to switch it on.
let promptOption = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
log("listening on \(CommandLine.arguments[1]), trusted=\(AXIsProcessTrustedWithOptions(promptOption))")

DispatchQueue.global().async {
  while true {
    let client = accept(server, nil, nil)
    if client < 0 { continue }
    autoreleasepool { respond(to: client) }
    close(client)
  }
}
// NSRunningApplication only notices apps launching and quitting on a live run loop.
RunLoop.main.run()
