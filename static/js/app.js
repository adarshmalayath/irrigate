/* ═══════════════════════════════════════════════
   Irrigate — app.js
═══════════════════════════════════════════════ */
"use strict";

// ─── State ───────────────────────────────────────
const state = {
  user:       null,
  gardens:    [],
  tankSettings: {},
  activeGardenId: null,
  plantType:  null,
  soilType:   null,
  weather:    null,
  sensors:    null,
  controller: null,
  decision:   null,
  notifications: [],
  connected:  false,
  gpsActive:  false,
  gpsLat:     null,
  gpsLon:     null,
  gpsAcc:     null,
  homeLat:    null,
  homeLon:    null,
  homeLabel:  "Garden location not set",
  modeLocked: false,
  studyMode:  false,   // set from /api/config: one zone, no GPS, study log
};

// ─── DOM helpers ─────────────────────────────────
const $  = id  => document.getElementById(id);
const $$ = sel => document.querySelectorAll(sel);
let socket = null;
let authMode = "login";

// ─── Socket ──────────────────────────────────────
const API_BASE = window.IRRIGATE_API_BASE || window.location.origin;
// Render currently starts this service with the gevent worker, which supports
// Socket.IO polling but not WebSocket upgrades. Stay on polling to avoid failed
// upgrade requests and keep live state updates connected.
function connectDashboardSocket() {
  if (!socket) {
    socket = io(API_BASE, { transports: ["polling"], autoConnect: false, withCredentials: true });
    socket.on("connect", () => {
      state.connected = true;
      updateConnDot(true);
      if (state.gpsLat != null && state.gpsLon != null) {
        socket.emit("location_update", { lat: state.gpsLat, lon: state.gpsLon });
      }
      const garden = state.gardens.find(item => item.id === state.activeGardenId);
      if (garden && !state.studyMode) socket.emit("set_home", { lat: garden.latitude, lon: garden.longitude, label: garden.location_label });
      showToast("🌿 Connected to Irrigate", "success");
    });
    socket.on("disconnect", () => {
      state.connected = false;
      updateConnDot(false);
      showToast("⚠️ Server disconnected", "warning");
    });
    socket.on("state_update", data => {
      if (data.weather)    state.weather    = data.weather;
      if (data.sensors)    state.sensors    = data.sensors;
      if (data.controller) {
        state.controller = data.controller;
        if (data.controller.home_lat != null && data.controller.home_lon != null) {
          state.homeLat = data.controller.home_lat;
          state.homeLon = data.controller.home_lon;
          state.homeLabel = data.controller.home_label || state.weather?.city || `Garden ${Number(state.homeLat).toFixed(4)}, ${Number(state.homeLon).toFixed(4)}`;
        }
        state.modeLocked = data.controller.mode_locked || false;
      }
      if (data.decision)   state.decision   = data.decision;
      if (data.notifications?.length) handleNotifications(data.notifications);
      renderAll();
      studyLogState();
    });
    socket.on("notification", n => handleNotifications([n]));
  }
  if (!socket.connected) socket.connect();
}

// ─── Render pipeline ─────────────────────────────

function renderAll() {
  if (state.weather)                        renderWeatherCards();
  if (state.sensors && state.controller)    renderZoneCards();
  if (state.sensors && state.controller)    renderSensorSection();
  if (state.sensors && state.controller)    renderZoneDetailSection();
  if (state.weather)                        renderWeatherDetail();
  if (state.controller)                     renderMode();
  renderGeoCard();
  renderSettingsSection();
}

/* ── Weather summary cards ── */
function renderWeatherCards() {
  const w = state.weather;
  const weatherAvailable = w.available !== false;
  const humidityAvailable = weatherAvailable
    && typeof w.humidity === "number" && Number.isFinite(w.humidity);
  const uvAvailable = w.uvi_available === true
    && typeof w.uvi === "number" && Number.isFinite(w.uvi);
  const precipitationAvailable = weatherAvailable && w.precipitation_available === true
    && typeof w.precipitation_mm_24h === "number" && Number.isFinite(w.precipitation_mm_24h);
  $("temp-val").textContent     = weatherAvailable ? `${w.temperature}°C` : "--°C";
  $("weather-desc").textContent = w.weather_desc;
  $("humidity-val").textContent = humidityAvailable ? `${w.humidity}%` : "--%";
  $("humidity-sub").textContent = humidityAvailable ? "Relative humidity" : "Unavailable";
  $("wind-val").textContent     = weatherAvailable ? `${w.wind_speed_kmh} km/h` : "-- km/h";
  $("wind-sub").textContent     = weatherAvailable ? (w.wind_speed > 7 ? "⚠️ High wind" : "Normal") : "Unavailable";
  $("uv-val").textContent        = uvAvailable ? Number(w.uvi).toFixed(1) : "--";
  $("uv-sub").textContent        = uvAvailable ? uvLabel(Number(w.uvi)) : "Unavailable";
  $("precip-val").textContent    = precipitationAvailable ? `${Number(w.precipitation_mm_24h).toFixed(1)} mm` : "-- mm";
  $("precip-sub").textContent    = precipitationAvailable ? "Next 24h forecast" : "Unavailable";
  $("card-wind").className      = "card " + (weatherAvailable && w.wind_speed > 7 ? "warn" : "");

  const tank = state.sensors?.tank;
  if (tank) {
    $("tank-pct").textContent   = `${tank.level}%`;
    $("tank-litres").textContent= `${tank.litres} L / ${tank.capacity} L`;
    // The card shows the level only; fill, rain and cost details are in the ⓘ popover.
    // A tank-low choice the user made (mains / wait for rain) stays visible.
    const ctl = state.controller || {};
    const status = ctl.water_source === "mains" ? "Watering from mains (tank low)"
      : ctl.waiting_for_rain ? "Waiting for rain — watering paused" : "";
    $("tank-status").textContent = status;
    $("tank-status").classList.toggle("hidden", !status);
    updateTankInfo();
    $("card-tank").className    = "card " + (tank.level < 10 ? "danger" : tank.level < 25 ? "warn" : "");
    $("tank-choice").classList.toggle("hidden", !ctl.tank_low_prompt);
  }
}

function uvLabel(value) {
  if (value < 3) return "Low";
  if (value < 6) return "Moderate";
  if (value < 8) return "High";
  if (value < 11) return "Very high";
  return "Extreme";
}

/* Zone readings in the order the user set for the active garden
   (HTTP responses sort object keys alphabetically). */
function orderedZoneEntries(zones) {
  const order = state.controller?.zones || [];
  const rank = name => { const i = order.indexOf(name); return i === -1 ? order.length : i; };
  return Object.entries(zones || {}).sort(([a], [b]) => rank(a) - rank(b));
}

/* ── Zone grid (dashboard) ── */
function zoneReason(name) {
  return state.controller?.zone_reasons?.[name] || "";
}

function renderZoneCards() {
  const grid       = $("zones-grid");
  const zones      = state.sensors.zones;
  const zoneStates = state.controller.zone_states || {};
  const switches   = state.controller.zone_switch || {};
  const mode       = state.controller.mode || "manual";
  // Keep the plant/soil menu open while the user is choosing (cards redraw every tick).
  if (grid.contains(document.activeElement) && document.activeElement.tagName === "SELECT") return;
  const cards = [];

  for (const [name, data] of orderedZoneEntries(zones)) {
    const label = displayZoneLabel(name);
    const isOn  = zoneStates[name] || false;          // watering right now
    const switchOn = switches[name] ?? isOn;          // the zone's ON/OFF switch
    const m     = data.moisture;
    const mCls  = m < 25 ? "critical" : m <= 40 ? "dry" : "";   // 40% and below shows Low
    const arc   = buildArc(m);
    const levels = state.controller.zone_levels?.[name];
    const zoneInfo = activeZoneInfo(name);

    cards.push(`<div class="${["zone-card", isOn ? "irrigating" : "", mCls].filter(Boolean).join(" ")}" data-zone="${escapeHtml(name)}">
      <div class="zone-header">
        <div class="zone-title">
          <div class="zone-name">${escapeHtml(label)}</div>
          ${zoneTypeText(name) ? `<div class="zone-types">${escapeHtml(zoneTypeText(name))}</div>` : ""}
          ${levels ? `<div class="zone-types">Auto waters below ${Math.round(levels.dry)}%, stops at ${Math.round(levels.stop)}%</div>` : ""}
        </div>
        <div class="zone-badge ${isOn ? "on" : m < 25 ? "critical" : "off"}">
          ${isOn ? "Watering" : m < 25 ? "Dry" : "Idle"}
        </div>
      </div>
      <div class="zone-controls">
        <div class="zone-control-row">
          <span class="zone-control-label">Mode</span>
          <div class="segmented" role="group" aria-label="Mode for ${escapeHtml(label)}">
            <button type="button" class="${mode === "auto" ? "active auto" : ""}" aria-pressed="${mode === "auto"}" data-action="mode-auto">Auto</button>
            <button type="button" class="${mode === "manual" ? "active" : ""}" aria-pressed="${mode === "manual"}" data-action="mode-manual">Manual</button>
          </div>
        </div>
        <div class="zone-control-row">
          <span class="zone-control-label">Zone</span>
          <div class="segmented" role="group" aria-label="${escapeHtml(label)} on or off">
            <button type="button" class="${switchOn ? "active" : ""}" aria-pressed="${switchOn}" data-action="zone-on">ON</button>
            <button type="button" class="${switchOn ? "" : "active off"}" aria-pressed="${!switchOn}" data-action="zone-off">OFF</button>
          </div>
        </div>
      </div>
      <div class="moisture-arc">
        <svg viewBox="0 0 80 80">
          <circle class="arc-bg"   cx="40" cy="40" r="30"/>
          <circle class="arc-fill ${mCls}" cx="40" cy="40" r="30"
            stroke-dasharray="${arc.dash}" stroke-dashoffset="${arc.offset}"/>
        </svg>
        <div class="moisture-label">
          <span class="moisture-pct">${m}%</span>
          <span class="moisture-icon">${isOn ? "💧" : "🌱"}</span>
        </div>
      </div>
      <div class="zone-footer">
        <div class="zone-status-text">Soil: ${escapeHtml(data.status)}</div>
        <div class="drip-container">
          <div class="drip"></div><div class="drip"></div><div class="drip"></div>
        </div>
      </div>
      <div class="zone-irrigating ${isOn ? "yes" : ""}"><span>Irrigating</span><span>${isOn ? "Yes 💧" : "No"}</span></div>
      ${zoneReason(name) ? `<div class="zone-reason">${escapeHtml(zoneReason(name))}</div>` : ""}
      ${zoneInfo ? zoneTypeControls(label, zoneInfo) : ""}
    </div>`);
  }
  // Only redraw when something changed, so a tap is never lost to a redraw.
  const markup = cards.join("");
  if (grid.dataset.markup !== markup) {
    grid.innerHTML = markup;
    grid.dataset.markup = markup;
  }
}

/* One listener for every zone card control (cards are redrawn as data changes). */
function bindZoneCardControls() {
  const grid = $("zones-grid");
  grid.addEventListener("click", event => {
    const button = event.target.closest("button[data-action]");
    const card = event.target.closest(".zone-card");
    if (!button || !card) return;
    const name = card.dataset.zone;
    const mode = state.controller?.mode || "manual";
    const switchOn = state.controller?.zone_switch?.[name] ?? false;
    switch (button.dataset.action) {
      case "mode-auto":   if (mode !== "auto") setMode(true); break;
      case "mode-manual": if (mode !== "manual") setMode(false); break;
      case "zone-on":     if (!switchOn) toggleZone(name, true); break;
      case "zone-off":    if (switchOn) toggleZone(name, false); break;
    }
  });
  grid.addEventListener("change", event => {
    const select = event.target.closest('select[data-action="plant"], select[data-action="soil"]');
    const card = event.target.closest(".zone-card");
    if (!select || !card) return;
    saveZoneType(card.dataset.zone, select.dataset.action, select.value);
    select.blur();
  });
}

/* Plant type and soil type menus for a zone card, showing the zone's saved values. */
function zoneTypeControls(label, zoneInfo) {
  const options = (types, value) => types.map(t =>
    `<option value="${t}" ${t === value ? "selected" : ""}>${t}</option>`).join("");
  return `<div class="zone-type-controls">
      <label class="zone-soil-row"><span>Plant type</span>
        <select class="loc-input" data-action="plant" aria-label="Plant type for ${escapeHtml(label)}">${options(PLANT_TYPES, zoneInfo.plant_type)}</select></label>
      <label class="zone-soil-row"><span>Soil type</span>
        <select class="loc-input" data-action="soil" aria-label="Soil type for ${escapeHtml(label)}">${options(SOIL_TYPES, zoneInfo.soil_type)}</select></label>
    </div>`;
}

/* Save a new plant type (kind "plant") or soil type (kind "soil") for one zone of the active garden. */
async function saveZoneType(zoneName, kind, value) {
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  if (!garden) return;
  const field = kind === "plant" ? "plant_type" : "soil_type";
  const what = kind === "plant" ? "plant type" : "soil type";
  const zones = (garden.zones || []).map(z => ({
    name: z.name, sheltered: Boolean(z.sheltered),
    plant_type: z.plant_type || null,
    soil_type: z.soil_type || null,
    ...(z.name === zoneName ? { [field]: value } : {}),
  }));
  studyLog(`${field}_change`, { zone: zoneName, detail: value });
  try {
    const response = await fetch(`${API_BASE}/api/gardens/${garden.id}/zones`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ zones }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || `Could not save the ${what}.`);
    renderGardenProfile(body.user);
    if (state.sensors && state.controller) renderZoneCards();
    showToast(`${displayZoneLabel(zoneName)} ${what} saved as ${value}`, "success");
  } catch (error) {
    showToast(error.message || `Could not save the ${what}.`, "warning");
    if (state.sensors && state.controller) {
      $("zones-grid").dataset.markup = "";   // put the menu back to the saved value
      renderZoneCards();
    }
  }
}

/* ── Futuristic garden panel: one pod per zone, animated only while watering ── */
function heroPodMarkup(name, index) {
  return `
    <g class="pod" data-pod="${index}">
      <ellipse class="pod-ring" cx="0" cy="0" rx="70" ry="15" fill="none" stroke="#34f5ff" stroke-opacity=".35"/>
      <ellipse cx="0" cy="0" rx="62" ry="12" fill="url(#podGlow)" stroke="#34f5ff" stroke-opacity=".7"/>
      <polygon class="pod-beam" points="-6,-193 6,-193 32,-58 -32,-58" fill="url(#beamGrad)"/>
      <g class="pod-plant" filter="url(#neonGlow)">
        <path d="M0,-54 C2,-80 -2,-100 0,-126" stroke="#6dff9e" stroke-width="3" fill="none" stroke-linecap="round"/>
        <path d="M0,-80 C-25,-85 -40,-100 -48,-118 C-28,-114 -10,-100 0,-82Z" fill="url(#leafGrad)" stroke="#c4ffd8" stroke-width=".8"/>
        <path d="M0,-95 C25,-100 40,-115 48,-134 C28,-130 10,-115 0,-97Z" fill="url(#leafGrad)" stroke="#c4ffd8" stroke-width=".8"/>
        <path d="M0,-110 C-18,-118 -26,-132 -30,-148 C-14,-142 -4,-128 0,-112Z" fill="url(#leafGrad)" stroke="#c4ffd8" stroke-width=".8"/>
        <path d="M0,-125 C-8,-140 -6,-156 2,-168 C10,-154 10,-138 0,-125Z" fill="url(#leafGrad)" stroke="#c4ffd8" stroke-width=".8"/>
      </g>
      <path d="M-34,-50 L34,-50 L26,-4 L-26,-4 Z" fill="#0c1a23" stroke="#34f5ff" stroke-opacity=".8"/>
      <rect x="-38" y="-57" width="76" height="8" rx="3" fill="#10303a" stroke="#34f5ff"/>
      <ellipse cx="0" cy="-53" rx="32" ry="3.5" fill="#3a2a1d"/>
      <ellipse class="pod-ripple" cx="0" cy="-53" rx="9" ry="2" fill="none" stroke="#7fe9ff" stroke-width="1.2"/>
      <rect x="-20" y="-30" width="40" height="5" rx="2.5" fill="#0a2630"/>
      <rect class="pod-moist" x="-20" y="-30" width="0" height="5" rx="2.5" fill="#34f5ff"/>
      <g class="pod-drops" fill="#9cf0ff">
        <ellipse cx="-12" cy="-186" rx="1.6" ry="4.5"/><ellipse cx="-4" cy="-186" rx="1.6" ry="4.5"/>
        <ellipse cx="5" cy="-186" rx="1.6" ry="4.5"/><ellipse cx="13" cy="-186" rx="1.6" ry="4.5"/>
        <ellipse cx="-8" cy="-186" rx="1.4" ry="4"/><ellipse cx="9" cy="-186" rx="1.4" ry="4"/>
      </g>
      <rect x="-26" y="-212" width="52" height="13" rx="6.5" fill="#0d222c" stroke="#34f5ff" stroke-opacity=".9"/>
      <rect x="-5" y="-200" width="10" height="7" rx="2" fill="#123543" stroke="#34f5ff" stroke-opacity=".7"/>
      <circle class="drone-light" cx="-18" cy="-205.5" r="2.4"/><circle class="drone-light" cx="18" cy="-205.5" r="2.4"/>
      <text class="pod-name" x="0" y="28" text-anchor="middle">${escapeHtml(name)}</text>
      <text class="pod-moist-text" x="0" y="44" text-anchor="middle">--</text>
    </g>`;
}

