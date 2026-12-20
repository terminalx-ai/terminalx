// MIT License — TerminalX Mobile Android Live Updates (API 36 Promoted Ongoing) contract.
package expo.modules.txliveactivities

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.app.NotificationCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt

private const val CHANNEL_ID = "terminalx_agent_live_updates"
private const val CHANNEL_NAME = "Agent Activity Live Updates"
private const val NOTIFICATION_TAG = "tx-agent-live"
private const val ANDROID_16_API_LEVEL = 36
private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
private const val EXTRA_SHORT_CRITICAL_TEXT = "android.shortCriticalText"
private const val ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS =
  "android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS"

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
        lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }
  }

  private fun notificationIdFor(sessionId: String): Int {
    return activeSessionIds.computeIfAbsent(sessionId) { 40_000 + (sessionId.hashCode() and 0x7FFF) }
  }

  private fun normalizeStatus(rawStatus: String?): String {
    return when (rawStatus?.lowercase()) {
      "starting" -> "starting"
      "running", "working" -> "running"
      "waiting_for_approval", "needs_approval" -> "waiting_for_approval"
      "waiting_for_input", "needs_answer" -> "waiting_for_input"
      "completed", "done" -> "completed"
      "failed", "error" -> "failed"
      "stale" -> "stale"
      else -> "running"
    }
  }

  private fun isOngoingStatus(status: String): Boolean {
    return status == "starting" ||
      status == "running" ||
      status == "waiting_for_approval" ||
      status == "waiting_for_input"
  }

  private fun isWorkingStatus(status: String): Boolean {
    return status == "starting" || status == "running"
  }

  private fun defaultShortChipFor(status: String, privacyMode: String): String {
    if (privacyMode == "nothing") {
      return if (status == "completed") "Done" else "Active"
    }
    return when (status) {
      "starting" -> "Starting"
      "running" -> "Working"
      "waiting_for_approval" -> "Approve"
      "waiting_for_input" -> "Answer"
      "completed" -> "Done"
      "failed" -> "Failed"
      else -> "Idle"
    }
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

  private fun resolveSmallIcon(context: Context): Int {
    val notificationIcon = context.resources.getIdentifier(
      "notification_icon",
      "drawable",
      context.packageName,
    )
    if (notificationIcon != 0) return notificationIcon
    if (context.applicationInfo.icon != 0) return context.applicationInfo.icon
    return android.R.drawable.ic_dialog_info
  }

  private fun buildContentIntent(context: Context, sessionId: String, notificationId: Int): PendingIntent? {
    val deepLink = Uri.parse("terminalx://session/${Uri.encode(sessionId)}")
    val intent = Intent(Intent.ACTION_VIEW, deepLink).apply {
      setPackage(context.packageName)
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
    return PendingIntent.getActivity(context, notificationId, intent, flags)
  }

  /**
   * Applies Android 16 (API 36) Promoted Ongoing Live Update attributes via
   * reflection and notification extras so this module compiles cleanly against
   * older compileSdk/androidx.core versions while promoting natively on API 36+.
   */
  private fun applyPromotedOngoing(
    builder: NotificationCompat.Builder,
    ongoing: Boolean,
    shortChip: String,
  ) {
    if (Build.VERSION.SDK_INT < ANDROID_16_API_LEVEL) return

    val trimmedChip = shortChip.trim().take(16)
    val extras = Bundle().apply {
      putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, ongoing)
      if (ongoing && trimmedChip.isNotEmpty()) {
        putCharSequence(EXTRA_SHORT_CRITICAL_TEXT, trimmedChip)
      }
    }
    builder.addExtras(extras)

    try {
      val promoteMethod = builder.javaClass.getMethod(
        "setRequestPromotedOngoing",
        Boolean::class.javaPrimitiveType,
      )
      promoteMethod.invoke(builder, ongoing)
    } catch (_: Throwable) {
      // Extras fallback already set for older androidx.core versions.
    }

    if (ongoing && trimmedChip.isNotEmpty()) {
      try {
        val chipMethod = builder.javaClass.getMethod(
          "setShortCriticalText",
          CharSequence::class.java,
        )
        chipMethod.invoke(builder, trimmedChip)
      } catch (_: Throwable) {
        try {
          val chipStringMethod = builder.javaClass.getMethod(
            "setShortCriticalText",
            String::class.java,
          )
          chipStringMethod.invoke(builder, trimmedChip)
        } catch (_: Throwable) {
          // Extras fallback already set for older androidx.core versions.
        }
      }
    }
  }

  private fun canPostPromotedNotifications(manager: NotificationManager): Boolean {
    if (Build.VERSION.SDK_INT < ANDROID_16_API_LEVEL) return false
    return try {
      val method = manager.javaClass.getMethod("canPostPromotedNotifications")
      (method.invoke(manager) as? Boolean) ?: false
    } catch (_: Throwable) {
      false
    }
  }

  private fun postLiveNotification(sessionId: String, payload: Map<String, Any?>): Boolean {
    val context = appContext.reactContext ?: return false
    val manager = notificationManager() ?: return false
    ensureChannel(manager)

    val status = normalizeStatus(payload["status"] as? String)
    val privacyMode = payload["privacyMode"] as? String ?: "everything"
    val title = (payload["title"] as? String)?.takeIf { it.isNotBlank() } ?: "TerminalX Agent"
    val detail = payload["detail"] as? String ?: ""
    val hostName = payload["hostName"] as? String ?: ""
    val shortChip = (payload["shortChip"] as? String)?.takeIf { it.isNotBlank() }
      ?: defaultShortChipFor(status, privacyMode)
    val progress = (payload["progress"] as? Number)?.toDouble()
    val updatedAtMs = (payload["updatedAtMs"] as? Number)?.toLong() ?: System.currentTimeMillis()
    val ongoing = isOngoingStatus(status)
    val working = isWorkingStatus(status)
    val notificationId = notificationIdFor(sessionId)
    val visibility = if (privacyMode == "everything") {
      NotificationCompat.VISIBILITY_PUBLIC
    } else {
      NotificationCompat.VISIBILITY_PRIVATE
    }

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(resolveSmallIcon(context))
      .setContentTitle(title)
      .setContentText(detail)
      .setOngoing(ongoing)
      .setAutoCancel(!ongoing)
      .setOnlyAlertOnce(true)
      .setColor(accentColorFor(status, privacyMode))
      .setColorized(false)
      .setVisibility(visibility)
      .setCategory(if (working) NotificationCompat.CATEGORY_PROGRESS else NotificationCompat.CATEGORY_STATUS)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setWhen(updatedAtMs)
      .setShowWhen(true)
      .setUsesChronometer(working && privacyMode != "nothing")

    buildContentIntent(context, sessionId, notificationId)?.let { pendingIntent ->
      builder.setContentIntent(pendingIntent)
    }

    if (detail.isNotBlank()) {
      builder.setStyle(NotificationCompat.BigTextStyle().bigText(detail))
    }

    if (privacyMode == "everything" && hostName.isNotBlank()) {
      builder.setSubText(hostName)
    }

    if (working && privacyMode != "nothing") {
      if (progress != null && progress.isFinite() && progress in 0.0..1.0) {
        builder.setProgress(100, (progress * 100.0).roundToInt(), false)
      } else {
        builder.setProgress(0, 0, true)
      }
    } else if (status == "completed" && privacyMode != "nothing") {
      builder.setProgress(100, 100, false)
    } else {
      builder.setProgress(0, 0, false)
    }

    applyPromotedOngoing(builder, ongoing, shortChip)

    manager.notify(NOTIFICATION_TAG, notificationId, builder.build())
    return true
  }

  override fun definition() = ModuleDefinition {
    Name("TxLiveActivities")

    Function("areActivitiesEnabled") { ->
      val manager = notificationManager() ?: return@Function false
      manager.areNotificationsEnabled()
    }

    Function("canPostPromotedNotifications") { ->
      val manager = notificationManager() ?: return@Function false
      canPostPromotedNotifications(manager)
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
      if (Build.VERSION.SDK_INT >= ANDROID_16_API_LEVEL) {
        val promotedIntent = Intent(ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
          context.startActivity(promotedIntent)
          return@AsyncFunction true
        } catch (_: Throwable) {
          // Fall through to standard notification settings when OEM omits promotion screen.
        }
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val fallbackIntent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return@AsyncFunction try {
          context.startActivity(fallbackIntent)
          true
        } catch (_: Throwable) {
          false
        }
      }
      false
    }
  }
}
