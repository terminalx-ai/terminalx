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

  private fun postLiveNotification(sessionId: String, payload: Map<String, Any?>): Boolean {
    val context = appContext.reactContext ?: return false
    val manager = notificationManager() ?: return false
    ensureChannel(manager)

    val status = payload["status"] as? String ?: "running"
    val title = payload["title"] as? String ?: "TerminalX Agent"
    val detail = payload["detail"] as? String ?: ""
    val shortChip = payload["shortChip"] as? String ?: status
    val ongoing = status == "starting" || status == "running" || status == "waiting_for_approval" || status == "waiting_for_input"

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(detail)
      .setOngoing(ongoing)
      .setOnlyAlertOnce(true)
      .setColorized(false)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)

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
