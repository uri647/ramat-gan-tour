import * as C from './core.js';

// ================= storage =================
const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('street-tour', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('kv', mode); const s = t.objectStore('kv'); const r = fn(s); t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); }); };
  return { get: (k) => tx('readonly', (s) => s.get(k)), set: (k, v) => tx('readwrite', (s) => s.put(v, k)), del: (k) => tx('readwrite', (s) => s.delete(k)) };
})();
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ================= state =================
const $ = (id) => document.getElementById(id);
const DEFAULT_WA = `מה נשמע, דיברנו כעת..
אוריאל אלחייאני
מקדם רישוי ברמת גן ובתל אביב
היתר בנייה, טופס 4, אישור תחילת עבודות, הגא כיבוי אש וכל מה שבדרך
עובד ישירות מול כל הגורמים, מהר ובלי עיכובים.

טלפון: 0559382109`;
const settings = Object.assign({ city: 'רמת גן', voice: true, sim: false, simSpeed: 1, headingUp: true, waText: DEFAULT_WA, homeAddr: 'לוחמי הגטו 2, פתח תקווה' }, ls.get('st:settings', {}));
const saveSettings = () => ls.set('st:settings', settings);
const S = {
  g: null, cov: null, matcher: null, progress: null,
  mode: 'idle', // idle | cover | toPoint
  target: null, // {node, lat, lon, label} for toPoint
  steps: [], maneuvers: [], lastEdge: -1, lastReplan: 0,
  watchId: null, wakeLock: null, follow: true, lastFix: null, lastLL: null,
  announced: {}, simTimer: null, projects: [], offGraph: false,
};
window.__S = S; // debug handle
setTimeout(() => { window.__onFix = onFix; }, 0);
const today = () => new Date().toISOString().slice(0, 10);
const progKey = () => 'st:prog:' + settings.city;

function loadProgress() {
  S.progress = Object.assign({ covered: [], skipped: [], pause: null, days: {} }, ls.get(progKey(), {}));
  S.cov = new C.Coverage(S.g);
  // a street driven while another area was selected counts here too (same street ids)
  const keys = new Set(S.progress.covered);
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('st:prog:') && k !== progKey()) for (const x of (ls.get(k, {}).covered || [])) keys.add(x); } } catch {}
  S.cov.loadKeys([...keys]);
  const sk = new Set(S.progress.skipped);
  for (const e of S.g.edges) e.skip = sk.has(e.key);
  S.matcher = new C.Matcher(S.g, S.cov);
  S.hoods = computeHoods(); restoreFocus();
}
let saveT = null;
function saveProgress(now) {
  clearTimeout(saveT);
  const doSave = () => {
    S.progress.covered = S.cov.keys();
    S.progress.skipped = S.g.edges.filter((e) => e.skip).map((e) => e.key);
    ls.set(progKey(), S.progress);
  };
  if (now) doSave(); else saveT = setTimeout(doSave, 1500);
}
function dayStats() { const d = S.progress.days[today()] || (S.progress.days[today()] = { m: 0, streets: 0, projects: 0 }); return d; }

// ================= data loading =================
const HW = '^(trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|road)$';
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function overpass(q, status, timeoutMs = 90000) {
  let lastErr;
  for (const url of OVERPASS) {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
    try {
      status && status(`מוריד נתונים… (${new URL(url).host})`);
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: c.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { lastErr = e.name === 'AbortError' ? new Error('השרת לא ענה בזמן') : e; }
    finally { clearTimeout(t); }
  }
  throw lastErr;
}
// street data baked into the site at build time (no external server needed)
async function prebuiltList() { try { return await (await fetch('data/cities.json', { cache: 'no-cache' })).json(); } catch { return {}; } }
async function newerPrebuilt(city, cached) {
  try {
    const m = await prebuiltList(); const f = m[city]; if (!f) return null;
    const v = await (await fetch('data/versions.json', { cache: 'no-cache' })).json();
    if (!v[f] || (cached && cached.builtAt === v[f])) return null;
    const d = await (await fetch('data/' + f, { cache: 'no-cache' })).json();
    await idb.set('graph:' + city, d);
    return d;
  } catch { return null; }
}
async function loadPrebuilt(city) {
  try {
    const m = await prebuiltList();
    if (!m[city]) return null;
    const d = await (await fetch('data/' + m[city])).json();
    const g = C.deserializeGraph(d);
    await idb.set('graph:' + city, d);
    return g;
  } catch { return null; }
}
async function downloadCity(city, status) {
  const esc = city.replace(/"/g, '\\"');
  const q1 = `[out:json][timeout:120];area["boundary"="administrative"]["name"="${esc}"]->.a;way(area.a)["highway"~"${HW}"]["access"!~"^(no|private)$"]["motor_vehicle"!~"^(no|private)$"]["area"!="yes"];out ids bb;`;
  status('מחפש את גבולות העיר…');
  const r1 = await overpass(q1, status, 60000);
  const ways = r1.elements.filter((e) => e.type === 'way');
  if (!ways.length) throw new Error(`לא נמצאה עיר בשם "${city}" במפה`);
  const req = new Set(ways.map((w) => w.id));
  let s = 90, w = 180, n = -90, e = -180;
  for (const x of ways) if (x.bounds) { s = Math.min(s, x.bounds.minlat); w = Math.min(w, x.bounds.minlon); n = Math.max(n, x.bounds.maxlat); e = Math.max(e, x.bounds.maxlon); }
  const B = 0.006;
  status(`נמצאו ${ways.length} רחובות. מוריד את המפה…`);
  const q2 = `[out:json][timeout:180];way(${s - B},${w - B},${n + B},${e + B})["highway"~"${HW}"]["access"!~"^(no|private)$"]["area"!="yes"];(._;>;);out body qt;`;
  const r2 = await overpass(q2, status, 150000);
  status('בונה את רשת הרחובות…');
  await new Promise((r) => setTimeout(r, 30));
  const g = C.buildGraph(r2.elements, req);
  await idb.set('graph:' + city, C.serializeGraph(g));
  return g;
}

// ================= UI helpers =================
function show(id) { for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== id); }
function toast(msg, ms = 2600) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms); }
const km = (m) => (m / 1000).toFixed(m < 10000 ? 1 : 0);
const fmtDist = (m) => m >= 1000 ? `${(m / 1000).toFixed(1)} ק״מ` : `${Math.max(10, Math.round(m / 10) * 10)} מ׳`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function nameOf(e) { return e.name || 'רחוב ללא שם'; }
function pointLabel(p) { return p ? p.label : ''; }

// ================= home =================
function renderHome() {
  const g = S.g, done = S.cov.coveredLen(), total = g.totalReqLen, pct = total ? Math.floor(done / total * 100) : 0;
  $('homeTitle').textContent = 'סיור ' + settings.city;
  $('pctText').textContent = pct + '%';
  $('ringArc').setAttribute('stroke-dasharray', `${(pct / 100 * 314).toFixed(0)} 314`);
  const coveredStreets = g.reqEdges.filter((e) => S.cov.covered[e.id]).length;
  $('doneText').innerHTML = `${km(done)} ק״מ <span class="muted small">· ${coveredStreets} קטעים</span>`;
  const daysWithKm = Object.values(S.progress.days).filter((d) => d.m > 2000);
  const avg = daysWithKm.length ? daysWithKm.reduce((s, d) => s + d.m, 0) / daysWithKm.length : 35000;
  const left = total - done, days = Math.max(1, Math.ceil(left * 1.4 / avg));
  $('leftText').innerHTML = `${km(left)} ק״מ <span class="muted small">· כ־${days} ימים</span>`;
  $('projCount').textContent = `${S.projects.length} פרויקטים`;
  const d = S.progress.days[today()];
  $('todayText').textContent = d && d.m > 0 ? `${km(d.m)} ק״מ · ${d.streets} קטעי רחוב חדשים · ${d.projects} פרויקטים` : 'עוד לא נסעת היום';
  const p = S.progress.pause;
  $('pauseLine').textContent = [p ? `עצרת ב${p.label}` : '', S.focus ? `מתמקד ב${S.focus.name}` : ''].filter(Boolean).join(' · ');
  $('resumeLabel').textContent = p ? 'המשך סיור' : (done > 0 ? 'המשך סיור' : 'התחל סיור');
  $('nearestBtn').classList.toggle('hidden', !p && !S.focus);
}

