"""
Core irrigation decision engine for the Smart Irrigation System.
Analyses weather, soil moisture, tank level and user location to decide
when and where to irrigate.

Notifications fire only for:
  1. Water tank level drops beyond a limit  (critical <10%, low <25%)
  2. Sudden weather change                  (condition shift / big temp jump)
  3. Soil moisture too low (<25%) or too high (>85%) per zone

Each alert has a 30-minute cooldown so there is zero spam.
"""

import math
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple


# ────────────────────────────────────────────────────
#  Constants / Thresholds
# ────────────────────────────────────────────────────
GEOFENCE_RADIUS_MILES   = 1.0
SOIL_DRY_THRESHOLD      = 40.0    # full app, no plant type set: auto-irrigate below this
SOIL_STOP_THRESHOLD     = 70.0    # full app, no plant type set: auto-stop at or above this
STUDY_DRY_THRESHOLD     = 35.0    # study mode: every zone waters below this
STUDY_STOP_THRESHOLD    = 65.0    # study mode: every zone stops at or above this
SOIL_ALERT_LOW          = 25.0    # 🔔 alert: critically dry
SOIL_ALERT_HIGH         = 85.0    # 🔔 alert: waterlogged / overwatered
TANK_CRITICAL_PCT       = 10.0    # 🔔 alert + irrigation block
TANK_LOW_PCT            = 25.0    # 🔔 alert (warn, still irrigate)
HIGH_WIND_MS            = 7.0     # skip irrigation, no alert
HOT_TEMP_C              = 30.0    # skip mid-day irrigation, no alert
NIGHT_START_H           = 20
NIGHT_END_H             = 6

ALERT_COOLDOWN_SECS     = 1800    # 30 minutes between repeat alerts
WEATHER_TEMP_JUMP_C     = 5.0     # °C change that counts as "sudden"
RAIN_MANUAL_RUN_SECS    = 10.0    # Seconds a user-requested manual run may continue in rain
AUTO_MODE_HOLD_SECS     = 3600.0  # Keep a user-selected Auto mode for one hour
RAIN_SHELTERED_ZONES    = frozenset({"Side Bed", "Greenhouse"})

# Full app only: Auto levels by plant type, shifted by soil type. Study mode
# ignores these and uses the fixed 35/65 levels (see moisture_levels below).
# (start below %, stop at %) by plant type, shifted by soil type.
PLANT_MOISTURE_LEVELS = {
    "Vegetables":   (45.0, 75.0),
    "Herbs":        (30.0, 60.0),
    "Flowers":      (40.0, 70.0),
    "Lawn":         (35.0, 65.0),
    "Fruit trees":  (35.0, 65.0),
    "Mixed garden": (40.0, 70.0),
    "Other":        (40.0, 70.0),
}
SOIL_MOISTURE_OFFSET = {
    "Sandy": -5.0, "Chalky": -3.0, "Loamy": 0.0, "Silty": 3.0,
    "Clay": 5.0, "Peaty": 5.0, "Other": 0.0,
}


def default_levels(study_mode: bool = False) -> Tuple[float, float]:
    """Levels for a zone with no plant type: 35/65 in study mode, else 40/70."""
    if study_mode:
        return STUDY_DRY_THRESHOLD, STUDY_STOP_THRESHOLD
    return SOIL_DRY_THRESHOLD, SOIL_STOP_THRESHOLD


def moisture_levels(plant_type: Optional[str], soil_type: Optional[str],
                    study_mode: bool = False) -> Tuple[float, float]:
    """Return (start-watering-below %, stop-at %) for a zone.

    In study mode every zone uses the fixed 35/65 levels: plant and soil type
    are still saved and shown but do not change watering. In the full app the
    plant type sets the levels (40/70 when unset) and the soil type shifts
    them, e.g. Vegetables on Clay waters below 50% and stops at 80%.
    """
    if study_mode:
        return default_levels(True)
    dry, stop = PLANT_MOISTURE_LEVELS.get(plant_type or "", default_levels(False))
    offset = SOIL_MOISTURE_OFFSET.get(soil_type or "", 0.0)
    return dry + offset, stop + offset


