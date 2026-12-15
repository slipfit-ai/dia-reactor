// Reads Dia's sidebar through the macOS accessibility tree, and opens its items.
//
// This runs as its own launchd agent because macOS checks the Accessibility
// permission of the process launchd started, not of the program making the
// call. Spawned from the Node server, it would need the grant on `node` itself.
//
// Rebuilding the binary is expected to void its grant (it is signed ad hoc), so
// it stays dumb: it reports raw elements, and the Node side interprets them.
//
// Protocol: one connection per request on a Unix socket only this user can open.
// The client sends one JSON line and gets one back. Windows are named by their
// exact title, items by position plus title, so a stale request fails instead of
// touching the wrong item.
//   {"op":"read"}                                        every window's sidebar
//   {"op":"links","window":T}                            one sidebar, with URLs
//   {"op":"press","window":T,"index":N,"title":T}        open one item
//   {"op":"page","window":T}                             text of the page on show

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

func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
  return names as? [String] ?? []
}

/// Custom actions are named "Name:Copy Link\nTarget:…"; this is the readable part.
func label(_ action: String) -> String {
  guard action.hasPrefix("Name:") else { return action }
  return String(action.dropFirst("Name:".count).prefix { $0 != "\n" })
}

func describe(_ element: AXUIElement) -> [String: Any] {
  var item: [String: Any] = [
    "role": string(element, kAXRoleAttribute),
    "title": string(element, kAXTitleAttribute),
    "actions": actions(element).map(label),
    "childCount": children(element).count,
    // A split view holds one label per page; its title joins them ambiguously.
    "texts": children(element, role: kAXStaticTextRole).map { string($0, kAXValueAttribute) },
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

struct Failure: Error {
  let name: String
  var code: Int32?
}

func diaWindows() throws -> [AXUIElement] {
  guard AXIsProcessTrusted() else { throw Failure(name: "not_trusted") }
  guard let dia = NSRunningApplication.runningApplications(withBundleIdentifier: diaBundleID).first else {
    throw Failure(name: "dia_not_running")
  }
  let app = AXUIElementCreateApplication(dia.processIdentifier)
  AXUIElementSetMessagingTimeout(app, axTimeoutSeconds)
  var value: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  guard status == .success else { throw Failure(name: "ax_error", code: status.rawValue) }
  let visible = value as? [AXUIElement] ?? []
  // The window list leaves out other Spaces, where Dia sits whenever the user is
  // working in a full-screen app. The main window is still reported there.
  guard let main = attribute(app, kAXMainWindowAttribute) else { return visible }
  let mainWindow = main as! AXUIElement
  return visible.contains { CFEqual($0, mainWindow) } ? visible : visible + [mainWindow]
}

func window(titled title: Any?) throws -> AXUIElement {
  guard let title = title as? String,
    let match = try diaWindows().first(where: { string($0, kAXTitleAttribute) == title })
  else { throw Failure(name: "window_not_found") }
  return match
}

func sidebarItems(of window: AXUIElement) throws -> [AXUIElement] {
  guard let list = sidebar(of: window) else { throw Failure(name: "sidebar_not_found") }
  return children(list)
}

// MARK: - Operations

func readSidebars() throws -> [String: Any] {
  let windows = try diaWindows().map { window -> [String: Any] in
    let list = sidebar(of: window)
    return [
      "title": string(window, kAXTitleAttribute),
      "sidebarFound": list != nil,
      "items": list.map { children($0).map(describe) } ?? [],
    ]
  }
  return ["windows": windows]
}

/// Runs Dia's own Copy Link on every item that has it. The URL only comes out
/// through the clipboard, so the user's contents are put back afterwards.
func readLinks(_ request: [String: Any]) throws -> [String: Any] {
  let elements = try sidebarItems(of: window(titled: request["window"]))
  let clipboard = NSPasteboard.general
  let saved = try saveClipboard(clipboard)
  var lastChange = clipboard.changeCount

  let items = elements.map { element -> [String: Any] in
    var item = describe(element)
    guard let copyLink = actions(element).first(where: { label($0) == "Copy Link" }) else { return item }
    AXUIElementPerformAction(element, copyLink as CFString)
    // Dia fills the clipboard shortly after the action returns.
    for _ in 0..<100 where clipboard.changeCount == lastChange { usleep(10_000) }
    if clipboard.changeCount != lastChange {
      item["url"] = clipboard.string(forType: .string)
      lastChange = clipboard.changeCount
    }
    return item
  }
  return ["items": items, "clipboardRestored": restoreClipboard(clipboard, to: saved, lastChange: lastChange)]
}

func press(_ request: [String: Any]) throws -> [String: Any] {
  let elements = try sidebarItems(of: window(titled: request["window"]))
  guard let index = request["index"] as? Int, elements.indices.contains(index),
    string(elements[index], kAXRoleAttribute) == kAXRadioButtonRole,
    string(elements[index], kAXTitleAttribute) == request["title"] as? String
  else { throw Failure(name: "item_moved") }
  // Dia opens the item yet reports an error, so the caller checks what is selected.
  return ["status": AXUIElementPerformAction(elements[index], kAXPressAction as CFString).rawValue]
}

/// Text of the page on show, in reading order. Dia chats have no other reader:
/// extensions can't run in them.
func readPage(_ request: [String: Any]) throws -> [String: Any] {
  let areas = children(try window(titled: request["window"]), role: kAXScrollAreaRole)
    .flatMap { children($0, role: "AXWebArea") }
  guard !areas.isEmpty else { throw Failure(name: "page_not_found") }

  func texts(_ element: AXUIElement) -> [[String: String]] {
    let role = string(element, kAXRoleAttribute)
    let text =
      [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
      .lazy.map { string(element, $0) }.first { !$0.isEmpty }
    let own = text.map { [["role": role, "text": $0]] } ?? []
    return own + children(element).flatMap(texts)
  }
  return ["pages": areas.map { ["title": string($0, kAXTitleAttribute), "texts": texts($0)] }]
}

// MARK: - Clipboard

/// One format of one clipboard item. Their order matters: apps paste the first they support.
struct ClipboardFormat: Equatable {
  let type: NSPasteboard.PasteboardType
  let data: Data
}
typealias ClipboardContents = [[ClipboardFormat]]

func clipboardContents(_ clipboard: NSPasteboard) -> ClipboardContents {
  (clipboard.pasteboardItems ?? []).map { item in
    item.types.compactMap { type in item.data(forType: type).map { ClipboardFormat(type: type, data: $0) } }
  }
}

func saveClipboard(_ clipboard: NSPasteboard) throws -> ClipboardContents {
  // Password managers clear what they copied only while it is still the latest
  // change. Putting a password back would make it outlive that.
  let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
  if clipboard.types?.contains(concealed) == true { throw Failure(name: "clipboard_concealed") }
  return clipboardContents(clipboard)
}

/// True when the clipboard ends up as it was. If the user copied something
/// meanwhile, theirs is newer and stays.
func restoreClipboard(_ clipboard: NSPasteboard, to saved: ClipboardContents, lastChange: Int) -> Bool {
  guard clipboard.changeCount == lastChange else { return true }
  clipboard.clearContents()
  let items = saved.map { contents -> NSPasteboardItem in
    let item = NSPasteboardItem()
    contents.forEach { item.setData($0.data, forType: $0.type) }
    return item
  }
  if !items.isEmpty { clipboard.writeObjects(items) }
  return clipboardContents(clipboard) == saved
}

func perform(_ request: [String: Any]) -> [String: Any] {
  do {
    let result: [String: Any]
    switch request["op"] as? String {
    case "read": result = try readSidebars()
    case "links": result = try readLinks(request)
    case "press": result = try press(request)
    case "page": result = try readPage(request)
    default: throw Failure(name: "unknown_op")
    }
    return result.merging(["ok": true]) { $1 }
  } catch let failure as Failure {
    var reply: [String: Any] = ["ok": false, "error": failure.name]
    reply["code"] = failure.code
    return reply
  } catch {
    return ["ok": false, "error": "\(error)"]
  }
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
  let response = perform(request ?? [:])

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