// ================= map =================
let map, edgeLines = [], planLine, meMarker, projLayer, flagMarker;
const COLORS = { todo: '#A3ADBD', done: '#16A34A', skip: '#F87171', plan: '#2563EB', toPoint: '#7C3AED' };
function initMap() {
  if (map) { setTimeout(() => map.invalidateSize(), 50); return; }
  map = L.map('map', { zoomControl: false, attributionControl: true, preferCanvas: true, rotate: true, rotateControl: false, touchRotate: false, shiftKeyRotate: false, pitchDrag: false, bearing: 0 });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', className: 'base-tiles', updateWhenIdle: false, updateInterval: 150, keepBuffer: 6 }).addTo(map);
  const renderer = L.canvas({ padding: 0.5 });
  edgeLines = [];
  for (const e of S.g.reqEdges) {
    edgeLines[e.id] = L.polyline(e.ll, { renderer, weight: 5, color: COLORS.todo, opacity: 0.9, interactive: false });
    edgeLines[e.id].addTo(map);
    styleEdge(e.id);
  }
  planLine = L.polyline([], { renderer, weight: 8, color: COLORS.plan, opacity: 0.85, interactive: false }).addTo(map);
  window.__map = map; window.__plan = planLine;
  projLayer = L.layerGroup().addTo(map);
  renderProjMarkers();
  const b = L.latLngBounds(S.g.reqEdges.map((e) => e.ll[0]));
  map.fitBounds(b);
  map.on('dragstart', () => { S.follow = false; });
  // a pinch or wheel zoom by the user stops following, so the map does not jump back
  const el = map.getContainer();
  el.addEventListener('touchstart', (ev) => { if (ev.touches.length > 1) { S.follow = false; updateAreaHere(); } }, { passive: true });
  el.addEventListener('wheel', () => { S.follow = false; }, { passive: true });
  map.on('zoomend', () => { if (!S.follow) updateAreaHere(); });
  map.on('moveend zoomend', () => { if (!S.follow && S.g) refreshVisibleEdges(); updateAreaHere(); });
  map.on('zoomend', updateHoodLayer);
  setTimeout(buildHoodLayer, 0);
  map.on('click', onMapTap);
  setTimeout(() => map.invalidateSize(), 50);
}
function styleEdge(id) {
  const l = edgeLines[id]; if (!l) return;
  const e = S.g.edges[id];
  const out = S.focus && !S.focus.ids.has(id);
  const op = out ? 0.28 : 0.9, w = out ? 3 : 5;
  if (S.cov.covered[id]) l.setStyle({ color: COLORS.done, weight: w, dashArray: null, opacity: op });
  else if (e.skip) l.setStyle({ color: COLORS.skip, weight: w - 1, dashArray: '6 6', opacity: op });
  else l.setStyle({ color: COLORS.todo, weight: w, dashArray: null, opacity: op });
}
function renderProjMarkers() {
  if (!projLayer) return;
  projLayer.clearLayers();
  S.projects.forEach((p) => {
    L.circleMarker([p.lat, p.lon], { radius: 11, color: statusOf(p).id === 'new' ? '#fff' : statusOf(p).color, weight: 4, fillColor: '#F59E0B', fillOpacity: statusOf(p).id === 'irrelevant' ? 0.35 : 1 })
      .on('click', (ev) => { L.DomEvent.stopPropagation(ev); showProjCard(p.id); }).addTo(projLayer);
  });
}
function setFlag(p) {
  if (flagMarker) { flagMarker.remove(); flagMarker = null; }
  if (!p || !map) return;
  flagMarker = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', iconSize: [26, 40], iconAnchor: [2, 38], html: '<svg width="26" height="40" viewBox="0 0 26 40"><line x1="2" y1="2" x2="2" y2="38" stroke="#0F172A" stroke-width="3" stroke-linecap="round"/><path d="M3 3 L24 10 L3 17 Z" fill="#DC2626"/></svg>' }), interactive: false }).addTo(map);
}
// ================= smooth driving view (Waze-like) =================
// GPS gives one position per second; we glide the marker between fixes on the road,
// ease the map rotation, and move the map with cheap CSS transforms every frame.
const A = { from: null, to: null, t0: 0, dur: 1000, disp: null, hdg: null, tgtHdg: null, lastFixT: 0, raf: 0, last: 0, dirty: false, lastEnd: 0, visC: null, visT: 0, el: null };
function setTarget(x, y, hdgDeg) {
  const now = performance.now();
  const dur = A.lastFixT ? Math.max(250, Math.min(1600, now - A.lastFixT)) : 0;
  A.lastFixT = now;
  if (!A.disp || Math.hypot(x - A.disp[0], y - A.disp[1]) > 150) { A.disp = [x, y]; A.from = [x, y]; A.jump = true; }
  else A.from = A.disp.slice();
  A.to = [x, y]; A.t0 = now; A.dur = dur || 1;
  if (hdgDeg != null && !isNaN(hdgDeg)) A.tgtHdg = hdgDeg;
  if (!A.raf) { A.last = now; A.raf = requestAnimationFrame(frame); }
}
function stopAnim() { if (A.raf) cancelAnimationFrame(A.raf); A.raf = 0; A.disp = null; A.lastFixT = 0; A.hdg = null; A.tgtHdg = null; }
function frame(now) {
  A.raf = requestAnimationFrame(frame);
  if (!map || !A.to) return;
  const dt = Math.min(100, now - A.last); A.last = now;
  const g = S.g;
  // position: linear glide from the previous displayed point to the new fix
  const t = Math.min(1, (now - A.t0) / A.dur);
  A.disp = [A.from[0] + (A.to[0] - A.from[0]) * t, A.from[1] + (A.to[1] - A.from[1]) * t];
  // heading: exponential ease along the shortest arc
  if (A.tgtHdg != null) {
    if (A.hdg == null) A.hdg = A.tgtHdg;
    const d = ((A.tgtHdg - A.hdg + 540) % 360) - 180;
    A.hdg = (A.hdg + d * (1 - Math.exp(-dt / 220)) + 360) % 360;
  }
  const ll = g.proj.toLL(A.disp[0], A.disp[1]);
  // rotation
  if (settings.headingUp && S.follow && A.hdg != null) {
    const want = (360 - A.hdg) % 360, cur = map.getBearing();
    if (Math.abs(((want - cur + 540) % 360) - 180) > 0.05) map.setBearing(want);
  } else if (!settings.headingUp && map.getBearing() !== 0) map.setBearing(0);
  // marker
  if (!meMarker) {
    const html = '<div class="me-wrap"><div class="me-marker"><div class="halo"></div><div class="arrow"></div><div class="dot"></div></div><div class="me-street"></div></div>';
    meMarker = L.marker(ll, { icon: L.divIcon({ className: '', iconSize: [30, 30], iconAnchor: [15, 15], html }), interactive: false, zIndexOffset: 1000 }).addTo(map);
    A.el = null;
  } else meMarker.setLatLng(ll);
  if (!A.el) { const root = meMarker.getElement(); A.el = root && root.querySelector('.me-marker'); A.lbl = root && root.querySelector('.me-street'); }
  if (A.lbl) { const m = S.matcher && S.matcher.last; const nm = m && m.d < 30 ? (g.edges[m.e].name || '') : ''; if (A.lbl.textContent !== nm) A.lbl.textContent = nm; }
  if (A.el) {
    A.el.style.transform = `rotate(${((A.hdg ?? 0) + map.getBearing()) % 360}deg)`;
    A.el.classList.toggle('nohdg', A.hdg == null);
  }
  // camera follow: keep the driver at a fixed screen point (lower part when heading-up)
  if (S.follow) {
    const size = map.getSize();
    const panelTop = (document.querySelector('.nav-panel')?.getBoundingClientRect().top) || size.y;
    const want = L.point(size.x / 2, settings.headingUp ? panelTop * 0.74 : panelTop * 0.5);
    if (A.jump) { map.setView(ll, Math.max(map.getZoom(), 16), { animate: false }); A.jump = false; }
    const cp = map.latLngToContainerPoint(ll), off = cp.subtract(want);
    if (Math.abs(off.x) > 400 || Math.abs(off.y) > 400) map.setView(ll, map.getZoom(), { animate: false });
    else if (Math.abs(off.x) > 0.15 || Math.abs(off.y) > 0.15) { map._rawPanBy(off); map.fire('move'); A.dirty = true; }
  }
  // let tiles / street lines refresh a few times per second, not every frame
  if (A.dirty && now - A.lastEnd > 450) { A.dirty = false; A.lastEnd = now; map.fire('moveend'); }
  // only draw streets near the driver (keeps redraws cheap on the phone)
  if (S.follow && (!A.visC || now - A.visT > 4000 || Math.hypot(A.disp[0] - A.visC[0], A.disp[1] - A.visC[1]) > 250)) refreshVisibleEdges();
}
function refreshVisibleEdges() {
  // around the center of what is on screen; radius covers the whole (rotated) view
  const c = map.getCenter(), b = map.getBounds();
  A.visC = S.g.proj.toXY(c.lat, c.lng); A.visT = performance.now();
  const [nx, ny] = S.g.proj.toXY(b.getNorth(), b.getEast());
  const R = Math.max(1600, Math.hypot(nx - A.visC[0], ny - A.visC[1]) * 1.3);
  for (const e of S.g.reqEdges) {
    const l = edgeLines[e.id]; if (!l) continue;
    const p = e.pts[0], q = e.pts[e.pts.length - 1];
    const near = Math.min(Math.hypot(p[0] - A.visC[0], p[1] - A.visC[1]), Math.hypot(q[0] - A.visC[0], q[1] - A.visC[1])) < R;
    if (near && !map.hasLayer(l)) l.addTo(map); else if (!near && map.hasLayer(l)) l.remove();
  }
}
// heading for the driver: road direction when on a street, else GPS / movement
function driveHeading(m, fallback) {
  if (m && m.segDir != null && m.fwd != null) {
    let h = 90 - m.segDir * 180 / Math.PI; if (!m.fwd) h += 180;
    return (h % 360 + 360) % 360;
  }
  return fallback;
}
function updateMe(lat, lon, headingDeg) { // compatibility: place marker at a raw position
  const [x, y] = S.g.proj.toXY(lat, lon); setTarget(x, y, headingDeg);
}

function renderOrient() {
  $('orientBtn').classList.toggle('on', !!settings.headingUp);
  $('orientIcon').innerHTML = settings.headingUp
    ? '<path d="M12 3l6 16-6-4-6 4z" fill="#2563EB" stroke="#2563EB"/>'
    : '<path d="M12 3l5 9h-10z" fill="#DC2626" stroke="#DC2626"/><path d="M7 12h10l-5 9z" fill="none"/><text x="12" y="23" font-size="0"></text>';
}

// ================= contacts: call / WhatsApp / save =================
function waNumber(phone) {
  let d = String(phone || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = '972' + d.slice(1);
  return d;
}
function contactRow(c, ci) {
  const tel = String(c.phone || '').replace(/[^\d+]/g, '');
  return `<div class="c-row"><span class="col"><span>${esc(c.role || '')}${c.name ? ' · ' + esc(c.name) : ''}</span>${tel ? `<span class="muted small" dir="ltr" style="text-align:right">${esc(c.phone)}</span>` : ''}</span><span class="c-actions">
    ${tel ? `<a class="c-btn call" href="tel:${esc(tel)}" aria-label="התקשר">📞</a><a class="c-btn wa" href="https://wa.me/${esc(waNumber(tel))}?text=${encodeURIComponent(settings.waText || '')}" target="_blank" rel="noopener" aria-label="וואטסאפ">WhatsApp</a>` : ''}
    <button type="button" class="c-btn" data-act="vcf1" data-ci="${ci}">שמור</button></span></div>`;
}

// ================= project card on the map =================
let pcId = null;
function showProjCard(id) {
  const p = S.projects.find((x) => x.id === id); if (!p) return;
  pcId = id; hideStreetCard();
  $('pcAddr').textContent = p.address || '';
  $('pcInfo').textContent = [p.stage, new Date(p.created).toLocaleDateString('he-IL'), p.note].filter(Boolean).join(' · ');
  const ph = $('pcPhoto');
  if (p.photos && p.photos.length) { ph.src = p.photos[0]; ph.classList.remove('hidden'); } else ph.classList.add('hidden');
  $('pcContacts').innerHTML = (p.contacts || []).map(contactRow).join('') || '<span class="muted small">אין אנשי קשר. אפשר להוסיף בעריכה</span>';
  $('pcStatus').innerHTML = STATUSES.map((x) => `<button type="button" class="schip ${x.id === statusOf(p).id ? 'on' : ''}" data-s="${x.id}" style="--c:${x.color}">${x.label}</button>`).join('');
  $('pcWaze').href = `https://waze.com/ul?ll=${p.lat},${p.lon}&navigate=yes`;
  $('projCard').classList.remove('hidden');
}
function hideProjCard() { $('projCard').classList.add('hidden'); pcId = null; }
$('pcClose').addEventListener('click', hideProjCard);
$('pcAddr').addEventListener('click', () => { const id = pcId; hideProjCard(); openDetail(id); });
$('pcStatus').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-s]'); if (!b) return; const p = S.projects.find((x) => x.id === pcId); if (!p) return;
  p.status = b.dataset.s; p.statusAt = new Date().toISOString(); await saveProjects(); renderProjMarkers(); showProjCard(p.id);
});
$('pcPhoto').addEventListener('click', () => { const p = S.projects.find((x) => x.id === pcId); if (p) openViewer(p.photos, 0); });
$('pcContacts').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-act="vcf1"]'); if (!b) return;
  const p = S.projects.find((x) => x.id === pcId); if (p) openVcard(p, [p.contacts[+b.dataset.ci]]);
});
$('pcEdit').addEventListener('click', () => {
  const i = S.projects.findIndex((x) => x.id === pcId); if (i < 0) return;
  hideProjCard();
  draft = JSON.parse(JSON.stringify(S.projects[i])); if (!draft.contacts.length) draft.contacts.push({ role: 'קבלן', name: '', phone: '' });
  $('pjAddress').value = draft.address; $('pjNote').value = draft.note || ''; renderDraft();
  $('pjSavedPill').classList.add('hidden'); $('projectSheet').classList.remove('hidden'); S.editIndex = i;
});

