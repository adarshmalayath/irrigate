# 🌿 Irrigate — Smart Garden Irrigation System

A responsive Python web application for intelligent home garden irrigation.

## Features
- 🌡️ **Live weather** from OpenWeather for the configured garden location
- 📡 **Mock sensors** for soil moisture (4 zones) and water tank level
- 📍 **GPS geofencing** — device GPS tracks distance from the garden; weather stays at the garden
- 🤖 **Smart decisions** — skips irrigation during rain, high wind, or midday heat
- 🔔 **Real-time push notifications** for every irrigation event
- 💧 **Per-zone control** with live animated dashboards
- 🌙 **Dark/Light theme** toggle

## Quick Start

```bash
# 1. Install dependencies
pip3 install -r requirements.txt

# 2. Add OPENWEATHER_API_KEY and your garden coordinates to .env

# 3. Run
PORT=5001 python3 app.py
```

Open **http://localhost:5001** in your browser.
Set the garden postcode or choose **Set Current as Home** in Settings. The browser's current GPS position is used for geofencing, while weather always follows the saved garden location.

## Study mode (usability study 2)

`STUDY_MODE` is on unless set to `0`. In study mode the app shows one outdoor
zone, **Back garden** (Vegetables, Loamy, not sheltered, Auto, ON), pins the
garden to a test location in Leicester (LE1 7RH), turns off the GPS geofence
and never asks the phone for its location. Auto starts watering below 35%
soil moisture and stops at 65% for every zone, whatever its plant and soil
type, and every decision shows a one-line reason.

- **Study account:** `python scripts/seed_study_account.py` creates the account
  "Sam" (set `STUDY_PASSWORD`; otherwise a password is generated and printed).
  With `STUDY_MODE` on and `STUDY_PASSWORD` set, the app also does this on start-up.
- **Bluetooth sensor:** the facilitator opens *Study session → Connect sensor*
  in Chrome on Android. The sensor is the Android app in `sensor-app/`.
- **Session log:** enter a participant code (P01, P02…) under *Study session*.
  The log stays on the phone (localStorage) until it is downloaded as CSV and
  cleared. It holds no name, email or location. Nothing is logged on the server.
- **Reset for next participant:** one tap puts the zone back to Vegetables and Loamy, Auto, ON,
  zeroes the mains cost, clears alerts and starts a new log.
- **Database:** set `DATABASE_URL` to use Postgres; without it the app uses the
  SQLite file in `instance/`.

Set `STUDY_MODE=0` for the full app (all zones, GPS geofence, location settings).

## Public site

Two Render web services, both defined in `render.yaml`, run the same code:

- `irrigate` (study site, `STUDY_MODE=1`): <https://irrigate-v3dw.onrender.com>. One "Back garden" zone, Leicester location, no GPS, study account "Sam".
- `irrigate-full` (full app, `STUDY_MODE=0`): every garden and zone, adding, editing and removing zones, GPS geofence and location settings. Its URL is assigned by Render when the service is created.

Set the same `DATABASE_URL` on both to share one Postgres database (accounts and gardens are shared; the study site shows one zone per garden but keeps the others). Each service accepts its own URL for CORS/Socket.IO automatically; list any other front-end in `ALLOWED_ORIGINS`. Only `irrigate` should have `STUDY_PASSWORD`.

GitHub Pages hosts a static copy of the dashboard and connects it to the study backend:

- Render backend (study): <https://irrigate-v3dw.onrender.com>
- GitHub Pages site: <https://adarshmalayath.github.io/irrigate/>

The ready-to-publish static files are in `docs/`. In the repository's **Settings → Pages**, choose **Deploy from a branch**, then select `main` and `/docs`. Rebuild `docs/` after UI changes with `python3 scripts/build_pages.py --output docs --api-base https://irrigate-v3dw.onrender.com`.

## Project Structure
```
Irrigate/
├── app.py                  # Flask + SocketIO server
├── sensors.py              # Mock soil & tank sensors
├── weather.py              # Coordinate-based OpenWeather client
├── irrigation_controller.py # Decision engine + geofence
├── requirements.txt
├── .env                    # API keys (never commit!)
├── templates/index.html    # Main UI
└── static/
    ├── css/style.css
    └── js/app.js
```

## Logic Rules

Start and stop levels (full app): the plant type sets them (Vegetables 45/75,
Herbs 30/60, Flowers 40/70, Lawn 35/65, Fruit trees 35/65, Mixed garden and
Other 40/70; 40/70 when unset) and the soil type shifts both (Sandy −5,
Chalky −3, Loamy 0, Silty +3, Clay +5, Peaty +5, Other 0). Study mode uses
35/65 for every zone.

| Condition | Action |
|-----------|--------|
| Soil moisture below the zone's start level | Start irrigation (auto mode) |
| Soil moisture at the zone's stop level | Stop irrigation |
| Rain detected | Pause all irrigation |
| Wind > 7 m/s | Skip (drift prevention) |
| Temp > 30°C & 10am–4pm | Defer to cooler hours |
| Tank < 10% | Emergency stop |
| User > 1 mi from home | Switch to Auto mode |
| User < 1 mi from home | Switch to Manual mode |