function renderGardenHero(activeZones) {
  const hero = $("garden-hero");
  const pods = $("hero-pods");
  if (!hero || !pods || !state.sensors?.zones) return;
  const zones = orderedZoneEntries(state.sensors.zones);
  // Pick the rows/columns that make the pods largest for the panel's current shape.
  const n = zones.length || 1;
  const cellW = 230, cellH = 300, HUD_SPACE = 40; // room above the pods for the status pill
  const W = hero.clientWidth || 1200, H = hero.clientHeight || 300;
  let best = { rows: 1, cols: n, scale: 0 };
  for (let rows = 1; rows <= n; rows++) {
    const cols = Math.ceil(n / rows);
    const scale = Math.min(W / (cols * cellW), H / (rows * cellH + HUD_SPACE));
    if (scale > best.scale + 0.01) best = { rows, cols, scale };
  }
  const key = `${zones.map(([name]) => name).join("\u0000")}|${best.rows}x${best.cols}`;
  if (pods.dataset.key !== key) {
    const vbW = Math.max(best.cols * cellW, 600), vbH = best.rows * cellH;
    const offsetX = (vbW - best.cols * cellW) / 2;
    hero.querySelector(".garden-hero-svg").setAttribute("viewBox", `0 ${-HUD_SPACE} ${vbW} ${vbH + HUD_SPACE}`);
    hero.querySelector(".hero-grid").setAttribute("transform", `translate(${vbW / 2 - 600} ${vbH - 300})`);
    pods.innerHTML = zones.map(([name], i) => {
      const r = Math.floor(i / best.cols);
      const inRow = Math.min(best.cols, n - r * best.cols);
      const rowOffset = offsetX + (best.cols - inRow) * cellW / 2;
      const x = rowOffset + cellW * ((i % best.cols) + 0.5);
      return `<g transform="translate(${x.toFixed(1)} ${r * cellH + 246})">${heroPodMarkup(name, i)}</g>`;
    }).join("");
    pods.dataset.key = key;
  }
  const active = new Set(activeZones);
  zones.forEach(([name, data], i) => {
    const pod = pods.querySelector(`[data-pod="${i}"]`);
    if (!pod) return;
    const m = Math.max(0, Math.min(100, Number(data.moisture) || 0));
    pod.classList.toggle("watering", active.has(name));
    pod.querySelector(".pod-moist").setAttribute("width", (40 * m / 100).toFixed(1));
    pod.querySelector(".pod-moist-text").textContent = `${active.has(name) ? "WATERING" : "MOISTURE"} ${m.toFixed(0)}%`;
  });
  const watering = active.size > 0;
  hero.classList.toggle("watering", watering);
  $("garden-hero-status").textContent = watering ? "WATERING" : "STANDBY";
  $("garden-hero-sub").textContent = watering
    ? Array.from(active).map(displayZoneLabel).join(" · ")
    : `${zones.length} zone${zones.length === 1 ? "" : "s"} monitored`;
  hero.setAttribute("aria-label", watering ? `Watering ${Array.from(active).join(", ")}` : "No zones watering");
}

// Re-lay out the pods when the panel changes size (window resize, phone rotation).
if (window.ResizeObserver) {
  document.addEventListener("DOMContentLoaded", () => {
    const hero = document.getElementById("garden-hero");
    if (hero) new ResizeObserver(() => {
      if (state.sensors) renderGardenHero(state.controller?.active_zones || []);
    }).observe(hero);
  });
}

/* ── Irrigation banner ── */
function renderBanner() {
  const d         = state.decision;
  const indicator = $("banner-indicator");
  const controllerActive = state.controller?.active_zones || [];
  const active    = controllerActive.length ? controllerActive : (d?.zones || []);
  renderGardenHero(active);

  const reasons = state.controller?.zone_reasons || {};
  const zoneNames = state.controller?.zones || [];
  if (state.studyMode && zoneNames.length === 1) {
    // One zone: the banner states the decision and its reason in plain words.
    const zone = zoneNames[0];
    const watering = active.includes(zone);
    indicator.className  = "banner-indicator" + (watering ? " irrigating" : "");
    $("banner-title").textContent = `Irrigating: ${watering ? "Yes" : "No"}`;
    $("banner-sub").textContent   = reasons[zone] || (state.controller?.mode === "auto" ? "Auto mode — monitoring" : "Manual mode");
  } else if (active.length) {
    indicator.className  = "banner-indicator irrigating";
    $("banner-title").textContent = `Irrigating ${active.length} zone${active.length > 1 ? "s" : ""}`;
    $("banner-sub").textContent   = [active.map(displayZoneLabel).join(", "), d?.skip_reason].filter(Boolean).join(" · ");
  } else if (d?.skip_reason) {
    indicator.className  = "banner-indicator";
    $("banner-title").textContent = "Irrigation paused";
    $("banner-sub").textContent   = d.skip_reason;
  } else {
    indicator.className  = "banner-indicator";
    $("banner-title").textContent = state.controller?.mode === "auto"
      ? "Auto mode — monitoring" : "Manual mode";
    $("banner-sub").textContent = d?.reason || "All conditions normal";
  }
}

/* ── Mode pill + banner toggle ── */
function renderMode() {
  const mode   = state.controller?.mode || "manual";
  const locked = state.modeLocked;
  const pill   = $("mode-pill");

  if (mode === "auto") {
    pill.className        = "mode-pill auto";
    $("mode-icon").textContent  = "🤖";
    const autoHold = Number(state.controller?.auto_mode_hold_seconds_remaining) || 0;
    $("mode-label").textContent = state.studyMode ? "Auto" : (autoHold > 0 ? "Auto (1h hold)" : (locked ? "Auto (pinned)" : "Auto"));
  } else {
    pill.className        = "mode-pill";
    $("mode-icon").textContent  = "🔧";
    $("mode-label").textContent = (locked && !state.studyMode) ? "Manual (pinned)" : "Manual";
  }

  // Sync both toggles without triggering change events
  const cb1 = $("mode-checkbox");
  const cb2 = $("mode-checkbox-settings");
  if (cb1) cb1.checked = (mode === "auto");
  if (cb2) cb2.checked = (mode === "auto");

  // Highlight active mode option
  $("opt-manual")?.classList.toggle("active",      mode === "manual");
  $("opt-auto")?.classList.toggle("active-auto",   mode === "auto");

  // Label colours
  const l = $("mode-toggle-left");
  const r = $("mode-toggle-right");
  if (l) l.classList.toggle("active", mode === "manual");
  if (r) r.classList.toggle("active", mode === "auto");

  // All ON / All OFF switch every zone. In Auto, ON lets a zone water when the soil is dry.
  const allOn  = $("btn-all-on");
  const allOff = $("btn-all-off");
  if (allOn)  allOn.title  = mode === "auto" ? "Let every zone water when its soil is dry" : "Water every zone now";
  if (allOff) allOff.title = "Turn every zone off";

  // Restore-GPS button
  const restoreBtn = $("restore-gps-mode-btn");
  if (restoreBtn) restoreBtn.style.display = locked ? "inline-flex" : "none";

  if (state.decision) renderBanner();
}

/* ── Geo card ── */
function renderGeoCard() {
  if (state.studyMode) return;  // no geofence in study mode
  const dist = state.controller?.user_distance_miles;
  const mode = state.controller?.mode || "manual";
  const radius = Number(state.controller?.geofence_radius_miles) || 1;

  if (dist != null) {
    $("geo-distance").textContent = `${dist.toFixed(1)} mi`;

    if (dist > radius) {
      $("geo-distance").style.color = "var(--info)";
      $("geo-sub").textContent = `Away — ${mode === "auto" ? "Auto" : "Manual"} mode active (${dist.toFixed(1)} mi from home)`;
    } else {
      $("geo-distance").style.color = "var(--accent)";
      const hold = Number(state.controller?.auto_mode_hold_seconds_remaining) || 0;
      const modeDescription = mode === "auto" && hold > 0
        ? "Auto held for 1 hour"
        : `${mode === "auto" ? "Auto" : "Manual"} mode active`;
      $("geo-sub").textContent = `You're home — ${modeDescription}`;

      // Auto-fix: if GPS says you're home but toggle still shows Auto, silently restore manual
      if (mode === "auto") {
        restoreGpsMode(true);
      }
    }
  } else {
    $("geo-distance").textContent = "-- mi";
    $("geo-sub").textContent = state.gpsActive ? "Calculating distance…" : "GPS not yet active";
  }

  if (state.gpsLat != null) {
    $("geo-coords").textContent = `${state.gpsLat.toFixed(5)}, ${state.gpsLon.toFixed(5)}`;
  }
}

/* ── Settings section ── */
function renderSettingsSection() {
  // Live GPS (user position)
  $("sett-gps-status").textContent = state.gpsActive ? "✅ Active" : "⏳ Waiting…";
  $("sett-gps-status").style.color = state.gpsActive ? "var(--success)" : "var(--text-muted)";
  $("sett-lat").textContent = state.gpsLat != null ? state.gpsLat.toFixed(6) : "--";
  $("sett-lon").textContent = state.gpsLon != null ? state.gpsLon.toFixed(6) : "--";
  $("sett-acc").textContent = state.gpsAcc != null ? `±${state.gpsAcc.toFixed(0)} m` : "--";

  // Saved garden (home) location
  $("sett-home").textContent = state.homeLabel || "Not set";
  $("sett-home-lat").textContent = state.homeLat != null ? state.homeLat.toFixed(6) : "--";
  $("sett-home-lon").textContent = state.homeLon != null ? state.homeLon.toFixed(6) : "--";

  // Distance
  const dist = state.controller?.user_distance_miles;
  $("sett-distance").textContent = dist != null ? `${dist.toFixed(2)} mi` : "--";

  // Notification permission
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  const permMap = { granted: "✅ Allowed", denied: "❌ Blocked", default: "⏳ Not asked", unsupported: "Not supported" };
  $("sett-notif-perm").textContent = permMap[perm] || perm;
  $("sett-notif-btn").style.display = perm === "granted" ? "none" : "inline-flex";
}

/* ── Sensor section ── */
function appendSensorReading(grid, icon, title, value, detail) {
  const card = document.createElement("div");
  card.className = "detail-card sensor-reading-card";

  const heading = document.createElement("div");
  heading.className = "detail-card-title";
  heading.textContent = `${icon} ${title}`;

  const reading = document.createElement("div");
  reading.className = "sensor-reading-value";
  reading.textContent = value;

  const description = document.createElement("div");
  description.className = "sensor-reading-detail";
  description.textContent = detail;

  card.append(heading, reading, description);
  grid.appendChild(card);
}

function sensorNumber(value, suffix = "", digits = 1) {
  if (value === null || value === undefined || value === "") return "Unavailable";
  const number = Number(value);
  return Number.isFinite(number) ? `${number.toFixed(digits)}${suffix}` : "Unavailable";
}

function renderWeatherSensorCards(grid) {
  grid.innerHTML = "";
  const weather = state.weather || {};
  const available = weather.available === true;
  const uviAvailable = available && weather.uvi_available === true;
  const precipitationAvailable = available && weather.precipitation_available === true;

  appendSensorReading(
    grid, "🌡️", "Temperature",
    available ? sensorNumber(weather.temperature, "°C") : "Unavailable",
    available ? `Feels like ${sensorNumber(weather.feels_like, "°C")}` : (weather.error || "Garden weather unavailable")
  );
  appendSensorReading(
    grid, "💧", "Air Humidity",
    available ? sensorNumber(weather.humidity, "%", 0) : "Unavailable",
    "Relative humidity"
  );
  appendSensorReading(
    grid, "💨", "Wind Speed",
    available ? sensorNumber(weather.wind_speed_kmh, " km/h") : "Unavailable",
    available ? `${sensorNumber(weather.wind_speed, " m/s")} · ${weather.wind_speed > 7 ? "High wind" : "Normal"}` : "Current garden conditions"
  );
  appendSensorReading(
    grid, "☀️", "UV Index",
    uviAvailable ? sensorNumber(weather.uvi) : "Unavailable",
    uviAvailable ? uvLabel(Number(weather.uvi)) : "Open-Meteo UV reading"
  );
  appendSensorReading(
    grid, "☁️", "Cloud Cover",
    available ? sensorNumber(weather.clouds, "%", 0) : "Unavailable",
    "Cloud coverage over the garden"
  );
  appendSensorReading(
    grid, "🌧️", "Precipitation Forecast",
    precipitationAvailable ? sensorNumber(weather.precipitation_mm_24h, " mm") : "Unavailable",
    precipitationAvailable ? "Forecast total for the next 24 hours" : "24-hour forecast unavailable"
  );
  appendSensorReading(
    grid, "🌦️", "Rain Outlook",
    available && typeof weather.rain_next_24h === "boolean"
      ? (weather.rain_next_24h ? "Rain expected" : "No rain expected")
      : "Unavailable",
    "Next 24 hours"
  );
  appendSensorReading(
    grid, "🧭", "Air Pressure",
    available ? sensorNumber(weather.pressure, " hPa", 0) : "Unavailable",
    "Sea-level pressure"
  );
  appendSensorReading(
    grid, "🌤️", "Conditions",
    available ? (weather.weather_desc || weather.weather_main || "Unavailable") : "Unavailable",
    available ? `Garden location · ${weather.city || state.homeLabel}` : (weather.error || "Garden weather unavailable")
  );
}