// ================= automatic area switch =================
async function maybeSwitchArea(lat, lon) {
  if (S.switching || (S.lastAreaTry && Date.now() - S.lastAreaTry < 60000)) return;
  // only when clearly outside the current area's own streets
  { const [cx, cy] = S.g.proj.toXY(lat, lon); if (C.nearestReqDistance(S.g, cx, cy, 1000) < 400) return; }
  S.switching = true; S.lastAreaTry = Date.now();
  try {
    const m = await prebuiltList();
    // smaller areas first (Kfar Ganim before Petah Tikva) would be confusing: prefer whole cities
    const cities = Object.keys(m).filter((c) => c !== settings.city).sort((a, b) => a.includes('(') - b.includes('('));
    for (const city of cities) {
      let d = null; try { d = await idb.get('graph:' + city); } catch {}
      if (!d) { try { d = await (await fetch('data/' + m[city])).json(); await idb.set('graph:' + city, d); } catch { continue; } }
      const g2 = C.deserializeGraph(d); const [x2, y2] = g2.proj.toXY(lat, lon);
      if (C.nearestReqDistance(g2, x2, y2, 240) < 60) { // inside that area's own streets, not its access roads
        saveProgress(true); stopNav();
        await openArea(city);
        toast(`עברתי לאזור ${city}`, 3500);
        startNav('cover');
        return;
      }
    }
  } finally { S.switching = false; }
}

// ================= neighbourhood focus =================
function computeHoods() {
  const g = S.g, places = (g.places || []).map((p) => { const [x, y] = g.proj.toXY(p.lat, p.lon); return { name: p.name, x, y, ids: new Set() }; });
  if (!places.length) return [];
  for (const e of g.reqEdges) {
    const [mx, my] = e.pts[Math.floor(e.pts.length / 2)];
    let best = null, bd = Infinity;
    for (const p of places) { const d = Math.hypot(p.x - mx, p.y - my); if (d < bd) { bd = d; best = p; } }
    if (best && bd < 2500) best.ids.add(e.id);
  }
  return places.filter((p) => p.ids.size >= 5).sort((a, b) => a.name.localeCompare(b.name, 'he'));
}
function viewPolygon() {
  const sz = map.getSize(), top = $('banner').getBoundingClientRect().bottom, bottom = document.querySelector('.nav-panel').getBoundingClientRect().top;
  return [[0, top], [sz.x, top], [sz.x, bottom], [0, bottom]].map(([x, y]) => { const ll = map.containerPointToLatLng([x, y]); return [ll.lat, ll.lng]; });
}
function idsInPolygon(poly) {
  const g = S.g, P = poly.map(([la, lo]) => g.proj.toXY(la, lo)), ids = new Set();
  const inside = (x, y) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, yi] = P[i], [xj, yj] = P[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
  for (const e of g.reqEdges) { const [mx, my] = e.pts[Math.floor(e.pts.length / 2)]; if (inside(mx, my)) ids.add(e.id); }
  return ids;
}
function setFocus(f, silent) {
  S.focus = f && f.ids && f.ids.size ? f : null; S.focusDoneSaid = false;
  S.progress.focus = S.focus ? { type: S.focus.type, name: S.focus.name, poly: S.focus.poly || null } : null;
  saveProgress(true);
  if (map) for (const e of S.g.reqEdges) styleEdge(e.id);
  renderNavStats(); $('areasBtn').classList.toggle('on', !!S.focus); buildHoodLayer();
  if (S.mode !== 'idle') { S.lastEdge = -1; replan(); updateInstruction(); }
  if (!silent) toast(S.focus ? `מתמקד ב${S.focus.name}: ${focusPct(S.focus.ids)}% כבר נסעת` : 'חזרה לכל העיר');
}
function restoreFocus() {
  const f = S.progress.focus; S.focus = null; if (!f) return;
  if (f.type === 'hood') { const h = (S.hoods || []).find((x) => x.name === f.name); if (h) S.focus = { type: 'hood', name: h.name, ids: h.ids }; }
  else if (f.type === 'view' && f.poly) S.focus = { type: 'view', name: f.name || 'אזור שבחרת', poly: f.poly, ids: idsInPolygon(f.poly) };
}
function openAreas() {
  const cur = S.focus ? S.focus.name : null;
  $('hoodList').innerHTML = (S.hoods || []).map((h, i) => `<button class="area-item ${cur === h.name ? 'on' : ''}" data-hood="${i}"><b>${esc(h.name)}</b><span class="hood-pct">${focusPct(h.ids)}%</span></button>`).join('') || '<span class="muted small">אין שמות שכונות במפה לאזור הזה. אפשר להשתמש ב"האזור שמוצג על המסך"</span>';
  document.querySelector('[data-focus="all"]').classList.toggle('on', !S.focus);
  document.querySelector('[data-focus="view"]').classList.toggle('on', !!S.focus && S.focus.type === 'view');
  $('areaSheet').classList.remove('hidden');
}
$('areasBtn').addEventListener('click', openAreas);
$('asClose').addEventListener('click', () => $('areaSheet').classList.add('hidden'));
$('areaSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'areaSheet') { $('areaSheet').classList.add('hidden'); return; }
  const b = ev.target.closest('.area-item'); if (!b) return;
  $('areaSheet').classList.add('hidden');
  if (b.dataset.focus === 'all') setFocus(null);
  else if (b.dataset.focus === 'view') {
    // pick mode: zoom out, let the user move the map, then tap the 🎯 button
    S.follow = false; map.setZoom(Math.min(map.getZoom(), 14));
    setTimeout(updateAreaHere, 400);
    toast('הזז והקטן את המפה לאזור שרוצים, ואז לחץ "עבוד על האזור הזה"', 4500);
  } else { const h = S.hoods[+b.dataset.hood]; setFocus({ type: 'hood', name: h.name, ids: h.ids }); }
});

$('focusChip').addEventListener('click', () => setFocus(null));
// when far from the chosen neighbourhood, ask once per drive
function checkFocusDistance(x, y) {
  if (!S.focus || S.focusAsked) return; S.focusAsked = true;
  let bd = Infinity; for (const id of S.focus.ids) { const p = S.g.edges[id].pts[0]; bd = Math.min(bd, Math.hypot(p[0] - x, p[1] - y)); }
  if (bd < 700) return;
  $('faText').textContent = `אתה במרחק ${fmtDist(bd)} מ${S.focus.name}. במה להתמקד?`;
  $('focusAsk').classList.remove('hidden');
}
$('faHere').addEventListener('click', () => {
  $('focusAsk').classList.add('hidden');
  if (!S.lastFix) return;
  // the neighbourhood you are in, or ~800 m around you
  const [x, y] = [S.lastFix.x, S.lastFix.y];
  let hood = null, bd = Infinity;
  for (const h of S.hoods || []) for (const id of h.ids) { const p = S.g.edges[id].pts[0]; const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; hood = h; } }
  if (hood && bd < 250) setFocus({ type: 'hood', name: hood.name, ids: hood.ids });
  else {
    const R = 800, ids = new Set(); for (const e of S.g.reqEdges) { const p = e.pts[Math.floor(e.pts.length / 2)]; if (Math.hypot(p[0] - x, p[1] - y) < R) ids.add(e.id); }
    const ll = S.g.proj.toLL(x, y), dl = R / 110540, dn = R / (111320 * Math.cos(ll[0] * Math.PI / 180));
    setFocus({ type: 'view', name: 'אזור שבחרת', poly: [[ll[0] + dl, ll[1] - dn], [ll[0] + dl, ll[1] + dn], [ll[0] - dl, ll[1] + dn], [ll[0] - dl, ll[1] - dn]], ids });
  }
});
$('faAll').addEventListener('click', () => { $('focusAsk').classList.add('hidden'); setFocus(null); });
$('faKeep').addEventListener('click', () => $('focusAsk').classList.add('hidden'));

function updateAreaHere() {
  const show = map && !S.follow && map.getZoom() <= 15 && !$('nav').classList.contains('hidden');
  $('areaHereBtn').classList.toggle('hidden', !show);
}
$('areaHereBtn').addEventListener('click', () => {
  const poly = viewPolygon(), ids = idsInPolygon(poly);
  if (!ids.size) { toast('אין רחובות באזור שעל המסך'); return; }
  setFocus({ type: 'view', name: 'אזור שבחרת', poly, ids });
  S.follow = true; A.jump = true; updateAreaHere();
});

