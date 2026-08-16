/* ============================================================
   VELOCE — gamified driving companion
   ============================================================ */
"use strict";

/* ---------- storage ---------- */
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem("veloce." + key); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  },
  set(key, val) {
    try { localStorage.setItem("veloce." + key, JSON.stringify(val)); }
    catch (e) { console.warn("storage full", e); }
  }
};

let vehicle = store.get("vehicle", null);
let discovered = store.get("discovered", {});   // osmId -> {name, cat, lat, lon, at}
let roads = store.get("roads", []);             // array of [[lat,lon],...] past trip paths
let trips = store.get("trips", []);             // trip summaries (newest first)
let totals = store.get("totals", { dist: 0, count: 0 });
let soundOn = store.get("sound", true);

/* ---------- brand personalization ---------- */
const BRANDS = {
  audi:     { color: "#e4002b", rev: "deep" },
  bmw:      { color: "#4aa3ff", rev: "deep" },
  mercedes: { color: "#bfc6cc", rev: "deep" },
};
function brandKey() {
  const b = (vehicle?.brand || "").toLowerCase();
  if (b.includes("audi")) return "audi";
  if (b.includes("bmw")) return "bmw";
  if (b.includes("mercedes") || b.includes("benz")) return "mercedes";
  return null;
}
function audiRingsSVG(h = 30) {
  return `<svg viewBox="0 0 108 40" height="${h}" fill="none" aria-label="Audi">
    ${[18, 42, 66, 90].map(cx =>
      `<circle cx="${cx}" cy="20" r="15" stroke="#d7d9dc" stroke-width="3.6"/>`).join("")}
  </svg>`;
}
function brandMark(h = 30) {
  const key = brandKey();
  if (key === "audi") return audiRingsSVG(h);
  const initial = (vehicle?.brand || "?").trim().charAt(0).toUpperCase();
  return `<span class="monogram" style="width:${h}px;height:${h}px;font-size:${h * .5}px">${initial}</span>`;
}
function vehicleName() {
  if (!vehicle) return "";
  return [vehicle.brand, vehicle.model, vehicle.year, vehicle.engine, vehicle.trim]
    .filter(Boolean).join(" ");
}

/* ---------- audio (WebAudio synth, no assets) ---------- */
const AudioFX = (() => {
  let ctx = null;
  function ac() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    return ctx;
  }
  function env(g, t0, a, peak, dur) {
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  }
  function tone(freq, dur, type = "sine", peak = .18, delay = 0, slideTo = null) {
    if (!soundOn) return;
    const c = ac(), t0 = c.currentTime + delay;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    env(g, t0, 0.008, peak, dur);
    o.connect(g).connect(c.destination);
    o.start(t0); o.stop(t0 + dur + .05);
  }
  return {
    unlock() { try { ac(); } catch {} },
    click() { tone(1900, .06, "square", .05); },
    discover() { tone(659, .16, "sine", .16); tone(988, .3, "sine", .16, .12); },
    finish() { tone(523, .14, "triangle", .16); tone(659, .14, "triangle", .16, .13); tone(784, .38, "triangle", .18, .26); },
    ignition() {
      if (!soundOn) return;
      const c = ac(), t0 = c.currentTime;
      const deep = brandKey() !== null; // tanınan markalara daha tok, V-benzeri rev
      // engine rev: saw osc pitch ramp + noise burst
      const o = c.createOscillator(), o2 = c.createOscillator(), g = c.createGain();
      o.type = "sawtooth"; o2.type = "square";
      const f0 = deep ? 55 : 75, f1 = deep ? 240 : 300;
      o.frequency.setValueAtTime(f0, t0);
      o.frequency.exponentialRampToValueAtTime(f1, t0 + 1.05);
      o.frequency.exponentialRampToValueAtTime(f0 * 1.6, t0 + 1.6);
      o2.frequency.setValueAtTime(f0 / 2, t0);
      o2.frequency.exponentialRampToValueAtTime(f1 / 2, t0 + 1.05);
      const lp = c.createBiquadFilter();
      lp.type = "lowpass"; lp.frequency.setValueAtTime(400, t0);
      lp.frequency.exponentialRampToValueAtTime(2600, t0 + 1.1);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(.22, t0 + .25);
      g.gain.exponentialRampToValueAtTime(.0001, t0 + 1.7);
      o.connect(lp); o2.connect(lp); lp.connect(g).connect(c.destination);
      o.start(t0); o2.start(t0); o.stop(t0 + 1.8); o2.stop(t0 + 1.8);
      // ignition "click"
      tone(2400, .05, "square", .07);
    }
  };
})();