function renderGpsSensorCards(grid) {
  grid.innerHTML = "";
  const controller = state.controller || {};
  const distance = controller.user_distance_miles;
  const radius = controller.geofence_radius_miles ?? 1;
  const deviceCoordinates = state.gpsLat != null && state.gpsLon != null
    ? `${state.gpsLat.toFixed(5)}, ${state.gpsLon.toFixed(5)}`
    : "Unavailable";
  const homeCoordinates = controller.home_lat != null && controller.home_lon != null
    ? `${Number(controller.home_lat).toFixed(5)}, ${Number(controller.home_lon).toFixed(5)}`
    : "Not set";

  appendSensorReading(
    grid, "📡", "Device GPS",
    state.gpsActive ? "Active" : "Off",
    state.gpsActive ? "Browser location permission granted" : "Enable browser location to share device GPS"
  );
  appendSensorReading(
    grid, "📍", "Device Coordinates",
    deviceCoordinates,
    state.gpsAcc != null ? `GPS accuracy ±${state.gpsAcc.toFixed(0)} m` : "Waiting for a GPS fix"
  );
  appendSensorReading(
    grid, "🏡", "Garden Location",
    state.homeLabel || "Garden location not set",
    homeCoordinates
  );
  appendSensorReading(
    grid, "🗺️", "Distance from Garden",
    distance != null && Number.isFinite(Number(distance)) ? `${Number(distance).toFixed(2)} mi` : "Unavailable",
    `${controller.mode || "manual"} mode · ${radius} mi geofence`
  );
}

function renderSensorSection() {
  const grid = $("sensor-grid");
  const moistureGrid = $("moisture-sensor-grid");
  renderWeatherSensorCards($("weather-sensor-grid"));
  renderGpsSensorCards($("gps-sensor-grid"));
  const zones = state.sensors.zones;
  const tank  = state.sensors.tank;
  grid.innerHTML = "";
  moistureGrid.innerHTML = "";

  // Tank
  const tankCard = document.createElement("div");
  // Same size as the other reading cards: level and volume on the card; fill,
  // rain, cost and active-zone details are in the ⓘ popover.
  tankCard.className = "detail-card sensor-reading-card";
  tankCard.setAttribute("data-tank-info-box", "");
  const source = tank.water_source === "mains" ? "Watering from mains" : "Watering from tank";
  tankCard.innerHTML = `
    <div class="detail-card-title">🪣 Rainwater tank
      <span class="tank-title-actions">
        <button class="info-btn" type="button" data-tank-info="sensors" aria-label="Tank details" aria-expanded="false" aria-controls="tank-info-popover" aria-describedby="tank-info-popover">ⓘ</button>
        <button class="refill-btn" type="button" title="Top up from mains" aria-label="Top up from mains" onclick="refillTank()">↺</button>
      </span></div>
    <p class="sensor-reading-value">${tank.level}%</p>
    <div class="sensor-reading-detail">${tank.litres} L / ${tank.capacity} L · ${escapeHtml(tank.status)} · ${source}</div>`;

  grid.appendChild(tankCard);
  reanchorTankInfo();

  for (const [name, data] of orderedZoneEntries(zones)) {
    const label = displayZoneLabel(name);
    const cl = data.moisture < 25 ? "critical" : data.moisture <= 40 ? "low" : "";
    const card = document.createElement("div");
    card.className = "detail-card";
    card.innerHTML = `
      <div class="detail-card-title">🌱 ${escapeHtml(label)} Moisture Sensor</div>
      <div class="progress-wrap" style="margin-bottom:6px">
        <div class="progress"><div class="progress-fill ${cl}" style="width:${data.moisture}%"></div></div>
        <div class="progress-pct">${data.moisture}%</div>
      </div>
      <div class="detail-row"><span class="detail-key">Status</span><span class="detail-val">${data.status}</span></div>
      <div class="detail-row"><span class="detail-key">Irrigating</span><span class="detail-val">${data.is_irrigating ? "✅ Yes" : "❌ No"}</span></div>
      <div class="detail-row"><span class="detail-key">Needs water</span><span class="detail-val">${data.needs_water ? "⚠️ Yes" : "✅ No"}</span></div>`;
    moistureGrid.appendChild(card);
  }
}

/* ── Zone detail section ── */
function renderZoneDetailSection() {
  const grid       = $("zones-detail-grid");
  const zones      = state.sensors.zones;
  const zoneStates = state.controller.zone_states || {};
  grid.innerHTML   = "";

  for (const [name, data] of orderedZoneEntries(zones)) {
    const label = displayZoneLabel(name);
    const isOn = zoneStates[name] || false;
    const switchOn = state.controller.zone_switch?.[name] ?? isOn;
    const cl   = data.moisture < 25 ? "critical" : data.moisture <= 40 ? "low" : "";
    const card = document.createElement("div");
    card.className = "detail-card";
    card.innerHTML = `
      <div class="detail-card-title">🌿 ${escapeHtml(label)}</div>
      <div class="detail-row">
        <span class="detail-key">Zone switch</span>
        <div class="toggle-wrap">
          <label class="toggle">
            <input type="checkbox" ${switchOn ? "checked" : ""} data-zone-toggle="${escapeHtml(name)}"/>
            <span class="toggle-slider"></span>
          </label>
          <span class="toggle-label">${switchOn ? "ON" : "OFF"}</span>
        </div>
      </div>
      <div class="detail-row"><span class="detail-key">Soil Moisture</span><span class="detail-val">${data.moisture}%</span></div>
      <div class="progress-wrap">
        <div class="progress"><div class="progress-fill ${cl}" style="width:${data.moisture}%"></div></div>
        <div class="progress-pct">${data.moisture}%</div>
      </div>
      <div class="detail-row"><span class="detail-key">Status</span><span class="detail-val">${data.status}</span></div>
      <div class="detail-row"><span class="detail-key">Irrigating</span><span class="detail-val">${isOn ? "✅ Yes" : "❌ No"}</span></div>
      <div class="detail-row"><span class="detail-key">Reason</span><span class="detail-val">${escapeHtml(zoneReason(name) || "--")}</span></div>
      <div class="detail-row"><span class="detail-key">Needs water</span><span class="detail-val">${data.needs_water ? "⚠️ Yes" : "✅ No"}</span></div>`;
    card.querySelector("[data-zone-toggle]").addEventListener("change", event => toggleZone(name, event.target.checked));
    grid.appendChild(card);
  }
}

/* ── Weather detail ── */
function renderWeatherDetail() {
  const w    = state.weather;
  const grid = $("weather-detail-grid");
  grid.innerHTML = "";
  const weatherAvailable = w.available !== false;
  const uvAvailable = w.uvi_available === true
    && typeof w.uvi === "number" && Number.isFinite(w.uvi);
  const precipitationAvailable = weatherAvailable && w.precipitation_available === true
    && typeof w.precipitation_mm_24h === "number" && Number.isFinite(w.precipitation_mm_24h);
  const show = value => weatherAvailable ? value : "Unavailable";

  const sections = [
    ["🌡️ Temperature", [
      ["Current",     weatherAvailable ? `${w.temperature}°C` : "--"],
      ["Feels like",  weatherAvailable ? `${w.feels_like}°C` : "--"],
      ["Humidity",    weatherAvailable ? `${w.humidity}%` : "--"],
      ["Pressure",    weatherAvailable ? `${w.pressure} hPa` : "--"],
    ]],
    ["💨 Wind & Sky", [
      ["Wind speed",     weatherAvailable ? `${w.wind_speed_kmh} km/h` : "--"],
      ["Cloud cover",    weatherAvailable ? `${w.clouds}%` : "--"],
    ]],
    ["☀️ UV & Precipitation", [
      ["Current UV index", uvAvailable ? `${Number(w.uvi).toFixed(1)} (${uvLabel(Number(w.uvi))})` : "Unavailable"],
      ["Condition",       show(w.weather_main)],
      ["Description",     w.weather_desc],
      ["Forecast next 24h", precipitationAvailable ? `${Number(w.precipitation_mm_24h).toFixed(1)} mm` : "Unavailable"],
      ["Currently raining", weatherAvailable ? (w.is_rainy ? "🌧️ Yes" : "No") : "--"],
      ["Rain in 24h",     weatherAvailable ? (w.rain_next_24h ? "⚠️ Expected" : "No") : "--"],
    ]],
    ["📍 Location", [
      ["Garden location", w.city],
      ["Coordinates", `${Number(w.latitude).toFixed(5)}, ${Number(w.longitude).toFixed(5)}`],
      ["Weather source", w.source === "openweathermap" ? "OpenWeather" : "Weather unavailable"],
      ["UV data source", '<a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Open-Meteo</a> · CC BY 4.0'],
      ["Updated",     new Date(w.timestamp).toLocaleTimeString()],
    ]],
  ];

  for (const [title, rows] of sections) {
    const card = document.createElement("div");
    card.className = "detail-card";
    card.innerHTML = `
      <div class="detail-card-title">${title}</div>
      ${rows.map(([k,v]) => `
        <div class="detail-row">
          <span class="detail-key">${k}</span>
          <span class="detail-val">${v}</span>
        </div>`).join("")}`;
    grid.appendChild(card);
  }
}

// ─── Mode toggle ─────────────────────────────────

function setMode(auto) {
  const mode = auto ? "auto" : "manual";
  state.modeLocked = true;
  socket.emit("set_mode", { mode, use_gps: false });
  // Optimistic UI update
  if (state.controller) state.controller.mode = mode;
  renderMode();
}

function restoreGpsMode(silent = false) {
  state.modeLocked = false;
  socket.emit("set_mode", { use_gps: true, force: true });
  if (!silent) showToast("📍 Mode control restored to GPS", "info");
  renderMode();
}

// ─── Zone controls ───────────────────────────────

function toggleZone(zone, on) {
  socket.emit("zone_toggle", { zone, on });
}

function toggleAllZones(on) {
  socket.emit("all_zones_toggle", { on });
}

function chooseTankOption(choice) {
  studyLog("tank_choice", { detail: choice === "mains" ? "Top up from mains" : "Wait for rain" });
  fetch(`${API_BASE}/api/tank/choice`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ choice }),
  })
    .then(async response => {
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || "Could not apply that choice.");
      if (state.sensors) state.sensors.tank = body.tank;
      if (state.controller) {
        state.controller.water_source = body.water_source;
        state.controller.waiting_for_rain = body.waiting_for_rain;
        state.controller.tank_low_prompt = false;
      }
      state.notifications.forEach(n => { if (n.actions) n.resolved = choice; });
      renderNotifList();
      renderAll();
      showToast(choice === "mains"
        ? "Watering from the mains while the tank is low"
        : "Watering paused until it rains or the tank refills", "success");
    })
    .catch(error => showToast(error.message || "Could not apply that choice.", "warning"));
}

function refillTank() {
  if (state.studyMode) return chooseTankOption("mains");
  fetch(`${API_BASE}/api/tank/refill`, { method: "POST", credentials: "include" })
    .then(async response => {
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || "Could not top up the tank.");
      if (state.sensors) state.sensors.tank = body.tank;
      if (state.weather) renderWeatherCards();
      if (state.sensors && state.controller) renderSensorSection();
      if (body.tank.last_fill_cost_gbp == null) {
        showToast("Tank topped up from mains. Add your metered tariff in Settings to estimate the cost.", "info");
      } else {
        showToast(`Mains top-up cost estimate: £${Number(body.tank.last_fill_cost_gbp).toFixed(2)}`, "success");
      }
    })
    .catch(error => showToast(error.message || "Could not top up the tank.", "warning"));
}

window.toggleZone   = toggleZone;
window.toggleAllZones = toggleAllZones;
window.refillTank   = refillTank;
window.chooseTankOption = chooseTankOption;

// ─── Postcode lookup (browser → postcodes.io directly, CORS-safe) ────

async function lookupPostcode(raw) {
  const pc = raw.replace(/\s/g, "").toUpperCase();
  if (!pc) return;

  const resultEl = $("postcode-result");
  const btn      = $("set-postcode-btn");
  if (resultEl) { resultEl.className = "postcode-result loading"; resultEl.textContent = "Looking up…"; }
  if (btn) btn.disabled = true;

  try {
    // Call postcodes.io directly from the browser — fully CORS-enabled, no key needed
    const r = await fetch(`https://api.postcodes.io/postcodes/${pc}`);
    const d = await r.json();
    if (d.status === 200) {
      const { latitude: lat, longitude: lon, postcode, admin_ward, admin_district } = d.result;
      const label = `${postcode}, ${admin_ward}, ${admin_district}`;
      setHomeLocation(lat, lon, label);
      if (resultEl) { resultEl.className = "postcode-result ok"; resultEl.textContent = `✅ Home set to ${label}`; }
    } else {
      if (resultEl) { resultEl.className = "postcode-result error"; resultEl.textContent = `❌ Postcode not found`; }
    }
  } catch (e) {
    if (resultEl) { resultEl.className = "postcode-result error"; resultEl.textContent = "❌ Could not reach postcodes.io"; }
  }
  if (btn) btn.disabled = false;
}

function setHomeLocation(lat, lon, label) {
  state.homeLat  = lat;
  state.homeLon  = lon;
  state.homeLabel = label;
  socket?.emit("set_home", { lat, lon, label });
  showToast(`🏡 Home set to ${label}`, "success");
  $("sett-home").textContent = label;
}

// ─── GPS ─────────────────────────────────────────

let _gpsWatchId = null;

function seedGardenFromGPS() {
  if (!state.gpsActive || state.gpsLat == null || state.gpsLon == null) return false;
  if (state.homeLat != null && state.homeLon != null) return false;
  if (!state.controller || (state.controller.home_lat != null && state.controller.home_lon != null)) return false;

  const label = `Garden GPS ${state.gpsLat.toFixed(4)}, ${state.gpsLon.toFixed(4)}`;
  setHomeLocation(state.gpsLat, state.gpsLon, label);
  return true;
}

function startGPS() {
  if (state.studyMode) return;  // never ask the phone for its location in study mode
  if (!navigator.geolocation) {
    setGPSStatus(false, "Not supported");
    return;
  }

  const opts = { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 };

  function onPos(pos) {
    const { latitude: lat, longitude: lon, accuracy: acc } = pos.coords;
    state.gpsLat  = lat;
    state.gpsLon  = lon;
    state.gpsAcc  = acc;
    state.gpsActive = true;
    setGPSStatus(true, `${lat.toFixed(4)}, ${lon.toFixed(4)}`);

    // Set a real garden point on first use, while preserving any configured
    // garden location. Emit the live fix afterward so distance is calculated.
    seedGardenFromGPS();
    socket.emit("location_update", { lat, lon });

    renderGeoCard();
    renderSettingsSection();
  }

  function onErr(err) {
    state.gpsActive = false;
    setGPSStatus(false, "Unavailable");
    showToast(`📍 Location unavailable: ${err.message || "check browser permission"}`, "warning");
    renderSettingsSection();
  }

  // Use watchPosition for continuous tracking
  if (_gpsWatchId !== null) navigator.geolocation.clearWatch(_gpsWatchId);
  _gpsWatchId = navigator.geolocation.watchPosition(onPos, onErr, opts);
}

function setGPSStatus(active, text) {
  const dot  = $("gps-dot");
  const txt  = $("gps-text");
  if (dot) dot.className = "gps-dot " + (active ? "active" : "error");
  if (txt) txt.textContent = active ? text : "GPS off";
}

// ─── Notifications ───────────────────────────────

function handleNotifications(notifications) {
  for (const n of notifications) {
    const isDupe = state.notifications.some(
      x => x.tag === n.tag && x.timestamp === n.timestamp
    );
    if (!isDupe) {
      state.notifications.unshift(n);
      studyLog("alert", { detail: n.message.replace(/\*\*/g, "") });
    }
    showToast(n.message, n.level);
    sendWebPush(n);
  }
  state.notifications = state.notifications.slice(0, 100);
  renderNotifList();
  updateBadge();
}

function renderNotifList() {
  const list = $("notif-list");
  if (!state.notifications.length) {
    list.innerHTML = `<div class="notif-empty">No notifications yet</div>`;
    return;
  }
  list.innerHTML = state.notifications.map((n, index) => `
    <div class="notif-item ${n.level}">
      <div class="notif-body">
        <div class="notif-msg">${bold(n.message)}</div>
        <div class="notif-time">${new Date(n.timestamp).toLocaleTimeString()}</div>
        ${n.actions && !n.resolved ? `<div class="notif-actions">${n.actions.map((action, i) => `
          <button type="button" class="btn btn-sm ${i === 0 ? "btn-primary" : "btn-outline"}" data-tank-choice="${escapeHtml(action.id)}">${escapeHtml(action.label)}</button>`).join("")}</div>`
          : n.resolved ? `<div class="notif-time">Chosen: ${n.resolved === "mains" ? "Top up from mains" : "Wait for rain"}</div>` : ""}
      </div>
    </div>`).join("");
}