// ================= neighbourhoods on the zoomed-out map =================
let hoodLayer = null;
function hull(pts) {
  const P = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (P.length < 3) return P;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of P) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = P.length - 1; i >= 0; i--) { const p = P[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
const HOOD_COLORS = ['#2563EB', '#D97706', '#7C3AED', '#0891B2', '#DB2777', '#16A34A', '#9333EA', '#EA580C'];
function buildHoodLayer() {
  if (hoodLayer) { hoodLayer.remove(); hoodLayer = null; }
  if (!map || !(S.hoods || []).length) return;
  hoodLayer = L.layerGroup();
  const g = S.g;
  S.hoods.forEach((h, idx) => {
    const pts = []; let sx = 0, sy = 0;
    for (const id of h.ids) { const e = g.edges[id]; const m = e.pts[Math.floor(e.pts.length / 2)]; pts.push(m); sx += m[0]; sy += m[1]; }
    if (pts.length < 3) return;
    const ring = hull(pts).map(([x, y]) => g.proj.toLL(x, y));
    const color = HOOD_COLORS[idx % HOOD_COLORS.length];
    const pct = focusPct(h.ids), on = S.focus && S.focus.name === h.name;
    const pick = (ev) => { if (ev) L.DomEvent.stopPropagation(ev); setFocus({ type: 'hood', name: h.name, ids: h.ids }); S.follow = true; A.jump = true; updateAreaHere(); };
    L.polygon(ring, { color, weight: on ? 4 : 2, opacity: 0.9, fillColor: color, fillOpacity: on ? 0.16 : 0.07, dashArray: on ? null : '6 5' }).on('click', pick).addTo(hoodLayer);
    const c = g.proj.toLL(sx / pts.length, sy / pts.length);
    L.marker(c, { icon: L.divIcon({ className: '', iconSize: null, html: `<div class="hood-label${on ? ' on' : ''}" style="--c:${color}">${esc(h.name)}<span>${pct}%</span></div>` }) }).on('click', pick).addTo(hoodLayer);
  });
  updateHoodLayer();
}
function updateHoodLayer() {
  if (!map || !hoodLayer) return;
  const show = map.getZoom() <= 15;
  if (show && !map.hasLayer(hoodLayer) && Date.now() - (S.hoodBuiltAt || 0) > 30000) { S.hoodBuiltAt = Date.now(); buildHoodLayer(); return; }
  if (show && !map.hasLayer(hoodLayer)) hoodLayer.addTo(map); else if (!show && map.hasLayer(hoodLayer)) hoodLayer.remove();
}

// ================= drive toward home =================
async function getHome() {
  const addr = settings.homeAddr || '';
  if (settings.homeLL && settings.homeLL.addr === addr) return settings.homeLL;
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=il&q=${encodeURIComponent(addr)}`);
  const j = await r.json(); if (!j[0]) throw new Error('not found');
  settings.homeLL = { addr, lat: +j[0].lat, lon: +j[0].lon }; saveSettings();
  return settings.homeLL;
}
async function toggleHome() {
  if (S.homeMode) { S.homeMode = false; renderHomeBtn(); toast('חזרה לסיור רגיל'); S.lastEdge = -1; replan(); updateInstruction(); return; }
  try {
    const h = await getHome();
    const [hx, hy] = S.g.proj.toXY(h.lat, h.lon);
    let node = -1, bd = Infinity;
    S.g.nodes.forEach((n, i) => { if (S.g.out[i].length && S.g.comp[i] === S.g.mainComp) { const d = Math.hypot(n.x - hx, n.y - hy); if (d < bd) { bd = d; node = i; } } });
    S.home = { ...h, x: hx, y: hy, node: bd < 300 ? node : -1 };
    S.homeMode = true; renderHomeBtn();
    toast(S.home.node >= 0 ? 'מכסה רחובות בדרך הביתה' : 'הבית מחוץ לאזור הזה. אכסה רחובות בכיוון, ובסוף תוכל להמשיך עם Waze', 4000);
    S.lastEdge = -1; replan(); updateInstruction();
  } catch { toast('לא מצאתי את כתובת הבית. אפשר לתקן אותה בהגדרות'); }
}
function homeBias() {
  if (!S.homeMode || !S.home) return null;
  const g = S.g, h = S.home;
  return (n) => Math.hypot(g.nodes[n].x - h.x, g.nodes[n].y - h.y) * 1.0;
}
function renderHomeBtn() { $('homeBtn').classList.toggle('on', !!S.homeMode); $('homeBtn').querySelector('path').setAttribute('fill', S.homeMode ? '#2563EB' : 'none'); }

// ================= tap a street to mark it =================
let selLine = null, selEdge = null, scTimer = null;
function onMapTap(ev) {
  const g = S.g, [x, y] = g.proj.toXY(ev.latlng.lat, ev.latlng.lng);
  const z = map.getZoom(), R = z >= 17 ? 25 : z >= 15 ? 50 : 90;
  const c = C.nearEdges(g, x, y, R).filter((m) => g.edges[m.e].req && !g.edges[m.e].unreachable).sort((a, b) => a.d - b.d)[0];
  hideProjCard();
  if (!c) { hideStreetCard(); return; }
  showStreetCard(c.e);
}
function sameStreet(e) { return e.name ? S.g.reqEdges.filter((x) => x.name === e.name) : [e]; }
function showStreetCard(id) {
  const g = S.g, e = g.edges[id]; selEdge = id;
  if (selLine) selLine.remove();
  selLine = L.polyline(e.ll, { weight: 11, color: '#FACC15', opacity: 0.9, interactive: false }).addTo(map);
  const all = sameStreet(e), doneAll = all.every((x) => S.cov.covered[x.id]);
  const done = !!S.cov.covered[id];
  $('scName').textContent = nameOf(e);
  $('scInfo').textContent = `${Math.round(e.len)} מ׳ · ${done ? 'מסומן כנסוע' : 'עוד לא נסעת'}`;
  $('scSeg').textContent = done ? 'בטל סימון' : 'סמן קטע כנסוע';
  $('scAll').textContent = e.name ? (doneAll ? 'בטל את כל הרחוב' : 'סמן את כל הרחוב') : 'סגור';
  $('streetCard').classList.remove('hidden');
  // pause following briefly and bring the chosen street into view above the card
  S.follow = false;
  requestAnimationFrame(() => {
    const mid = e.ll[Math.floor(e.ll.length / 2)], cp = map.latLngToContainerPoint(mid);
    const top = $('banner').getBoundingClientRect().bottom, bottom = $('streetCard').getBoundingClientRect().top;
    const want = L.point(map.getSize().x / 2, (top + bottom) / 2);
    map.panBy(cp.subtract(want), { animate: true, duration: 0.35 });
  });
  clearTimeout(scTimer); scTimer = setTimeout(hideStreetCard, 12000);
}
function hideStreetCard() { if (!$('streetCard').classList.contains('hidden')) { S.follow = true; A.jump = true; } $('streetCard').classList.add('hidden'); if (selLine) { selLine.remove(); selLine = null; } selEdge = null; clearTimeout(scTimer); }
function applyMark(ids, on) {
  const changed = new Set();
  for (const id of ids) {
    if (on && !S.cov.covered[id]) { S.cov.setCovered(id); changed.add(id); for (const t of S.cov.takeTwinNewly()) changed.add(t); const tw = S.g.twins && S.g.twins.get(id); if (tw) for (const t of tw) { S.cov.setCovered(t); changed.add(t); } }
    if (!on && S.cov.covered[id]) for (const t of S.cov.unsetCovered(id)) changed.add(t);
  }
  for (const id of changed) styleEdge(id);
  saveProgress(true); renderNavStats();
  if (S.mode !== 'idle') { S.lastEdge = -1; replan(); updateInstruction(); }
  return changed.size;
}
$('scClose').addEventListener('click', hideStreetCard);
$('scSeg').addEventListener('click', () => {
  if (selEdge == null) return; const on = !S.cov.covered[selEdge];
  applyMark([selEdge], on); toast(on ? 'הקטע סומן כנסוע' : 'הסימון בוטל'); hideStreetCard();
});
$('scAll').addEventListener('click', () => {
  if (selEdge == null) return; const e = S.g.edges[selEdge];
  if (!e.name) { hideStreetCard(); return; }
  const all = sameStreet(e), on = !all.every((x) => S.cov.covered[x.id]);
  applyMark(all.map((x) => x.id), on); toast(on ? `כל ${e.name} סומן כנסוע` : `בוטל הסימון של ${e.name}`); hideStreetCard();
});

// ================= voice =================
let heVoice = null;
function pickVoice() { const vs = speechSynthesis.getVoices(); heVoice = vs.find((v) => /^he|^iw/i.test(v.lang)) || null; }
if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
function say(text) {
  if (!settings.voice || !('speechSynthesis' in window)) return;
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text); u.lang = 'he-IL'; if (heVoice) u.voice = heVoice; u.rate = 1.05; speechSynthesis.speak(u); } catch {}
}
function unlockVoice() { if ('speechSynthesis' in window) { try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch {} } }

// ================= navigation =================
async function startNav(mode) {
  show('nav'); initMap(); unlockVoice();
  S.mode = mode; S.steps = []; S.maneuvers = []; S.lastEdge = -1; S.announced = {}; S.follow = true; S.checkedFar = false; S.offCount = 0; S.focusAsked = false;
  S.matcher = new C.Matcher(S.g, S.cov);
  if (mode === 'toPoint' && S.progress.pause) {
    const p = S.progress.pause;
    const node = S.g.nodes.findIndex((n) => n.osm === p.nodeOsm);
    S.target = node >= 0 ? { node, lat: p.lat, lon: p.lon, label: p.label } : null;
    if (!S.target) S.mode = 'cover';
  } else S.target = null;
  setFlag(S.mode === 'toPoint' ? S.target : null);
  $('areasBtn').classList.toggle('on', !!S.focus);
  $('legendPlan').style.background = S.mode === 'toPoint' ? COLORS.toPoint : COLORS.plan;
  setBanner('gray', '', S.mode === 'toPoint' ? 'מחפש מיקום… אחר כך ננווט לנקודת ההמשך' : 'מחפש מיקום GPS…');
  renderNavStats();
  requestWake();
  if (settings.sim) startSim(); else startGps();
}
function stopNav() {
  if (S.watchId != null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
  if (S.simTimer) { clearInterval(S.simTimer); S.simTimer = null; }
  releaseWake();
  stopAnim();
  S.mode = 'idle';
  try { speechSynthesis.cancel(); } catch {}
}
function startGps() {
  if (!('geolocation' in navigator)) { setBanner('gray', '', 'אין גישה ל-GPS במכשיר הזה'); return; }
  S.watchId = navigator.geolocation.watchPosition((pos) => {
    const c = pos.coords;
    onFix(c.latitude, c.longitude, c.accuracy, (c.heading != null && !isNaN(c.heading) && c.heading >= 0 && (c.speed || 0) > 1.5) ? c.heading : null, c.speed || 0);
  }, (err) => {
    setBanner('gray', '', err.code === 1 ? 'צריך לאשר גישה למיקום בהגדרות הטלפון' : 'אין קליטת GPS כרגע…');
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

function onFix(lat, lon, acc, headingDeg, speed) {
  const g = S.g;
  const [x, y] = g.proj.toXY(lat, lon);
  const prev = S.lastFix;
  if (acc > 60) { updateMe(lat, lon, headingDeg); setBanner('gray', '', 'קליטת GPS חלשה…'); return; }
  const heading = headingDeg != null ? (90 - headingDeg) * Math.PI / 180 : null;
  const prevMatch = S.matcher.last ? { ...S.matcher.last } : null;
  const gapSec = prev ? (Date.now() - prev.t) / 1000 : 0;
  const r = S.matcher.update({ x, y, acc, heading, speed });
  if (prevMatch && r.match && gapSec > 6) fillGap(prevMatch, r.match, gapSec, r);
  S.lastFix = { x, y, t: Date.now() }; S.lastLL = [lat, lon];
  let hdg = headingDeg;
  if (hdg == null && prev && Math.hypot(x - prev.x, y - prev.y) > 4) hdg = 90 - Math.atan2(y - prev.y, x - prev.x) * 180 / Math.PI;
  const mm = r.match;
  if (mm && mm.d < 25) setTarget(mm.qx, mm.qy, driveHeading(mm, hdg)); // glued to the road
  else setTarget(x, y, hdg);

  if (prev && r.match) {
    const d = Math.hypot(x - prev.x, y - prev.y);
    if (d < 80 * (settings.sim ? (settings.simSpeed || 1) : 1)) dayStats().m += d;
  }
  if (r.newly.length) {
    for (const id of r.newly) { styleEdge(id); if (S.g.edges[id].req) dayStats().streets++; }
    saveProgress(); renderNavStats();
  }

  if (!r.match) {
    S.offGraph = true;
    S.offCount = (S.offCount || 0) + 1;
    if (S.offCount >= 2) maybeSwitchArea(lat, lon);
    const tgt = offGraphTarget();
    setBanner('gray', '', tgt ? `אתה מחוץ לאזור הסיור. סע ל${tgt.label}` : 'אתה מחוץ לאזור הסיור');
    showWaze(tgt);
    planLine.setLatLngs([]);
    $('thenChip').classList.add('hidden');
    return;
  }
  if (S.offGraph) { S.offGraph = false; showWaze(null); S.lastEdge = -1; }
  S.offCount = 0;
  checkFocusDistance(x, y);

  if (S.mode === 'toPoint' && S.target) {
    const [tx, ty] = g.proj.toXY(S.target.lat, S.target.lon);
    if (!S.checkedFar) {
      S.checkedFar = true;
      if (Math.hypot(x - tx, y - ty) > 1000) { // far from yesterday's stop: just continue from where you are
        S.mode = 'cover'; S.target = null; setFlag(null); $('legendPlan').style.background = COLORS.plan; S.lastEdge = -1;
        toast('אתה רחוק מנקודת העצירה, ממשיך מהרחוב הקרוב אליך', 3500);
      }
    }
  }
  if (S.mode === 'toPoint' && S.target) {
    const [tx, ty] = g.proj.toXY(S.target.lat, S.target.lon);
    if (Math.hypot(x - tx, y - ty) < 35) {
      S.mode = 'cover'; S.target = null; setFlag(null);
      $('legendPlan').style.background = COLORS.plan;
      say('הגעת לנקודת ההמשך. ממשיכים בסיור'); toast('הגעת לנקודת ההמשך. ממשיכים בסיור');
      S.lastEdge = -1;
    }
  }
  const now = Date.now();
  if (r.match.e !== S.lastEdge || r.newly.length || now - S.lastReplan > 12000 || !S.steps.length) {
    S.lastEdge = r.match.e; replan();
  }
  updateInstruction();
}

// The phone does not give a web app GPS while it is in the background. When we come back
// after a gap, infer the streets driven in between: the shortest legal route from the last
// known point to the current one, if it is plausible for the time that passed.
function fillGap(a, b, gapSec, r) {
  const g = S.g;
  if (a.e === b.e) { if (S.cov.markRange(b.e, a.pos, b.pos)) r.newly.push(b.e); for (const t of S.cov.takeTwinNewly()) r.newly.push(t); return; }
  const ea = g.edges[a.e], eb = g.edges[b.e];
  const [ax, ay] = C.pointOnEdge(g, ea, a.pos), [bx, by] = C.pointOnEdge(g, eb, b.pos);
  const straight = Math.hypot(bx - ax, by - ay);
  if (straight < 40 || gapSec > 20 * 60) return;
  const src = C.sourcesFromMatch(g, a);
  let best = null;
  for (const [node, entryPos, fwd] of [[eb.a, 0, true], [eb.b, eb.len, false]]) {
    if ((fwd && eb.dir < 0) || (!fwd && eb.dir > 0)) continue;
    for (const s0 of src) {
      const p = C.routeToNode(g, [s0], node); if (!p) continue;
      const L = s0.dist + C.pathLength(g, p, 0, p.length) + Math.abs(b.pos - entryPos);
      if (!best || L < best.L) best = { p, L, s0, entryPos };
    }
  }
  if (!best) return;
  // plausibility: not longer than driving at ~90 km/h for the gap, and not a huge detour
  if (best.L > Math.max(400, gapSec * 25) || best.L > straight * 2.2 + 600) return;
  let added = 0;
  const mark = (id, p0, p1) => { if (!S.cov.covered[id]) { if (p0 == null) S.cov.setCovered(id); else S.cov.markRange(id, p0, p1); if (S.cov.covered[id]) { r.newly.push(id); if (g.edges[id].req) added++; } } };
  mark(a.e, a.pos, best.s0.cur.fwd ? ea.len : 0);
  for (const st of best.p) mark(st.e, null);
  mark(b.e, best.entryPos, b.pos);
  dayStats().m += best.L;
  for (const t of S.cov.takeTwinNewly()) r.newly.push(t);
  if (added) toast(`סימנתי ${added} קטעי רחוב שעברת כשהאפליקציה הייתה ברקע`, 3500);
}

function offGraphTarget() {
  if (S.mode === 'toPoint' && S.target) return S.target;
  if (S.homeMode && S.home) return { lat: S.home.lat, lon: S.home.lon, label: 'הבית' };
  // nearest uncovered street (straight-line) to the current position
  if (!S.lastFix) return null;
  let best = null, bd = Infinity;
  for (const e of S.cov.remaining()) {
    const mid = e.pts[Math.floor(e.pts.length / 2)];
    const d = Math.hypot(mid[0] - S.lastFix.x, mid[1] - S.lastFix.y);
    if (d < bd) { bd = d; best = e; }
  }
  if (!best) return null;
  const ll = best.ll[Math.floor(best.ll.length / 2)];
  return { lat: ll[0], lon: ll[1], label: nameOf(best) };
}
function showWaze(t) {
  const b = $('wazeBtn');
  if (!t) { b.classList.add('hidden'); return; }
  b.href = `https://waze.com/ul?ll=${t.lat.toFixed(6)},${t.lon.toFixed(6)}&navigate=yes`;
  b.classList.remove('hidden');
}

function replan() {
  const g = S.g, m = S.matcher.last; if (!m) return;
  S.lastReplan = Date.now();
  const src = C.sourcesFromMatch(g, m);
  if (!src.length) return;
  let rest = [];
  let cur = src[0].cur;
  if (S.mode === 'toPoint' && S.target) {
    // pick the source that gives the shortest route
    let best = null;
    for (const s of src) { const p = C.routeToNode(g, [s], S.target.node); if (p) { const L = C.pathLength(g, p, 0, p.length) + s.dist; if (!best || L < best.L) best = { p, L, s }; } }
    if (best) { rest = best.p; cur = best.s.cur; }
    else { S.mode = 'cover'; S.target = null; setFlag(null); }
  }
  // toward home: once close, just drive home
  if (S.mode === 'cover' && S.homeMode && S.home) {
    const [mx, my] = [m.qx, m.qy];
    const dh = Math.hypot(mx - S.home.x, my - S.home.y);
    if (dh < 60) { S.homeMode = false; renderHomeBtn(); say('הגעת הביתה'); toast('הגעת הביתה'); }
    else if (dh < 400 && S.home.node >= 0) {
      let bestH = null;
      for (const s of src) { const p = C.routeToNode(g, [s], S.home.node); if (p) { const L = s.dist + C.pathLength(g, p, 0, p.length); if (!bestH || L < bestH.L) bestH = { p, L, s }; } }
      if (bestH) {
        S.steps = [bestH.s.cur, ...bestH.p]; S.curPos = m.pos; S.maneuvers = C.buildManeuvers(g, S.steps);
        planLine.setStyle({ color: COLORS.toPoint }); planLine.setLatLngs(C.stepsToLatLngs(g, S.steps, m.pos)); return;
      }
    }
  }
  if (S.mode === 'cover') {
    let best = null;
    for (const s of src) {
      const hb = homeBias(), ab = C.areaBias(g, S.cov);
      const p = C.planAhead(g, S.cov, [s], 2500, 80, hb ? (n) => hb(n) + ab(n) : ab, S.focus ? S.focus.ids : null);
      // score: distance until first new coverage
      let toFirst = s.dist; for (const st of p) { if (st.target) break; toFirst += g.edges[st.e].len; }
      const curUncovered = !S.cov.covered[s.cur.e] && g.edges[s.cur.e].req && !g.edges[s.cur.e].skip;
      if (curUncovered) toFirst = 0;
      if (!best || toFirst < best.toFirst - 1) best = { p, s, toFirst };
    }
    if (best) { rest = best.p; cur = best.s.cur; }
  }
  S.steps = [cur, ...rest];
  S.curPos = m.pos;
  S.maneuvers = C.buildManeuvers(g, S.steps);
  planLine.setStyle({ color: S.mode === 'toPoint' ? COLORS.toPoint : COLORS.plan });
  planLine.setLatLngs(C.stepsToLatLngs(g, S.steps, m.pos));
}

function remainingOnCur() {
  const g = S.g, m = S.matcher.last, c = S.steps[0]; if (!m || !c) return 0;
  const e = g.edges[c.e]; return c.fwd ? e.len - m.pos : m.pos;
}
const ICONS = {
  right: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 20V11a3 3 0 0 1 3-3h7"/><path d="M15 4l4 4-4 4"/></svg>',
  left: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M16 20V11a3 3 0 0 0-3-3H6"/><path d="M9 4L5 8l4 4"/></svg>',
  straight: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20V5"/><path d="M7 10l5-5 5 5"/></svg>',
  uturn: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 20V9a4 4 0 0 1 8 0v4"/><path d="M12 10l4 4 4-4"/></svg>',
  roundabout: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="11" r="4"/><path d="M12 21v-6M16 8l3-3M16 5h3v3"/></svg>',
};
function setBanner(color, distText, text, icon) {
  const b = $('banner'); b.className = 'banner' + (color && color !== 'blue' ? ' ' + color : '');
  $('bannerDist').textContent = distText || '';
  $('bannerText').textContent = text;
  $('bannerIcon').innerHTML = icon ? ICONS[icon] || '' : '';
}
function updateInstruction() {
  const g = S.g;
  const color = S.mode === 'toPoint' ? 'purple' : 'blue';
  if (S.mode === 'cover' && S.steps.length <= 1 && focusRemaining() === 0) {
    setBanner('green', '', S.focus ? `כל הכבוד! סיימת את ${S.focus.name}` : 'כל הכבוד! עברת בכל רחובות העיר'); $('thenChip').classList.add('hidden');
    if (S.focus && !S.focusDoneSaid) { S.focusDoneSaid = true; say(`סיימת את ${S.focus.name}`); }
    return;
  }
  const base = remainingOnCur();
  const man = S.maneuvers[0];
  if (!man) {
    const L = base + C.pathLength(g, S.steps, 1, S.steps.length);
    const e = g.edges[S.steps[0]?.e];
    setBanner(color, fmtDist(L), S.mode === 'toPoint' ? 'המשך ישר לנקודת ההמשך' : `המשך ישר${e && e.name ? ' ב' + e.name : ''}`, 'straight');
    $('thenChip').classList.add('hidden');
    return;
  }
  const dist = base + C.pathLength(g, S.steps, 1, man.stepIndex);
  setBanner(color, fmtDist(dist), man.text, man.icon);
  const next = S.maneuvers[1];
  const chip = $('thenChip');
  if (next && C.pathLength(g, S.steps, man.stepIndex, next.stepIndex) < 400) { chip.textContent = 'אחר כך: ' + next.text; chip.classList.remove('hidden'); }
  else if (S.mode === 'toPoint') { chip.textContent = `בדרך לנקודת ההמשך · ${fmtDist(base + C.pathLength(g, S.steps, 1, S.steps.length))}`; chip.classList.remove('hidden'); }
  else if (S.homeMode && S.home && S.lastFix) { chip.textContent = `🏠 בדרך הביתה · ${fmtDist(Math.hypot(S.lastFix.x - S.home.x, S.lastFix.y - S.home.y))} באוויר`; chip.classList.remove('hidden'); }
  else chip.classList.add('hidden');
  // voice
  const key = (g.edges[S.steps[man.stepIndex].e].key) + man.text;
  const a = S.announced[key] || (S.announced[key] = {});
  if (dist <= 250 && dist > 90 && !a.far) { a.far = true; say(`בעוד ${Math.round(dist / 50) * 50} מטר, ${man.text}`); }
  else if (dist <= 45 && !a.near) { a.near = a.far = true; say(man.text); }
}

function focusRemaining() {
  if (!S.focus) return S.cov.remaining().length;
  let n = 0; for (const id of S.focus.ids) { const e = S.g.edges[id]; if (!S.cov.covered[id] && !e.skip) n++; } return n;
}
function focusPct(ids) {
  let t = 0, d = 0; for (const id of ids) { const e = S.g.edges[id]; t += e.len; if (S.cov.covered[id] || e.skip) d += e.len; }
  return t ? Math.floor(d / t * 100) : 0;
}
function renderNavStats() {
  const d = dayStats();
  const pct = S.focus ? focusPct(S.focus.ids) : Math.floor(S.cov.coveredLen() / S.g.totalReqLen * 1000) / 10;
  $('navPctLabel').textContent = S.focus ? S.focus.name : settings.city;
  const fc = $('focusChip'); fc.textContent = S.focus ? `מתמקד ב${S.focus.name}  ✕` : ''; fc.classList.toggle('hidden', !S.focus);
  $('navToday').textContent = `${km(d.m)} ק״מ · ${d.streets} רחובות`;
  $('navPct').textContent = pct.toFixed(pct < 10 ? 1 : 0) + '%';
  $('navBar').style.width = pct + '%';
}

// skip the next street (blocked / not passable)
function skipNext() {
  const g = S.g;
  const st = S.steps.find((s, i) => i > 0 && g.edges[s.e].req && !S.cov.covered[s.e] && !g.edges[s.e].skip) || (S.steps[0] && !S.cov.covered[S.steps[0].e] ? S.steps[0] : null);
  if (!st) { toast('אין רחוב לדלג עליו'); return; }
  const e = g.edges[st.e];
  e.skip = true; styleEdge(e.id); saveProgress();
  toast(`דילגתי על ${nameOf(e)}`); replan(); updateInstruction();
}

// pause
function pauseHere() {
  const g = S.g, m = S.matcher.last;
  if (m) {
    const e = g.edges[m.e];
    const nodeIdx = (m.pos < e.len / 2) ? e.a : e.b;
    const n = g.nodes[nodeIdx];
    // label: this street + a crossing street name at that node
    const cross = g.out[nodeIdx].map((a) => g.edges[a.e].name).find((nm) => nm && nm !== e.name);
    const label = (e.name || 'רחוב ללא שם') + (cross ? ` פינת ${cross}` : '');
    S.progress.pause = { lat: n.lat, lon: n.lon, nodeOsm: n.osm, label };
  } else if (S.lastLL && S.progress.pause == null) {
    // not on the street grid: keep no pause point
  }
  saveProgress(true);
  stopNav();
  const d = dayStats();
  $('psKm').textContent = km(d.m); $('psStreets').textContent = d.streets; $('psProj').textContent = d.projects;
  $('psPoint').textContent = S.progress.pause ? S.progress.pause.label : '—';
  const pct = Math.floor(S.cov.coveredLen() / S.g.totalReqLen * 100);
  $('psTotal').textContent = `כל העיר: ${pct}%`;
  setFlag(S.progress.pause);
  $('pauseSheet').classList.remove('hidden');
}

// wake lock
async function requestWake() { try { if ('wakeLock' in navigator) S.wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
function releaseWake() { try { S.wakeLock && S.wakeLock.release(); } catch {} S.wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.mode !== 'idle') { requestWake(); A.jump = true; S.lastEdge = -1; } });

// ================= simulation =================
function startSim() {
  const g = S.g;
  let ll;
  if (S.progress.pause && S.mode === 'toPoint') {
    // start ~600m away from the pause point to demo the "drive to resume point" flow
    const far = g.reqEdges.find((e) => { const [x, y] = e.pts[0]; const [px, py] = g.proj.toXY(S.progress.pause.lat, S.progress.pause.lon); const d = Math.hypot(x - px, y - py); return d > 500 && d < 900; });
    ll = far ? far.ll[0] : g.reqEdges[0].ll[0];
  } else ll = S.lastLL || g.reqEdges[Math.floor(g.reqEdges.length / 2)].ll[0];
  let cur = g.proj.toXY(ll[0], ll[1]);
  toast('מצב ניסיון: נסיעה מדומה');
  const tick = () => {
    const step = 9 * (settings.simSpeed || 1);
    // move along the current planned line
    const line = planLine && planLine.getLatLngs();
    if (line && line.length > 1 && S.matcher.last) {
      let remain = step; const pts = line.map((p) => g.proj.toXY(p.lat, p.lng));
      // start from the closest point on the line to where we are now
      let bi = 1, bd = Infinity, p = pts[0];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i]; const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const t = L2 ? Math.max(0, Math.min(1, ((cur[0] - ax) * dx + (cur[1] - ay) * dy) / L2)) : 0;
        const q = [ax + t * dx, ay + t * dy], d = Math.hypot(q[0] - cur[0], q[1] - cur[1]);
        if (d < bd - 0.01) { bd = d; bi = i; p = q; }
        if (i > 40) break;
      }
      for (let i = bi; i < pts.length && remain > 0; i++) {
        const d = Math.hypot(pts[i][0] - p[0], pts[i][1] - p[1]);
        if (d >= remain) { const t = remain / d; p = [p[0] + t * (pts[i][0] - p[0]), p[1] + t * (pts[i][1] - p[1])]; remain = 0; }
        else { remain -= d; p = pts[i]; }
      }
      cur = p;
    }
    const [la, lo] = g.proj.toLL(cur[0] + (Math.random() - 0.5) * 3, cur[1] + (Math.random() - 0.5) * 3);
    onFix(la, lo, 6, null, step);
  };
  tick();
  S.simTimer = setInterval(tick, 1000);
}

