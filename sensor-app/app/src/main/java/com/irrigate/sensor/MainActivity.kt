package com.irrigate.sensor

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.ParcelUuid
import android.view.WindowManager
import android.widget.SeekBar
import android.widget.TextView
import java.util.UUID

/**
 * Bluetooth LE peripheral for the Irrigate usability study.
 *
 * Two sliders set the garden soil moisture and the rainwater tank level
 * (0–100 %). The phone advertises one GATT service with two characteristics
 * that the Irrigate web page (Web Bluetooth, Chrome on Android) reads and
 * subscribes to. Each value is one unsigned byte, 0–100.
 *
 * The UUIDs must match SENSOR_BLE in the web app's static/js/app.js.
 */
class MainActivity : Activity() {

    companion object {
        val SERVICE_UUID: UUID = UUID.fromString("66bcf034-28ec-4a53-a3e5-6d17c1ba9575")
        val MOISTURE_CHAR_UUID: UUID = UUID.fromString("d3a80500-66a4-413c-8dc9-c1a2e1764d10")
        val TANK_CHAR_UUID: UUID = UUID.fromString("00447b6a-99b5-4690-8f6a-c3b30be31db3")
        /** Standard Client Characteristic Configuration descriptor (enables notifications). */
        val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        private const val REQUEST_PERMISSIONS = 1
        private const val REQUEST_ENABLE_BT = 2
        private const val START_MOISTURE = 50
        private const val START_TANK = 80
    }

    private lateinit var statusView: TextView
    private lateinit var moistureView: TextView
    private lateinit var tankView: TextView

    private var bluetoothManager: BluetoothManager? = null
    private var gattServer: BluetoothGattServer? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var advertising = false
    private var statusNote = "Starting…"

    private var moisture = START_MOISTURE
    private var tank = START_TANK

    private val connectedDevices = linkedSetOf<BluetoothDevice>()
    /** Characteristics each connected client has subscribed to. */
    private val subscriptions = mutableMapOf<String, MutableSet<UUID>>()

    /** Notifications go out one at a time; newer values replace queued ones. */
    private val pending = linkedSetOf<Pair<BluetoothDevice, UUID>>()
    private var notificationInFlight = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        statusView = findViewById(R.id.status)
        moistureView = findViewById(R.id.moisture_value)
        tankView = findViewById(R.id.tank_value)

        bindSlider(findViewById(R.id.moisture_slider), START_MOISTURE) { value ->
            moisture = value
            valueChanged(MOISTURE_CHAR_UUID)
        }
        bindSlider(findViewById(R.id.tank_slider), START_TANK) { value ->
            tank = value
            valueChanged(TANK_CHAR_UUID)
        }
        renderValues()