function updateBadge() {
  const badge = $("notif-badge");
  const count = state.notifications.length;
  badge.style.display = count ? "inline-flex" : "none";
  badge.textContent   = count > 99 ? "99+" : count;
  $("alerts-btn").setAttribute("aria-label", count ? `Open alerts, ${count} notifications` : "Open alerts");
}

// ─── Toast ───────────────────────────────────────

const _recentToasts = new Set();

function showToast(message, level = "info") {
  const key = `${message}|${level}`;
  if (_recentToasts.has(key)) return;
  _recentToasts.add(key);
  setTimeout(() => _recentToasts.delete(key), 5000);

  const icons = { danger: "🚨", warning: "⚠️", success: "✅", info: "ℹ️" };
  const toast = document.createElement("div");
  toast.className = `toast ${level}`;
  toast.innerHTML = `
    <span class="toast-icon">${icons[level] || "ℹ️"}</span>
    <span>${bold(message)}</span>
    <button class="toast-close" onclick="dismissToast(this.parentElement)">✕</button>`;

  $("toast-container").prepend(toast);
  setTimeout(() => dismissToast(toast), 5000);
}

function dismissToast(toast) {
  if (!toast?.parentElement) return;
  toast.classList.add("fade-out");
  toast.addEventListener("animationend", () => toast.remove(), { once: true });
}

// ─── Web Push ────────────────────────────────────

async function requestNotifPermission() {
  if (!("Notification" in window)) return;
  const perm = await Notification.requestPermission();
  renderSettingsSection();
  return perm;
}

function sendWebPush(n) {
  if (window.Notification?.permission === "granted" && document.hidden) {
    try {
      new Notification("🌿 Irrigate", {
        body: n.message.replace(/\*\*/g, ""),
        tag:  n.tag,
      });
    } catch (_) {}
  }
}

// ─── Navigation ──────────────────────────────────

function navigate(section) {
  $$(".nav-item").forEach(el =>
    el.classList.toggle("active", el.dataset.section === section)
  );
  $("alerts-btn").classList.toggle("active", section === "notifications");
  $$(".section").forEach(el =>
    el.classList.toggle("active", el.id === `section-${section}`)
  );
  const titles = {
    dashboard: "Dashboard", zones: "Garden Zones",
    weather: "Weather", sensors: "Sensors",
    profile: "My Profile",
    settings: "Settings", notifications: "Alerts", study: "Study session",
  };
  $("page-title").textContent = titles[section] || section;
  if (section === "notifications") { state.notifications; updateBadge(); }
  setMenuOpen(false);
}

// ─── Tank details ⓘ popover (dashboard tank card and Sensors page) ───
const tankInfo = { anchor: null, pinned: false };   // anchor: "dashboard" | "sensors"

function tankInfoText(tank) {
  const captured = Number(tank.rainwater_collected_litres || 0).toFixed(1);
  const fill = tank.is_raining === true
    ? `Collecting rainwater · ${captured} L caught`
    : tank.is_raining === false
      ? `${tank.awaiting_rain ? "Waiting for rain" : `Last fill: ${tank.last_fill_source || "Not recorded"}`} · ${captured} L rain caught`
      : `Rain status unavailable · ${captured} L rain caught`;
  const cost = tank.water_tariff_gbp_per_m3 == null
    ? "Mains tariff not set"
    : `${tank.water_supplier ? `${tank.water_supplier} · ` : ""}£${Number(tank.water_tariff_gbp_per_m3).toFixed(4)}/m³ · mains cost £${Number(tank.mains_cost_gbp_total || 0).toFixed(2)}`;
  const lastFill = `Last fill volume: ${Number(tank.last_fill_litres || 0).toFixed(1)} L`;
  const lastCost = tank.last_fill_cost_gbp == null
    ? "Last mains top-up cost: unknown — set the meter rate"
    : `Last mains top-up cost: £${Number(tank.last_fill_cost_gbp).toFixed(4)}`;
  return [fill, cost, `${lastFill} · Active zones: ${tank.active_zones ?? 0}`, lastCost];
}

function updateTankInfo() {
  const pop = $("tank-info-popover"), tank = state.sensors?.tank;
  if (!pop || !tank) return;
  const [fill, cost, lastFill, lastCost] = tankInfoText(tank);
  pop.innerHTML = `<div class="info-popover-title">Tank details</div>
    <p>${escapeHtml(fill)}</p><p>${escapeHtml(cost)}</p>
    <p class="info-popover-muted">${escapeHtml(lastFill)}<br>${escapeHtml(lastCost)}</p>`;
  if (tankInfo.anchor) requestAnimationFrame(() => tankInfo.anchor && positionTankInfo());
}

function tankInfoButton(anchor) {
  return document.querySelector(`[data-tank-info="${anchor}"]`);
}

function openTankInfo(button, pinned) {
  const anchor = button.dataset.tankInfo;
  if (tankInfo.anchor && tankInfo.anchor !== anchor) closeTankInfo(false);
  tankInfo.anchor = anchor;
  tankInfo.pinned = tankInfo.pinned || pinned;
  updateTankInfo();
  $("tank-info-popover").hidden = false;
  button.setAttribute("aria-expanded", "true");
  positionTankInfo();
}

function closeTankInfo(returnFocus) {
  const button = tankInfo.anchor && tankInfoButton(tankInfo.anchor);
  $("tank-info-popover").hidden = true;
  if (button) {
    button.setAttribute("aria-expanded", "false");
    if (returnFocus) button.focus();
  }
  tankInfo.anchor = null;
  tankInfo.pinned = false;
}

/* Place the popover below the tank card (dashboard) or its ⓘ button (Sensors page),
   so it never covers the tank level, kept 8px inside the screen on every side. */
function positionTankInfo() {
  const pop = $("tank-info-popover");
  const button = tankInfoButton(tankInfo.anchor);
  if (!button || !button.offsetParent) { closeTankInfo(false); return; }
  const b = button.getBoundingClientRect();
  const box = (button.closest("[data-tank-info-box]") || button).getBoundingClientRect();
  const width = pop.offsetWidth, height = pop.offsetHeight, margin = 8;
  let left = Math.min(Math.max(b.right - width, margin), window.innerWidth - width - margin);
  let top = box.bottom + 6;
  if (top + height > window.innerHeight - margin && box.top - height - 6 >= margin) top = box.top - height - 6;
  pop.style.left = `${Math.max(left, margin)}px`;
  pop.style.top = `${top}px`;
}

/* The Sensors tank card is rebuilt on each update: point an open popover at the new button. */
function reanchorTankInfo() {
  if (tankInfo.anchor !== "sensors") return;
  const button = tankInfoButton("sensors");
  // Position after this render finishes: the cards below are still being rebuilt.
  if (button) { button.setAttribute("aria-expanded", "true"); requestAnimationFrame(positionTankInfo); }
  else closeTankInfo(false);
}

function bindTankInfo() {
  const canHover = window.matchMedia("(hover: hover)").matches;
  document.addEventListener("click", event => {
    const button = event.target.closest("[data-tank-info]");
    if (button) {                       // tap, click, Enter or Space
      if (tankInfo.anchor === button.dataset.tankInfo && tankInfo.pinned) closeTankInfo(false);
      else openTankInfo(button, true);
      return;
    }
    if (tankInfo.anchor && !event.target.closest("#tank-info-popover")) closeTankInfo(false);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && tankInfo.anchor) {
      event.stopPropagation();
      closeTankInfo(document.activeElement?.closest?.("[data-tank-info]") != null);
    }
  }, true);
  if (canHover) {
    document.addEventListener("mouseover", event => {
      const button = event.target.closest("[data-tank-info]");
      if (button && !tankInfo.pinned) openTankInfo(button, false);
    });
    document.addEventListener("mouseout", event => {
      const button = event.target.closest("[data-tank-info]");
      if (button && !tankInfo.pinned && !button.contains(event.relatedTarget)) closeTankInfo(false);
    });
  }
  window.addEventListener("resize", () => tankInfo.anchor && positionTankInfo());
  window.addEventListener("scroll", () => tankInfo.anchor && positionTankInfo(), { passive: true });
}

// ─── Hamburger menu (slide-in drawer at every width) ───
function setMenuOpen(open) {
  const sidebar = $("sidebar"), button = $("hamburger");
  if (!sidebar || sidebar.classList.contains("open") === open) return;
  sidebar.classList.toggle("open", open);
  $("sidebar-backdrop").classList.toggle("open", open);
  sidebar.inert = !open;                       // closed: off screen and out of the tab order
  button.setAttribute("aria-expanded", String(open));
  // Lock page scroll; pad by the scrollbar's width so the page does not shift.
  const scrollbar = window.innerWidth - document.documentElement.clientWidth;
  document.body.style.paddingRight = open && scrollbar > 0 ? `${scrollbar}px` : "";
  document.body.classList.toggle("menu-open", open);
  if (open) {
    // Wait a frame so the drawer is visible before moving focus into it. Focus
    // goes to the close button: some browsers will not focus links from script.
    requestAnimationFrame(() => $("sidebar-close").focus());
  } else if (!document.activeElement || document.activeElement === document.body
             || sidebar.contains(document.activeElement)) {
    button.focus();
  }
}

/* Keep Tab inside the open drawer; Escape closes it. */
function handleMenuKeys(event) {
  const sidebar = $("sidebar");
  if (!sidebar.classList.contains("open")) return;
  if (event.key === "Escape") { event.preventDefault(); setMenuOpen(false); return; }
  if (event.key !== "Tab") return;
  const items = [...sidebar.querySelectorAll("a[href], button:not([disabled])")]
    .filter(el => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

// ─── Theme ───────────────────────────────────────

function toggleTheme() {
  document.body.classList.toggle("dark");
  $("theme-btn").textContent = document.body.classList.contains("dark") ? "🌙" : "☀️";
  localStorage.setItem("theme", document.body.classList.contains("dark") ? "dark" : "light");
}

// ─── Helpers ─────────────────────────────────────

function buildArc(pct) {
  const r = 30, c = 2 * Math.PI * r;
  return { dash: c.toFixed(2), offset: (c - (pct / 100) * c).toFixed(2) };
}

function bold(str) {
  return str.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

function updateConnDot(on) {
  const d = $("conn-dot");
  d.className = "connection-dot" + (on ? " connected" : "");
  d.title = on ? "Connected" : "Disconnected";
}

// ─── Account and first-run garden setup ─────────────────

function showAuth(message = "") {
  document.body.classList.add("auth-locked");
  $("auth-shell").classList.remove("hidden");
  $("onboarding-shell").classList.add("hidden");
  $("auth-error").textContent = message;
  $("auth-email").focus();
}

function showOnboarding() {
  document.body.classList.add("auth-locked");
  $("auth-shell").classList.add("hidden");
  $("onboarding-shell").classList.remove("hidden");
  $("onboarding-error").textContent = "";
  if (!$("onboarding-gardens").children.length) addOnboardingGarden({ name: "Home garden" });
}

function setAuthMode(mode) {
  authMode = mode;
  const signup = mode === "signup";
  $("auth-login-tab").classList.toggle("active", !signup);
  $("auth-signup-tab").classList.toggle("active", signup);
  $("auth-login-tab").setAttribute("aria-selected", String(!signup));
  $("auth-signup-tab").setAttribute("aria-selected", String(signup));
  $("auth-name-field").classList.toggle("hidden", !signup);
  $("auth-name").required = signup;
  $("auth-password").autocomplete = signup ? "new-password" : "current-password";
  $("auth-title").textContent = signup ? "Create your account" : "Welcome to your garden";
  $("auth-submit").textContent = signup ? "Create account" : "Log in";
  $("auth-error").textContent = "";
}

function addOnboardingGarden(initial = {}) {
  const list = $("onboarding-gardens");
  if (list.children.length >= 10) {
    $("onboarding-error").textContent = "You can add up to 10 garden locations.";
    return;
  }
  const fragment = $("onboarding-garden-template").content.cloneNode(true);
  const row = fragment.querySelector("[data-garden-row]");
  const index = list.children.length + 1;
  row.querySelector("[data-garden-name]").value = initial.name || `Garden ${index}`;
  row.querySelector("[data-garden-title]").textContent = `Garden ${index}`;
  row.querySelector("[data-garden-remove]").addEventListener("click", () => {
    row.remove();
    renumberOnboardingGardens();
  });
  row.querySelector("[data-garden-name]").addEventListener("input", event => {
    row.querySelector("[data-garden-title]").textContent = event.target.value.trim() || `Garden ${Array.from(list.children).indexOf(row) + 1}`;
  });
  row.querySelector("[data-garden-postcode]").addEventListener("input", () => {
    delete row.dataset.latitude;
    delete row.dataset.longitude;
    delete row.dataset.locationLabel;
    delete row.dataset.postcode;
    row.querySelector("[data-garden-coordinate]").textContent = "Choose a postcode or use GPS";
    row.querySelector("[data-garden-result]").textContent = "";
  });
  row.querySelector("[data-garden-find]").addEventListener("click", () => findOnboardingPostcode(row));
  row.querySelector("[data-garden-postcode]").addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      findOnboardingPostcode(row);
    }
  });
  row.querySelector("[data-garden-gps]").addEventListener("click", () => setOnboardingGardenGPS(row));
  buildZoneEditor(row.querySelector("[data-zone-editor]"), initial.zones || DEFAULT_ZONES);
  list.appendChild(fragment);
  renumberOnboardingGardens();
}

function renumberOnboardingGardens() {
  const rows = Array.from($("onboarding-gardens").querySelectorAll("[data-garden-row]"));
  rows.forEach((row, index) => {
    row.querySelector("[data-garden-title]").textContent = row.querySelector("[data-garden-name]").value.trim() || `Garden ${index + 1}`;
    row.querySelector("[data-garden-remove]").disabled = rows.length === 1;
  });
  $("onboarding-location-count").textContent = `${rows.length} location${rows.length === 1 ? "" : "s"}`;
}