/* ---------- geometry ---------- */
const R = 6371000;
function haversine(a, b) {
  const dLat = (b[0] - a[0]) * Math.PI / 180, dLon = (b[1] - a[1]) * Math.PI / 180;
  const la1 = a[0] * Math.PI / 180, la2 = b[0] * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function fmtDur(s) {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/* ---------- DOM helpers ---------- */
const $ = id => document.getElementById(id);
function toast(html, ms = 3800) {
  const el = document.createElement("div");
  el.className = "toast"; el.innerHTML = html;
  $("toasts").appendChild(el);
  setTimeout(() => { el.classList.add("bye"); setTimeout(() => el.remove(), 450); }, ms);
}

/* ============================================================
   MAP
   ============================================================ */
let map, meMarker, roadLayer, liveLayer, poiLayer;
const poiMarkers = new Map();   // osmId -> marker
const poiIndex = new Map();     // osmId -> poi data (session)

const POI_CATS = {
  theatre: { emoji: "🎭", label: "Tiyatro" },
  arts_centre: { emoji: "🎨", label: "Sanat Merkezi" },
  university: { emoji: "🎓", label: "Üniversite" },
  museum: { emoji: "🏛️", label: "Müze" },
  gallery: { emoji: "🖼️", label: "Galeri" },
  attraction: { emoji: "⭐", label: "Gezi Noktası" },
  viewpoint: { emoji: "🌄", label: "Manzara" },
  zoo: { emoji: "🦁", label: "Hayvanat Bahçesi" },
  aquarium: { emoji: "🐠", label: "Akvaryum" },
  monument: { emoji: "🗽", label: "Anıt" },
  memorial: { emoji: "🕯️", label: "Anıt" },
  castle: { emoji: "🏰", label: "Kale" },
  fort: { emoji: "🏰", label: "Kale" },
  stadium: { emoji: "🏟️", label: "Stadyum" },
  lighthouse: { emoji: "🗼", label: "Deniz Feneri" },
  planetarium: { emoji: "🔭", label: "Planetaryum" },
};

function initMap() {
  const last = store.get("lastPos", [ -33.8688, 151.2093 ]); // Sydney varsayılan
  map = L.map("map", { zoomControl: false, attributionControl: true })
    .setView(last, store.get("lastZoom", 14));

  L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: "abcd", maxZoom: 20
  }).addTo(map);

  // keşfedilmiş yollar (geçmiş sürüşler)
  roadLayer = L.layerGroup().addTo(map);
  roads.forEach(path => {
    if (path.length > 1) L.polyline(path, roadStyle()).addTo(roadLayer);
  });
  liveLayer = L.layerGroup().addTo(map);
  poiLayer = L.layerGroup().addTo(map);

  // keşfedilmiş POI'ler her zaman görünsün (offline dahil)
  Object.values(discovered).forEach(p => upsertPoiMarker(p, true));

  map.on("moveend", () => {
    store.set("lastPos", [map.getCenter().lat, map.getCenter().lng]);
    store.set("lastZoom", map.getZoom());
    fetchPOIs();
  });
  fetchPOIs();
}
function roadStyle() {
  return { color: "#e4002b", weight: 3, opacity: .38, lineCap: "round", lineJoin: "round" };
}