        if (hasBluetoothPermissions()) startPeripheral() else requestBluetoothPermissions()
    }

    override fun onDestroy() {
        stopPeripheral()
        super.onDestroy()
    }

    // ── UI ────────────────────────────────────────────────────────────

    private fun bindSlider(slider: SeekBar, start: Int, onChange: (Int) -> Unit) {
        slider.max = 100
        slider.progress = start
        slider.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar, progress: Int, fromUser: Boolean) {
                onChange(progress.coerceIn(0, 100))
            }
            override fun onStartTrackingTouch(seekBar: SeekBar) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar) = Unit
        })
    }

    private fun renderValues() {
        moistureView.text = getString(R.string.moisture_label) + ": $moisture%"
        tankView.text = getString(R.string.tank_label) + ": $tank%"
    }

    private fun setStatus(note: String? = null) {
        if (note != null) statusNote = note
        runOnUiThread {
            val clients = connectedDevices.size
            val link = when {
                clients == 1 -> "1 page connected"
                clients > 1 -> "$clients pages connected"
                advertising -> "Waiting for the Irrigate page to connect"
                else -> "Not advertising"
            }
            statusView.text = "$statusNote\n$link"
        }
    }

    // ── Permissions ───────────────────────────────────────────────────

    private fun requiredPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            arrayOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            emptyArray() // BLUETOOTH and BLUETOOTH_ADMIN are granted at install time
        }

    private fun hasBluetoothPermissions(): Boolean =
        requiredPermissions().all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun requestBluetoothPermissions() {
        setStatus("Allow Nearby devices so the phone can act as the garden sensor.")
        requestPermissions(requiredPermissions(), REQUEST_PERMISSIONS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_PERMISSIONS) return
        if (hasBluetoothPermissions()) {
            startPeripheral()
        } else {
            setStatus("Bluetooth permission was refused. Open Settings → Apps → Irrigate Sensor → Permissions and allow Nearby devices, then reopen the app.")
        }
    }

    @Deprecated("Framework Activity result callback")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_ENABLE_BT) {
            if (resultCode == RESULT_OK) startPeripheral()
            else setStatus("Bluetooth is off. Turn it on and reopen the app.")
        }
    }

    // ── Peripheral: GATT server and advertising ───────────────────────

    @SuppressLint("MissingPermission") // checked by hasBluetoothPermissions()
    private fun startPeripheral() {
        if (!hasBluetoothPermissions()) return requestBluetoothPermissions()
        val manager = getSystemService(BluetoothManager::class.java)
        val adapter: BluetoothAdapter? = manager?.adapter
        if (manager == null || adapter == null) {
            setStatus("This phone has no Bluetooth.")
            return
        }
        if (!adapter.isEnabled) {
            setStatus("Turning on Bluetooth…")
            @Suppress("DEPRECATION")
            startActivityForResult(Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE), REQUEST_ENABLE_BT)
            return
        }
        if (!adapter.isMultipleAdvertisementSupported) {
            setStatus("This phone cannot advertise as a Bluetooth LE peripheral " +
                "(isMultipleAdvertisementSupported is false). Use a different Android phone for the sensor.")
            return
        }
        val leAdvertiser = adapter.bluetoothLeAdvertiser
        if (leAdvertiser == null) {
            setStatus("Bluetooth LE advertising is not available right now. Turn Bluetooth off and on, then reopen the app.")
            return
        }
        bluetoothManager = manager
        advertiser = leAdvertiser

        if (gattServer == null) {
            val server = manager.openGattServer(this, gattCallback)
            if (server == null) {
                setStatus("Could not open the Bluetooth GATT server.")
                return
            }
            gattServer = server
            // Advertising starts once the service is registered (onServiceAdded).
            server.addService(buildService())
            setStatus("Setting up the sensor service…")
        } else {
            startAdvertising()
        }
    }

    private fun buildService(): BluetoothGattService {
        val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        for (uuid in listOf(MOISTURE_CHAR_UUID, TANK_CHAR_UUID)) {
            val characteristic = BluetoothGattCharacteristic(
                uuid,
                BluetoothGattCharacteristic.PROPERTY_READ or BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                BluetoothGattCharacteristic.PERMISSION_READ,
            )
            characteristic.addDescriptor(
                BluetoothGattDescriptor(
                    CCCD_UUID,
                    BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE,
                )
            )
            service.addCharacteristic(characteristic)
        }
        return service
    }

    @SuppressLint("MissingPermission")
    private fun startAdvertising() {
        val leAdvertiser = advertiser ?: return
        if (advertising || !hasBluetoothPermissions()) return
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .setTimeout(0) // advertise until stopped
            .build()
        // The 128-bit service UUID fills most of the 31-byte packet, so the
        // device name goes in the scan response.
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(SERVICE_UUID))
            .build()
        val scanResponse = AdvertiseData.Builder()
            .setIncludeDeviceName(true)
            .build()
        leAdvertiser.startAdvertising(settings, data, scanResponse, advertiseCallback)
    }

    @SuppressLint("MissingPermission")
    private fun stopAdvertising() {
        if (!hasBluetoothPermissions()) return
        advertiser?.stopAdvertising(advertiseCallback)
        advertising = false
    }

    /** Some phones stop advertising once a client connects; restart it so the
     *  page can always reconnect after a drop. */
    private fun restartAdvertising() {
        stopAdvertising()
        startAdvertising()
    }

    @SuppressLint("MissingPermission")
    private fun stopPeripheral() {
        stopAdvertising()
        if (hasBluetoothPermissions()) gattServer?.close()
        gattServer = null
        connectedDevices.clear()
        subscriptions.clear()
        pending.clear()
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            advertising = true
            setStatus("Sensor ready. In Irrigate, press Connect sensor.")
        }

        override fun onStartFailure(errorCode: Int) {
            advertising = false
            val reason = when (errorCode) {
                ADVERTISE_FAILED_ALREADY_STARTED -> { advertising = true; return setStatus() }
                ADVERTISE_FAILED_DATA_TOO_LARGE -> "advert too large"
                ADVERTISE_FAILED_FEATURE_UNSUPPORTED -> "not supported on this phone"
                ADVERTISE_FAILED_TOO_MANY_ADVERTISERS -> "too many apps are advertising"
                else -> "internal error $errorCode"
            }
            setStatus("Could not start advertising ($reason).")
        }
    }

    // ── GATT server callbacks ─────────────────────────────────────────

    private fun valueFor(uuid: UUID): Int = if (uuid == MOISTURE_CHAR_UUID) moisture else tank

    private val gattCallback = object : BluetoothGattServerCallback() {
        override fun onServiceAdded(status: Int, service: BluetoothGattService) {
            if (status == BluetoothGatt.GATT_SUCCESS) startAdvertising()
            else setStatus("Could not register the sensor service (status $status).")
        }

        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            runOnUiThread {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    connectedDevices.add(device)
                    setStatus("Irrigate page connected.")
                    // Keep advertising so a second page or a reconnect can find us.
                    if (!advertising) startAdvertising()
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    connectedDevices.remove(device)
                    subscriptions.remove(device.address)
                    pending.removeAll { it.first.address == device.address }
                    notificationInFlight = false
                    sendNextNotification()
                    setStatus("Irrigate page disconnected. Still advertising, so it can reconnect.")
                    restartAdvertising()
                }
            }
        }

        @SuppressLint("MissingPermission")
        override fun onCharacteristicReadRequest(
            device: BluetoothDevice, requestId: Int, offset: Int, characteristic: BluetoothGattCharacteristic,
        ) {
            val server = gattServer ?: return
            if (characteristic.uuid != MOISTURE_CHAR_UUID && characteristic.uuid != TANK_CHAR_UUID) {
                server.sendResponse(device, requestId, BluetoothGatt.GATT_READ_NOT_PERMITTED, offset, null)
                return
            }
            val value = byteArrayOf(valueFor(characteristic.uuid).toByte())
            if (offset > value.size) {
                server.sendResponse(device, requestId, BluetoothGatt.GATT_INVALID_OFFSET, offset, null)
            } else {
                server.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value.copyOfRange(offset, value.size))
            }
        }

        @SuppressLint("MissingPermission")
        override fun onDescriptorWriteRequest(
            device: BluetoothDevice, requestId: Int, descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray?,
        ) {
            val server = gattServer ?: return
            if (descriptor.uuid != CCCD_UUID) {
                if (responseNeeded) server.sendResponse(device, requestId, BluetoothGatt.GATT_WRITE_NOT_PERMITTED, 0, null)
                return
            }
            val charUuid = descriptor.characteristic.uuid
            val enable = value != null && value.isNotEmpty() && (value[0].toInt() and 0x03) != 0
            runOnUiThread {
                val set = subscriptions.getOrPut(device.address) { mutableSetOf() }
                if (enable) set.add(charUuid) else set.remove(charUuid)
            }
            if (responseNeeded) server.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
        }

        @SuppressLint("MissingPermission")
        override fun onDescriptorReadRequest(
            device: BluetoothDevice, requestId: Int, offset: Int, descriptor: BluetoothGattDescriptor,
        ) {
            val server = gattServer ?: return
            val subscribed = subscriptions[device.address]?.contains(descriptor.characteristic.uuid) == true
            val value = if (subscribed) BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                        else BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
            server.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value)
        }

        override fun onNotificationSent(device: BluetoothDevice, status: Int) {
            runOnUiThread {
                notificationInFlight = false
                sendNextNotification()
            }
        }
    }

    // ── Notifications ─────────────────────────────────────────────────

    /** A slider moved: tell every subscribed page (UI thread). */
    private fun valueChanged(uuid: UUID) {
        renderValues()
        for (device in connectedDevices) {
            if (subscriptions[device.address]?.contains(uuid) == true) pending.add(device to uuid)
        }
        sendNextNotification()
    }

    @SuppressLint("MissingPermission")
    private fun sendNextNotification() {
        if (notificationInFlight || !hasBluetoothPermissions()) return
        val server = gattServer ?: return
        val next = pending.firstOrNull() ?: return
        pending.remove(next)
        val (device, uuid) = next
        val characteristic = server.getService(SERVICE_UUID)?.getCharacteristic(uuid) ?: return
        val value = byteArrayOf(valueFor(uuid).toByte()) // always the latest slider value
        val sent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            server.notifyCharacteristicChanged(device, characteristic, false, value) == BluetoothGatt.GATT_SUCCESS
        } else {
            @Suppress("DEPRECATION")
            characteristic.value = value
            @Suppress("DEPRECATION")
            server.notifyCharacteristicChanged(device, characteristic, false)
        }
        if (sent) {
            notificationInFlight = true
        } else {
            // Stack busy: put it back and try again shortly, so the slider's
            // final position is never lost.
            pending.add(next)
            statusView.postDelayed({ sendNextNotification() }, 50)
        }
    }
}