async function findOnboardingPostcode(row) {
  const input = row.querySelector("[data-garden-postcode]");
  const result = row.querySelector("[data-garden-result]");
  const postcode = input.value.trim().replace(/\s+/g, "").toUpperCase();
  if (!postcode) {
    result.className = "garden-result error";
    result.textContent = "Enter a UK postcode first.";
    return;
  }
  result.className = "garden-result loading";
  result.textContent = "Finding location…";
  row.querySelector("[data-garden-find]").disabled = true;
  try {
    const response = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`);
    const body = await response.json();
    if (body.status !== 200 || !body.result) throw new Error("Postcode not found. Check it and try again.");
    const found = body.result;
    const label = [found.postcode, found.admin_ward, found.admin_district].filter(Boolean).join(", ");
    row.dataset.latitude = found.latitude;
    row.dataset.longitude = found.longitude;
    row.dataset.locationLabel = label;
    row.dataset.postcode = found.postcode;
    row.querySelector("[data-garden-coordinate]").textContent = `${Number(found.latitude).toFixed(5)}, ${Number(found.longitude).toFixed(5)}`;
    result.className = "garden-result ok";
    result.textContent = `Location found: ${label}`;
  } catch (error) {
    result.className = "garden-result error";
    result.textContent = error.message || "Could not look up that postcode.";
  } finally {
    row.querySelector("[data-garden-find]").disabled = false;
  }
}

function setOnboardingGardenGPS(row) {
  const result = row.querySelector("[data-garden-result]");
  if (state.studyMode) return;
  if (!navigator.geolocation) {
    result.className = "garden-result error";
    result.textContent = "GPS is not available in this browser.";
    return;
  }
  result.className = "garden-result loading";
  result.textContent = "Waiting for GPS permission…";
  navigator.geolocation.getCurrentPosition(position => {
    const { latitude, longitude } = position.coords;
    const label = `GPS ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
    row.dataset.latitude = latitude;
    row.dataset.longitude = longitude;
    row.dataset.locationLabel = label;
    row.dataset.postcode = "";
    row.querySelector("[data-garden-postcode]").value = "";
    row.querySelector("[data-garden-coordinate]").textContent = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
    result.className = "garden-result ok";
    result.textContent = "Current GPS location saved for this garden.";
  }, error => {
    result.className = "garden-result error";
    result.textContent = error.code === 1 ? "GPS permission was denied. Allow location access and try again." : "Could not get a GPS fix. Try again or enter a postcode.";
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

async function submitAccount(event) {
  event.preventDefault();
  const button = $("auth-submit");
  button.disabled = true;
  button.textContent = authMode === "signup" ? "Creating account…" : "Signing in…";
  $("auth-error").textContent = "";
  try {
    const response = await fetch(`${API_BASE}/api/auth/${authMode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        name: $("auth-name").value.trim(),
        email: $("auth-email").value.trim(),
        password: $("auth-password").value,
      }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not sign in. Try again.");
    if (body.needs_onboarding) {
      state.user = body.user;
      showOnboarding();
    } else {
      launchDashboard(body.user);
    }
  } catch (error) {
    $("auth-error").textContent = error.message || "Could not reach Irrigate. Check your connection and try again.";
    button.textContent = authMode === "signup" ? "Create account" : "Log in";
  } finally {
    button.disabled = false;
  }
}

async function submitOnboarding(event) {
  event.preventDefault();
  const button = $("onboarding-submit");
  const rows = Array.from($("onboarding-gardens").querySelectorAll("[data-garden-row]"));
  const gardens = rows.map(row => ({
    name: row.querySelector("[data-garden-name]").value.trim(),
    postcode: row.dataset.postcode || "",
    location_label: row.dataset.locationLabel || "",
    latitude: row.dataset.latitude,
    longitude: row.dataset.longitude,
    zones: readZoneEditor(row.querySelector("[data-zone-editor]")),
  }));
  $("onboarding-error").textContent = "";
  button.disabled = true;
  button.textContent = "Saving your garden…";
  try {
    const response = await fetch(`${API_BASE}/api/onboarding`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ plant_type: $("onboarding-plant").value, soil_type: $("onboarding-soil").value, gardens }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not save your garden profile.");
    launchDashboard(body.user);
  } catch (error) {
    $("onboarding-error").textContent = error.message || "Could not save your garden profile. Try again.";
  } finally {
    button.disabled = false;
    button.innerHTML = 'Save and open dashboard <span aria-hidden="true">→</span>';
  }
}

function renderGardenProfile(user) {
  state.user = user;
  state.gardens = user.gardens || [];
  state.tankSettings = user.tank_settings || {};
  state.activeGardenId = user.active_garden_id ?? state.gardens[0]?.id ?? null;
  state.plantType = user.plant_type;
  state.soilType = user.soil_type;
  const active = state.gardens.find(garden => garden.id === state.activeGardenId) || state.gardens[0];
  if (active) {
    state.activeGardenId = active.id;
    state.homeLat = Number(active.latitude);
    state.homeLon = Number(active.longitude);
    state.homeLabel = active.location_label || active.name;
  }
  const displayName = (user.display_name || "Garden owner").trim();
  $("profile-avatar").textContent = displayName.charAt(0).toUpperCase();
  $("profile-name").textContent = displayName;
  $("profile-email").textContent = state.studyMode ? "Study account" : (user.email || "Email not available");
  $("profile-plant-type").textContent = user.plant_type || "Not set";
  $("profile-soil-type").textContent = user.soil_type || "Not set";
  $("profile-garden-count").textContent = `${state.gardens.length} ${state.gardens.length === 1 ? "garden" : "gardens"}`;
  $("profile-garden-heading-count").textContent = `${state.gardens.length} ${state.gardens.length === 1 ? "location" : "locations"}`;
  $("account-avatar").textContent = displayName.charAt(0).toUpperCase();
  renderProfileGardens();
  const wrap = $("garden-switcher-wrap");
  const select = $("active-garden-select");
  select.replaceChildren(...state.gardens.map(garden => {
    const option = document.createElement("option");
    option.value = garden.id;
    option.textContent = garden.name;
    return option;
  }));
  select.value = state.activeGardenId == null ? "" : String(state.activeGardenId);
  wrap.classList.toggle("hidden", state.gardens.length < 2);
  renderTankSettingsEditor();
  renderSettingsSection();
  renderSettingsZones();
  renderAddGardenHosts();
  renderSensorZoneOptions();   // sensor zone picker follows the garden in use
}

function displayZoneLabel(zoneId) {
  return zoneId;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function renderTankSettingsEditor() {
  const settings = state.tankSettings || {};
  $("water-supplier-input").value = settings.water_supplier || "";
  $("catchment-area-input").value = settings.catchment_area_m2 ?? 20;
  $("water-tariff-input").value = settings.water_tariff_gbp_per_m3 ?? "";
}

async function saveTankSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const feedback = $("tank-settings-feedback");
  const rawRate = $("water-tariff-input").value.trim();
  const settings = {
    water_supplier: $("water-supplier-input").value.trim(),
    catchment_area_m2: Number($("catchment-area-input").value),
    water_tariff_gbp_per_m3: rawRate === "" ? null : Number(rawRate),
  };
  button.disabled = true;
  feedback.className = "loc-feedback loading";
  feedback.textContent = "Saving tank settings…";
  try {
    const response = await fetch(`${API_BASE}/api/tank/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(settings),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not save tank settings.");
    if (state.sensors) state.sensors.tank = body.tank;
    renderGardenProfile(body.user);
    if (state.weather) renderWeatherCards();
    if (state.sensors && state.controller) renderSensorSection();
    feedback.className = "loc-feedback ok";
    feedback.textContent = "Tank and tariff settings saved to your account.";
    showToast("Tank settings saved", "success");
  } catch (error) {
    feedback.className = "loc-feedback error";
    feedback.textContent = error.message || "Could not save tank settings.";
  } finally {
    button.disabled = false;
  }
}

// ─── Per-garden zone editor ─────────────────────
const DEFAULT_ZONES = [
  { name: "Front Garden", sheltered: false },
  { name: "Back Garden",  sheltered: false },
  { name: "Side Bed",     sheltered: true  },
  { name: "Greenhouse",   sheltered: true  },
];
const MAX_ZONES = 8;
const PLANT_TYPES = ["Vegetables", "Herbs", "Flowers", "Lawn", "Fruit trees", "Mixed garden", "Other"];
const SOIL_TYPES = ["Sandy", "Chalky", "Loamy", "Silty", "Clay", "Peaty", "Other"];

function makeTypeSelect(kind, options, value, inheritFrom = "profile") {
  const select = document.createElement("select");
  select.className = "loc-input zone-type-select";
  select.dataset[kind] = "";
  select.setAttribute("aria-label", kind === "zonePlant" ? "Plant type" : "Soil type");
  const inherit = document.createElement("option");
  inherit.value = "";
  inherit.textContent = kind === "zonePlant" ? `Plant: same as ${inheritFrom}` : `Soil: same as ${inheritFrom}`;
  select.appendChild(inherit);
  for (const option of options) {
    const el = document.createElement("option");
    el.value = option;
    el.textContent = option;
    select.appendChild(el);
  }
  select.value = options.includes(value) ? value : "";
  return select;
}

/* Plant / soil details for a zone of the active garden. */
function zoneTypeText(zoneName) {
  const zone = activeZoneInfo(zoneName);
  return zone ? [zone.plant_type, zone.soil_type].filter(Boolean).join(" · ") : "";
}

function activeZoneInfo(zoneName) {
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  return garden?.zones?.find(z => z.name === zoneName) || null;
}

/* Fill `container` with editable rows (name + sheltered + remove) and an "Add zone" button. */
function buildZoneEditor(container, zones) {
  container.replaceChildren();
  const rows = document.createElement("div");
  rows.className = "zone-list-editor";
  const footer = document.createElement("div");
  footer.className = "zone-edit-footer";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "text-action";
  add.textContent = "＋ Add zone";
  const count = document.createElement("span");
  count.className = "zone-edit-count";
  footer.append(add, count);

  const refresh = () => {
    const all = rows.querySelectorAll(".zone-edit-row");
    all.forEach(r => { r.querySelector("[data-zone-remove]").disabled = all.length === 1; });
    add.disabled = all.length >= MAX_ZONES;
    count.textContent = `${all.length} of ${MAX_ZONES} zones`;
  };
  const addRow = (zone = { name: "", sheltered: false }) => {
    const row = document.createElement("div");
    row.className = "zone-edit-row";
    const name = document.createElement("input");
    name.type = "text";
    name.className = "loc-input";
    name.maxLength = 40;
    name.required = true;
    name.placeholder = "e.g. Veg patch";
    name.value = zone.name || "";
    name.dataset.zoneName = "";
    name.setAttribute("aria-label", "Zone name");
    const shelter = document.createElement("label");
    shelter.className = "zone-sheltered";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = Boolean(zone.sheltered);
    box.dataset.zoneSheltered = "";
    shelter.append(box, document.createTextNode("Sheltered"));
    shelter.title = "Rain can’t reach this zone (e.g. a greenhouse), so Auto mode may still water it while it rains.";
    const inheritFrom = container.dataset.inheritFrom || "profile";
    const plant = makeTypeSelect("zonePlant", PLANT_TYPES, zone.plant_type, inheritFrom);
    const soil = makeTypeSelect("zoneSoil", SOIL_TYPES, zone.soil_type, inheritFrom);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon-button remove-garden-btn";
    remove.dataset.zoneRemove = "";
    remove.setAttribute("aria-label", "Remove zone");
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      const zoneName = name.value.trim();
      if (zoneName && !confirm(`Remove ${zoneName}? Its plant and soil settings will be lost when you save.`)) return;
      row.remove();
      refresh();
    });
    const types = document.createElement("div");
    types.className = "zone-edit-types";
    types.append(plant, soil);
    if (state.studyMode) {
      // Study mode: one outdoor zone; only its plant and soil type can change.
      name.readOnly = true;
      shelter.classList.add("hidden");
      remove.classList.add("hidden");
    }
    row.append(name, shelter, remove, types);
    rows.appendChild(row);
    refresh();
    return name;
  };
  add.addEventListener("click", () => addRow().focus());
  if (state.studyMode) footer.classList.add("hidden");
  (zones && zones.length ? zones : DEFAULT_ZONES).forEach(zone => addRow(zone));
  container.append(rows, footer);
}

function readZoneEditor(container) {
  return Array.from(container.querySelectorAll(".zone-edit-row")).map(row => ({
    name: row.querySelector("[data-zone-name]").value.trim(),
    sheltered: row.querySelector("[data-zone-sheltered]").checked,
    plant_type: row.querySelector("[data-zone-plant]").value || null,
    soil_type: row.querySelector("[data-zone-soil]").value || null,
  }));
}

/* ── Settings → Garden Zones: list, remove and "Add zone" (full app only) ── */
let settingsZoneEditing = null;   // name of the zone open for inline edit in Settings

/* Settings → Garden Zones: every garden with Use / Rename / Remove. */
function renderSettingsGardens() {
  const list = $("settings-garden-list");
  if (!list) return;
  if (state.studyMode) { list.replaceChildren(); return; }   // study mode: no garden changes
  $("settings-gardens-count").textContent = `${state.gardens.length} ${state.gardens.length === 1 ? "garden" : "gardens"}`;
  if (list.querySelector(".garden-rename-form")) return;   // leave an open rename alone
  list.replaceChildren(...state.gardens.map(garden => {
    const item = document.createElement("li");
    item.className = "settings-zone-item";
    const text = document.createElement("span");
    const zones = garden.zones?.length || 0;
    text.innerHTML = `<strong>${escapeHtml(garden.name)}</strong> <small>${zones} ${zones === 1 ? "zone" : "zones"}${garden.id === state.activeGardenId ? " · in use" : ""}</small>`;
    const buttons = buildGardenActions(garden, text, garden.id !== state.activeGardenId);
    item.append(text, buttons);
    return item;
  }));
}

// ─── Add garden after onboarding (Profile and Settings; full app only) ───
const MAX_GARDENS = 10;

/* The "+ Add garden" button (or the open form) in Profile and in Settings. */
function renderAddGardenHosts() {
  for (const id of ["profile-add-garden", "settings-add-garden"]) {
    const host = $(id);
    if (!host) continue;
    host.classList.toggle("hidden", state.studyMode);
    if (state.studyMode || host.querySelector(".add-garden-form")) continue;   // keep an open form
    const full = state.gardens.length >= MAX_GARDENS;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-sm btn-outline";
    button.textContent = "＋ Add garden";
    button.disabled = full;
    button.title = full ? `You can have up to ${MAX_GARDENS} gardens. Remove one to add another.` : "";
    button.addEventListener("click", () => openAddGardenForm(host));
    const count = document.createElement("span");
    count.className = "zone-edit-count";
    count.textContent = `${state.gardens.length} of ${MAX_GARDENS} gardens`;
    const row = document.createElement("div");
    row.className = "add-garden-bar";
    row.append(button, count);
    host.replaceChildren(row);
  }
}

/* Add-garden form: name, location by UK postcode or GPS (the onboarding lookups),
   plant and soil type, and its zones (one "Back garden" zone to start). */
function openAddGardenForm(host) {
  const form = document.createElement("form");
  form.className = "add-garden-form";
  form.noValidate = true;
  form.dataset.gardenRow = "";            // lets the onboarding postcode/GPS helpers work here
  form.innerHTML = `
    <div class="add-zone-title">Add garden <span class="zone-edit-count">${state.gardens.length} of ${MAX_GARDENS} gardens</span></div>
    <label class="zone-name-field">Garden name
      <input type="text" class="loc-input" data-new-garden-name maxlength="40" required autocomplete="off" placeholder="e.g. Allotment" /></label>
    <label class="zone-name-field">UK postcode
      <span class="postcode-field"><input type="text" class="loc-input" data-garden-postcode maxlength="8" autocomplete="postal-code" placeholder="e.g. LE1 7RH" />
      <button class="btn btn-sm btn-outline" type="button" data-garden-find>Find</button></span></label>
    <div class="setup-garden-actions">
      <button class="text-action" type="button" data-garden-gps>◎ Use current GPS</button>
      <span class="garden-coordinate" data-garden-coordinate>Choose a postcode or use GPS</span>
    </div>
    <span class="garden-result" data-garden-result role="status"></span>
    <div class="add-zone-types">
      <label class="zone-name-field">Plant type <select class="loc-input" data-new-garden-plant>${PLANT_TYPES.map(t => `<option>${t}</option>`).join("")}</select></label>
      <label class="zone-name-field">Soil type <select class="loc-input" data-new-garden-soil>${SOIL_TYPES.map(t => `<option>${t}</option>`).join("")}</select></label>
    </div>
    <div class="zone-name-field">Zones in this garden</div>
    <div data-new-garden-zones></div>
    <div class="settings-zone-edit-actions">
      <button class="btn btn-sm btn-primary" type="submit">Add garden</button>
      <button class="btn btn-sm btn-ghost" type="button" data-cancel>Cancel</button>
    </div>
    <div class="loc-feedback" data-new-garden-feedback role="status" aria-live="polite"></div>`;
  form.querySelector("[data-new-garden-plant]").value = PLANT_TYPES.includes(state.plantType) ? state.plantType : PLANT_TYPES[0];
  form.querySelector("[data-new-garden-soil]").value = SOIL_TYPES.includes(state.soilType) ? state.soilType : "Loamy";
  const zoneEditor = form.querySelector("[data-new-garden-zones]");
  zoneEditor.dataset.inheritFrom = "garden";   // blank plant/soil = this garden's choice
  buildZoneEditor(zoneEditor, [{ name: "Back garden", sheltered: false }]);
  const clearFeedback = () => { form.querySelector("[data-new-garden-feedback]").textContent = ""; };
  const postcode = form.querySelector("[data-garden-postcode]");
  postcode.addEventListener("input", () => {
    for (const key of ["latitude", "longitude", "locationLabel", "postcode"]) delete form.dataset[key];
    form.querySelector("[data-garden-coordinate]").textContent = "Choose a postcode or use GPS";
  });
  postcode.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); findOnboardingPostcode(form); }
  });
  form.querySelector("[data-garden-find]").addEventListener("click", () => { clearFeedback(); findOnboardingPostcode(form); });
  form.querySelector("[data-garden-gps]").addEventListener("click", () => { clearFeedback(); setOnboardingGardenGPS(form); });
  form.querySelector("[data-cancel]").addEventListener("click", () => {
    host.replaceChildren();
    renderAddGardenHosts();
  });
  form.addEventListener("submit", event => submitAddGarden(event, form, host));
  host.replaceChildren(form);
  form.querySelector("[data-new-garden-name]").focus();
}

