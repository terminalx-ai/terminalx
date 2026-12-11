// MIT License — TerminalX Mobile Android Live Updates (API 36 Promoted Ongoing) contract.
package expo.modules.txliveactivities

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap

private const val CHANNEL_ID = "terminalx_agent_live_updates"
private const val CHANNEL_NAME = "Agent Activity Live Updates"
private const val NOTIFICATION_TAG = "tx-agent-live"

class TxLiveActivitiesModule : Module() {
  private val activeSessionIds = ConcurrentHashMap<String, Int>()
  @Volatile
  private var activeSessionOnScreen: String? = null

  private fun notificationManager(): NotificationManager? {
    return appContext.reactContext?.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
  }

  private fun ensureChannel(manager: NotificationManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT).apply {
        description = "Live status updates for active TerminalX agent turns."
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }
  }

  private fun notificationIdFor(sessionId: String): Int {
    return activeSessionIds.computeIfAbsent(sessionId) { 40_000 + (sessionId.hashCode() and 0x7FFF) }
  }

  private fun accentColorFor(status: String, privacyMode: String): Int {
    if (privacyMode == "nothing") return 0xFFA0A0A6.toInt()
    return when (status) {
      "starting", "running" -> 0xFF5B8DEF.toInt()
      "waiting_for_approval", "waiting_for_input" -> 0xFFD6A744.toInt()
      "completed" -> 0xFF55B979.toInt()
      "failed" -> 0xFFDB695F.toInt()
      else -> 0xFFA0A0A6.toInt()
    }
  }

  private fun postLiveNotification(sessionId: String, payload: Map<String, Any?>): Boolean {
    val context = appContext.reactContext ?: return false
    val manager = notificationManager() ?: return false
    ensureChannel(manager)

    val status = payload["status"] as? String ?: "running"
    val privacyMode = payload["privacyMode"] as? String ?: "everything"
    val title = payload["title"] as? String ?: "TerminalX Agent"
    val detail = payload["detail"] as? String ?: ""
    val hostName = payload["hostName"] as? String ?: ""
    val shortChip = payload["shortChip"] as? String ?: if (privacyMode == "nothing") "Active" else status
    val progress = (payload["progress"] as? Number)?.toDouble()
    val ongoing = status == "starting" || status == "running" || status == "waiting_for_approval" || status == "waiting_for_input"
    val visibility = if (privacyMode == "everything") {
      NotificationCompat.VISIBILITY_PUBLIC
    } else {
      NotificationCompat.VISIBILITY_PRIVATE
    }

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(detail)
      .setOngoing(ongoing)
      .setOnlyAlertOnce(true)
      .setColor(accentColorFor(status, privacyMode))
      .setColorized(false)
      .setVisibility(visibility)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)

    if (privacyMode == "everything" && hostName.isNotBlank()) {
      builder.setSubText(hostName)
    }

    if ((status == "starting" || status == "running") && privacyMode != "nothing") {
      if (progress != null && progress in 0.0..1.0) {
        builder.setProgress(100, (progress * 100.0).toInt(), false)
      } else {
        builder.setProgress(0, 0, true)
      }
    } else {
      builder.setProgress(0, 0, false)
    }

    // Android 16 (API 36) Promoted Ongoing Live Updates contract.
    if (Build.VERSION.SDK_INT >= 36) {
      builder.setShortCriticalText(shortChip)
      builder.setRequestPromotedOngoing(ongoing)
    }

    manager.notify(NOTIFICATION_TAG, notificationIdFor(sessionId), builder.build())
    return true
  }

  override fun definition() = ModuleDefinition {
    Name("TxLiveActivities")

    Function("areActivitiesEnabled") { ->
      val manager = notificationManager() ?: return@Function false
      manager.areNotificationsEnabled()
    }

    Function("setActiveSessionOnScreen") { sessionId: String? ->
      activeSessionOnScreen = sessionId
    }

    AsyncFunction("startActivity") { payload: Map<String, Any?> ->
      val sessionId = payload["sessionId"] as? String ?: return@AsyncFunction null
      if (postLiveNotification(sessionId, payload)) sessionId else null
    }

    AsyncFunction("updateActivity") { activityId: String, payload: Map<String, Any?> ->
      postLiveNotification(activityId, payload)
    }

    AsyncFunction("endActivity") { activityId: String, _: String ->
      val manager = notificationManager() ?: return@AsyncFunction false
      val id = activeSessionIds.remove(activityId) ?: return@AsyncFunction false
      manager.cancel(NOTIFICATION_TAG, id)
      true
    }

    AsyncFunction("endAllActivities") { ->
      val manager = notificationManager() ?: return@AsyncFunction 0
      val count = activeSessionIds.size
      for ((_, id) in activeSessionIds) {
        manager.cancel(NOTIFICATION_TAG, id)
      }
      activeSessionIds.clear()
      count
    }

    AsyncFunction("openPromotionSettings") { ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      if (Build.VERSION.SDK_INT >= 36) {
        val intent = Intent("android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS").apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        return@AsyncFunction true
      }
      false
    }
  }
}