function upsertPoiMarker(p, isFound) {
  const existing = poiMarkers.get(p.id);
  const cat = POI_CATS[p.cat] || { emoji: "📍", label: "Yer" };
  const cls = "poi-pin" + (isFound ? " found" : "");
  const icon = L.divIcon({
    className: "poi-marker",
    html: `<div class="${cls}" data-id="${p.id}">${cat.emoji}</div>`,
    iconSize: [30, 30], iconAnchor: [15, 15]
  });
  if (existing) { existing.setIcon(icon); return existing; }
  const m = L.marker([p.lat, p.lon], { icon }).addTo(poiLayer);
  m.bindPopup(
    `<span class="popup-cat">${cat.label}</span><strong>${p.name}</strong>` +
    `<span class="popup-state">${isFound ? "✓ Keşfedildi" : "Henüz keşfedilmedi — yakınından geç!"}</span>`
  );
  poiMarkers.set(p.id, m);
  return m;
}

/* ---------- Overpass landmark fetch ---------- */
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
let lastFetchKey = null, fetching = false;

async function fetchPOIs() {
  if (map.getZoom() < 11 || fetching) return;
  const c = map.getCenter();
  const key = `${c.lat.toFixed(2)},${c.lng.toFixed(2)}`;
  if (key === lastFetchKey) return;
  fetching = true;
  const radius = Math.min(8000, Math.max(2500, map.getBounds().getNorthEast().distanceTo(map.getBounds().getSouthWest()) / 2));
  const around = `(around:${Math.round(radius)},${c.lat},${c.lng})`;
  const q = `[out:json][timeout:25];(
    nwr["amenity"~"^(theatre|arts_centre|university|planetarium)$"]["name"]${around};
    nwr["tourism"~"^(museum|gallery|attraction|viewpoint|zoo|aquarium)$"]["name"]${around};
    nwr["historic"~"^(monument|memorial|castle|fort)$"]["name"]${around};
    nwr["leisure"="stadium"]["name"]${around};
    nwr["man_made"="lighthouse"]["name"]${around};
  );out center 160;`;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, { method: "POST", body: "data=" + encodeURIComponent(q) });
      if (!res.ok) continue;
      const data = await res.json();
      ingestPOIs(data.elements || []);
      lastFetchKey = key;
      break;
    } catch (e) { /* sıradaki endpoint */ }
  }
  fetching = false;
}

function ingestPOIs(elements) {
  for (const el of elements) {
    const t = el.tags || {};
    const name = t.name;
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (!name || lat == null) continue;
    const cat = t.amenity || t.tourism || t.historic ||
      (t.leisure === "stadium" ? "stadium" : null) ||
      (t.man_made === "lighthouse" ? "lighthouse" : null);
    if (!POI_CATS[cat]) continue;
    const id = el.type + "/" + el.id;
    const poi = { id, name, cat, lat, lon };
    poiIndex.set(id, poi);
    upsertPoiMarker(poi, !!discovered[id]);
  }
  updateChips();
}

/* ---------- discovery ---------- */
const DISCOVER_RADIUS = 180; // metre
function checkDiscoveries(lat, lon) {
  let found = [];
  for (const poi of poiIndex.values()) {
    if (discovered[poi.id]) continue;
    if (haversine([lat, lon], [poi.lat, poi.lon]) <= DISCOVER_RADIUS) {
      discovered[poi.id] = { ...poi, at: Date.now() };
      found.push(poi);
      const m = upsertPoiMarker(poi, true);
      const pin = m.getElement()?.querySelector(".poi-pin");
      if (pin) { pin.classList.add("just-found"); }
      const cat = POI_CATS[poi.cat];
      toast(`<span class="t-emoji">${cat.emoji}</span><span><span class="t-cat">Keşfedildi · ${cat.label}</span>${poi.name}</span>`);
      AudioFX.discover();
    }
  }
  if (found.length) { store.set("discovered", discovered); updateChips(); }
  return found;
}

function updateChips() {
  $("chip-dist").textContent = (totals.dist / 1000).toFixed(1) + " km";
  const n = Object.keys(discovered).length;
  $("chip-poi").innerHTML = `<span class="chip-dot"></span>${n} keşif`;
}

/* ============================================================
   DRIVE TRACKING
   ============================================================ */
const drive = {
  active: false, watchId: null, wakeLock: null,
  startTime: 0, movingTime: 0, lastMoveTs: 0,
  dist: 0, maxSpeed: 0, path: [], lastPos: null, lastTs: 0,
  newFinds: [], timer: null, demo: null
};

