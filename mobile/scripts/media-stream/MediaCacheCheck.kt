package expo.modules.txmedia

import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

fun main() {
  val directory = Files.createTempDirectory("tx-media-check").toFile()
  val wanted = CountDownLatch(1)
  val cache = MediaCache(directory, MEDIA_BLOCK_BYTES * 3L + 17, "video/mp4", "mp4") { _, offset ->
    if (offset == MEDIA_BLOCK_BYTES * 2L) wanted.countDown()
  }
  fun request(range: String?, method: String = "GET", uri: String = cache.uri): HttpURLConnection {
    return (URI(uri).toURL().openConnection() as HttpURLConnection).apply {
      requestMethod = method; connectTimeout = 3000; readTimeout = 3000
      if (range != null) setRequestProperty("Range", range)
    }
  }
  try {
    check(request(null, "HEAD").let { it.responseCode == 200 && it.getHeaderFieldLong("Content-Length", -1) == cache.size })
    check(request("bytes=0-1,4-5").responseCode == 416)
    check(request("bytes=${cache.size}-").responseCode == 416)
    check(request(null, "HEAD", cache.uri + "bad").responseCode == 404)
    val response = request("bytes=${MEDIA_BLOCK_BYTES * 2L + 5}-${MEDIA_BLOCK_BYTES * 2L + 15}")
    check(response.responseCode == 206)
    check(wanted.await(2, TimeUnit.SECONDS))
    cache.write(MEDIA_BLOCK_BYTES * 2L, ByteArray(MEDIA_BLOCK_BYTES) { 7 })
    check(response.inputStream.use { it.readBytes() }.contentEquals(ByteArray(11) { 7 }))
    check(!cache.file.exists())
    cache.write(0, ByteArray(MEDIA_BLOCK_BYTES) { 1 })
    cache.write(MEDIA_BLOCK_BYTES.toLong(), ByteArray(MEDIA_BLOCK_BYTES) { 2 })
    cache.write(MEDIA_BLOCK_BYTES * 3L, ByteArray(17) { 9 })
    cache.finish()
    check(request("bytes=-17").inputStream.use { it.readBytes() }.contentEquals(ByteArray(17) { 9 }))
    check(cache.file.length() == cache.size)
    cache.close(false)
    check(cache.file.isFile)
    val incomplete = MediaCache(directory, MEDIA_BLOCK_BYTES * 2L, "video/mp4", "mp4") { _, _ -> }
    incomplete.write(0, ByteArray(MEDIA_BLOCK_BYTES))
    check(runCatching { incomplete.finish() }.isFailure)
    incomplete.close(true)
    check(!File(directory, "${incomplete.id}.partial").exists())
    println("PASS Kotlin HTTP range, seek-before-EOF, suffix, HEAD, invalid ranges, cache completion, cancellation cleanup")
  } finally { cache.close(true); directory.deleteRecursively() }
}