async function submitAddGarden(event, form, host) {
  event.preventDefault();
  const feedback = form.querySelector("[data-new-garden-feedback]");
  const fail = message => { feedback.className = "loc-feedback error"; feedback.textContent = message; };
  const name = form.querySelector("[data-new-garden-name]").value.split(/\s+/).filter(Boolean).join(" ");
  if (!name) return fail("Enter a name for the garden.");
  if (state.gardens.some(g => g.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return fail(`You already have a garden called “${name}”. Use a different name.`);
  }
  if (!form.dataset.latitude) return fail("Find the garden’s location with a postcode or GPS first.");
  const zones = readZoneEditor(form.querySelector("[data-new-garden-zones]"));
  if (zones.some(z => !z.name)) return fail("Give every zone a name.");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  feedback.className = "loc-feedback loading";
  feedback.textContent = `Adding ${name}…`;
  try {
    const response = await fetch(`${API_BASE}/api/gardens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        name,
        location_label: form.dataset.locationLabel || "",
        latitude: form.dataset.latitude,
        longitude: form.dataset.longitude,
        postcode: form.dataset.postcode || "",
        plant_type: form.querySelector("[data-new-garden-plant]").value,
        soil_type: form.querySelector("[data-new-garden-soil]").value,
        zones,
      }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not add the garden.");
    host.replaceChildren();
    renderGardenProfile(body.user);      // switcher, Profile and Settings show the new garden
    showToast(`${name} added. Choose “Use” to switch to it.`, "success");
  } catch (error) {
    button.disabled = false;
    fail(error.message || "Could not add the garden.");
  }
}

/* Rename / Remove buttons for one garden (Profile card and Settings list). The
   rename form replaces `nameHost` until it is saved or cancelled. */
function buildGardenActions(garden, nameHost, withUse = false) {
  const wrap = document.createElement("span");
  wrap.className = "garden-actions";
  if (withUse) {
    const use = document.createElement("button");
    use.type = "button";
    use.className = "btn btn-sm btn-ghost";
    use.textContent = "Use";
    use.setAttribute("aria-label", `Use ${garden.name}`);
    use.addEventListener("click", () => changeActiveGarden(garden.id));
    wrap.appendChild(use);
  }
  const rename = document.createElement("button");
  rename.type = "button";
  rename.className = "btn btn-sm btn-ghost";
  rename.textContent = "Rename";
  rename.setAttribute("aria-label", `Rename ${garden.name}`);
  rename.addEventListener("click", () => openGardenRename(garden, nameHost));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn-sm btn-ghost garden-remove";
  remove.textContent = "Remove garden";
  remove.setAttribute("aria-label", `Remove ${garden.name}`);
  remove.disabled = state.gardens.length <= 1;           // an account keeps at least one garden
  if (remove.disabled) remove.title = "Your account needs at least one garden.";
  remove.addEventListener("click", () => removeGarden(garden));
  wrap.append(rename, remove);
  return wrap;
}

function openGardenRename(garden, nameHost) {
  const original = [...nameHost.childNodes];
  const form = document.createElement("form");
  form.className = "garden-rename-form";
  form.noValidate = true;
  form.innerHTML = `
    <input type="text" class="loc-input" maxlength="40" required autocomplete="off" aria-label="New name for ${escapeHtml(garden.name)}" />
    <button class="btn btn-sm btn-primary" type="submit">Save</button>
    <button class="btn btn-sm btn-ghost" type="button" data-cancel>Cancel</button>
    <div class="loc-feedback" role="status" aria-live="polite"></div>`;
  const input = form.querySelector("input");
  input.value = garden.name;
  const feedback = form.querySelector(".loc-feedback");
  const close = () => { nameHost.replaceChildren(...original); renderGardenProfile(state.user); };
  form.querySelector("[data-cancel]").addEventListener("click", close);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const name = input.value.split(/\s+/).filter(Boolean).join(" ");
    const fail = message => { feedback.className = "loc-feedback error"; feedback.textContent = message; };
    if (!name) return fail("Enter a name for the garden.");
    if (state.gardens.some(g => g.id !== garden.id && g.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      return fail(`You already have a garden called “${name}”. Use a different name.`);
    }
    try {
      const response = await fetch(`${API_BASE}/api/gardens/${garden.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || "Could not rename the garden.");
      nameHost.replaceChildren(...original);
      renderGardenProfile(body.user);          // garden switcher, Profile and Settings update
      showToast(`Garden renamed to ${name}`, "success");
    } catch (error) {
      fail(error.message || "Could not rename the garden.");
    }
  });
  nameHost.replaceChildren(form);
  input.focus();
  input.select();
}

async function removeGarden(garden) {
  if (state.gardens.length <= 1) return;
  const zones = garden.zones?.length || 0;
  if (!confirm(`Remove ${garden.name} and its ${zones} ${zones === 1 ? "zone" : "zones"}? This can’t be undone.`)) return;
  try {
    const response = await fetch(`${API_BASE}/api/gardens/${garden.id}`, { method: "DELETE", credentials: "include" });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not remove the garden.");
    const wasActive = garden.id === state.activeGardenId;
    renderGardenProfile(body.user);
    if (wasActive) await refreshStatusAfterZoneChange({ id: state.activeGardenId });  // dashboard follows the new garden
    showToast(`${garden.name} removed`, "success");
  } catch (error) {
    showToast(error.message || "Could not remove the garden.", "warning");
  }
}

