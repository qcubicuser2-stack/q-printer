package com.qcubic.qprinterpay

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject

class MainActivity : Activity() {

    private lateinit var serverIn: EditText
    private lateinit var keyIn: EditText
    private lateinit var appsIn: EditText
    private lateinit var status: TextView
    private lateinit var accessBtn: Button
    private lateinit var logView: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        fun label(t: String, size: Float = 14f, bold: Boolean = false) = TextView(this).apply {
            text = t; textSize = size
            if (bold) setTypeface(typeface, Typeface.BOLD)
            setPadding(0, pad / 2, 0, pad / 4)
        }.also { root.addView(it) }
        fun input(hint: String, value: String, type: Int = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI) =
            EditText(this).apply { this.hint = hint; setText(value); inputType = type; setSingleLine(true) }.also { root.addView(it) }
        fun button(t: String, onClick: () -> Unit) = Button(this).apply { text = t; setOnClickListener { onClick() } }.also { root.addView(it) }

        label("Q-Printer Pay Check", 22f, true)
        label("Keep this app installed on the phone that receives your shop's UPI payments. When a customer pays, it tells your PC to print.")

        status = label("", 15f, true)

        label("Server address (from your Q-Printer dashboard)")
        serverIn = input("https://q-printer.example.com", Prefs.server(this))
        label("Phone key (from your Q-Printer dashboard)")
        keyIn = input("ph_...", Prefs.key(this), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)
        label("Payment apps to watch (advanced, leave as is)")
        appsIn = input(Prefs.DEFAULT_APPS, Prefs.apps(this), InputType.TYPE_CLASS_TEXT)

        button("Save and test connection") { saveAndTest() }
        accessBtn = button("Step 2: Allow notification access") {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
        button("Step 3: Stop battery saver killing this app") {
            try {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            } catch (e: Exception) {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
        }

        label("Recent payments", 16f, true)
        logView = label("")

        val scroll = ScrollView(this)
        scroll.addView(root, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(scroll)
    }

    override fun onResume() {
        super.onResume()
        refresh()
        if (hasAccess()) {
            try {
                NotificationListenerService.requestRebind(ComponentName(this, PayListenerService::class.java))
            } catch (e: Exception) { }
        }
    }

    private fun hasAccess(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: ""
        return enabled.contains(packageName)
    }

    private fun refresh() {
        val access = hasAccess()
        val configured = Prefs.server(this).isNotEmpty() && Prefs.key(this).isNotEmpty()
        val recentBeat = System.currentTimeMillis() - Prefs.lastBeat(this) < 120_000L && Prefs.lastBeatOk(this)
        status.text = when {
            !configured -> "Step 1: enter server address and phone key, then Save."
            !access -> "Step 2: allow notification access for Q-Printer Pay Check."
            recentBeat -> "● ONLINE: payments will be checked automatically."
            else -> "Setup done. Waiting to connect... (check internet)"
        }
        status.setTextColor(if (access && configured && recentBeat) 0xFF18A34A.toInt() else 0xFFB45309.toInt())
        accessBtn.text = if (access) "Notification access: allowed ✓" else "Step 2: Allow notification access"
        logView.text = Prefs.log(this).ifEmpty { "No payments yet." }
    }

    private fun saveAndTest() {
        Prefs.save(this, serverIn.text.toString(), keyIn.text.toString(), appsIn.text.toString())
        status.text = "Testing..."
        val server = Prefs.server(this)
        val key = Prefs.key(this)
        Thread {
            val (code, body) = Net.post(server, key, "/api/phone/heartbeat", "{}")
            Prefs.setLastBeat(this, code in 200..299)
            runOnUiThread {
                refresh()
                if (code in 200..299) {
                    val shop = try { JSONObject(body).optString("shop") } catch (e: Exception) { "" }
                    Prefs.addLog(this, "Connected to $shop")
                    logView.text = Prefs.log(this)
                } else {
                    status.text = if (code == 401) "Wrong phone key. Copy it again from the dashboard."
                                  else "Could not reach server. Check the address and internet."
                    status.setTextColor(0xFFC0262D.toInt())
                }
            }
        }.start()
    }
}