# ────────────────────────────────────────────────────
#  Data classes
# ────────────────────────────────────────────────────

@dataclass
class IrrigationDecision:
    should_irrigate:    bool
    zones_to_irrigate:  List[str]
    reason:             str
    mode:               str           # "auto" | "manual"
    priority:           str           # "high" | "medium" | "low" | "none"
    notifications:      List[dict] = field(default_factory=list)
    skip_reason:        Optional[str] = None


# ────────────────────────────────────────────────────
#  Controller
# ────────────────────────────────────────────────────

class IrrigationController:
    """Stateful controller that owns zone on/off states and makes decisions."""

    def __init__(self, zones: List[str], geofence_enabled: bool = True, shared_switch: bool = False,
                 study_mode: bool = False):
        self.zones = list(zones)
        # Study mode fixes Auto at 35/65 for every zone; the full app sets each
        # zone's levels from its plant and soil type (see moisture_levels).
        self._study_mode = study_mode
        self._sheltered = set(RAIN_SHELTERED_ZONES) & set(self.zones)
        self._levels: Dict[str, Tuple[float, float]] = {}
        # _zone_states is the valve: True while the zone is actually watering.
        # _zone_switch is the zone's Auto ON/OFF switch: in Auto a zone waters
        # only while it is ON and the soil/weather/tank rules allow it. It
        # starts ON, so Auto waters every zone unless the user turns one OFF.
        # _manual_switch is the Manual ON/OFF switch: in Manual the valve
        # follows it, and it starts OFF so nothing waters until asked.
        # With shared_switch (study mode) one switch serves both modes, so
        # "Manual + ON" and "Auto + ON" mean the same zone setting.
        self._shared_switch = shared_switch
        self._zone_states:   Dict[str, bool]  = {z: False for z in zones}
        self._zone_switch:   Dict[str, bool]  = {z: True for z in zones}
        self._manual_switch: Dict[str, bool]  = {z: False for z in zones}
        self._zone_reasons:  Dict[str, str]   = {}
        self._manual_overrides: Dict[str, bool] = {}
        # Water source for the rainwater tank: "tank" normally, "mains" after
        # the user chooses "Top up from mains" on a low-tank alert.
        self._water_source: str = "tank"
        # True after the user chooses "Wait for rain" on a low-tank alert.
        self._waiting_for_rain: bool = False
        self._tank_low_prompt_active: bool = False
        # When False (study mode), device GPS never changes the mode and the
        # user is treated as being at home.
        self._geofence_enabled = geofence_enabled
        self._mode: str = "manual"
        self._mode_locked: bool = False   # True = GPS won't override the user's mode choice
        self._auto_mode_hold_until: Optional[float] = None
        self._state_lock = threading.RLock()
        self._is_raining = False
        self._rain_manual_until: Optional[float] = None
        self._rain_manual_timer: Optional[threading.Timer] = None
        self._rain_manual_generation = 0

        # Location
        self._user_lat:  Optional[float] = None
        self._user_lon:  Optional[float] = None
        self._home_lat:  Optional[float] = None
        self._home_lon:  Optional[float] = None
        self._user_distance_miles: Optional[float] = None if geofence_enabled else 0.0

        # Notification queue (flushed each tick)
        self._notifications: List[dict] = []

        # Cooldown tracker  {alert_tag: last_fired_timestamp}
        self._cooldowns: Dict[str, float] = {}

        # Previous weather snapshot for change-detection
        self._prev_weather: Optional[dict] = None

    # ──────────────── Location ────────────────

    def update_user_location(self, lat: float, lon: float):
        if not self._geofence_enabled:
            return  # study mode: the user is always treated as at home
        with self._state_lock:
            self._user_lat = lat
            self._user_lon = lon
            self._expire_auto_mode_hold_locked()
            if self._home_lat is None or self._home_lon is None:
                self._user_distance_miles = None
                return

            dist = haversine_miles(lat, lon, self._home_lat, self._home_lon)
            self._user_distance_miles = dist

            # GPS only auto-switches mode when the user hasn't manually pinned it
            if not self._mode_locked:
                self._apply_gps_mode_locked()

    def set_mode(self, mode: str):
        """Pin Manual until GPS is restored; hold a user-selected Auto mode for one hour."""
        if mode not in ("auto", "manual"):
            return
        with self._state_lock:
            self._mode = mode
            self._mode_locked = True
            self._auto_mode_hold_until = (
                time.monotonic() + AUTO_MODE_HOLD_SECS
                if mode == "auto" and self._geofence_enabled else None
            )
            if mode != "manual":
                self._cancel_rain_manual_override()
            elif self._shared_switch:
                # Study: each zone's valve follows its ON/OFF switch at once.
                for zone in self.zones:
                    self._zone_states[zone] = self._zone_switch.get(zone, False)
            else:
                # Full app: zones keep doing what they were doing (as before);
                # the Manual switch starts from the current valve state.
                for zone in self.zones:
                    self._manual_switch[zone] = self._zone_states.get(zone, False)

    def _manual_switches(self) -> Dict[str, bool]:
        """The switch map Manual mode follows (lock held)."""
        return self._zone_switch if self._shared_switch else self._manual_switch

    def _switch_for_mode(self) -> Dict[str, bool]:
        """The ON/OFF switch the user sees for the current mode (lock held)."""
        return self._manual_switches() if self._mode == "manual" else self._zone_switch

    # ──────────────── Low-tank choices ────────────────

    def choose_tank_option(self, choice: str) -> dict:
        """Apply the user's answer to the low-tank alert.
        "mains": water from the mains and keep watering.
        "wait":  pause Auto watering until it rains or the tank recovers."""
        with self._state_lock:
            if choice == "mains":
                self._water_source = "mains"
                self._waiting_for_rain = False
            elif choice == "wait":
                self._water_source = "tank"
                self._waiting_for_rain = True
                if self._mode == "auto":
                    for zone in self.zones:
                        self._zone_states[zone] = False
            else:
                return {"ok": False, "error": "Choose mains or wait."}
            self._tank_low_prompt_active = False
            return {"ok": True, "water_source": self._water_source,
                    "waiting_for_rain": self._waiting_for_rain}

    def reset_for_study(self, zone_switch: bool = True, mode: str = "auto"):
        """Put the controller back to the start state for the next participant."""
        with self._state_lock:
            self._cancel_rain_manual_override()
            self._water_source = "tank"
            self._waiting_for_rain = False
            self._tank_low_prompt_active = False
            self._notifications.clear()
            self._cooldowns.clear()
            self._prev_weather = None
            self._zone_reasons.clear()
            for zone in self.zones:
                self._zone_switch[zone] = zone_switch
                self._manual_switch[zone] = False
                self._zone_states[zone] = False
                self._manual_overrides[zone] = False
        self.set_mode(mode)

    @property
    def water_source(self) -> str:
        with self._state_lock:
            return self._water_source

    def unlock_mode(self, force: bool = False):
        """Release the manual pin so GPS distance decides mode again."""
        with self._state_lock:
            if self._auto_mode_hold_until is not None:
                if time.monotonic() < self._auto_mode_hold_until and not force:
                    return
                self._expire_auto_mode_hold_locked()
            self._mode_locked = False
            self._auto_mode_hold_until = None
            self._apply_gps_mode_locked()

    def _apply_gps_mode_locked(self):
        """Set the mode from the latest known geofence distance (state lock held)."""
        if not self._geofence_enabled or self._user_distance_miles is None:
            return
        self._mode = "auto" if self._user_distance_miles > GEOFENCE_RADIUS_MILES else "manual"
        if self._mode == "auto":
            self._cancel_rain_manual_override()

    def _expire_auto_mode_hold_locked(self):
        """Let GPS control the mode again after a user-selected Auto hour."""
        if self._auto_mode_hold_until is None or time.monotonic() < self._auto_mode_hold_until:
            return
        self._auto_mode_hold_until = None
        self._mode_locked = False
        self._apply_gps_mode_locked()

    def set_home(self, lat: float, lon: float):
        with self._state_lock:
            self._home_lat = lat
            self._home_lon = lon
            if self._geofence_enabled and self._user_lat is not None and self._user_lon is not None:
                self._user_distance_miles = haversine_miles(
                    self._user_lat, self._user_lon, self._home_lat, self._home_lon
                )
                self._expire_auto_mode_hold_locked()
                if not self._mode_locked:
                    self._apply_gps_mode_locked()

    @property
    def study_mode(self) -> bool:
        return self._study_mode

    def _zone_levels(self, zone: str) -> Tuple[float, float]:
        return self._levels.get(zone, default_levels(self._study_mode))

    def zone_levels(self) -> Dict[str, Tuple[float, float]]:
        """(start below %, stop at %) for every zone, as Auto uses them."""
        with self._state_lock:
            return {z: self._zone_levels(z) for z in self.zones}

    def set_zones(self, zones: List[str], sheltered=(), types: Optional[Dict[str, Tuple]] = None,
                  default_switch: bool = True):
        """Switch to a new set of zones (e.g. when the active garden changes).
        Zones that exist in both sets keep their on/off state. `types` maps a
        zone to its (plant_type, soil_type) to set its Auto watering levels.
        New zones start with their switch set to `default_switch`."""
        with self._state_lock:
            zones = list(zones)
            self._levels = {
                zone: moisture_levels(*(types or {}).get(zone, (None, None)), study_mode=self._study_mode)
                for zone in zones
            }
            if zones == self.zones and set(sheltered) == self._sheltered:
                return
            self.zones = zones
            self._sheltered = set(sheltered) & set(zones)
            self._zone_states = {z: self._zone_states.get(z, False) for z in zones}
            self._zone_switch = {z: self._zone_switch.get(z, default_switch) for z in zones}
            self._manual_switch = {z: self._manual_switch.get(z, False) for z in zones}
            self._zone_reasons = {z: r for z, r in self._zone_reasons.items() if z in zones}
            self._manual_overrides = {
                z: v for z, v in self._manual_overrides.items() if z in self._zone_states
            }
            if not any(self._zone_states.values()):
                self._cancel_rain_manual_override()

    # ──────────────── Manual controls ────────────────

    def toggle_zone(self, zone: str, on: bool) -> dict:
        with self._state_lock:
            if zone not in self.zones:
                return {"ok": False, "error": f"Zone '{zone}' not found"}
            self._manual_overrides[zone] = on
            self._switch_for_mode()[zone] = on
            # Manual: the valve follows the switch straight away. Auto: OFF
            # closes the valve now; ON lets the next evaluation decide.
            if self._mode == "manual" or not on:
                self._zone_states[zone] = on
            if on and self._mode == "manual" and self._is_raining:
                self._start_rain_manual_override()
            elif on or not any(self._zone_states.values()):
                self._cancel_rain_manual_override()
            return {"ok": True, "zone": zone, "state": on}

    def toggle_all_zones(self, on: bool):
        with self._state_lock:
            switches = self._switch_for_mode()
            for z in self.zones:
                switches[z] = on
                if self._mode == "manual" or not on:
                    self._zone_states[z] = on
                self._manual_overrides[z] = on
            if on and self._mode == "manual" and self._is_raining:
                self._start_rain_manual_override()
            else:
                self._cancel_rain_manual_override()

    def _cancel_rain_manual_override(self):
        with self._state_lock:
            self._rain_manual_generation += 1
            if self._rain_manual_timer is not None:
                self._rain_manual_timer.cancel()
            self._rain_manual_timer = None
            self._rain_manual_until = None

    def _start_rain_manual_override(self):
        with self._state_lock:
            self._cancel_rain_manual_override()
            generation = self._rain_manual_generation
            self._rain_manual_until = time.monotonic() + RAIN_MANUAL_RUN_SECS
            timer = threading.Timer(
                RAIN_MANUAL_RUN_SECS,
                self._finish_rain_manual_override,
                args=(generation,),
            )
            timer.daemon = True
            self._rain_manual_timer = timer
            timer.start()

    def _finish_rain_manual_override(self, generation: int):
        with self._state_lock:
            if generation != self._rain_manual_generation:
                return
            manual = self._manual_switches()
            for zone in self.zones:
                self._zone_states[zone] = False
                manual[zone] = False
                self._manual_overrides[zone] = False
            self._rain_manual_timer = None
            self._rain_manual_until = None
            self._rain_manual_generation += 1

    # ──────────────── Decision engine ────────────────

    def evaluate(self, weather: dict, sensor_snapshot: dict) -> IrrigationDecision:
        """Serialize decisions with manual controls and the rain-stop timer."""
        with self._state_lock:
            return self._evaluate_locked(weather, sensor_snapshot)

    def _evaluate_locked(self, weather: dict, sensor_snapshot: dict) -> IrrigationDecision:
        """Main decision function — called every tick. Every zone gets a one-line
        reason (see zone_reasons) that the dashboard shows next to it."""
        self._expire_auto_mode_hold_locked()
        weather_available = weather.get("available") is not False
        if weather_available:
            self._is_raining = bool(weather.get("is_rainy", False))

        zones_snapshot = sensor_snapshot.get("zones", {})
        tank           = sensor_snapshot.get("tank", {})
        tank_level     = tank.get("level", 100)
        is_auto        = self._mode == "auto"

        # ── 1. TANK: recovery, the user's low-tank choice, and alerts ──────
        if tank_level >= TANK_LOW_PCT:
            # Tank recovered: go back to rainwater and forget the old choice.
            if self._water_source != "tank" or self._waiting_for_rain or self._tank_low_prompt_active:
                self._water_source = "tank"
                self._waiting_for_rain = False
                self._tank_low_prompt_active = False
            self._cooldowns.pop("tank_low", None)
            self._cooldowns.pop("tank_critical", None)
        elif self._waiting_for_rain and weather_available and self._is_raining:
            self._waiting_for_rain = False  # the rain the user waited for has arrived

        on_mains = self._water_source == "mains"
        tank_actions = [
            {"id": "mains", "label": "Top up from mains"},
            {"id": "wait",  "label": "Wait for rain"},
        ]

        if tank_level < TANK_CRITICAL_PCT and not on_mains:
            self._tank_low_prompt_active = not self._waiting_for_rain
            self._alert(
                f"🚨 Rainwater tank critically low ({tank_level:.0f}%) — irrigation suspended. "
                "Top up from mains or wait for rain?",
                "tank_critical", "danger", actions=tank_actions,
            )
            self._set_all_zones(False)
            reason = ("Paused: waiting for rain (tank low)" if self._waiting_for_rain
                      else f"Paused: rainwater tank empty ({tank_level:.0f}%)")
            self._zone_reasons = {z: reason for z in self.zones}
            return IrrigationDecision(
                should_irrigate=False, zones_to_irrigate=[],
                reason="Tank critically low", mode=self._mode,
                priority="none", skip_reason="Tank empty",
                notifications=self._flush_notifications(),
            )

        if tank_level < TANK_LOW_PCT and not on_mains and not self._waiting_for_rain:
            self._tank_low_prompt_active = True
            self._alert(
                f"⚠️ Rainwater tank is low ({tank_level:.0f}%). Top up from mains or wait for rain?",
                "tank_low", "warning", actions=tank_actions,
            )

        if not weather_available:
            # Do not make an automatic watering decision using placeholder data.
            if is_auto:
                self._set_all_zones(False)
                self._zone_reasons = {z: "Waiting: weather data unavailable" for z in self.zones}
            else:
                self._apply_manual_switches_locked()
            return IrrigationDecision(
                should_irrigate=bool(self.active_zones), zones_to_irrigate=self.active_zones,
                reason="Weather data unavailable", mode=self._mode,
                priority="none", skip_reason="Waiting for real weather data",
                notifications=self._flush_notifications(),
            )

        if self._rain_manual_until is not None and time.monotonic() >= self._rain_manual_until:
            self._set_all_zones(False, switches=True)

        # ── 2. WEATHER CHANGE ALERT ─────────────────────────────────────
        self._check_weather_change(weather)
        self._prev_weather = weather

        # ── 3. SOIL MOISTURE ALERTS (per zone) ──────────────────────────
        for zone, zdata in zones_snapshot.items():
            moisture = zdata.get("moisture", 50)
            if moisture < SOIL_ALERT_LOW:
                self._alert(
                    f"🌵 **{zone}** soil is critically dry ({moisture}%) — needs water!",
                    f"soil_dry_{zone}", "danger"
                )
            elif moisture > SOIL_ALERT_HIGH:
                self._alert(
                    f"💦 **{zone}** soil is waterlogged ({moisture}%) — stop irrigation!",
                    f"soil_wet_{zone}", "warning"
                )

        # ── Irrigation logic (silent — no extra alerts) ──────────────────
        temp     = weather.get("temperature", 20)
        wind_ms  = weather.get("wind_speed", 0)
        is_rainy = weather.get("is_rainy", False)
        rain_soon= weather.get("rain_next_24h", False)
        rain_mm  = weather.get("precipitation_mm_24h")
        uvi      = weather.get("uvi", 0)
        hour     = datetime.now(timezone.utc).replace(tzinfo=None).hour

        skip_wind = wind_ms  > HIGH_WIND_MS
        skip_heat = temp     > HOT_TEMP_C and 10 <= hour <= 16

        rain_manual_run_active = (
            self._mode == "manual"
            and self._rain_manual_until is not None
            and time.monotonic() < self._rain_manual_until
            and bool(self.active_zones)
        )
        if is_rainy and not rain_manual_run_active and not is_auto:
            self._set_all_zones(False, switches=True)
            self._zone_reasons = {z: "Skipped: raining now (Manual zones switched OFF)" for z in self.zones}
            return IrrigationDecision(
                should_irrigate=False, zones_to_irrigate=[],
                reason="Currently raining", mode=self._mode,
                priority="none", skip_reason="Rain detected",
                notifications=self._flush_notifications(),
            )

        if self._mode == "manual" and self._rain_manual_until is not None:
            active_zones = self.active_zones
            remaining = self._rain_manual_until - time.monotonic()
            if active_zones and remaining > 0:
                self._zone_reasons = {
                    z: (f"Watering: Manual run while raining, stops in {math.ceil(remaining)}s"
                        if z in active_zones else "Off: switched OFF in Manual")
                    for z in self.zones
                }
                return IrrigationDecision(
                    should_irrigate=True, zones_to_irrigate=active_zones,
                    reason="Manual run with rain shutoff timer", mode=self._mode,
                    priority="medium",
                    skip_reason=f"Rain override: auto-stops in {math.ceil(remaining)}s",
                    notifications=self._flush_notifications(),
                )
            self._set_all_zones(False, switches=True)

        zones_to_water = []
        reasons: Dict[str, str] = {}
        for zone, zdata in zones_snapshot.items():
            if zone not in self._zone_states:
                continue  # snapshot taken just before the active garden changed
            moisture = zdata.get("moisture", 50)
            is_on    = self._zone_states.get(zone, False)
            switch   = self._zone_switch.get(zone, False)

            if self._mode == "manual":
                # Manual: the valve follows the zone's Manual ON/OFF switch.
                switch = self._manual_switches().get(zone, False)
                self._zone_states[zone] = switch
                if switch:
                    zones_to_water.append(zone)
                    reasons[zone] = "Watering: switched ON in Manual"
                else:
                    reasons[zone] = "Off: switched OFF in Manual"
                continue

            # Auto mode
            dry_level, stop_level = self._zone_levels(zone)
            sheltered = zone in self._sheltered
            needs       = moisture < dry_level
            should_stop = moisture >= stop_level
            # Watering is wanted below the start level, and keeps going once
            # started until the soil reaches the stop level.
            wants_water = needs or (is_on and not should_stop)

            pause = None
            if not switch:
                pause = "Off: zone switched OFF"
            elif self._waiting_for_rain:
                pause = "Paused: waiting for rain (tank low)"
            elif not wants_water:
                if should_stop and is_on:
                    pause = f"Stopped: soil reached {stop_level:.0f}%"
                elif moisture > dry_level:
                    pause = f"Waiting: soil still above {dry_level:.0f}%"
                else:
                    pause = f"Waiting: soil at {dry_level:.0f}%, waters below {dry_level:.0f}%"
            elif skip_wind:
                pause = f"Paused: high wind ({wind_ms:.1f} m/s)"
            elif skip_heat:
                pause = f"Paused: midday heat ({temp:.0f}°C)"
            # Rain does not reach zones marked as sheltered (e.g. a greenhouse),
            # so those zones may follow their soil readings during rain and in
            # the forecast window. Exposed zones stay paused as before.
            elif is_rainy and not sheltered:
                pause = "Skipped: raining now"
            elif rain_soon and moisture > 30 and not sheltered:
                pause = (f"Skipped: {float(rain_mm):.1f} mm rain expected in 24 h"
                         if isinstance(rain_mm, (int, float)) and rain_mm > 0
                         else "Skipped: rain expected in 24 h")
            if pause:
                self._zone_states[zone] = False
                reasons[zone] = pause
                continue

            self._zone_states[zone] = True
            zones_to_water.append(zone)
            reasons[zone] = (f"Watering: soil below {dry_level:.0f}%" if needs
                             else f"Watering: until soil reaches {stop_level:.0f}%")

            if self._zone_states[zone] and on_mains:
                reasons[zone] = f"Using mains: tank low · {reasons[zone]}"

        self._zone_reasons = reasons

        any_critical = any(
            zd.get("moisture", 50) < SOIL_ALERT_LOW
            for zd in zones_snapshot.values()
        )
        priority = "high" if any_critical else ("medium" if zones_to_water else "none")

        return IrrigationDecision(
            should_irrigate=len(zones_to_water) > 0,
            zones_to_irrigate=zones_to_water,
            reason=self._build_reason(temp, wind_ms, uvi, is_rainy, rain_soon),
            mode=self._mode,
            priority=priority,
            notifications=self._flush_notifications(),
        )

    # ──────────────── Weather change detection ────────────────

    def _check_weather_change(self, weather: dict):
        if not self._prev_weather:
            return

        prev = self._prev_weather
        alerts = []

        # Condition change (e.g. Clear → Rain, Clouds → Thunderstorm)
        prev_main = prev.get("weather_main", "")
        curr_main = weather.get("weather_main", "")
        if prev_main and curr_main and prev_main != curr_main:
            alerts.append(
                f"🌦️ Weather changed: **{prev_main}** → **{curr_main}** "
                f"({weather.get('weather_desc', '')})"
            )

        # Sudden temperature jump
        prev_temp = prev.get("temperature", 0)
        curr_temp = weather.get("temperature", 0)
        delta = abs(curr_temp - prev_temp)
        if delta >= WEATHER_TEMP_JUMP_C:
            direction = "risen" if curr_temp > prev_temp else "dropped"
            alerts.append(
                f"🌡️ Temperature has {direction} sharply "
                f"({prev_temp}°C → {curr_temp}°C)"
            )

        # Rain incoming (wasn't expected before, now is)
        if not prev.get("rain_next_24h") and weather.get("rain_next_24h"):
            alerts.append("🌧️ Rain expected in the next 24 hours — irrigation may be skipped.")

        for msg in alerts:
            self._alert(msg, f"weather_{hash(msg) % 10000}", "warning")

    # ──────────────── Helpers ────────────────

    def _alert(self, message: str, tag: str, level: str = "info", actions: Optional[List[dict]] = None):
        """Queue an alert only if its cooldown has expired."""
        now = time.time()
        last = self._cooldowns.get(tag, 0)
        if now - last < ALERT_COOLDOWN_SECS:
            return  # still in cooldown — silently skip
        self._cooldowns[tag] = now
        notification = {
            "message":   message,
            "tag":       tag,
            "level":     level,
            "timestamp": datetime.now(timezone.utc).replace(tzinfo=None).isoformat() + "Z",
        }
        if actions:
            notification["actions"] = actions
        self._notifications.append(notification)

    def _flush_notifications(self) -> List[dict]:
        n = self._notifications[:]
        self._notifications.clear()
        return n

    def _set_all_zones(self, state: bool, switches: bool = False):
        """Open or close every valve. With switches=True the zones' ON/OFF
        switches change too (used when Manual zones are stopped by rain)."""
        for z in self.zones:
            self._zone_states[z] = state
            if switches:
                self._manual_switches()[z] = state
            if not state:
                self._manual_overrides[z] = False
        if not state:
            self._cancel_rain_manual_override()

    def _apply_manual_switches_locked(self):
        for z in self.zones:
            on = self._manual_switches().get(z, False)
            self._zone_states[z] = on
            self._zone_reasons[z] = "Watering: switched ON in Manual" if on else "Off: switched OFF in Manual"

    def _build_reason(self, temp, wind_ms, uvi, is_rainy, rain_soon) -> str:
        parts = []
        if is_rainy:             parts.append("raining")
        if rain_soon:            parts.append("rain expected in 24 h")
        if wind_ms > HIGH_WIND_MS: parts.append(f"wind {wind_ms:.1f} m/s")
        if temp > HOT_TEMP_C:    parts.append(f"heat {temp}°C")
        if uvi > 6:              parts.append(f"UV {uvi}")
        return "; ".join(parts) if parts else "Normal conditions"

    # ──────────────── Properties ────────────────

    @property
    def zone_states(self) -> Dict[str, bool]:
        with self._state_lock:
            return dict(self._zone_states)

    @property
    def active_zones(self) -> List[str]:
        with self._state_lock:
            return [z for z, on in self._zone_states.items() if on]

    @property
    def mode(self) -> str:
        with self._state_lock:
            return self._mode

    @property
    def user_distance_miles(self) -> Optional[float]:
        with self._state_lock:
            return self._user_distance_miles

    @property
    def home_location(self) -> Tuple[Optional[float], Optional[float]]:
        with self._state_lock:
            return (self._home_lat, self._home_lon)

    def get_status(self) -> dict:
        with self._state_lock:
            self._expire_auto_mode_hold_locked()
            hold_remaining = (
                max(0, math.ceil(self._auto_mode_hold_until - time.monotonic()))
                if self._auto_mode_hold_until is not None else 0
            )
            return {
                "mode":                  self._mode,
                "mode_locked":           self._mode_locked,
                "auto_mode_hold_seconds_remaining": hold_remaining,
                "zones":                 list(self.zones),
                "sheltered_zones":       sorted(self._sheltered),
                "zone_levels":           {
                    z: dict(zip(("dry", "stop"), self._zone_levels(z))) for z in self.zones
                },
                "zone_states":           self.zone_states,
                "zone_switch":           dict(self._switch_for_mode()),
                "zone_auto_switch":      dict(self._zone_switch),
                "zone_reasons":          dict(self._zone_reasons),
                "water_source":          self._water_source,
                "waiting_for_rain":      self._waiting_for_rain,
                "tank_low_prompt":       self._tank_low_prompt_active,
                "geofence_enabled":      self._geofence_enabled,
                "active_zones":          self.active_zones,
                "user_distance_miles":   self._user_distance_miles,
                "geofence_radius_miles": GEOFENCE_RADIUS_MILES,
                "home_lat":              self._home_lat,
                "home_lon":              self._home_lon,
            }


# ────────────────────────────────────────────────────
#  Utility
# ────────────────────────────────────────────────────

def haversine_miles(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in miles."""
    R = 3958.8
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi    = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2)**2
    return R * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
