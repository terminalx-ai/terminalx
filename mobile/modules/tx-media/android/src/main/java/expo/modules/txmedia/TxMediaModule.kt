package expo.modules.txmedia

import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.view.ViewGroup
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.FileProvider
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class TxMediaModule : Module() {
  private val caches = ConcurrentHashMap<String, MediaCache>()
  override fun definition() = ModuleDefinition {
    Name("TxMedia")
    Events("range")
    AsyncFunction("create") { size: Double, mime: String, ext: String ->
      require(size.isFinite() && size > 0 && size <= 9_007_199_254_740_991.0 && size.toLong().toDouble() == size)
      val cache = MediaCache(File(context().cacheDir, "tx-media"), size.toLong(), mime, ext) { id, offset ->
        sendEvent("range", mapOf("id" to id, "offset" to offset))
      }
      caches[cache.id] = cache
      mapOf("id" to cache.id, "uri" to cache.uri, "fileUri" to Uri.fromFile(cache.file).toString())
    }
    AsyncFunction("write") { id: String, offset: Double, base64: String ->
      require(offset.isFinite() && offset >= 0 && offset <= 9_007_199_254_740_991.0 && offset.toLong().toDouble() == offset)
      require(base64.length <= (MEDIA_BLOCK_BYTES + 2) / 3 * 4)
      cache(id).write(offset.toLong(), Base64.decode(base64, Base64.DEFAULT))
    }
    AsyncFunction("complete") { id: String -> cache(id).finish() }
    AsyncFunction("close") { id: String, remove: Boolean -> caches.remove(id)?.close(remove); Unit }
    AsyncFunction("preview") { uri: String, mime: String ->
      val file = localFile(uri)
      val activity = appContext.currentActivity ?: return@AsyncFunction false
      if (mime == "application/pdf") {
        activity.runOnUiThread { showPdf(activity, file) }
        true
      } else {
        val content = FileProvider.getUriForFile(context(), "${context().packageName}.txmedia", file)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(content, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try { activity.startActivity(intent); true } catch (_: ActivityNotFoundException) { false }
      }
    }
    AsyncFunction("share") { uri: String, mime: String ->
      val activity = appContext.currentActivity ?: error("Cannot open Share")
      val content = FileProvider.getUriForFile(context(), "${context().packageName}.txmedia", localFile(uri))
      val intent = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, content)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      intent.clipData = android.content.ClipData.newRawUri("Media", content)
      activity.startActivity(Intent.createChooser(intent, "Share or save"))
    }
    OnDestroy { caches.values.forEach { it.close(true) }; caches.clear() }
  }

  private fun context() = appContext.reactContext ?: error("App unavailable")
  private fun cache(id: String) = caches[id] ?: error("Media was closed")
  private fun localFile(uri: String): File {
    val parsed = Uri.parse(uri)
    require(parsed.scheme == "file")
    val file = File(parsed.path ?: "").canonicalFile
    require(file.path.startsWith(context().cacheDir.canonicalPath + File.separator) && file.isFile)
    return file
  }

  // Render one bounded page at a time, off the UI thread, with no external PDF app required.
  private fun showPdf(activity: android.app.Activity, file: File) {
    val dialog = Dialog(activity)
    val layout = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    val label = TextView(activity).apply { text = "Opening PDF…"; setPadding(24, 24, 24, 24) }
    val image = ImageView(activity).apply { adjustViewBounds = true; setBackgroundColor(Color.WHITE); contentDescription = "PDF page" }
    val controls = LinearLayout(activity)
    val previous = Button(activity).apply { text = "Previous page" }
    val next = Button(activity).apply { text = "Next page" }
    val close = Button(activity).apply { text = "Close"; setOnClickListener { dialog.dismiss() } }
    controls.addView(previous); controls.addView(next); controls.addView(close)
    layout.addView(label)
    layout.addView(image, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    layout.addView(controls)
    dialog.setContentView(layout)
    val worker = Executors.newSingleThreadExecutor()
    var renderer: PdfRenderer? = null
    var bitmap: Bitmap? = null
    var pageIndex = 0
    val dismissed = java.util.concurrent.atomic.AtomicBoolean(false)
    fun render(index: Int) {
      previous.isEnabled = false; next.isEnabled = false
      worker.execute {
        try {
          if (renderer == null) renderer = PdfRenderer(ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY))
          val pdf = renderer!!
          val rendered = pdf.openPage(index).use { page ->
            val scale = minOf(1600.0 / page.width, 2400.0 / page.height, 2.0)
            Bitmap.createBitmap(maxOf(1, (page.width * scale).toInt()), maxOf(1, (page.height * scale).toInt()), Bitmap.Config.ARGB_8888).also {
              it.eraseColor(Color.WHITE)
              page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            }
          }
          activity.runOnUiThread {
            if (dismissed.get()) rendered.recycle()
            else {
              image.setImageBitmap(rendered); bitmap?.recycle(); bitmap = rendered
              label.text = "Page ${index + 1} of ${pdf.pageCount}"
              image.contentDescription = label.text
              previous.isEnabled = index > 0; next.isEnabled = index + 1 < pdf.pageCount
            }
          }
        } catch (_: Exception) {
          activity.runOnUiThread { if (!dismissed.get()) label.text = "Could not preview this PDF. Close and use Share or save to open it elsewhere." }
        }
      }
    }
    previous.setOnClickListener { pageIndex -= 1; render(pageIndex) }
    next.setOnClickListener { pageIndex += 1; render(pageIndex) }
    dialog.setOnDismissListener {
      dismissed.set(true)
      image.setImageDrawable(null); bitmap?.recycle(); bitmap = null
      worker.execute { renderer?.close() }
      worker.shutdown()
    }
    dialog.show()
    dialog.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    render(0)
  }
}
