package com.qcubic.qprinterpay

import android.app.Notification
import android.os.Handler
import android.os.Looper
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Reads "payment received" notifications from UPI apps (PhonePe, GPay, Paytm, BHIM...)
 * and sends them to the Q-Printer server, which matches the exact amount to an order and starts printing.
 * Notifications from all other apps (WhatsApp, SMS, etc.) are ignored and never leave the phone.
 */
class PayListenerService : NotificationListenerService() {

    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()

    private val heartbeat = object : Runnable {
        override fun run() {
            worker.execute { sendHeartbeat() }
            handler.postDelayed(this, 30_000L)
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        handler.removeCallbacks(heartbeat)
        handler.post(heartbeat)
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        handler.removeCallbacks(heartbeat)
    }

    private fun sendHeartbeat() {
        val server = Prefs.server(this)
        val key = Prefs.key(this)
        if (server.isEmpty() || key.isEmpty()) return
        val (code, _) = Net.post(server, key, "/api/phone/heartbeat", "{}")
        Prefs.setLastBeat(this, code in 200..299)
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        val pkg = sbn.packageName ?: return
        if (pkg == packageName) return
        if (!Prefs.isPaymentApp(this, pkg)) return
        val n = sbn.notification ?: return
        if ((n.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val ex = n.extras
        val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val text = ex.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
        val big = ex.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: ""
        val full = listOf(title, text, big).map { it.trim() }.filter { it.isNotEmpty() }.distinct().joinToString(" | ")
        if (full.isEmpty()) return

        val id = pkg + ":" + sbn.key + ":" + full.hashCode() + ":" + (sbn.postTime / 60_000L)
        val server = Prefs.server(this)
        val key = Prefs.key(this)
        if (server.isEmpty() || key.isEmpty()) return

        worker.execute {
            val body = JSONObject().put("app", pkg).put("text", full).put("id", id).toString()
            var result = Net.post(server, key, "/api/phone/payment", body)
            if (result.first == -1) {           // no internet: retry a few times
                for (i in 1..5) {
                    Thread.sleep(10_000L)
                    result = Net.post(server, key, "/api/phone/payment", body)
                    if (result.first != -1) break
                }
            }
            val msg = try {
                val j = JSONObject(result.second)
                when {
                    j.optBoolean("matched") -> "PAID ₹" + j.optString("amount") + " → order " + j.optString("code") + " printing"
                    j.optBoolean("duplicate") -> ""
                    j.has("amount") -> "₹" + j.optString("amount") + " received, no matching order"
                    else -> ""
                }
            } catch (e: Exception) {
                if (result.first == -1) "No internet, could not send payment" else ""
            }
            if (msg.isNotEmpty()) Prefs.addLog(this, msg)
        }
    }
}