// ================= projects =================
const STAGES = ['חפירה', 'שלד', 'גמר', 'הריסה', 'עגורן', 'אחר'];
const ROLES = ['יזם', 'קבלן', 'מנהל עבודה', 'אדריכל', 'אחר'];
let draft = null;
async function loadProjects() { S.projects = (await idb.get('projects')) || []; }
async function saveProjects() { await idb.set('projects', S.projects); }

function openProject() {
  const g = S.g, m = S.matcher && S.matcher.last;
  const ll = S.lastLL || (map ? [map.getCenter().lat, map.getCenter().lng] : [g.nodes[0].lat, g.nodes[0].lon]);
  const street = m ? g.edges[m.e].name : '';
  draft = { id: Date.now(), lat: ll[0], lon: ll[1], street, address: street ? `${street}, ${settings.city}` : settings.city, created: new Date().toISOString(), stage: '', contacts: [{ role: 'קבלן', name: '', phone: '' }], note: '', photos: [] };
  $('pjAddress').value = draft.address; $('pjNote').value = '';
  $('pjSignStatus').classList.add('hidden'); $('pjSavedPill').classList.remove('hidden');
  renderDraft();
  $('projectSheet').classList.remove('hidden');
  // better address (house number) from OpenStreetMap, if online
  fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${ll[0]}&lon=${ll[1]}&accept-language=he&zoom=18`).then((r) => r.json()).then((j) => {
    const a = j.address || {}; const road = a.road || street; const num = a.house_number ? ' ' + a.house_number : '';
    if (road && draft && $('pjAddress').value === draft.address) { draft.address = `${road}${num}, ${a.city || a.town || settings.city}`; $('pjAddress').value = draft.address; }
  }).catch(() => {});
}
function renderDraft() {
  $('pjStages').innerHTML = STAGES.map((s) => `<button type="button" class="chip ${draft.stage === s ? 'on' : ''}" data-stage="${s}">${s}</button>`).join('');
  $('pjContacts').innerHTML = draft.contacts.map((c, i) => `
    <div class="contact" data-i="${i}">
      <div class="row gap8 wrap">${ROLES.map((r) => `<button type="button" class="chip role ${c.role === r ? 'on' : ''}" data-role="${r}">${r}</button>`).join('')}</div>
      <input type="text" placeholder="שם" value="${esc(c.name)}" data-f="name" autocomplete="off">
      <input type="tel" placeholder="טלפון" value="${esc(c.phone)}" data-f="phone" inputmode="tel" autocomplete="off">
    </div>`).join('');
  const box = $('pjPhotos'); box.querySelectorAll('img').forEach((n) => n.remove());
  draft.photos.forEach((p, k) => { const img = document.createElement('img'); img.className = 'thumb'; img.src = p; img.alt = 'תמונה של הפרויקט'; img.addEventListener('click', () => openViewer(draft.photos, k)); box.appendChild(img); });
}
$('pjStages').addEventListener('click', (ev) => { const b = ev.target.closest('[data-stage]'); if (!b) return; draft.stage = draft.stage === b.dataset.stage ? '' : b.dataset.stage; renderDraft(); });
$('pjContacts').addEventListener('click', (ev) => { const b = ev.target.closest('[data-role]'); if (!b) return; const i = +b.closest('.contact').dataset.i; draft.contacts[i].role = b.dataset.role; renderDraft(); });
$('pjContacts').addEventListener('input', (ev) => { const f = ev.target.dataset.f; if (!f) return; const i = +ev.target.closest('.contact').dataset.i; draft.contacts[i][f] = ev.target.value; });
$('pjAddContact').addEventListener('click', () => { draft.contacts.push({ role: 'יזם', name: '', phone: '' }); renderDraft(); });
$('pjPhotoInput').addEventListener('change', async (ev) => {
  const f = ev.target.files && ev.target.files[0]; ev.target.value = ''; if (!f) return;
  try { const img = await shrinkImage(f, 1600); draft.photos.push(img); renderDraft(); readSign(img); } catch { toast('לא הצלחתי לטעון את התמונה'); }
});
// Send a photo to the server to read a site sign; fill the contacts it finds.
async function readSign(img) {
  const d = draft; if (!d) return;
  const st = $('pjSignStatus'); st.textContent = 'קורא פרטים מהשלט…'; st.classList.remove('hidden');
  try {
    const r = await fetch('/api/sign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: img }) });
    const j = await r.json();
    if (draft !== d) return; // sheet was closed
    if (!r.ok) throw new Error(j.error || 'error');
    const found = j.contacts || [];
    if (!found.length) { st.textContent = j.isSign ? 'לא מצאתי אנשי קשר בשלט' : ''; if (!j.isSign) st.classList.add('hidden'); return; }
    // replace the empty placeholder contacts, skip phones we already have
    d.contacts = d.contacts.filter((c) => c.name || c.phone);
    const have = new Set(d.contacts.map((c) => (c.phone || '').replace(/\D/g, '')).filter(Boolean));
    let added = 0;
    for (const c of found) { const ph = (c.phone || '').replace(/\D/g, ''); if (ph && have.has(ph)) continue; d.contacts.push(c); if (ph) have.add(ph); added++; }
    if (!d.contacts.length) d.contacts.push({ role: 'קבלן', name: '', phone: '' });
    if (j.project && !$('pjNote').value) $('pjNote').value = j.project;
    renderDraft();
    st.textContent = `מילאתי ${added} אנשי קשר מהשלט. כדאי לעבור עליהם לפני השמירה`;
  } catch (e) {
    if (draft === d) st.textContent = 'לא הצלחתי לקרוא את השלט כרגע. אפשר להקליד ידנית';
  }
}
function shrinkImage(file, max) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { const k = Math.min(1, max / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url); res(c.toDataURL('image/jpeg', 0.72)); };
    img.onerror = rej; img.src = url;
  });
}
function vcardFor(p, contacts) {
  const clean = (v) => String(v || '').replace(/[\r\n]+/g, ' ').replace(/([,;\\])/g, '\\$1');
  return contacts.map((c) => {
    const name = (c.name || '').trim() || `${c.role || ''} ${p.street || ''}`.trim() || 'איש קשר';
    const phone = (c.phone || '').replace(/[^\d+]/g, '');
    return ['BEGIN:VCARD', 'VERSION:3.0', `N:;${clean(name)};;;`, `FN:${clean(name)}`, phone ? `TEL;TYPE=CELL:${phone}` : '', 'END:VCARD'].filter(Boolean).join('\r\n');
  }).join('\r\n');
}
function openVcard(p, contacts) {
  const list = contacts.filter((c) => c && (c.name || c.phone)); if (!list.length) return false;
  const c = list[0];
  const name = (c.name || '').trim() || `${c.role || ''} ${p.street || ''}`.trim();
  // A real URL opened in Safari gives the iPhone's own "Create New Contact" screen.
  const url = `/api/vcard?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(c.phone || '')}`;
  const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  if (list.length > 1) setTimeout(() => toast('נפתח איש הקשר הראשון. את השאר שומרים מרשימת הפרויקטים, בכפתור "שמור" ליד כל אחד', 4500), 600);
  return true;
}
function closeProject() { $('projectSheet').classList.add('hidden'); draft = null; }
$('projectSheet').addEventListener('click', (ev) => { if (ev.target.id === 'projectSheet' && S.editIndex != null) { S.editIndex = null; closeProject(); } });
async function saveDraft(withContacts) {
  const p = { ...draft, address: $('pjAddress').value, note: $('pjNote').value, contacts: draft.contacts.filter((c) => c.name || c.phone) };
  if (withContacts && $('pjSaveContacts').checked) openVcard(p, p.contacts); // must run inside the tap
  const editing = S.editIndex != null;
  if (editing) { S.projects[S.editIndex] = p; S.editIndex = null; }
  else { S.projects.unshift(p); dayStats().projects++; saveProgress(); }
  closeProject();
  await saveProjects(); renderProjMarkers();
  if (editing) { renderProjects(); toast('עודכן'); }
  else toast(withContacts ? 'הפרויקט נשמר' : 'הנקודה נשמרה. אפשר להשלים פרטים ברשימת הפרויקטים');
}
$('pjLater').addEventListener('click', () => saveDraft(false));
$('pjClose').addEventListener('click', () => { S.editIndex = null; closeProject(); });
$('pjSave').addEventListener('click', () => saveDraft(true));

const STATUSES = [
  { id: 'new', label: 'חדש', color: '#64748B' },
  { id: 'talked', label: 'דיברתי', color: '#2563EB' },
  { id: 'noanswer', label: 'לא ענה', color: '#D97706' },
  { id: 'later', label: 'רלוונטי בהמשך', color: '#7C3AED' },
  { id: 'won', label: 'סגרתי', color: '#16A34A' },
  { id: 'irrelevant', label: 'לא רלוונטי', color: '#94A3B8' },
];
const statusOf = (p) => STATUSES.find((x) => x.id === (p.status || 'new')) || STATUSES[0];
let projFilter = 'all', projQuery = '';
function renderProjects() {
  const list = $('projList');
  const counts = {}; for (const p of S.projects) { const id = statusOf(p).id; counts[id] = (counts[id] || 0) + 1; }
  $('projFilters').innerHTML = `<button class="fchip ${projFilter === 'all' ? 'on' : ''}" data-f="all">הכל <span>${S.projects.length}</span></button>` +
    STATUSES.filter((st) => counts[st.id]).map((st) => `<button class="fchip ${projFilter === st.id ? 'on' : ''}" data-f="${st.id}" style="--c:${st.color}"><i></i>${st.label} <span>${counts[st.id]}</span></button>`).join('');
  if (!S.projects.length) { list.innerHTML = '<div class="card muted center">עוד אין פרויקטים. בזמן הסיור לחץ "מצאתי פרויקט".</div>'; return; }
  const q = projQuery.trim();
  const rows = S.projects.map((p, i) => ({ p, i })).filter(({ p }) => (projFilter === 'all' || statusOf(p).id === projFilter) &&
    (!q || [p.address, p.note, p.stage, ...(p.contacts || []).map((c) => c.name + ' ' + c.phone)].join(' ').includes(q)));
  const overlay = $('projects').classList.contains('as-overlay');
  list.innerHTML = rows.map(({ p, i }) => { const st = statusOf(p); const c0 = (p.contacts || [])[0]; const tel = c0 ? String(c0.phone || '').replace(/[^\d+]/g, '') : ''; const last = (p.log || []).slice(-1)[0]; return `
    <div class="proj2 tap" data-i="${i}" style="--c:${st.color}" role="button" tabindex="0" aria-label="פרטי הפרויקט ${esc(p.address)}">
      <div class="p2-head">
        ${p.photos && p.photos.length ? `<img src="${p.photos[0]}" alt="" class="p2-img">` : '<div class="p2-img p2-noimg" aria-hidden="true">🏗️</div>'}
        <div class="col gap4 grow">
          <b class="p2-addr">${esc(p.address)}</b>
          <div class="p2-meta"><span class="p2-status">${st.label}</span>${p.stage ? `<span>${esc(p.stage)}</span>` : ''}<span>${new Date(p.created).toLocaleDateString('he-IL')}</span>${p.photos && p.photos.length > 1 ? `<span>📷 ${p.photos.length}</span>` : ''}</div>
          ${last ? `<div class="muted small p2-note">📝 ${esc(last.text)}</div>` : (p.note ? `<div class="muted small p2-note">${esc(p.note)}</div>` : '')}
        </div>
        <span class="p2-chev" aria-hidden="true">‹</span>
      </div>
      ${c0 ? `<div class="c-row"><span class="col"><span>${esc(c0.role || '')}${c0.name ? ' · ' + esc(c0.name) : ''}${p.contacts.length > 1 ? ` <span class="muted small">+${p.contacts.length - 1}</span>` : ''}</span></span><span class="c-actions">${tel ? `<a class="c-btn call" href="tel:${esc(tel)}" aria-label="התקשר">📞</a><a class="c-btn wa" href="https://wa.me/${esc(waNumber(tel))}?text=${encodeURIComponent(settings.waText || '')}" target="_blank" rel="noopener">WhatsApp</a>` : ''}</span></div>` : ''}
    </div>`; }).join('') || '<div class="card muted center">אין פרויקטים בסינון הזה</div>';
}
$('projFilters').addEventListener('click', (ev) => { const b = ev.target.closest('[data-f]'); if (!b) return; projFilter = b.dataset.f; renderProjects(); });
$('projSearch').addEventListener('input', (ev) => { projQuery = ev.target.value; renderProjects(); });
$('projList').addEventListener('click', async (ev) => {
  if (ev.target.closest('a')) return; // call / WhatsApp
  const card = ev.target.closest('.proj2'); if (!card) return;
  const b = ev.target.closest('[data-act]');
  if (!b) { openDetail(S.projects[+card.dataset.i].id); return; }
  const i = +card.dataset.i, p = S.projects[i];
  if (b.dataset.act === 'vcf1') { openVcard(p, [p.contacts[+b.dataset.ci]]); return; }
  if (b.dataset.act === 'status') { p.status = b.dataset.s; p.statusAt = new Date().toISOString(); await saveProjects(); renderProjects(); renderProjMarkers(); return; }
  if (b.dataset.act === 'photos') { openViewer(p.photos, 0); return; }
  if (b.dataset.act === 'map') {
    const sec = $('projects'); sec.classList.add('hidden'); sec.classList.remove('as-overlay');
    S.follow = false; map.setView([p.lat, p.lon], 17, { animate: true }); showProjCard(p.id);
    return;
  }
  if (b.dataset.act === 'vcf') openVcard(p, p.contacts);
  if (b.dataset.act === 'del') {
    if (b.dataset.armed) { S.projects.splice(i, 1); await saveProjects(); renderProjects(); renderProjMarkers(); }
    else { b.dataset.armed = '1'; b.textContent = 'בטוח? לחץ שוב'; setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = 'מחק'; } }, 3000); }
  }
  if (b.dataset.act === 'edit') {
    draft = JSON.parse(JSON.stringify(p)); if (!draft.contacts.length) draft.contacts.push({ role: 'קבלן', name: '', phone: '' });
    $('pjAddress').value = draft.address; $('pjNote').value = draft.note || ''; renderDraft();
    $('pjSavedPill').classList.add('hidden'); $('projectSheet').classList.remove('hidden');
    S.editIndex = i;
  }
});
$('projExport').addEventListener('click', async () => {
  const rows = [['כתובת', 'סטטוס', 'שלב', 'תאריך', 'תפקיד', 'שם', 'טלפון', 'הערה', 'קו רוחב', 'קו אורך']];
  for (const p of S.projects) {
    const cs = p.contacts && p.contacts.length ? p.contacts : [{}];
    for (const c of cs) rows.push([p.address, statusOf(p).label, p.stage, new Date(p.created).toLocaleDateString('he-IL'), c.role || '', c.name || '', c.phone || '', p.note || '', p.lat, p.lon]);
  }
  const csv = '﻿' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const file = new File([csv], 'projects.csv', { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'פרויקטים' }); return; } catch {} }
  const url = URL.createObjectURL(file); const a = document.createElement('a'); a.href = url; a.download = 'projects.csv'; document.body.appendChild(a); a.click(); a.remove();
});

// ================= photo viewer =================
const V = { photos: [], i: 0, zoom: false, sx: 0 };
function openViewer(photos, i) {
  if (!photos || !photos.length) return;
  V.photos = photos; V.i = i || 0; V.zoom = false; renderViewer();
  $('viewer').classList.remove('hidden');
}
function renderViewer() {
  const img = $('viewerImg'); img.src = V.photos[V.i];
  img.classList.toggle('zoomed', V.zoom);
  $('viewerCount').textContent = V.photos.length > 1 ? `${V.i + 1} / ${V.photos.length}` : '';
  $('viewerPrev').classList.toggle('hidden', V.photos.length < 2); $('viewerNext').classList.toggle('hidden', V.photos.length < 2);
  const box = $('viewerBox'); box.scrollLeft = 0; box.scrollTop = 0;
}
function viewerStep(d) { V.i = (V.i + d + V.photos.length) % V.photos.length; V.zoom = false; renderViewer(); }
$('viewerClose').addEventListener('click', () => $('viewer').classList.add('hidden'));
$('viewerPrev').addEventListener('click', () => viewerStep(-1));
$('viewerNext').addEventListener('click', () => viewerStep(1));
let lastTap = 0;
$('viewerImg').addEventListener('click', (ev) => {
  const now = Date.now();
  if (now - lastTap < 320) { // double tap: zoom in around the tapped point / zoom out
    const box = $('viewerBox'), img = $('viewerImg');
    const r = img.getBoundingClientRect(), fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
    V.zoom = !V.zoom; img.classList.toggle('zoomed', V.zoom);
    if (V.zoom) requestAnimationFrame(() => { box.scrollLeft = img.scrollWidth * fx - box.clientWidth / 2; box.scrollTop = img.scrollHeight * fy - box.clientHeight / 2; });
  }
  lastTap = now;
});
$('viewerBox').addEventListener('touchstart', (ev) => { V.sx = ev.touches[0].clientX; }, { passive: true });
$('viewerBox').addEventListener('touchend', (ev) => {
  if (V.zoom || V.photos.length < 2) return;
  const dx = ev.changedTouches[0].clientX - V.sx;
  if (Math.abs(dx) > 60) viewerStep(dx < 0 ? 1 : -1);
}, { passive: true });

// ================= project details =================
let dId = null;
function detailProject() { return S.projects.find((x) => x.id === dId); }
function logEntry(p, text) { (p.log || (p.log = [])).push({ t: new Date().toISOString(), text }); }
function openDetail(id) { dId = id; renderDetail(); $('projDetail').classList.remove('hidden'); }
function closeDetail() { $('projDetail').classList.add('hidden'); dId = null; if (!$('projects').classList.contains('hidden')) renderProjects(); }
function renderDetail() {
  const p = detailProject(); if (!p) { closeDetail(); return; }
  const st = statusOf(p);
  $('pdAddr').textContent = p.address || '';
  $('pdMeta').innerHTML = [`<span class="p2-status" style="--c:${st.color}">${st.label}</span>`, p.stage ? `<span>${esc(p.stage)}</span>` : '', `<span>נמצא ${new Date(p.created).toLocaleDateString('he-IL')}</span>`].join('');
  $('pdPhotos').innerHTML = (p.photos || []).map((ph, k) => `<img src="${ph}" alt="תמונה ${k + 1}" data-k="${k}">`).join('') || '<div class="pd-nophoto">אין תמונות. אפשר להוסיף בעריכה</div>';
  $('pdStatus').innerHTML = STATUSES.map((x) => `<button type="button" class="schip ${x.id === st.id ? 'on' : ''}" data-s="${x.id}" style="--c:${x.color}">${x.label}</button>`).join('');
  $('pdContacts').innerHTML = (p.contacts || []).map(contactRow).join('') || '<span class="muted small">אין אנשי קשר</span>';
  $('pdNote').textContent = p.note || ''; $('pdNote').classList.toggle('hidden', !p.note);
  $('pdLog').innerHTML = (p.log || []).slice().reverse().map((l) => `<div class="log-row"><span class="muted small">${new Date(l.t).toLocaleDateString('he-IL')} ${new Date(l.t).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}</span><span>${esc(l.text)}</span></div>`).join('') || '<span class="muted small">עוד אין עדכונים</span>';
  $('pdWaze').href = `https://waze.com/ul?ll=${p.lat},${p.lon}&navigate=yes`;
  $('pdMap').classList.toggle('hidden', $('nav').classList.contains('hidden'));
}
$('pdClose').addEventListener('click', closeDetail);
$('projDetail').addEventListener('click', (ev) => { if (ev.target.id === 'projDetail') closeDetail(); });
$('pdPhotos').addEventListener('click', (ev) => { const im = ev.target.closest('[data-k]'); const p = detailProject(); if (im && p) openViewer(p.photos, +im.dataset.k); });
$('pdStatus').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-s]'); const p = detailProject(); if (!b || !p || p.status === b.dataset.s) return;
  p.status = b.dataset.s; p.statusAt = new Date().toISOString(); logEntry(p, `סטטוס: ${statusOf(p).label}`);
  await saveProjects(); renderProjMarkers(); renderDetail();
});
$('pdContacts').addEventListener('click', (ev) => { const b = ev.target.closest('[data-act="vcf1"]'); const p = detailProject(); if (b && p) openVcard(p, [p.contacts[+b.dataset.ci]]); });
$('pdLogAdd').addEventListener('click', async () => {
  const t = $('pdLogText').value.trim(); const p = detailProject(); if (!t || !p) return;
  logEntry(p, t); $('pdLogText').value = ''; await saveProjects(); renderDetail();
});
$('pdEdit').addEventListener('click', () => {
  const i = S.projects.findIndex((x) => x.id === dId); if (i < 0) return;
  $('projDetail').classList.add('hidden');
  draft = JSON.parse(JSON.stringify(S.projects[i])); if (!draft.contacts.length) draft.contacts.push({ role: 'קבלן', name: '', phone: '' });
  $('pjAddress').value = draft.address; $('pjNote').value = draft.note || ''; renderDraft();
  $('pjSavedPill').classList.add('hidden'); $('projectSheet').classList.remove('hidden'); S.editIndex = i;
});
$('pdMap').addEventListener('click', () => {
  const p = detailProject(); if (!p) return;
  $('projDetail').classList.add('hidden'); const sec = $('projects'); sec.classList.add('hidden'); sec.classList.remove('as-overlay');
  S.follow = false; map.setView([p.lat, p.lon], 17, { animate: true }); showProjCard(p.id);
});
$('pdDelete').addEventListener('click', async (ev) => {
  const b = ev.currentTarget;
  if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'בטוח? לחץ שוב'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'מחק'; }, 3000); return; }
  delete b.dataset.armed; b.textContent = 'מחק';
  S.projects = S.projects.filter((x) => x.id !== dId); await saveProjects(); renderProjMarkers(); closeDetail();
});