async function startDrive() {
  AudioFX.unlock(); AudioFX.ignition();
  // ignition animasyonu
  const ign = $("ignition");
  $("ignition-brand").innerHTML = brandMark(38);
  ign.classList.remove("hidden", "out");
  setTimeout(() => ign.classList.add("out"), 1500);
  setTimeout(() => ign.classList.add("hidden"), 2000);

  Object.assign(drive, {
    active: true, startTime: Date.now(), movingTime: 0, lastMoveTs: 0,
    dist: 0, maxSpeed: 0, path: [], lastPos: null, lastTs: 0, newFinds: []
  });
  liveLayer.clearLayers();
  drive.polyline = L.polyline([], { color: "#ff2d55", weight: 4, opacity: .95, lineCap: "round" }).addTo(liveLayer);

  $("dock-idle").classList.add("hidden");
  $("hud").classList.remove("hidden");
  setGps("GPS aranıyor…", "");

  try {
    drive.wakeLock = await navigator.wakeLock?.request("screen");
  } catch {}

  if (new URLSearchParams(location.search).has("demo")) {
    startDemoFeed();
  } else if (navigator.geolocation) {
    drive.watchId = navigator.geolocation.watchPosition(onPosition, onGeoError,
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  } else {
    setGps("Bu cihazda GPS yok", "bad");
  }
  drive.timer = setInterval(updateHUD, 1000);
}

function onGeoError(err) {
  setGps(err.code === 1 ? "Konum izni reddedildi" : "GPS sinyali yok", "bad");
}
function setGps(txt, cls) {
  const el = $("hud-gps"); el.textContent = txt;
  el.className = "hud-gps" + (cls ? " " + cls : "");
}

function onPosition(pos) {
  const { latitude: lat, longitude: lon, accuracy, speed } = pos.coords;
  const ts = pos.timestamp || Date.now();
  if (accuracy != null && accuracy > 50) { setGps(`GPS zayıf (±${Math.round(accuracy)} m)`, "bad"); return; }
  setGps(`GPS ✓ ±${Math.round(accuracy ?? 0)} m`, "ok");

  const p = [lat, lon];
  let kmh = 0;
  if (drive.lastPos) {
    const d = haversine(drive.lastPos, p);
    const dt = (ts - drive.lastTs) / 1000;
    if (dt <= 0) return;
    const inst = d / dt * 3.6;
    if (inst > 250) return; // GPS sıçraması
    kmh = (speed != null && !isNaN(speed) && speed >= 0) ? speed * 3.6 : inst;
    if (d >= 3) {           // 3 m altı = jitter, sayma
      drive.dist += d;
      drive.path.push(p);
      drive.polyline.addLatLng(p);
    }
    if (kmh > 3) drive.movingTime += dt;
    if (kmh > drive.maxSpeed && kmh < 250) drive.maxSpeed = kmh;
  } else {
    drive.path.push(p);
    drive.polyline.addLatLng(p);
    map.setView(p, Math.max(map.getZoom(), 15));
  }
  drive.lastPos = p; drive.lastTs = ts;

  if (!meMarker) {
    meMarker = L.marker(p, {
      icon: L.divIcon({ className: "me-marker", html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] })
    }).addTo(map);
  } else meMarker.setLatLng(p);
  map.panTo(p, { animate: true, duration: .8 });

  $("hud-speed").textContent = Math.round(kmh);
  const finds = checkDiscoveries(lat, lon);
  drive.newFinds.push(...finds);
}

function updateHUD() {
  if (!drive.active) return;
  const elapsed = (Date.now() - drive.startTime) / 1000;
  $("hud-dist").textContent = (drive.dist / 1000).toFixed(2);
  $("hud-time").textContent = fmtDur(elapsed);
  const mt = Math.max(drive.movingTime, 1);
  $("hud-avg").textContent = Math.round((drive.dist / mt) * 3.6);
  $("hud-max").textContent = Math.round(drive.maxSpeed);
}

