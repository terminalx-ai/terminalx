import Foundation
import Darwin

// The wire reader in media-stream.ts fills these blocks once, including blocks requested by seeks.
// Match media-stream.ts. The paired host sends complete base64 triplets.
let mediaBlockBytes = 256 * 1024 - 1

struct MediaCacheError: Error { let message: String }

final class MediaCache {
  let id = UUID().uuidString
  let size: Int64
  let mime: String
  let fileURL: URL
  private let partialURL: URL
  private let condition = NSCondition()
  private var blocks = Set<Int64>()
  private var clients = Set<Int32>()
  private var stopped = false
  private var complete = false
  private var listener: Int32 = -1
  private var port: UInt16 = 0
  private let needed: (String, Int64) -> Void
  var uri: String { "http://127.0.0.1:\(port)/\(id)" }

  init(directory: URL, size: Int64, mime: String, ext: String, needed: @escaping (String, Int64) -> Void) throws {
    guard size > 0, size <= 9_007_199_254_740_991,
          mime.range(of: "^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$", options: .regularExpression) != nil,
          ["mp4", "mov", "webm", "mp3", "m4a", "wav", "aac", "ogg", "flac", "aiff", "caf"].contains(ext) else { throw MediaCacheError(message: "Invalid media metadata") }
    self.size = size
    self.mime = mime
    self.needed = needed
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    fileURL = directory.appendingPathComponent("\(id).\(ext)")
    partialURL = directory.appendingPathComponent("\(id).partial")
    guard FileManager.default.createFile(atPath: partialURL.path, contents: nil) else { throw MediaCacheError(message: "Cannot create media cache") }
    listener = socket(AF_INET, SOCK_STREAM, 0)
    guard listener >= 0 else { throw MediaCacheError(message: "Cannot create player socket") }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &address) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0, listen(listener, 8) == 0 else {
      Darwin.close(listener)
      try? FileManager.default.removeItem(at: partialURL)
      throw MediaCacheError(message: "Cannot start player socket")
    }
    var count = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &address) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(listener, $0, &count) }
    }
    port = UInt16(bigEndian: address.sin_port)
    DispatchQueue.global(qos: .userInitiated).async { self.acceptClients() }
  }

  func write(offset: Int64, data: Data) throws {
    condition.lock()
    defer { condition.unlock() }
    guard !stopped, !complete, offset >= 0, offset < size, offset % Int64(mediaBlockBytes) == 0,
          data.count == Int(min(Int64(mediaBlockBytes), size - offset)) else { throw MediaCacheError(message: "Invalid media block") }
    if blocks.contains(offset) { return }
    let handle = try FileHandle(forWritingTo: partialURL)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(offset))
    try handle.write(contentsOf: data)
    blocks.insert(offset)
    condition.broadcast()
  }

  func finish() throws {
    condition.lock()
    defer { condition.unlock() }
    guard !stopped, blocks.count == Int((size + Int64(mediaBlockBytes) - 1) / Int64(mediaBlockBytes)) else {
      throw MediaCacheError(message: "The media download is incomplete")
    }
    try FileManager.default.moveItem(at: partialURL, to: fileURL)
    complete = true
  }

  func close(remove: Bool) {
    condition.lock()
    defer { condition.unlock() }
    if !stopped {
      stopped = true
      shutdown(listener, SHUT_RDWR)
      for client in clients { shutdown(client, SHUT_RDWR) }
      condition.broadcast()
    }
    if remove || !complete {
      try? FileManager.default.removeItem(at: partialURL)
      try? FileManager.default.removeItem(at: fileURL)
    }
  }

  private func acceptClients() {
    defer { Darwin.close(listener) }
    while true {
      let client = accept(listener, nil, nil)
      condition.lock()
      if stopped { condition.unlock(); if client >= 0 { Darwin.close(client) }; return }
      if client < 0 { condition.unlock(); return }
      if clients.count >= 8 { condition.unlock(); Darwin.close(client); continue }
      clients.insert(client)
      condition.unlock()
      var enabled: Int32 = 1
      setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size))
      var timeout = timeval(tv_sec: 30, tv_usec: 0)
      setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
      setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
      DispatchQueue.global(qos: .userInitiated).async {
        self.serve(client)
        self.condition.lock()
        self.clients.remove(client)
        Darwin.close(client)
        self.condition.unlock()
      }
    }
  }

  private func send(_ client: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { raw in
      var offset = 0
      while offset < data.count {
        let sent = Darwin.send(client, raw.baseAddress!.advanced(by: offset), data.count - offset, 0)
        if sent <= 0 { return false }
        offset += sent
      }
      return true
    }
  }

  private func serve(_ client: Int32) {
    var request = Data()
    var buffer = [UInt8](repeating: 0, count: 2048)
    while request.range(of: Data("\r\n\r\n".utf8)) == nil {
      let n = recv(client, &buffer, buffer.count, 0)
      if n <= 0 || request.count + n > 8192 { return }
      request.append(contentsOf: buffer.prefix(n))
    }
    let lines = String(decoding: request, as: UTF8.self).components(separatedBy: "\r\n")
    let first = lines[0].split(separator: " ")
    guard first.count == 3, ["GET", "HEAD"].contains(String(first[0])), first[1] == "/\(id)" else {
      _ = send(client, Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)); return
    }
    let ranges = lines.filter { $0.lowercased().hasPrefix("range:") }
    var start: Int64 = 0
    var end = size - 1
    if !ranges.isEmpty {
      guard ranges.count == 1, let range = Self.range(String(ranges[0].dropFirst(6)).trimmingCharacters(in: .whitespaces), size: size) else {
        _ = send(client, Data("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(size)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)); return
      }
      start = range.0; end = range.1
    }
    let contentRange = ranges.isEmpty ? "" : "Content-Range: bytes \(start)-\(end)/\(size)\r\n"
    let header = "HTTP/1.1 \(ranges.isEmpty ? "200 OK" : "206 Partial Content")\r\nContent-Type: \(mime)\r\nAccept-Ranges: bytes\r\nContent-Length: \(end - start + 1)\r\n\(contentRange)Cache-Control: no-store\r\nConnection: close\r\n\r\n"
    guard send(client, Data(header.utf8)), first[0] == "GET" else { return }
    var offset = start
    while offset <= end {
      let block = offset / Int64(mediaBlockBytes) * Int64(mediaBlockBytes)
      condition.lock()
      if !blocks.contains(block) && !stopped {
        condition.unlock()
        needed(id, block)
        condition.lock()
      }
      let deadline = Date().addingTimeInterval(30)
      while !blocks.contains(block) && !stopped {
        if !condition.wait(until: deadline) { condition.unlock(); return }
      }
      if stopped { condition.unlock(); return }
      let count = Int(min(end - offset + 1, Int64(mediaBlockBytes) - offset + block))
      do {
        let handle = try FileHandle(forReadingFrom: complete ? fileURL : partialURL)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        let data = try handle.read(upToCount: count) ?? Data()
        condition.unlock()
        guard data.count == count, send(client, data) else { return }
      } catch { condition.unlock(); return }
      offset += Int64(count)
    }
  }

  static func range(_ value: String, size: Int64) -> (Int64, Int64)? {
    guard value.hasPrefix("bytes="), size > 0 else { return nil }
    let parts = value.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    func number(_ value: Substring) -> Int64? {
      guard !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
      return Int64(value)
    }
    if parts[0].isEmpty {
      guard let suffix = number(parts[1]), suffix > 0 else { return nil }
      return (max(0, size - suffix), size - 1)
    }
    guard let start = number(parts[0]), start < size else { return nil }
    let end = parts[1].isEmpty ? size - 1 : number(parts[1]) ?? -1
    guard end >= start else { return nil }
    return (start, min(end, size - 1))
  }
}