function renderSettingsZones() {
  renderSettingsGardens();
  const list = $("settings-zone-list");
  if (!list) return;
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  const zones = garden?.zones || [];
  $("settings-zones-garden").textContent = garden?.name || "your garden";
  $("settings-zones-count").textContent = `${zones.length} of ${MAX_ZONES} zones`;
  // Leave an open edit form alone: the profile is re-rendered by other saves.
  const editingOpen = settingsZoneEditing && list.querySelector(".settings-zone-edit")
    && zones.some(z => z.name === settingsZoneEditing);
  if (!editingOpen) {
  settingsZoneEditing = null;
  list.replaceChildren(...zones.map(zone => {
    const item = document.createElement("li");
    item.className = "settings-zone-item";
    item.dataset.zone = zone.name;
    const text = document.createElement("span");
    const details = [zone.plant_type, zone.soil_type].filter(Boolean).join(" · ");
    text.innerHTML = `<strong>${escapeHtml(zone.name)}</strong>${details ? ` <small>${escapeHtml(details)}${zone.sheltered ? " · sheltered" : ""}</small>` : ""}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn-sm btn-ghost";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${zone.name}`);
    remove.disabled = zones.length <= 1;                    // a garden keeps at least one zone
    if (remove.disabled) remove.title = "A garden needs at least one zone.";
    remove.addEventListener("click", () => removeSettingsZone(zone.name));
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "btn btn-sm btn-ghost";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${zone.name}`);
    edit.addEventListener("click", () => openSettingsZoneEdit(zone.name));
    const buttons = document.createElement("span");
    buttons.className = "settings-zone-buttons";
    buttons.append(edit, remove);
    item.append(text, buttons);
    return item;
  }));
  }
  const plant = $("add-zone-plant"), soil = $("add-zone-soil");
  if (!plant.options.length) {
    plant.replaceChildren(...PLANT_TYPES.map(t => new Option(t, t)));
    soil.replaceChildren(...SOIL_TYPES.map(t => new Option(t, t)));
    plant.value = PLANT_TYPES.includes(state.plantType) ? state.plantType : PLANT_TYPES[0];
    soil.value = SOIL_TYPES.includes(state.soilType) ? state.soilType : "Loamy";
  }
  const full = zones.length >= MAX_ZONES;
  for (const id of ["add-zone-name", "add-zone-plant", "add-zone-soil", "add-zone-sheltered", "add-zone-btn"]) {
    $(id).disabled = full || !garden;
  }
  $("add-zone-btn").title = full ? `This garden already has ${MAX_ZONES} zones.` : "";
  if (full) setAddZoneFeedback(`This garden has the maximum of ${MAX_ZONES} zones. Remove one to add another.`, "");
}

function setAddZoneFeedback(message, kind) {
  const feedback = $("add-zone-feedback");
  feedback.className = `loc-feedback${kind ? " " + kind : ""}`;
  feedback.textContent = message;
}

function zonePayload(zone) {
  return { name: zone.name, sheltered: Boolean(zone.sheltered),
           plant_type: zone.plant_type || null, soil_type: zone.soil_type || null };
}

async function addSettingsZone(event) {
  event.preventDefault();
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  if (!garden) return;
  const zones = garden.zones || [];
  const name = $("add-zone-name").value.split(/\s+/).filter(Boolean).join(" ");
  if (!name) { setAddZoneFeedback("Enter a name for the new zone.", "error"); $("add-zone-name").focus(); return; }
  if (zones.some(z => z.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    setAddZoneFeedback(`${garden.name} already has a zone called “${name}”. Use a different name.`, "error");
    $("add-zone-name").focus();
    return;
  }
  if (zones.length >= MAX_ZONES) { setAddZoneFeedback(`A garden can have up to ${MAX_ZONES} zones.`, "error"); return; }
  const added = { name, sheltered: $("add-zone-sheltered").checked,
                  plant_type: $("add-zone-plant").value, soil_type: $("add-zone-soil").value };
  const ok = await postGardenZones(garden, [...zones.map(zonePayload), added], $("add-zone-btn"),
                                   `Adding ${name}…`, `${name} added to ${garden.name}`);
  if (ok) {
    $("add-zone-name").value = "";
    $("add-zone-sheltered").checked = false;
  }
}

/* Inline edit of one zone in Settings: name, plant type, soil type, sheltered. */
function openSettingsZoneEdit(zoneName) {
  settingsZoneEditing = null;
  renderSettingsZones();              // closes any other open edit form
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  const zone = garden?.zones?.find(z => z.name === zoneName);
  const item = [...$("settings-zone-list").children].find(li => li.dataset.zone === zoneName);
  if (!zone || !item) return;
  settingsZoneEditing = zoneName;
  const form = document.createElement("form");
  form.className = "settings-zone-edit";
  form.noValidate = true;
  form.innerHTML = `
    <label class="zone-name-field">Zone name
      <input type="text" class="loc-input" data-edit-name maxlength="40" required autocomplete="off" /></label>
    <div class="add-zone-types">
      <label class="zone-name-field">Plant type <select class="loc-input" data-edit-plant>${PLANT_TYPES.map(t => `<option>${t}</option>`).join("")}</select></label>
      <label class="zone-name-field">Soil type <select class="loc-input" data-edit-soil>${SOIL_TYPES.map(t => `<option>${t}</option>`).join("")}</select></label>
    </div>
    <label class="zone-sheltered"><input type="checkbox" data-edit-sheltered /> Sheltered (rain can’t reach it)</label>
    <div class="settings-zone-edit-actions">
      <button class="btn btn-sm btn-primary" type="submit">Save</button>
      <button class="btn btn-sm btn-ghost" type="button" data-edit-cancel>Cancel</button>
    </div>
    <div class="loc-feedback" data-edit-feedback role="status" aria-live="polite"></div>`;
  form.querySelector("[data-edit-name]").value = zone.name;
  form.querySelector("[data-edit-plant]").value = PLANT_TYPES.includes(zone.plant_type) ? zone.plant_type : PLANT_TYPES[0];
  form.querySelector("[data-edit-soil]").value = SOIL_TYPES.includes(zone.soil_type) ? zone.soil_type : "Loamy";
  form.querySelector("[data-edit-sheltered]").checked = Boolean(zone.sheltered);
  form.querySelector("[data-edit-cancel]").addEventListener("click", () => {
    settingsZoneEditing = null;
    renderSettingsZones();
  });
  form.addEventListener("submit", event => saveSettingsZoneEdit(event, zoneName, form));
  item.replaceChildren(form);
  item.classList.add("editing");
}

async function saveSettingsZoneEdit(event, originalName, form) {
  event.preventDefault();
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  if (!garden) return;
  const feedback = form.querySelector("[data-edit-feedback]");
  const fail = message => { feedback.className = "loc-feedback error"; feedback.textContent = message; };
  const name = form.querySelector("[data-edit-name]").value.split(/\s+/).filter(Boolean).join(" ");
  if (!name) return fail("Enter a name for the zone.");
  // Unique within the garden; the zone may keep its own name or change its capitals.
  if (garden.zones.some(z => z.name !== originalName && z.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return fail(`${garden.name} already has a zone called “${name}”. Use a different name.`);
  }
  const zones = garden.zones.map(z => z.name !== originalName ? zonePayload(z) : {
    name,
    sheltered: form.querySelector("[data-edit-sheltered]").checked,
    plant_type: form.querySelector("[data-edit-plant]").value,
    soil_type: form.querySelector("[data-edit-soil]").value,
  });
  const save = form.querySelector("button[type=submit]");
  save.disabled = true;
  settingsZoneEditing = null;            // the list redraws with the saved values
  const ok = await postGardenZones(garden, zones, null, `Saving ${name}…`, `${name} saved`);
  if (!ok) {
    settingsZoneEditing = originalName;   // keep the form open with the user's changes
    save.disabled = false;
    fail($("add-zone-feedback").textContent || "Could not save the zone.");
  }
}

async function removeSettingsZone(zoneName) {
  const garden = state.gardens.find(g => g.id === state.activeGardenId);
  const zones = garden?.zones || [];
  if (!garden || zones.length <= 1) return;
  if (!confirm(`Remove ${zoneName} from ${garden.name}? Its plant and soil settings will be lost.`)) return;
  await postGardenZones(garden, zones.filter(z => z.name !== zoneName).map(zonePayload), null,
                        `Removing ${zoneName}…`, `${zoneName} removed from ${garden.name}`);
}

/* Save a garden's full zone list, then refresh the dashboard, garden panel and controller view. */
async function postGardenZones(garden, zones, button, busyText, doneText) {
  if (button) button.disabled = true;
  setAddZoneFeedback(busyText, "loading");
  try {
    const response = await fetch(`${API_BASE}/api/gardens/${garden.id}/zones`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ zones }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not save zones.");
    renderGardenProfile(body.user);
    await refreshStatusAfterZoneChange(garden);
    setAddZoneFeedback(doneText, "success");
    showToast(doneText, "success");
    return true;
  } catch (error) {
    setAddZoneFeedback(error.message || "Could not save zones.", "error");
    return false;
  } finally {
    if (button) renderSettingsZones();     // re-applies the 8-zone limit to the button
  }
}

async function refreshStatusAfterZoneChange(garden) {
  if (garden.id !== state.activeGardenId) return;
  const statusResponse = await fetch(`${API_BASE}/api/status`, { credentials: "include" });
  if (!statusResponse.ok) return;
  const status = await statusResponse.json();
  state.weather = status.weather;
  state.sensors = status.sensors;
  state.controller = status.controller;
  renderAll();
  renderGardenHero(state.controller?.active_zones || []);
}

async function saveGardenZones(garden, editorEl, feedback, button) {
  button.disabled = true;
  feedback.className = "loc-feedback loading";
  feedback.textContent = "Saving zones…";
  try {
    const response = await fetch(`${API_BASE}/api/gardens/${garden.id}/zones`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ zones: readZoneEditor(editorEl) }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not save zones.");
    renderGardenProfile(body.user);
    if (garden.id === state.activeGardenId) {
      const statusResponse = await fetch(`${API_BASE}/api/status`, { credentials: "include" });
      if (statusResponse.ok) {
        const status = await statusResponse.json();
        state.weather = status.weather;
        state.sensors = status.sensors;
        state.controller = status.controller;
        renderAll();
      }
    }
    showToast(`Zones saved for ${garden.name}`, "success");
  } catch (error) {
    feedback.className = "loc-feedback error";
    feedback.textContent = error.message || "Could not save zones.";
    button.disabled = false;
  }
}

function buildProfileZones(garden) {
  const wrap = document.createElement("div");
  wrap.className = "profile-garden-zones";
  const chips = document.createElement("div");
  chips.className = "profile-zone-chips";
  for (const zone of garden.zones || []) {
    const chip = document.createElement("span");
    chip.className = "profile-zone-chip";
    const parts = [zone.name, [zone.plant_type, zone.soil_type].filter(Boolean).join(" / ")];
    if (zone.sheltered) parts.push("sheltered");
    chip.textContent = parts.filter(Boolean).join(" · ");
    chips.appendChild(chip);
  }
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "btn btn-sm btn-outline";
  edit.textContent = "Edit zones";
  const panel = document.createElement("div");
  panel.className = "hidden";
  edit.addEventListener("click", () => {
    const editorEl = document.createElement("div");
    buildZoneEditor(editorEl, garden.zones);
    const actions = document.createElement("div");
    actions.className = "profile-zone-actions";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "btn btn-sm btn-primary";
    save.textContent = "Save zones";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-sm btn-ghost";
    cancel.textContent = "Cancel";
    const feedback = document.createElement("div");
    feedback.className = "loc-feedback";
    feedback.setAttribute("role", "status");
    save.addEventListener("click", () => saveGardenZones(garden, editorEl, feedback, save));
    cancel.addEventListener("click", () => {
      panel.classList.add("hidden");
      panel.replaceChildren();
      chips.classList.remove("hidden");
      edit.classList.remove("hidden");
    });
    actions.append(save, cancel, feedback);
    panel.replaceChildren(editorEl, actions);
    panel.classList.remove("hidden");
    chips.classList.add("hidden");
    edit.classList.add("hidden");
    editorEl.querySelector("[data-zone-name]")?.focus();
  });
  wrap.append(chips, edit, panel);
  return wrap;
}

function renderProfileGardens() {
  const list = $("profile-gardens");
  list.replaceChildren();
  for (const garden of state.gardens) {
    const active = garden.id === state.activeGardenId;
    const card = document.createElement("article");
    card.className = `profile-garden-card${active ? " active" : ""}`;

    const icon = document.createElement("div");
    icon.className = "profile-garden-icon";
    icon.textContent = "📍";

    const details = document.createElement("div");
    details.className = "profile-garden-details";
    const name = document.createElement("h4");
    name.textContent = garden.name;
    const location = document.createElement("p");
    location.textContent = garden.location_label || "Garden location saved";
    const coordinates = document.createElement("span");
    coordinates.className = "profile-garden-coordinates";
    coordinates.textContent = `${Number(garden.latitude).toFixed(5)}, ${Number(garden.longitude).toFixed(5)}`;
    details.append(name, location, coordinates);

    const status = document.createElement("div");
    status.className = "profile-garden-status";
    if (active) {
      status.classList.add("selected");
      status.textContent = "In use";
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-sm btn-outline";
      button.textContent = "Use this garden";
      button.addEventListener("click", () => changeActiveGarden(garden.id));
      status.appendChild(button);
    }
    card.append(icon, details, status);
    if (!state.studyMode) card.appendChild(buildGardenActions(garden, details));
    card.appendChild(buildProfileZones(garden));
    list.appendChild(card);
  }
}

function launchDashboard(user) {
  if (typeof user.study_mode === "boolean") {
    state.studyMode = user.study_mode;
    document.body.classList.toggle("study-mode", state.studyMode);
  }
  $("auth-shell").classList.add("hidden");
  $("onboarding-shell").classList.add("hidden");
  document.body.classList.remove("auth-locked");
  renderGardenProfile(user);
  placeSensorCard();
  connectDashboardSocket();
  if (state.studyMode) {
    renderStudyPanel();
    return;  // no GPS prompt, no geofence
  }
  const gpsChoice = localStorage.getItem("gps_ok");
  if (gpsChoice === "1") {
    startGPS();
    requestNotifPermission();
  } else {
    setTimeout(() => $("gps-modal").classList.remove("hidden"), 700);
  }
}

async function loadConfig() {
  try {
    const response = await fetch(`${API_BASE}/api/config`, { credentials: "include" });
    const body = await response.json();
    state.studyMode = Boolean(body.study_mode);
  } catch (_) {
    state.studyMode = false;
  }
  document.body.classList.toggle("study-mode", state.studyMode);
}

async function bootstrapAccount() {
  await loadConfig();
  try {
    const response = await fetch(`${API_BASE}/api/auth/me`, { credentials: "include" });
    if (response.status === 401) return showAuth();
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not load your account.");
    if (body.needs_onboarding) {
      state.user = body.user;
      return showOnboarding();
    }
    launchDashboard(body.user);
  } catch (_) {
    showAuth("Irrigate could not be reached. Check your connection, then try again.");
  }
}

async function logout() {
  try {
    await fetch(`${API_BASE}/api/auth/logout`, { method: "POST", credentials: "include" });
  } finally {
    if (socket) socket.disconnect();
    window.location.reload();
  }
}

async function changeActiveGarden(gardenId) {
  try {
    const response = await fetch(`${API_BASE}/api/gardens/active`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ garden_id: gardenId }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not switch gardens.");
    renderGardenProfile(body.user);
    const garden = body.garden;
    socket?.emit("set_home", { lat: garden.latitude, lon: garden.longitude, label: garden.location_label });
    const statusResponse = await fetch(`${API_BASE}/api/status`, { credentials: "include" });
    if (statusResponse.ok) {
      const status = await statusResponse.json();
      state.weather = status.weather;
      state.sensors = status.sensors;
      state.controller = status.controller;
      renderAll();
    }
    showToast(`Garden switched to ${garden.name}`, "success");
  } catch (error) {
    showToast(error.message || "Could not switch gardens.", "warning");
  }
}

// ─── Study session: Bluetooth sensor, log and reset ─────────────

/* Bluetooth sensor protocol. The Android sensor app must advertise this
   service and expose both characteristics as Read + Notify. Each value is one
   unsigned byte, 0–100 (%). (A 2-byte little-endian uint16, a 4-byte float32
   or ASCII digits are also accepted.) */
const SENSOR_BLE = Object.freeze({
  SERVICE_UUID:       "66bcf034-28ec-4a53-a3e5-6d17c1ba9575",
  MOISTURE_CHAR_UUID: "d3a80500-66a4-413c-8dc9-c1a2e1764d10",  // garden soil moisture, 0–100 %
  TANK_CHAR_UUID:     "00447b6a-99b5-4690-8f6a-c3b30be31db3",  // rainwater tank level, 0–100 %
});
const SENSOR_RECONNECT_MAX_MS = 30000;

const ble = {
  device: null,
  status: "disconnected",   // disconnected | connecting | connected | reconnecting
  wantConnected: false,     // true until the facilitator presses Disconnect
  retry: 0,
  retryTimer: null,
  moisture: null,
  tank: null,
  postTimer: null,
};

function parseSensorValue(view) {
  if (!view || !view.byteLength) return null;
  let value;
  if (view.byteLength === 1) value = view.getUint8(0);
  else if (view.byteLength === 2) value = view.getUint16(0, true);
  else if (view.byteLength === 4) value = view.getFloat32(0, true);
  else value = parseFloat(new TextDecoder().decode(view));
  if (!Number.isFinite(value)) {
    const text = parseFloat(new TextDecoder().decode(view));
    if (!Number.isFinite(text)) return null;
    value = text;
  }
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

const SENSOR_HANDLERS = {
  moisture: event => onSensorValue("moisture", event.target.value),
  tank:     event => onSensorValue("tank", event.target.value),
};

function onSensorValue(kind, view) {
  const value = parseSensorValue(view);
  if (value == null) return;
  ble[kind] = value;
  studyLog("sensor_reading", kind === "moisture"
    ? { moisture_pct: value, detail: "bluetooth moisture" }
    : { tank_pct: value, detail: "bluetooth tank" });
  renderSensorLink();
  // Send the latest pair once both notifications of a burst have arrived.
  clearTimeout(ble.postTimer);
  ble.postTimer = setTimeout(postSensorReadings, 120);
}

async function postSensorReadings() {
  if (ble.moisture == null && ble.tank == null) return;
  try {
    const response = await fetch(`${API_BASE}/api/sensors/reading`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ moisture: ble.moisture, tank: ble.tank,
                             zone: state.studyMode ? undefined : ($("ble-zone")?.value || "all") }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "The server did not accept the reading.");
    state.sensors = body.sensors;
    state.controller = { ...(state.controller || {}), ...body.controller };
    renderAll();
    studyLogState();
  } catch (error) {
    $("ble-feedback").textContent = `Reading not sent: ${error.message}`;
  }
}

function postSensorLink(linkState) {
  return fetch(`${API_BASE}/api/sensors/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ state: linkState }),
  }).catch(() => {});
}

function setSensorStatus(status, message = "") {
  if (ble.status !== status) studyLog("sensor_link", { detail: status });
  ble.status = status;
  if (message) $("ble-feedback").textContent = message;
  renderSensorLink();
}

function renderSensorLink() {
  const labels = {
    connected: "Sensor connected",
    connecting: "Connecting sensor…",
    reconnecting: "Sensor reconnecting…",
    disconnected: "Sensor disconnected",
  };
  // Full app only: say up front when this browser has no Web Bluetooth (iPhone,
  // Safari, Firefox). Study mode keeps its original behaviour.
  const unsupported = !state.studyMode && !navigator.bluetooth;
  const label = unsupported ? "Sensor not supported here" : labels[ble.status];
  const pill = $("sensor-link-pill");
  if (pill) {
    pill.className = `sensor-link-pill ${unsupported ? "unsupported" : ble.status === "connecting" ? "reconnecting" : ble.status}`;
    $("sensor-link-text").textContent = label;
    pill.setAttribute("aria-label", `Bluetooth sensor: ${label}. Open sensor settings`);
    pill.title = label;
  }
  renderSensorZoneOptions();
  if ($("ble-status")) {
    $("ble-status").textContent = label;
    if (unsupported && !$("ble-feedback").textContent) {
      $("ble-feedback").textContent = "This browser can’t use Bluetooth. Open Irrigate in Chrome on an Android phone, with Bluetooth on.";
    }
    $("ble-moisture").textContent = ble.moisture == null ? "--" : `${ble.moisture}%`;
    $("ble-tank").textContent = ble.tank == null ? "--" : `${ble.tank}%`;
    $("ble-connect-btn").disabled = ble.wantConnected || unsupported;
    $("ble-disconnect-btn").disabled = !ble.wantConnected;
  }
}

/* Full app: where the sensor's moisture reading goes. "All zones" (the default)
   gives every zone of the garden in use the same value; or pick one zone. */
function renderSensorZoneOptions() {
  const select = $("ble-zone");
  if (!select || state.studyMode) return;
  const garden = state.gardens?.find(g => g.id === state.activeGardenId);
  const names = (garden?.zones || []).map(z => z.name);
  const values = ["all", ...names];
  const current = select.value || "all";
  const changed = [...select.options].map(o => o.value).join("\n") !== values.join("\n");
  if (changed) {
    select.replaceChildren(new Option(`All zones (${names.length})`, "all"), ...names.map(n => new Option(n, n)));
  }
  select.value = values.includes(current) ? current : "all";
  // Garden switched or zones added/removed while connected: send the latest
  // reading again so the new zone list gets it straight away.
  if (changed && ble.status === "connected") {
    clearTimeout(ble.postTimer);
    ble.postTimer = setTimeout(postSensorReadings, 150);
  }
}

/* Put the Bluetooth sensor card where this mode shows it: Study session (study
   mode) or Settings (full app). There is one card, so the sensor code is shared. */
function placeSensorCard() {
  const card = $("ble-card");
  if (!card) return;
  if (state.studyMode) {
    const logCard = $("study-download-btn")?.closest(".settings-card");
    if (logCard && card.nextElementSibling !== logCard) logCard.before(card);
  } else if (card.parentElement !== $("settings-grid")) {
    $("settings-grid").prepend(card);
  }
  renderSensorLink();
}

function openSensorSettings() {
  navigate(state.studyMode ? "study" : "settings");
  $("ble-card")?.scrollIntoView({ block: "start" });
}

async function openSensorLink() {
  setSensorStatus(ble.retry ? "reconnecting" : "connecting");
  const server = await ble.device.gatt.connect();
  const service = await server.getPrimaryService(SENSOR_BLE.SERVICE_UUID);
  for (const [kind, uuid] of [["moisture", SENSOR_BLE.MOISTURE_CHAR_UUID], ["tank", SENSOR_BLE.TANK_CHAR_UUID]]) {
    const characteristic = await service.getCharacteristic(uuid);
    characteristic.removeEventListener("characteristicvaluechanged", SENSOR_HANDLERS[kind]);
    characteristic.addEventListener("characteristicvaluechanged", SENSOR_HANDLERS[kind]);
    await characteristic.startNotifications();
    try { onSensorValue(kind, await characteristic.readValue()); } catch (_) { /* notify-only is fine */ }
  }
  ble.retry = 0;
  setSensorStatus("connected", `Connected to ${ble.device.name || "the garden sensor"}.`);
  postSensorLink("connected");
}

function scheduleSensorReconnect() {
  clearTimeout(ble.retryTimer);
  if (!ble.wantConnected || !ble.device) return;
  const delay = Math.min(SENSOR_RECONNECT_MAX_MS, 1000 * 2 ** ble.retry);
  ble.retry += 1;
  setSensorStatus("reconnecting", `Link lost. Trying again in ${Math.round(delay / 1000)} s…`);
  ble.retryTimer = setTimeout(async () => {
    if (!ble.wantConnected) return;
    try {
      await openSensorLink();
    } catch (_) {
      scheduleSensorReconnect();
    }
  }, delay);
}

function onSensorDisconnected() {
  if (!ble.wantConnected) {
    setSensorStatus("disconnected");
    return;
  }
  postSensorLink("reconnecting");  // readings stay fixed while the link is down
  scheduleSensorReconnect();
}

async function connectSensor() {
  if (!navigator.bluetooth) {
    $("ble-feedback").textContent = "This browser cannot use Bluetooth. Open Irrigate in Chrome on the Android phone.";
    return;
  }
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SENSOR_BLE.SERVICE_UUID] }] });
  } catch (error) {
    $("ble-feedback").textContent = error.name === "NotFoundError"
      ? "No sensor chosen. Make sure the sensor app is advertising, then try again."
      : `Could not open Bluetooth: ${error.message}`;
    return;
  }
  if (ble.device && ble.device !== device) {
    ble.device.removeEventListener("gattserverdisconnected", onSensorDisconnected);
  }
  ble.device = device;
  ble.wantConnected = true;
  ble.retry = 0;
  device.removeEventListener("gattserverdisconnected", onSensorDisconnected);
  device.addEventListener("gattserverdisconnected", onSensorDisconnected);
  try {
    await openSensorLink();
  } catch (error) {
    $("ble-feedback").textContent = `Could not connect yet (${error.message}). Retrying…`;
    scheduleSensorReconnect();
  }
}

