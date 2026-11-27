package com.qcubic.qprinterpay

import android.content.Context
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

object Prefs {
    private const val FILE = "qprinter"

    // Only notifications from apps whose package name contains one of these words are read.
    // PhonePe / PhonePe Business, Google Pay (paisa) / GPay for Business, Paytm / Paytm for Business, BHIM (npci), BharatPe.
    const val DEFAULT_APPS = "phonepe, paisa, paytm, npci, bharatpe"

    private fun p(c: Context) = c.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun server(c: Context): String = p(c).getString("server", "") ?: ""
    fun key(c: Context): String = p(c).getString("key", "") ?: ""
    fun apps(c: Context): String = p(c).getString("apps", DEFAULT_APPS) ?: DEFAULT_APPS

    fun save(c: Context, server: String, key: String, apps: String) {
        p(c).edit()
            .putString("server", server.trim().trimEnd('/'))
            .putString("key", key.trim())
            .putString("apps", apps.trim().ifEmpty { DEFAULT_APPS })
            .apply()
    }

    fun isPaymentApp(c: Context, pkg: String): Boolean {
        val name = pkg.lowercase(Locale.ROOT)
        return apps(c).split(",").map { it.trim().lowercase(Locale.ROOT) }
            .any { it.isNotEmpty() && name.contains(it) }
    }

    fun addLog(c: Context, line: String) {
        val time = SimpleDateFormat("dd MMM HH:mm:ss", Locale.getDefault()).format(Date())
        val old = p(c).getString("log", "") ?: ""
        val lines = ("$time  $line\n$old").lines().take(25).joinToString("\n")
        p(c).edit().putString("log", lines).apply()
    }

    fun log(c: Context): String = p(c).getString("log", "") ?: ""

    fun setLastBeat(c: Context, ok: Boolean) {
        p(c).edit().putLong("beat", System.currentTimeMillis()).putBoolean("beatOk", ok).apply()
    }
    fun lastBeat(c: Context): Long = p(c).getLong("beat", 0L)
    fun lastBeatOk(c: Context): Boolean = p(c).getBoolean("beatOk", false)
}

object Net {
    /** Returns HTTP code (or -1 on network error) and response body. */
    fun post(server: String, key: String, path: String, json: String): Pair<Int, String> {
        return try {
            val conn = URL(server + path).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = 15000
            conn.readTimeout = 15000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Authorization", "Bearer $key")
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(json) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.let { s -> BufferedReader(InputStreamReader(s, Charsets.UTF_8)).use { it.readText() } } ?: ""
            conn.disconnect()
            Pair(code, body)
        } catch (e: Exception) {
            Pair(-1, e.message ?: "network error")
        }
    }
}