function finishDrive() {
  if (!drive.active) return;
  drive.active = false;
  clearInterval(drive.timer);
  if (drive.watchId != null) navigator.geolocation.clearWatch(drive.watchId);
  if (drive.demo) { clearInterval(drive.demo); drive.demo = null; }
  drive.wakeLock?.release().catch(() => {});
  drive.wakeLock = null;
  AudioFX.finish();

  const elapsed = (Date.now() - drive.startTime) / 1000;
  const mt = Math.max(drive.movingTime, 1);
  const trip = {
    id: Date.now(),
    date: new Date().toISOString(),
    dist: drive.dist,
    dur: elapsed,
    avg: drive.dist > 50 ? (drive.dist / mt) * 3.6 : 0,
    max: drive.maxSpeed,
    path: simplify(drive.path, 12),
    finds: drive.newFinds.map(f => ({ name: f.name, cat: f.cat }))
  };

  // kaydet (çok kısa gezileri yol olarak da saklamayalım)
  if (trip.dist > 100 && trip.path.length > 1) {
    trips.unshift(trip);
    if (trips.length > 60) trips.length = 60;
    store.set("trips", trips);
    roads.push(trip.path);
    if (roads.length > 200) roads.shift();
    store.set("roads", roads);
    L.polyline(trip.path, roadStyle()).addTo(roadLayer);
    totals.dist += trip.dist; totals.count += 1;
    store.set("totals", totals);
  }
  liveLayer.clearLayers();
  updateChips();

  $("hud").classList.add("hidden");
  $("dock-idle").classList.remove("hidden");
  showSummary(trip);
}

/* douglas-peucker yerine basit mesafe eşiği (yeterli + hızlı) */
function simplify(path, minMeters) {
  if (path.length < 3) return path.slice();
  const out = [path[0]];
  for (let i = 1; i < path.length - 1; i++) {
    if (haversine(out[out.length - 1], path[i]) >= minMeters) out.push(path[i]);
  }
  out.push(path[path.length - 1]);
  return out;
}

/* ---------- demo feed (?demo ile) ---------- */
function startDemoFeed() {
  setGps("DEMO sürüş", "ok");
  const c = map.getCenter();
  let lat = c.lat, lon = c.lng, heading = Math.random() * Math.PI * 2, t = 0;
  drive.demo = setInterval(() => {
    t++;
    heading += (Math.random() - .5) * .4;
    const spd = 40 + 30 * Math.sin(t / 8) + Math.random() * 12; // km/h
    const dM = spd / 3.6;
    lat += (dM * Math.cos(heading)) / 111320;
    lon += (dM * Math.sin(heading)) / (111320 * Math.cos(lat * Math.PI / 180));
    onPosition({ coords: { latitude: lat, longitude: lon, accuracy: 8, speed: spd / 3.6 }, timestamp: Date.now() });
  }, 1000);
}

/* ============================================================
   SUMMARY + PNG EXPORT
   ============================================================ */
let currentTrip = null;

function showSummary(trip) {
  currentTrip = trip;
  $("summary-vehicle").innerHTML = brandMark(16) + `<span>${vehicleName()}</span>`;
  $("summary-date").textContent = new Date(trip.date).toLocaleString("tr-TR",
    { dateStyle: "long", timeStyle: "short" });
  $("s-dist").textContent = (trip.dist / 1000).toFixed(2);
  $("s-time").textContent = fmtDur(trip.dur);
  $("s-avg").textContent = Math.round(trip.avg);
  $("s-max").textContent = Math.round(trip.max);
  $("s-poi").textContent = trip.finds.length;

  const dEl = $("s-discoveries");
  if (trip.finds.length) {
    dEl.classList.remove("hidden");
    dEl.innerHTML = trip.finds.map(f =>
      `<span class="disc">${(POI_CATS[f.cat] || {}).emoji || "📍"} ${f.name}</span>`).join("");
  } else dEl.classList.add("hidden");

  drawRoute($("route-canvas"), trip.path, 2);
  $("summary").classList.remove("hidden");
}