// ================= areas =================
async function openArea(city) {
  settings.city = city; saveSettings();
  if (map) { map.remove(); map = null; meMarker = null; flagMarker = null; }
  let g = null;
  try { let d = await idb.get('graph:' + city); if (d) { d = (await newerPrebuilt(city, d)) || d; g = C.deserializeGraph(d); } } catch {}
  if (!g) g = await loadPrebuilt(city);
  if (!g) return false;
  S.g = g; loadProgress(); await loadProjects(); renderHome(); show('home');
  return true;
}
async function showSetup() {
  const m = await prebuiltList();
  $('areaList').innerHTML = Object.keys(m).map((c) => `<button type="button" class="btn primary big" data-area="${esc(c)}">${esc(c)}</button>`).join('') || '';
  show('setup');
}
$('areaList').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-area]'); if (!b) return;
  b.disabled = true; $('loadStatus').textContent = 'טוען…';
  const ok = await openArea(b.dataset.area);
  $('loadStatus').textContent = ok ? '' : 'לא הצלחתי לטעון את האזור';
  b.disabled = false;
});

// ================= wiring =================
$('loadCityBtn').addEventListener('click', async () => {
  const city = $('cityInput').value.trim(); if (!city) return;
  const btn = $('loadCityBtn'); btn.disabled = true;
  try {
    let g = S.forceDownload ? null : await loadPrebuilt(city);
    S.forceDownload = false;
    if (!g) g = await downloadCity(city, (m) => { $('loadStatus').textContent = m; });
    settings.city = city; saveSettings();
    S.g = g; loadProgress(); await loadProjects();
    if (map) { map.remove(); map = null; meMarker = null; flagMarker = null; }
    $('loadStatus').textContent = '';
    renderHome(); show('home');
  } catch (e) {
    $('loadStatus').textContent = 'שגיאה: ' + (e.message || e) + '. נסה שוב בעוד דקה.';
  } finally { btn.disabled = false; }
});
$('resumeBtn').addEventListener('click', () => startNav(S.progress.pause ? 'toPoint' : 'cover'));
$('nearestBtn').addEventListener('click', () => { if (S.focus) { const n = S.focus.name; setFocus(null, true); toast(`ביטלתי את המיקוד ב${n}, ממשיך מהרחוב הקרוב אליך`, 3500); } startNav('cover'); });
$('pauseBtn').addEventListener('click', pauseHere);
$('foundBtn').addEventListener('click', openProject);
$('blockedBtn').addEventListener('click', skipNext);
$('homeBtn').addEventListener('click', toggleHome);
$('recenterBtn').addEventListener('click', () => { S.follow = true; A.jump = true; updateAreaHere(); });
$('orientBtn').addEventListener('click', () => {
  settings.headingUp = !settings.headingUp; saveSettings(); renderOrient();
  if (!settings.headingUp) { try { map.setBearing(0); } catch {} }
  S.follow = true; A.jump = true;
  toast(settings.headingUp ? 'המפה מסתובבת לפי כיוון הנסיעה' : 'צפון למעלה');
});
renderOrient();
$('muteBtn').addEventListener('click', () => { settings.voice = !settings.voice; saveSettings(); $('muteBtn').classList.toggle('off', !settings.voice); toast(settings.voice ? 'הוראות קוליות פעילות' : 'הוראות קוליות כבויות'); });
$('psHome').addEventListener('click', () => { $('pauseSheet').classList.add('hidden'); renderHome(); show('home'); });
$('psContinue').addEventListener('click', () => { $('pauseSheet').classList.add('hidden'); startNav('cover'); });
$('openProjects').addEventListener('click', () => { $('projects').classList.remove('as-overlay'); renderProjects(); show('projects'); });
$('projBack').addEventListener('click', () => {
  const sec = $('projects');
  if (sec.classList.contains('as-overlay')) { sec.classList.add('hidden'); sec.classList.remove('as-overlay'); return; } // back to the drive
  renderHome(); show('home');
});
// open the list on top of the map while driving (navigation keeps running underneath)
$('navProjBtn').addEventListener('click', () => { const sec = $('projects'); sec.classList.add('as-overlay'); renderProjects(); sec.classList.remove('hidden'); });
$('openSettings').addEventListener('click', () => {
  $('stWa').value = settings.waText || ''; $('stHome').value = settings.homeAddr || '';
  $('stVoice').checked = settings.voice; $('stSim').checked = settings.sim; $('stSimSpeed').value = String(settings.simSpeed || 1);
  const g = S.g;
  $('stInfo').textContent = `${settings.city}: ${g.reqEdges.length} קטעי רחוב, ${km(g.totalReqLen)} ק״מ לכיסוי` + (g.edges.some((e) => e.unreachable) ? ` (${g.edges.filter((e) => e.unreachable).length} קטעים מנותקים לא נכללו)` : '');
  $('settingsSheet').classList.remove('hidden');
});
$('stVoice').addEventListener('change', (e) => { settings.voice = e.target.checked; saveSettings(); $('muteBtn').classList.toggle('off', !settings.voice); });
$('stSim').addEventListener('change', (e) => { settings.sim = e.target.checked; saveSettings(); });
$('stWa').addEventListener('input', (e) => { settings.waText = e.target.value; saveSettings(); });
$('stHome').addEventListener('change', (e) => { settings.homeAddr = e.target.value.trim(); delete settings.homeLL; saveSettings(); });
$('stSimSpeed').addEventListener('change', (e) => { settings.simSpeed = +e.target.value; saveSettings(); });
$('stClose').addEventListener('click', () => { $('settingsSheet').classList.add('hidden'); renderHome(); });
$('stReload').addEventListener('click', () => { S.forceDownload = true; $('settingsSheet').classList.add('hidden'); $('cityInput').value = settings.city; show('setup'); $('loadCityBtn').click(); });
$('stCity').addEventListener('click', () => { if (S.mode !== 'idle') stopNav(); $('settingsSheet').classList.add('hidden'); $('cityInput').value = ''; showSetup(); });
$('stReset').addEventListener('click', (ev) => {
  const b = ev.currentTarget;
  if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'בטוח? כל הרחובות יסומנו מחדש כלא נסועים. לחץ שוב'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'אפס את ההתקדמות'; }, 4000); return; }
  delete b.dataset.armed; b.textContent = 'אפס את ההתקדמות';
  ls.set(progKey(), {}); loadProgress(); if (map) S.g.reqEdges.forEach((e) => styleEdge(e.id));
  $('settingsSheet').classList.add('hidden'); renderHome(); toast('ההתקדמות אופסה');
});
$('muteBtn').classList.toggle('off', !settings.voice);

// ================= boot =================
(async function boot() {
  try {
    let d = await idb.get('graph:' + settings.city);
    if (d) d = (await newerPrebuilt(settings.city, d)) || d; // keeps progress: it is stored by street id
    if (d) {
      S.g = C.deserializeGraph(d); loadProgress(); await loadProjects();
      renderHome(); show('home'); return;
    }
    const g = await loadPrebuilt(settings.city);
    if (g) { S.g = g; loadProgress(); await loadProjects(); renderHome(); show('home'); return; }
  } catch (e) { console.error(e); }
  $('cityInput').value = settings.city;
  showSetup();
})();
