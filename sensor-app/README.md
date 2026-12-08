# Irrigate Sensor (study BLE peripheral)

A one-screen Android app for the Irrigate usability study. The phone pretends
to be the garden sensor: two sliders, **Garden moisture** and **Tank level**
(0–100 %), are sent over Bluetooth LE to the Irrigate web page, which reads them
with Web Bluetooth in Chrome on the participant's Android phone.

## Bluetooth protocol

| What | UUID |
|---|---|
| Service | `66bcf034-28ec-4a53-a3e5-6d17c1ba9575` |
| Garden moisture (Read, Notify) | `d3a80500-66a4-413c-8dc9-c1a2e1764d10` |
| Tank level (Read, Notify) | `00447b6a-99b5-4690-8f6a-c3b30be31db3` |

Each value is one unsigned byte, 0–100. A notification goes out on every slider
change. The same UUIDs are in `SENSOR_BLE` at the top of the study section of
`static/js/app.js`. Change both together.

The app keeps the screen on and keeps advertising after the page disconnects,
so the page's automatic reconnect can find it again.

## Requirements

- An Android phone with Android 8.0 (API 26) or newer that supports BLE
  peripheral mode. The app checks `BluetoothAdapter.isMultipleAdvertisementSupported()`
  on start and says so if the phone can't advertise.
- On Android 12+ the app asks for **Nearby devices** (`BLUETOOTH_ADVERTISE`,
  `BLUETOOTH_CONNECT`). It never asks for location.
- Use a **second** phone for the sensor: the participant's phone runs Chrome.

## Build

### Android Studio (easiest)

1. File → Open → choose this `sensor-app` folder.
2. Let Gradle sync (it downloads the Android Gradle Plugin 8.7 and Kotlin 2.0).
3. Run → Run 'app' with the sensor phone connected over USB (USB debugging on).

### Command line

The folder has no Gradle wrapper JAR. With Gradle 8.10+ installed:

```bash
cd sensor-app
gradle wrapper --gradle-version 8.10.2   # once, creates ./gradlew
./gradlew assembleDebug
```

The APK is written to `app/build/outputs/apk/debug/app-debug.apk`. Install it with
`adb install -r app/build/outputs/apk/debug/app-debug.apk`.
Gradle needs `local.properties` with `sdk.dir=/path/to/Android/sdk`, or `ANDROID_HOME` set.

## Using it in a session

1. Open **Irrigate Sensor** on the sensor phone. The status line should say
   *Sensor ready*.
2. On the participant's phone, open Irrigate in Chrome → **Study session** →
   **Connect sensor**, and pick the sensor phone in Chrome's list.
3. Move the sliders. The web page updates within a second; the top bar shows
   *Sensor connected*.