/* rota vektör çizimi (canvas) */
function drawRoute(canvas, path, scale = 2) {
  const cssW = canvas.parentElement ? canvas.parentElement.clientWidth - 0 : 400;
  const W = Math.max(300, cssW) * scale, H = W * 0.72;
  canvas.width = W; canvas.height = H;
  canvas.style.height = (H / scale) + "px";
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#101215";
  ctx.fillRect(0, 0, W, H);

  // ince grid
  ctx.strokeStyle = "rgba(255,255,255,.035)";
  ctx.lineWidth = 1 * scale;
  const step = W / 12;
  for (let x = step; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = step; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  if (!path || path.length < 2) {
    ctx.fillStyle = "#5f656e";
    ctx.font = `${13 * scale}px sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText("Rota verisi yok", W / 2, H / 2);
    return;
  }

  // lat/lon -> canvas (aspect korunarak)
  const lats = path.map(p => p[0]), lons = path.map(p => p[1]);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const midLat = (minLat + maxLat) / 2;
  const mPerLat = 111320, mPerLon = 111320 * Math.cos(midLat * Math.PI / 180);
  const spanX = Math.max((maxLon - minLon) * mPerLon, 50);
  const spanY = Math.max((maxLat - minLat) * mPerLat, 50);
  const pad = 34 * scale;
  const k = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanY);
  const offX = (W - spanX * k) / 2, offY = (H - spanY * k) / 2;
  const toXY = p => [
    offX + (p[1] - minLon) * mPerLon * k,
    H - (offY + (p[0] - minLat) * mPerLat * k)
  ];

  // glow altı
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(228,0,43,.25)";
  ctx.lineWidth = 9 * scale;
  ctx.beginPath();
  path.forEach((p, i) => { const [x, y] = toXY(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.stroke();
  // ana çizgi
  ctx.strokeStyle = "#ff2d55";
  ctx.lineWidth = 3.5 * scale;
  ctx.stroke();

  // start / finish noktaları
  const [sx, sy] = toXY(path[0]), [ex, ey] = toXY(path[path.length - 1]);
  ctx.fillStyle = "#9aa0a8";
  ctx.beginPath(); ctx.arc(sx, sy, 5 * scale, 0, 7); ctx.fill();
  ctx.fillStyle = "#e4002b";
  ctx.beginPath(); ctx.arc(ex, ey, 6 * scale, 0, 7); ctx.fill();
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 2 * scale;
  ctx.beginPath(); ctx.arc(ex, ey, 6 * scale, 0, 7); ctx.stroke();
}

/* PNG export: 1080x1350 kart */
function exportPNG() {
  if (!currentTrip) return;
  AudioFX.click();
  const t = currentTrip;
  const W = 1080, H = 1350;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");

  // zemin
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#1e2126"); bg.addColorStop(1, "#121418");
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  // wordmark
  ctx.textBaseline = "alphabetic";
  ctx.font = "italic 800 64px -apple-system, 'Segoe UI', sans-serif";
  const word = "VELOCE";
  let x = 72;
  for (const ch of word) {
    ctx.fillStyle = ch === "O" ? "#e4002b" : "#e9eaec";
    ctx.fillText(ch, x, 130);
    x += ctx.measureText(ch).width + 18;
  }
  // kırmızı çizgi
  ctx.fillStyle = "#e4002b";
  ctx.fillRect(72, 156, 120, 6);

  // araç + tarih
  ctx.fillStyle = "#e9eaec";
  ctx.font = "700 34px -apple-system, 'Segoe UI', sans-serif";
  ctx.fillText(vehicleName(), 72, 226);
  ctx.fillStyle = "#9aa0a8";
  ctx.font = "400 27px -apple-system, 'Segoe UI', sans-serif";
  ctx.fillText(new Date(t.date).toLocaleString("tr-TR", { dateStyle: "long", timeStyle: "short" }), 72, 268);

  // Audi ise dört halka
  if (brandKey() === "audi") {
    ctx.strokeStyle = "#d7d9dc"; ctx.lineWidth = 7;
    for (let i = 0; i < 4; i++) {
      ctx.beginPath();
      ctx.arc(W - 300 + i * 52, 110, 33, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // rota
  const routeCv = document.createElement("canvas");
  const holder = { clientWidth: (W - 144) / 2 };
  Object.defineProperty(routeCv, "parentElement", { value: holder });
  drawRoute(routeCv, t.path, 2);
  const rh = (W - 144) * 0.72;
  roundRectPath(ctx, 72, 310, W - 144, rh, 28);
  ctx.save(); ctx.clip();
  ctx.drawImage(routeCv, 72, 310, W - 144, rh);
  ctx.restore();

  // istatistikler
  const statTop = 310 + rh + 90;
  ctx.fillStyle = "#e9eaec";
  ctx.font = "italic 800 150px -apple-system, 'Segoe UI', sans-serif";
  ctx.fillText((t.dist / 1000).toFixed(2), 72, statTop);
  ctx.fillStyle = "#ff2d55";
  ctx.font = "800 34px -apple-system, 'Segoe UI', sans-serif";
  ctx.fillText("KM", 72 + ctx.measureText("").width + measure(ctx, (t.dist / 1000).toFixed(2), "italic 800 150px -apple-system, 'Segoe UI', sans-serif") + 24, statTop);

  const cols = [
    [fmtDur(t.dur), "SÜRE"],
    [String(Math.round(t.avg)), "ORT KM/H"],
    [String(Math.round(t.max)), "MAX KM/H"],
    [String(t.finds.length), "YENİ KEŞİF"],
  ];
  const colW = (W - 144) / 4;
  cols.forEach((c, i) => {
    const cx = 72 + i * colW;
    ctx.fillStyle = "#e9eaec";
    ctx.font = "800 56px -apple-system, 'Segoe UI', sans-serif";
    ctx.fillText(c[0], cx, statTop + 120);
    ctx.fillStyle = "#9aa0a8";
    ctx.font = "600 22px -apple-system, 'Segoe UI', sans-serif";
    ctx.fillText(c[1], cx, statTop + 158);
  });

  // alt bant
  ctx.fillStyle = "#5f656e";
  ctx.font = "600 24px -apple-system, 'Segoe UI', sans-serif";
  ctx.fillText("DRIVE · DISCOVER · REPEAT", 72, H - 60);
  ctx.fillStyle = "#e4002b";
  ctx.fillRect(72, H - 44, W - 144, 4);

  const a = document.createElement("a");
  const d = new Date(t.date);
  a.download = `veloce-${d.toISOString().slice(0, 10)}-${(t.dist / 1000).toFixed(1)}km.png`;
  a.href = cv.toDataURL("image/png");
  a.click();
  toast('<span class="t-emoji">📸</span><span>PNG kaydedildi</span>');
}
function measure(ctx, text, font) {
  const prev = ctx.font; ctx.font = font;
  const w = ctx.measureText(text).width; ctx.font = prev; return w;
}
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ============================================================
   TRIPS SHEET
   ============================================================ */
function renderTrips() {
  const list = $("trips-list");
  if (!trips.length) {
    list.innerHTML = '<div class="trips-empty">Henüz sürüş yok.<br>START DRIVING ile başla!</div>';
    return;
  }
  list.innerHTML = "";
  trips.forEach(t => {
    const b = document.createElement("button");
    b.className = "trip-item";
    b.innerHTML = `
      <div>
        <div class="ti-dist">${(t.dist / 1000).toFixed(2)} km</div>
        <div class="ti-date">${new Date(t.date).toLocaleString("tr-TR", { dateStyle: "medium", timeStyle: "short" })}</div>
      </div>
      <div class="ti-meta">${fmtDur(t.dur)}<br>max ${Math.round(t.max)} km/h</div>`;
    b.addEventListener("click", () => {
      AudioFX.click();
      $("trips").classList.add("hidden");
      showSummary(t);
    });
    list.appendChild(b);
  });
}

/* ============================================================
   GARAGE
   ============================================================ */
function openGarage(isEdit) {
  if (isEdit && vehicle) {
    $("v-brand").value = vehicle.brand || "";
    $("v-model").value = vehicle.model || "";
    $("v-year").value = vehicle.year || "";
    $("v-engine").value = vehicle.engine || "";
    $("v-trim").value = vehicle.trim || "";
    $("garage-title").textContent = "Garaj";
    $("garage-sub").textContent = "Araç bilgilerini güncelle.";
    $("garage-save").textContent = "KAYDET";
    $("garage-cancel").classList.remove("hidden");
  }
  $("garage").classList.remove("hidden");
}

function applyVehicleUI() {
  const badge = $("btn-garage");
  badge.innerHTML = brandMark(20) +
    `<span>${[vehicle.brand, vehicle.model].filter(Boolean).join(" ")}</span>`;
  const bk = brandKey();
  if (bk && BRANDS[bk].color && bk !== "audi") {
    // Audi dışı tanınan markalarda vurgu rengini markaya çek
    document.documentElement.style.setProperty("--red", BRANDS[bk].color);
    document.documentElement.style.setProperty("--red-soft", BRANDS[bk].color);
  } else {
    document.documentElement.style.removeProperty("--red");
    document.documentElement.style.removeProperty("--red-soft");
  }
}

/* ============================================================
   BOOT
   ============================================================ */
function boot() {
  // splash
  if (vehicle && brandKey() === "audi") $("splash-brand").innerHTML = audiRingsSVG(30);
  setTimeout(() => {
    $("splash").classList.add("out");
    if (!vehicle) $("garage").classList.remove("hidden");
    else enterApp();
  }, 2100);

  $("vehicle-form").addEventListener("submit", e => {
    e.preventDefault();
    AudioFX.unlock(); AudioFX.click();
    vehicle = {
      brand: $("v-brand").value.trim(),
      model: $("v-model").value.trim(),
      year: $("v-year").value.trim(),
      engine: $("v-engine").value.trim(),
      trim: $("v-trim").value.trim(),
    };
    store.set("vehicle", vehicle);
    $("garage").classList.add("hidden");
    enterApp();
  });
  $("garage-cancel").addEventListener("click", () => {
    $("garage").classList.add("hidden");
  });

  $("btn-start").addEventListener("click", () => { if (!drive.active) startDrive(); });
  $("btn-finish").addEventListener("click", finishDrive);
  $("btn-save-png").addEventListener("click", exportPNG);
  $("btn-summary-close").addEventListener("click", () => {
    AudioFX.click();
    $("summary").classList.add("hidden");
  });
  $("btn-garage").addEventListener("click", () => { AudioFX.click(); openGarage(true); });
  $("btn-trips").addEventListener("click", () => {
    AudioFX.click(); renderTrips(); $("trips").classList.remove("hidden");
  });
  $("trips-backdrop").addEventListener("click", () => $("trips").classList.add("hidden"));

  $("btn-locate").addEventListener("click", () => {
    AudioFX.click();
    navigator.geolocation?.getCurrentPosition(pos => {
      const p = [pos.coords.latitude, pos.coords.longitude];
      map.setView(p, 15);
      if (!meMarker) {
        meMarker = L.marker(p, {
          icon: L.divIcon({ className: "me-marker", html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] })
        }).addTo(map);
      } else meMarker.setLatLng(p);
      checkDiscoveries(p[0], p[1]);
    }, () => toast('<span class="t-emoji">📍</span><span>Konum alınamadı</span>'));
  });

  $("btn-sound").addEventListener("click", () => {
    soundOn = !soundOn;
    store.set("sound", soundOn);
    $("ic-sound-on").classList.toggle("hidden", !soundOn);
    $("ic-sound-off").classList.toggle("hidden", soundOn);
    if (soundOn) { AudioFX.unlock(); AudioFX.click(); }
  });
  $("ic-sound-on").classList.toggle("hidden", !soundOn);
  $("ic-sound-off").classList.toggle("hidden", soundOn);

  // wake lock görünürlükte tekrar al
  document.addEventListener("visibilitychange", async () => {
    if (drive.active && document.visibilityState === "visible" && !drive.wakeLock) {
      try { drive.wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
    }
  });

  // PWA service worker
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

let appEntered = false;
function enterApp() {
  if (appEntered) { applyVehicleUI(); return; }
  appEntered = true;
  $("main").classList.remove("hidden");
  applyVehicleUI();
  initMap();
  updateChips();
}

document.addEventListener("DOMContentLoaded", boot);