function disconnectSensor() {
  ble.wantConnected = false;
  clearTimeout(ble.retryTimer);
  if (ble.device?.gatt?.connected) ble.device.gatt.disconnect();
  setSensorStatus("disconnected", "Sensor disconnected. Readings fall back to the built-in estimate.");
  postSensorLink("disconnected");
}

/* ── Session log: kept on this phone only (localStorage), exported as CSV ── */
const STUDY_LOG_KEY = "irrigate_study_log_v1";
const STUDY_SESSION_KEY = "irrigate_study_session_v1";
const STUDY_LOG_COLUMNS = [
  "timestamp", "participant", "event", "zone", "mode", "zone_switch", "irrigating",
  "moisture_pct", "tank_pct", "water_source", "reason",
  "temperature_c", "wind_ms", "raining_now", "rain_next_24h", "rain_mm_24h", "uv_index", "conditions",
  "detail",
];
let _lastStateKey = "";
let _lastWeatherKey = "";

function studySession() {
  try { return JSON.parse(localStorage.getItem(STUDY_SESSION_KEY)) || null; } catch (_) { return null; }
}

function saveStudySession(session) {
  if (session) localStorage.setItem(STUDY_SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(STUDY_SESSION_KEY);
}

function studyEntries() {
  try { return JSON.parse(localStorage.getItem(STUDY_LOG_KEY)) || []; } catch (_) { return []; }
}

function weatherFields() {
  const w = state.weather || {};
  if (w.available === false) return { conditions: "weather unavailable" };
  return {
    temperature_c: w.temperature,
    wind_ms: w.wind_speed,
    raining_now: w.is_rainy,
    rain_next_24h: w.rain_next_24h,
    rain_mm_24h: w.precipitation_mm_24h,
    uv_index: w.uvi,
    conditions: w.weather_desc || w.weather_main,
  };
}

function studyLog(event, fields = {}) {
  if (!state.studyMode) return;
  const session = studySession();
  if (!session?.participant) return;
  const entries = studyEntries();
  entries.push({ timestamp: new Date().toISOString(), participant: session.participant, event, ...fields });
  try {
    localStorage.setItem(STUDY_LOG_KEY, JSON.stringify(entries));
  } catch (_) {
    showToast("The session log is full. Download it now.", "warning");
    return;
  }
  if (session.exported) saveStudySession({ ...session, exported: false });
  const count = $("study-log-count");
  if (count) count.textContent = String(entries.length);
}

/* Log a "decision" row whenever the zone state or its reason changes, and a
   "weather" row whenever a new weather observation arrives. */
function studyLogState() {
  if (!state.studyMode || !state.controller || !state.sensors) return;
  const ctl = state.controller;
  const tank = state.sensors.tank || {};
  for (const zone of ctl.zones || []) {
    const row = {
      zone,
      mode: ctl.mode,
      zone_switch: ctl.zone_switch?.[zone] ? "ON" : "OFF",
      irrigating: ctl.zone_states?.[zone] ? "Yes" : "No",
      moisture_pct: state.sensors.zones?.[zone]?.moisture,
      tank_pct: tank.level,
      water_source: ctl.water_source || tank.water_source,
      reason: ctl.zone_reasons?.[zone] || "",
    };
    const key = JSON.stringify(row);
    if (key !== _lastStateKey) {
      _lastStateKey = key;
      studyLog("decision", { ...row, ...weatherFields() });
    }
  }
  const w = state.weather;
  if (w) {
    const weatherKey = JSON.stringify([w.timestamp, w.available, w.uvi, w.rain_next_24h, w.precipitation_mm_24h]);
    if (weatherKey !== _lastWeatherKey) {
      _lastWeatherKey = weatherKey;
      studyLog("weather", weatherFields());
    }
  }
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadStudyLog() {
  const entries = studyEntries();
  const session = studySession();
  const feedback = $("study-log-feedback");
  if (!entries.length) {
    feedback.textContent = "The log is empty.";
    return false;
  }
  const csv = [STUDY_LOG_COLUMNS.join(",")]
    .concat(entries.map(entry => STUDY_LOG_COLUMNS.map(column => csvCell(entry[column])).join(",")))
    .join("\r\n");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const participant = (session?.participant || entries[0].participant || "session").replace(/[^A-Za-z0-9_-]/g, "");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = `irrigate-study-${participant}-${stamp}.csv`;
  document.body.appendChild(link);
  link.click();
  setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
  if (session) saveStudySession({ ...session, exported: true });
  feedback.textContent = `Downloaded ${entries.length} entries as ${link.download}.`;
  return true;
}

function clearStudyLog(endSession = true) {
  localStorage.removeItem(STUDY_LOG_KEY);
  if (endSession) saveStudySession(null);
  _lastStateKey = "";
  _lastWeatherKey = "";
  renderStudyPanel();
}

function startStudySession(code) {
  const participant = String(code || "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,12}$/.test(participant)) {
    $("study-log-feedback").textContent = "Use a participant code like P01 (letters and numbers only).";
    return false;
  }
  const session = studySession();
  if (studyEntries().length && !session?.exported) {
    $("study-log-feedback").textContent = `Download or clear the log for ${session?.participant || "the last session"} first.`;
    return false;
  }
  clearStudyLog(false);
  saveStudySession({ participant, started: new Date().toISOString(), exported: false });
  studyLog("session_start", { detail: `participant ${participant}` });
  studyLogState();
  $("study-log-feedback").textContent = `Logging for ${participant}.`;
  renderStudyPanel();
  return true;
}

function nextParticipantCode(code) {
  const match = /^(.*?)(\d+)$/.exec(code || "");
  if (!match) return "";
  const next = String(Number(match[2]) + 1).padStart(match[2].length, "0");
  return `${match[1]}${next}`;
}

async function resetForNextParticipant() {
  const feedback = $("study-reset-feedback");
  const session = studySession();
  const entries = studyEntries();
  if (entries.length && !session?.exported) {
    if (confirm(`The log for ${session?.participant || "this session"} has ${entries.length} entries that are not downloaded yet. Download it before resetting?`)) {
      downloadStudyLog();
    } else if (!confirm("Reset without downloading? The log on this phone will be deleted.")) {
      return;
    }
  }
  feedback.textContent = "Resetting…";
  try {
    const response = await fetch(`${API_BASE}/api/study/reset`, { method: "POST", credentials: "include" });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || "Could not reset.");
    renderGardenProfile(body.user);
    state.controller = body.controller;
    state.sensors = body.sensors;
    state.modeLocked = body.controller.mode_locked || false;
    state.notifications = [];
    renderNotifList();
    updateBadge();
    renderAll();
    clearStudyLog(true);
    const next = nextParticipantCode(session?.participant);
    if (next && startStudySession(next)) {
      $("participant-code").value = next;
      feedback.textContent = `Reset done. A new log has started for ${next}.`;
    } else {
      feedback.textContent = "Reset done. Enter the next participant code to start a new log.";
    }
    navigate("dashboard");
    showToast("Ready for the next participant", "success");
  } catch (error) {
    feedback.textContent = error.message || "Could not reset.";
  }
}

function renderStudyPanel() {
  if (!$("study-participant")) return;
  const session = studySession();
  $("study-participant").textContent = session?.participant || "None";
  $("study-log-count").textContent = String(studyEntries().length);
  if (session?.participant && !$("participant-code").value) $("participant-code").value = session.participant;
  renderSensorLink();
}

function bindStudyControls() {
  $("study-session-form").addEventListener("submit", event => {
    event.preventDefault();
    startStudySession($("participant-code").value);
  });
  $("ble-connect-btn").addEventListener("click", connectSensor);
  $("ble-disconnect-btn").addEventListener("click", disconnectSensor);
  $("sensor-link-pill").addEventListener("click", openSensorSettings);
  $("ble-zone").addEventListener("change", () => { if (ble.status === "connected") postSensorReadings(); });
  $("study-download-btn").addEventListener("click", () => {
    if (downloadStudyLog() && confirm("Did the CSV file save? Clear the log from this phone now?")) {
      clearStudyLog(true);
      $("participant-code").value = "";
      $("study-log-feedback").textContent = "Log downloaded and cleared from this phone.";
    }
  });
  $("study-clear-btn").addEventListener("click", () => {
    const session = studySession();
    const unsaved = studyEntries().length && !session?.exported;
    if (confirm(unsaved ? "This log has not been downloaded. Delete it anyway?" : "Clear the log from this phone?")) {
      clearStudyLog(true);
      $("participant-code").value = "";
      $("study-log-feedback").textContent = "Log cleared.";
    }
  });
  $("study-reset-btn").addEventListener("click", resetForNextParticipant);

  // Log every button press (labels only; never what is typed into a field).
  document.addEventListener("click", event => {
    const el = event.target.closest("button, a.nav-item, input[type=checkbox]");
    if (!el || el.closest("#auth-shell, #onboarding-shell")) return;
    const label = (el.textContent || el.getAttribute("aria-label") || el.title || "").trim().replace(/\s+/g, " ").slice(0, 60);
    const id = el.dataset.action || el.dataset.section || el.dataset.tankChoice || el.id || "";
    studyLog("button", { detail: [label, id && `(${id})`].filter(Boolean).join(" ") });
  }, true);
}

// ─── Boot ────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {

  // Theme
  if (localStorage.getItem("theme") === "light") document.body.classList.remove("dark");

  // Navigation
  $$(".nav-item").forEach(el =>
    el.addEventListener("click", e => { e.preventDefault(); navigate(el.dataset.section); })
  );

  // Hamburger
  $("hamburger").addEventListener("click", () => setMenuOpen(!$("sidebar").classList.contains("open")));
  $("sidebar-close").addEventListener("click", () => setMenuOpen(false));
  $("sidebar-backdrop").addEventListener("click", () => setMenuOpen(false));
  document.addEventListener("keydown", handleMenuKeys);
  bindTankInfo();

  // Theme toggle
  $("theme-btn").addEventListener("click", toggleTheme);
  $("alerts-btn").addEventListener("click", () => navigate("notifications"));
  $("auth-login-tab").addEventListener("click", () => setAuthMode("login"));
  $("auth-signup-tab").addEventListener("click", () => setAuthMode("signup"));
  $("auth-form").addEventListener("submit", submitAccount);
  $("onboarding-form").addEventListener("submit", submitOnboarding);
  $("edit-zones-profile-btn").addEventListener("click", () => navigate("profile"));
  $("add-zone-form").addEventListener("submit", addSettingsZone);
  $("tank-settings-form").addEventListener("submit", saveTankSettings);
  $("add-onboarding-garden").addEventListener("click", () => addOnboardingGarden());
  $("profile-btn").addEventListener("click", () => navigate("profile"));
  $("sidebar-logout-btn").addEventListener("click", () => { setMenuOpen(false); logout(); });
  $("profile-logout-btn").addEventListener("click", logout);
  $("active-garden-select").addEventListener("change", event => changeActiveGarden(event.target.value));

  // Zone all-on / all-off
  $("btn-all-on").addEventListener("click",  () => toggleAllZones(true));
  $("btn-all-off").addEventListener("click", () => toggleAllZones(false));

  // Refill button (dashboard card)
  $("refill-btn").addEventListener("click", refillTank);

  // ── Mode toggle (dashboard banner) ──
  $("mode-checkbox").addEventListener("change", function () {
    setMode(this.checked);
  });

  // ── Mode toggle (settings page) ──
  $("mode-checkbox-settings").addEventListener("change", function () {
    setMode(this.checked);
    // keep both in sync
    $("mode-checkbox").checked = this.checked;
  });

  // Restore GPS mode button
  $("restore-gps-mode-btn").addEventListener("click", restoreGpsMode);

  // Clear alerts
  $("clear-notifs-btn").addEventListener("click", () => {
    state.notifications = [];
    renderNotifList();
    updateBadge();
  });

  // Low-tank choices (tank card and alert list)
  document.addEventListener("click", event => {
    const button = event.target.closest("[data-tank-choice]");
    if (button) chooseTankOption(button.dataset.tankChoice);
  });

  // Study session (facilitator)
  bindStudyControls();
  bindZoneCardControls();

  // ── Location tabs ──
  $$(".loc-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      $$(".loc-tab").forEach(t => t.classList.remove("active"));
      $$(".loc-tab-panel").forEach(p => p.classList.remove("active"));
      tab.classList.add("active");
      $(`tab-${tab.dataset.tab}`)?.classList.add("active");
    });
  });

  // ── Tab: Postcode ──
  $("postcode-input").addEventListener("input", e => {
    e.target.value = e.target.value.toUpperCase();
  });
  $("postcode-input").addEventListener("keydown", e => {
    if (e.key === "Enter") lookupPostcode($("postcode-input").value);
  });
  $("set-postcode-btn").addEventListener("click", () => {
    lookupPostcode($("postcode-input").value);
  });

  // ── Tab: Lat / Lon ──
  $("set-latlon-btn").addEventListener("click", () => {
    const lat = parseFloat($("manual-lat").value);
    const lon = parseFloat($("manual-lon").value);
    const fb  = $("latlon-result");
    if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      fb.className = "loc-feedback error";
      fb.textContent = "❌ Enter valid latitude (−90 to 90) and longitude (−180 to 180)";
      return;
    }
    fb.className = "loc-feedback loading";
    fb.textContent = "Setting home…";
    setHomeLocation(lat, lon, `${lat.toFixed(5)}, ${lon.toFixed(5)}`);
    fb.className = "loc-feedback ok";
    fb.textContent = `✅ Home set to ${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  });
  // Allow Enter key in either lat/lon field
  ["manual-lat", "manual-lon"].forEach(id => {
    $(id).addEventListener("keydown", e => {
      if (e.key === "Enter") $("set-latlon-btn").click();
    });
  });

  // ── Tab: GPS — Set current position as home ──
  $("sett-set-home-btn").addEventListener("click", () => {
    const fb = $("gps-home-result");
    if (state.gpsLat != null) {
      setHomeLocation(state.gpsLat, state.gpsLon,
        `${state.gpsLat.toFixed(5)}, ${state.gpsLon.toFixed(5)}`);
      fb.className = "loc-feedback ok";
      fb.textContent = `✅ Home set to ${state.gpsLat.toFixed(5)}, ${state.gpsLon.toFixed(5)}`;
    } else {
      fb.className = "loc-feedback error";
      fb.textContent = "❌ GPS not active yet — enable it first";
      showToast("📍 GPS not active yet — enable it first", "warning");
    }
  });

  // ── GPS enable button (tab + modal) ──
  $("sett-gps-btn").addEventListener("click", () => {
    localStorage.setItem("gps_ok", "1");
    startGPS();
    requestNotifPermission();
  });

  $("gps-allow-btn").addEventListener("click", () => {
    $("gps-modal").classList.add("hidden");
    localStorage.setItem("gps_ok", "1");
    startGPS();
    requestNotifPermission();
  });

  $("gps-skip-btn").addEventListener("click", () => {
    $("gps-modal").classList.add("hidden");
    showToast("📍 GPS is off. Enable it anytime in Settings → Garden Location.", "info");
  });

  // ── Notification permission ──
  $("sett-notif-btn").addEventListener("click", requestNotifPermission);

  // ── Restore GPS mode button ──
  $("restore-gps-mode-btn").addEventListener("click", restoreGpsMode);

  bootstrapAccount();
});
