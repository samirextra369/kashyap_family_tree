package com.example.kashyap_mobile

import android.app.Activity
import android.app.Dialog
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.VideoView
import java.io.File
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream

class MainActivity : FlutterActivity() {
    private var pending: MethodChannel.Result? = null
    private var saveBytes: ByteArray? = null
    private var profilePick = false
    private var reelPick = false
    private var reelDialog: Dialog? = null

    private fun playReel(bytes: ByteArray, result: MethodChannel.Result) {
        if (bytes.isEmpty() || bytes.size > 20 * 1024 * 1024 || reelDialog != null) {
            result.error("VIDEO", "Cannot open reel", null)
            return
        }
        val file = try {
            File.createTempFile("reel-", ".mp4", cacheDir)
        } catch (_: Exception) {
            result.error("VIDEO", "Cannot open reel", null)
            return
        }
        try {
            file.writeBytes(bytes)
            val dialog = Dialog(this)
            val player = VideoView(this)
            val frame = FrameLayout(this)
            frame.addView(player, FrameLayout.LayoutParams(-1, -1, android.view.Gravity.CENTER))
            val controls = MediaController(this)
            player.setMediaController(controls)
            player.setOnPreparedListener { media ->
                media.setVolume(0f, 0f)
                player.start()
                if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
                    android.util.Log.i("BansawaliReel", "Native reel playback started")
                }
                controls.show()
            }
            player.setOnErrorListener { _, _, _ -> dialog.dismiss(); true }
            dialog.setContentView(frame)
            dialog.setOnDismissListener {
                player.stopPlayback()
                file.delete()
                reelDialog = null
            }
            reelDialog = dialog
            dialog.show()
            dialog.window?.setLayout(-1, -1)
            player.setVideoPath(file.absolutePath)
            result.success(null)
        } catch (_: Exception) {
            reelDialog?.dismiss()
            file.delete()
            result.error("VIDEO", "Cannot open reel", null)
        }
    }

    override fun onDestroy() {
        reelDialog?.dismiss()
        super.onDestroy()
    }
    private fun tryStartIntents(intents: List<Intent>): Boolean {
        for (intent in intents) {
            try {
                startActivity(intent)
                return true
            } catch (_: Exception) {
                // Continue to the next vendor-specific or standard settings intent.
            }
        }
        return false
    }

    private fun vendorToken(): String =
        "${Build.MANUFACTURER.orEmpty()} ${Build.BRAND.orEmpty()}".lowercase()

    private fun batteryIntents(): List<Intent> {
        val vendor = vendorToken()
        val appLabel = try {
            applicationInfo.loadLabel(packageManager).toString()
        } catch (_: Exception) {
            packageName
        }
        val intents = mutableListOf<Intent>()
        if (vendor.contains("xiaomi") || vendor.contains("redmi") || vendor.contains("poco")) {
            intents.add(Intent().apply {
                component = ComponentName(
                    "com.miui.powerkeeper",
                    "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"
                )
                putExtra("package_name", packageName)
                putExtra("package_label", appLabel)
            })
        } else if (vendor.contains("samsung")) {
            intents.add(Intent().apply {
                component = ComponentName(
                    "com.samsung.android.lool",
                    "com.samsung.android.sm.battery.ui.BatteryActivity"
                )
            })
            intents.add(Intent().apply {
                component = ComponentName(
                    "com.samsung.android.lool",
                    "com.samsung.android.sm.ui.battery.BatteryActivity"
                )
            })
            intents.add(Intent().apply {
                component = ComponentName(
                    "com.samsung.android.sm",
                    "com.samsung.android.sm.battery.ui.BatteryActivity"
                )
            })
        } else if (vendor.contains("oneplus") || vendor.contains("oppo") || vendor.contains("realme")) {
            intents.add(Intent().apply {
                component = ComponentName(
                    "com.oplus.battery",
                    "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"
                )
            })
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            intents.add(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
        return intents
    }

    private fun autostartIntents(): List<Intent> {
        val vendor = vendorToken()
        val components = when {
            vendor.contains("xiaomi") || vendor.contains("redmi") || vendor.contains("poco") -> listOf(
                ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")
            )
            vendor.contains("realme") || vendor.contains("oppo") -> listOf(
                ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
                ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity")
            )
            vendor.contains("vivo") || vendor.contains("iqoo") -> listOf(
                ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
                ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
                ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManagerActivity")
            )
            vendor.contains("oneplus") -> listOf(
                ComponentName("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"),
                ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity")
            )
            vendor.contains("huawei") || vendor.contains("honor") -> listOf(
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity")
            )
            else -> emptyList()
        }
        return components.map { component -> Intent().apply { this.component = component } }
    }

    private fun openAppSettingsIntent(): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", packageName, null)
        }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "kashyap/oem_battery").setMethodCallHandler { call, result ->
            when (call.method) {
                "getDeviceBrand" -> result.success(mapOf(
                    "manufacturer" to (Build.MANUFACTURER ?: ""),
                    "brand" to (Build.BRAND ?: "")
                ))
                "openBatterySettings" -> result.success(tryStartIntents(batteryIntents()))
                "openAutostartSettings" -> result.success(tryStartIntents(autostartIntents()))
                "openAppSettings" -> result.success(tryStartIntents(listOf(openAppSettingsIntent())))
                else -> result.notImplemented()
            }
        }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "kashyap/chat_attachments").setMethodCallHandler { call, result ->
            if (call.method == "playReel") {
                val bytes = call.arguments as? ByteArray
                if (bytes == null) result.error("VIDEO", "Invalid reel", null)
                else playReel(bytes, result)
            }
            else if (call.method == "stopReel") {
                reelDialog?.dismiss()
                result.success(null)
            }
            else if (call.method == "save") {
                if (pending != null) { result.error("BUSY", "File dialog already open", null) }
                else {
                    try {
                        val encoded = call.argument<String>("dataBase64") ?: throw IllegalArgumentException()
                        if (encoded.length > 6990508) throw IllegalArgumentException()
                        val bytes = Base64.decode(encoded, Base64.DEFAULT)
                        if (bytes.size > 5 * 1024 * 1024) throw IllegalArgumentException()
                        saveBytes = bytes; pending = result
                        startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = call.argument<String>("mimeType") ?: "application/octet-stream"
                            putExtra(Intent.EXTRA_TITLE, call.argument<String>("fileName") ?: "attachment")
                        }, 4403)
                    } catch (error: Exception) { pending = null; saveBytes = null; result.error("SAVE", "Attachment save unavailable", null) }
                }
            }
            else if (call.method != "pick" && call.method != "pickProfile" && call.method != "pickReel") { result.notImplemented() }
            else if (pending != null) { result.error("BUSY", "Attachment picker already open", null) }
            else {
                pending = result
                reelPick = call.method == "pickReel"
                profilePick = call.method == "pickProfile"
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (reelPick) "video/mp4" else "*/*"
                    if (!reelPick) putExtra(Intent.EXTRA_MIME_TYPES, if (profilePick) arrayOf("image/png", "image/jpeg", "image/webp") else arrayOf("image/png", "image/jpeg", "image/webp", "application/pdf"))
                }
                try { startActivityForResult(intent, 4402) }
                catch (error: Exception) { pending = null; result.error("PICKER", "Attachment picker unavailable", null) }
            }
        }
    }
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 4402 && requestCode != 4403) return
        val result = pending ?: return
        pending = null
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) { saveBytes = null; result.success(null); return }
        if (requestCode == 4403) {
            val bytes = saveBytes; saveBytes = null
            Thread {
                try {
                    if (bytes == null) throw IllegalArgumentException()
                    contentResolver.openOutputStream(uri, "w")?.use { it.write(bytes) } ?: throw IllegalArgumentException()
                    runOnUiThread { result.success(true) }
                } catch (error: Exception) { runOnUiThread { result.error("SAVE", "Attachment could not be saved", null) } }
            }.start()
            return
        }
        val profile = profilePick
        val reel = reelPick
        Thread {
            try {
                val mime = contentResolver.getType(uri)
                if (mime !in (if (reel) listOf("video/mp4") else if (profile) listOf("image/png", "image/jpeg", "image/webp") else listOf("image/png", "image/jpeg", "image/webp", "application/pdf"))) throw IllegalArgumentException("Unsupported file format")
                val bytes = contentResolver.openInputStream(uri)?.use { input ->
                    val output = ByteArrayOutputStream()
                    val chunk = ByteArray(8192)
                    while (true) {
                        val count = input.read(chunk)
                        if (count < 0) break
                        if (output.size() + count > (if (reel) 20 else if (profile) 10 else 5) * 1024 * 1024) throw IllegalArgumentException("Image or attachment exceeds size limit")
                        output.write(chunk, 0, count)
                    }
                    output.toByteArray()
                } ?: throw IllegalArgumentException("Attachment unavailable")
                runOnUiThread { if (reel) result.success(bytes)
                    else result.success(mapOf("mimeType" to mime, "dataBase64" to Base64.encodeToString(bytes, Base64.NO_WRAP))) }
            } catch (error: Exception) { runOnUiThread { result.error("FILE", if (reel) "Choose an MP4 up to 20 MiB" else if (profile) "Choose a JPEG, PNG or WebP up to 10 MB" else "Choose a PNG, JPEG, WebP or PDF up to 5 MB", null) } }
        }.start()
    }
}
