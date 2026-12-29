import ExpoModulesCore
import QuickLook
import UIKit

private final class PreviewSource: NSObject, QLPreviewControllerDataSource {
  let url: URL
  init(_ url: URL) { self.url = url }
  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
}

public final class TxMediaModule: Module {
  private var caches = [String: MediaCache]()
  private let lock = NSLock()
  private var previewSource: PreviewSource?

  public func definition() -> ModuleDefinition {
    Name("TxMedia")
    Events("range")
    AsyncFunction("create") { (size: Double, mime: String, ext: String) -> [String: String] in
      guard size.isFinite, size > 0, size <= 9_007_199_254_740_991, size.rounded() == size else { throw MediaCacheError(message: "Invalid media size") }
      let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("tx-media")
      let cache = try MediaCache(directory: directory, size: Int64(size), mime: mime, ext: ext) { [weak self] id, offset in
        self?.sendEvent("range", ["id": id, "offset": offset])
      }
      self.lock.lock(); self.caches[cache.id] = cache; self.lock.unlock()
      return ["id": cache.id, "uri": cache.uri, "fileUri": cache.fileURL.absoluteString]
    }
    AsyncFunction("write") { (id: String, offset: Double, base64: String) in
      guard offset.isFinite, offset >= 0, offset <= 9_007_199_254_740_991, offset.rounded() == offset,
            base64.count <= (mediaBlockBytes + 2) / 3 * 4,
            let data = Data(base64Encoded: base64) else { throw MediaCacheError(message: "Invalid media block") }
      try self.cache(id).write(offset: Int64(offset), data: data)
    }
    AsyncFunction("complete") { (id: String) in try self.cache(id).finish() }
    AsyncFunction("close") { (id: String, remove: Bool) in
      self.lock.lock(); let cache = self.caches.removeValue(forKey: id); self.lock.unlock()
      cache?.close(remove: remove)
    }
    AsyncFunction("preview") { (uri: String, _: String) -> Bool in
      let url = try self.localFile(uri)
      guard QLPreviewController.canPreview(url as NSURL), let presenter = self.presenter() else { return false }
      let source = PreviewSource(url)
      self.previewSource = source
      let preview = QLPreviewController()
      preview.dataSource = source
      presenter.present(preview, animated: true)
      return true
    }.runOnQueue(.main)
    AsyncFunction("share") { (uri: String, _: String) in
      let url = try self.localFile(uri)
      guard let presenter = self.presenter() else { throw MediaCacheError(message: "Cannot open Share") }
      let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      sheet.popoverPresentationController?.sourceView = presenter.view
      sheet.popoverPresentationController?.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
      presenter.present(sheet, animated: true)
    }.runOnQueue(.main)
    OnDestroy {
      self.lock.lock(); let caches = self.caches; self.caches.removeAll(); self.lock.unlock()
      for cache in caches.values { cache.close(remove: true) }
    }
  }

  private func cache(_ id: String) throws -> MediaCache {
    lock.lock(); defer { lock.unlock() }
    guard let cache = caches[id] else { throw MediaCacheError(message: "Media was closed") }
    return cache
  }
  private func localFile(_ uri: String) throws -> URL {
    guard let url = URL(string: uri), url.isFileURL,
          url.resolvingSymlinksInPath().path.hasPrefix(FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].resolvingSymlinksInPath().path + "/"),
          FileManager.default.fileExists(atPath: url.path) else { throw MediaCacheError(message: "Download the file before opening it") }
    return url
  }
  private func presenter() -> UIViewController? {
    var controller = appContext?.utilities?.currentViewController()
    while let presented = controller?.presentedViewController { controller = presented }
    return controller
  }
}
