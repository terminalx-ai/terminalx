package expo.modules.txmedia

import java.io.File
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.Executors

// Match media-stream.ts. The paired host sends complete base64 triplets.
internal const val MEDIA_BLOCK_BYTES = 256 * 1024 - 1

internal class MediaCache(directory: File, val size: Long, val mime: String, ext: String, val needed: (String, Long) -> Unit) {
  val id = UUID.randomUUID().toString()
  val file = File(directory, "$id.$ext")
  private val partial = File(directory, "$id.partial")
  private val monitor = Object()
  private val blocks = mutableSetOf<Long>()
  private val clients = mutableSetOf<Socket>()
  private var stopped = false
  private var complete = false
  private val executor = Executors.newFixedThreadPool(8)
  private val server: ServerSocket
  val uri: String get() = "http://127.0.0.1:${server.localPort}/$id"

  init {
    require(size > 0 && size <= 9_007_199_254_740_991L)
    require(mime.matches(Regex("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+")))
    require(ext in listOf("mp4", "mov", "webm", "mp3", "m4a", "wav", "aac", "ogg", "flac", "aiff", "caf"))
    directory.mkdirs()
    check(partial.createNewFile())
    try { server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) }
    catch (error: Exception) { partial.delete(); executor.shutdownNow(); throw error }
    Thread({ acceptClients() }, "TerminalX media listener").apply { isDaemon = true; start() }
  }

  fun write(offset: Long, data: ByteArray) = synchronized(monitor) {
    check(!stopped && !complete)
    require(offset >= 0 && offset < size && offset % MEDIA_BLOCK_BYTES == 0L)
    require(data.size.toLong() == minOf(MEDIA_BLOCK_BYTES.toLong(), size - offset))
    if (offset !in blocks) {
      RandomAccessFile(partial, "rw").use { it.seek(offset); it.write(data) }
      blocks.add(offset)
      monitor.notifyAll()
    }
  }

  fun finish() = synchronized(monitor) {
    check(!stopped && blocks.size.toLong() == (size + MEDIA_BLOCK_BYTES - 1) / MEDIA_BLOCK_BYTES)
    check(partial.renameTo(file))
    complete = true
  }

  fun close(remove: Boolean) = synchronized(monitor) {
    if (!stopped) {
      stopped = true
      server.close()
      clients.forEach { runCatching { it.close() } }
      executor.shutdownNow()
      monitor.notifyAll()
    }
    if (remove || !complete) { partial.delete(); file.delete() }
  }

  private fun acceptClients() {
    try {
      while (true) {
        val client = server.accept()
        synchronized(monitor) {
          if (stopped || clients.size >= 8) { client.close() }
          else {
            clients.add(client)
            client.soTimeout = 30_000
            executor.execute {
              try { client.use { serve(it) } } catch (_: Exception) { /* A cancelled player closes its socket. */ }
              finally { synchronized(monitor) { clients.remove(client) } }
            }
          }
        }
      }
    } catch (_: Exception) { /* Closing the cache interrupts accept. */ }
  }

  private fun serve(client: Socket) {
    val input = client.getInputStream()
    val request = StringBuilder()
    while (!request.endsWith("\r\n\r\n")) {
      val byte = input.read()
      if (byte < 0 || request.length >= 8192) return
      request.append(byte.toChar())
    }
    val lines = request.toString().split("\r\n")
    val first = lines[0].split(" ")
    val output = client.getOutputStream()
    fun header(value: String) { output.write(value.toByteArray(Charsets.US_ASCII)) }
    if (first.size != 3 || first[0] !in listOf("GET", "HEAD") || first[1] != "/$id") {
      header("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return
    }
    val ranges = lines.filter { it.startsWith("Range:", ignoreCase = true) }
    val range = if (ranges.isEmpty()) 0L to size - 1 else if (ranges.size == 1) parseRange(ranges[0].substring(6).trim(), size) else null
    if (range == null) {
      header("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$size\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return
    }
    val (start, end) = range
    val contentRange = if (ranges.isEmpty()) "" else "Content-Range: bytes $start-$end/$size\r\n"
    header("HTTP/1.1 ${if (ranges.isEmpty()) "200 OK" else "206 Partial Content"}\r\nContent-Type: $mime\r\nAccept-Ranges: bytes\r\nContent-Length: ${end - start + 1}\r\n${contentRange}Cache-Control: no-store\r\nConnection: close\r\n\r\n")
    if (first[0] == "HEAD") return
    var offset = start
    while (offset <= end) {
      val block = offset / MEDIA_BLOCK_BYTES * MEDIA_BLOCK_BYTES
      if (synchronized(monitor) { block !in blocks && !stopped }) needed(id, block)
      val data = synchronized(monitor) {
        val deadline = System.nanoTime() + 30_000_000_000L
        while (block !in blocks && !stopped) {
          val remaining = (deadline - System.nanoTime()) / 1_000_000
          if (remaining <= 0) return
          monitor.wait(remaining)
        }
        if (stopped) return
        val count = minOf(end - offset + 1, MEDIA_BLOCK_BYTES - offset + block).toInt()
        ByteArray(count).also { bytes ->
          RandomAccessFile(if (complete) file else partial, "r").use { it.seek(offset); it.readFully(bytes) }
        }
      }
      output.write(data)
      offset += data.size
    }
  }

  companion object {
    fun parseRange(value: String, size: Long): Pair<Long, Long>? {
      if (!value.startsWith("bytes=") || size <= 0) return null
      val parts = value.substring(6).split("-")
      if (parts.size != 2) return null
      fun number(value: String): Long? = if (value.isNotEmpty() && value.all { it in '0'..'9' }) value.toLongOrNull() else null
      if (parts[0].isEmpty()) {
        val suffix = number(parts[1]) ?: return null
        if (suffix <= 0) return null
        return maxOf(0, size - suffix) to size - 1
      }
      val start = number(parts[0]) ?: return null
      val end = if (parts[1].isEmpty()) size - 1 else number(parts[1]) ?: return null
      if (start >= size || end < start) return null
      return start to minOf(end, size - 1)
    }
  }
}
