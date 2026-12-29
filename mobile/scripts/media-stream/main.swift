import Foundation
import AVFoundation

let fixture = URL(fileURLWithPath: CommandLine.arguments[1])
let directory = URL(fileURLWithPath: CommandLine.arguments[2])
let size = (try FileManager.default.attributesOfItem(atPath: fixture.path)[.size] as! NSNumber).int64Value
let state = NSLock()
var urgent = Set<Int64>()
var written = Set<Int64>()
var bytes: Int64 = 0
var pumpError: Error?
let cache = try MediaCache(directory: directory, size: size, mime: "video/mp4", ext: "mp4") { _, offset in
  state.lock(); urgent.insert(offset); state.unlock()
}
let started = Date()
DispatchQueue.global().async {
  do {
    let input = try FileHandle(forReadingFrom: fixture)
    defer { try? input.close() }
    var next: Int64 = 0
    while true {
      state.lock()
      while written.contains(next) { next += Int64(mediaBlockBytes) }
      var offset = next
      for wanted in urgent.sorted() { urgent.remove(wanted); if !written.contains(wanted) { offset = wanted; break } }
      state.unlock()
      if offset >= size { break }
      Thread.sleep(forTimeInterval: 0.08)
      try input.seek(toOffset: UInt64(offset))
      let data = try input.read(upToCount: Int(min(Int64(mediaBlockBytes), size - offset)))!
      try cache.write(offset: offset, data: data)
      state.lock(); written.insert(offset); bytes += Int64(data.count); state.unlock()
    }
    try cache.finish()
  } catch { state.lock(); pumpError = error; state.unlock() }
}
let player = AVPlayer(url: URL(string: cache.uri)!)
player.play()
var startedBytes: Int64?
var seekDone = false
var seekRequested = false
var reachedSeek = false
var completeBytes: Int64 = 0
while Date().timeIntervalSince(started) < 90 {
  RunLoop.current.run(until: Date().addingTimeInterval(0.05))
  state.lock(); let loaded = bytes; let error = pumpError; state.unlock()
  if let error { fatalError("cache failed: \(error)") }
  if let error = player.error ?? player.currentItem?.error { fatalError("player failed: \(error)") }
  if player.currentTime().seconds > 0.15 && startedBytes == nil {
    precondition(loaded < size, "Playback waited for EOF")
    startedBytes = loaded
    print("PLAY_BEFORE_EOF bytes=\(loaded) total=\(size) time=\(player.currentTime().seconds)")
  }
  if startedBytes != nil && !seekRequested {
    seekRequested = true
    player.seek(to: CMTime(seconds: 60, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) { seekDone = $0 }
  }
  if seekDone && player.currentTime().seconds >= 60 && !reachedSeek {
    reachedSeek = true
    print("SEEK time=\(player.currentTime().seconds) bytes=\(loaded) total=\(size)")
  }
  if loaded == size && FileManager.default.fileExists(atPath: cache.fileURL.path) { completeBytes = loaded; break }
}
precondition(startedBytes != nil && reachedSeek && completeBytes == size)
let cachedData = try Data(contentsOf: cache.fileURL)
let originalData = try Data(contentsOf: fixture)
precondition(cachedData == originalData)
func request(_ uri: String, _ range: String?, method: String = "GET") -> (Int, Data) {
  var request = URLRequest(url: URL(string: uri)!)
  request.httpMethod = method
  request.timeoutInterval = 5
  if let range { request.setValue(range, forHTTPHeaderField: "Range") }
  let done = DispatchSemaphore(value: 0)
  var result = (0, Data())
  URLSession.shared.dataTask(with: request) { data, response, _ in
    result = ((response as? HTTPURLResponse)?.statusCode ?? 0, data ?? Data()); done.signal()
  }.resume()
  precondition(done.wait(timeout: .now() + 6) == .success)
  return result
}
let suffix = request(cache.uri, "bytes=-17")
precondition(suffix.0 == 206 && suffix.1 == originalData.suffix(17))
precondition(request(cache.uri, "bytes=0-1,3-4").0 == 416)
precondition(request(cache.uri, "bytes=\(size)-").0 == 416)
precondition(request(cache.uri, nil, method: "HEAD").0 == 200)
precondition(request(cache.uri + "bad", nil, method: "HEAD").0 == 404)
let incomplete = try MediaCache(directory: directory, size: Int64(mediaBlockBytes * 2), mime: "video/mp4", ext: "mp4") { _, _ in }
try incomplete.write(offset: 0, data: Data(repeating: 0, count: mediaBlockBytes))
do { try incomplete.finish(); fatalError("Accepted incomplete media") } catch { }
incomplete.close(remove: true)
precondition(!FileManager.default.fileExists(atPath: directory.appendingPathComponent("\(incomplete.id).partial").path))
print("PASS Swift HTTP suffix, HEAD, invalid ranges, completion and cancellation cleanup")
player.pause()
cache.close(remove: false)
let replay = AVPlayer(url: cache.fileURL)
replay.play()
let replayStart = Date()
while replay.currentTime().seconds < 0.15 && Date().timeIntervalSince(replayStart) < 10 {
  RunLoop.current.run(until: Date().addingTimeInterval(0.05))
}
precondition(replay.currentTime().seconds >= 0.15)
print("CACHE_REPLAY time=\(replay.currentTime().seconds) fetched=0 bytes; completed=\(completeBytes)")
replay.pause()
try FileManager.default.removeItem(at: cache.fileURL)
