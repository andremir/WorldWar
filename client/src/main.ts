import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './style.css';
import { Net } from './net.ts';
import { Soundtrack } from './music.ts';
import {
  authErrorMessage,
  currentEmail,
  firebaseConfigured,
  logOut,
  registerWithEmail,
  signInWithEmail,
  signInWithGoogle,
  watchToken,
} from './firebase.ts';
import type { User } from 'firebase/auth';
import type {
  AdminStatsMsg,
  LeaderboardMsg,
  ArmyView,
  BuildingId,
  CaravanView,
  CityView,
  MyCityView,
  NodeType,
  NodeView,
  PathPoint,
  ServerMsg,
  StateMsg,
  UnitId,
} from '../../shared/types.ts';

// Mirrors of server display data (names/emoji only; the server owns the rules).
const BUILDING_INFO: Record<BuildingId, { name: string; icon: string; desc: string }> = {
  townhall: { name: 'Town Hall', icon: '🏛', desc: 'Raises storage, unlocks building levels' },
  farm: { name: 'Farm', icon: '🌾', desc: 'Produces food' },
  lumbermill: { name: 'Lumber Mill', icon: '🪵', desc: 'Produces wood' },
  quarry: { name: 'Quarry', icon: '🪨', desc: 'Produces stone' },
  goldmine: { name: 'Gold Mine', icon: '🪙', desc: 'Produces gold' },
  barracks: { name: 'Barracks', icon: '⚔️', desc: 'Trains land units' },
  harbor: { name: 'Harbor', icon: '⚓️', desc: 'Builds War Galleys (coastal cities only)' },
  wall: { name: 'Wall', icon: '🧱', desc: '+10% defense per level' },
};

const UNIT_INFO: Record<UnitId, { name: string; icon: string; desc: string }> = {
  militia: { name: 'Militia', icon: '🗡', desc: 'Cheap all-rounder' },
  knight: { name: 'Knight', icon: '🐴', desc: 'Fast, strong attack' },
  catapult: { name: 'Catapult', icon: '🏹', desc: 'Slow siege, cracks walls' },
  galley: { name: 'War Galley', icon: '⛵️', desc: 'Ferries 10 land units across the sea, fights too' },
};

const NODE_INFO: Record<NodeType, { name: string; icon: string; res: string }> = {
  forest: { name: 'Old Forest', icon: '🌲', res: '🪵 wood' },
  stone: { name: 'Stone Ridge', icon: '⛰️', res: '🪨 stone' },
  gold: { name: 'Gold Vein', icon: '✨', res: '🪙 gold' },
  fertile: { name: 'Fertile Plains', icon: '🌾', res: '🌾 food' },
  fish: { name: 'Fishing Grounds', icon: '🐟', res: '🌾 food' },
};

const UNIT_IDS = Object.keys(UNIT_INFO) as UnitId[];
const BUILDING_IDS = Object.keys(BUILDING_INFO) as BuildingId[];

const $ = <T extends HTMLElement = HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

// ---- state ----

let state: StateMsg | null = null;
/** Offset between server clock and local clock. */
let clockSkew = 0;
let myPlayerId: string | null = null;
let flownToCity = false;
/** Latest Firebase ID token, refreshed automatically by the SDK. */
let idToken: string | null = null;
/** Empire name the user typed before the account existed server-side. */
let pendingName: string | null = null;
let socketOpen = false;
/** Which of my cities the sidebar is showing. */
let selectedCityId: string | null = null;
/** True while the next map click should found a NEW (non-capital) city. */
let placingCity = false;
/** A chosen spot awaiting a name before founding. */
let pendingFound: { lat: number; lng: number } | null = null;
/** Active road-drawing session, or null. Map clicks add waypoints. */
let drawingRoad:
  | {
      kind: 'city' | 'outpost' | 'connect';
      /** For a city road: the two city ids. For an outpost road: the node id. For connect: the origin city. */
      aId: string;
      bId: string;
      start: { lat: number; lng: number };
      /** Fixed destination — absent for a free-form connector (ends wherever you draw). */
      end?: { lat: number; lng: number };
      endLabel: string;
      waypoints: { lat: number; lng: number; snapped?: boolean }[];
    }
  | null = null;

const serverNow = () => Date.now() + clockSkew;

function myCities(): MyCityView[] {
  return state?.me.cities ?? [];
}

/** The city currently shown in the sidebar (defaults to the capital). */
function selectedCity(): MyCityView | null {
  const cities = myCities();
  if (!cities.length) return null;
  let c = cities.find((x) => x.id === selectedCityId);
  if (!c) {
    c = cities.find((x) => x.id === state!.me.capitalId) ?? cities[0];
    selectedCityId = c.id;
  }
  return c;
}

/** True when the next map click founds a city (capital when you have none, else a new one). */
function isPlacing(): boolean {
  return !!state && (myCities().length === 0 || placingCity);
}

function pathPosAt(path: PathPoint[], elapsed: number): { lat: number; lng: number } {
  if (elapsed <= 0) return path[0];
  const last = path[path.length - 1];
  if (elapsed >= last.t) return last;
  for (let i = 1; i < path.length; i++) {
    if (path[i].t >= elapsed) {
      const a = path[i - 1];
      const b = path[i];
      const f = (elapsed - a.t) / Math.max(1, b.t - a.t);
      return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
    }
  }
  return last;
}

// ---- map ----

const map = L.map('map', {
  worldCopyJump: true,
  minZoom: 2,
  maxBounds: [
    [-85, -Infinity],
    [85, Infinity],
  ],
}).setView([25, 10], 3);

L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
  attribution: '&copy; OpenStreetMap &copy; CARTO',
  subdomains: 'abcd',
  maxZoom: 12,
}).addTo(map);

const roadLayer = L.layerGroup().addTo(map);
const nodeLayer = L.layerGroup().addTo(map);
const cityLayer = L.layerGroup().addTo(map);
const moveLineLayer = L.layerGroup().addTo(map);
const moveDotLayer = L.layerGroup().addTo(map);

// ---- viewport subscription (interest management) ----
// Tell the server what we're looking at; it only sends world entities in view
// (plus everything we own). Re-sent debounced on every pan/zoom.

let viewTimer: number | undefined;

function sendView() {
  if (!myPlayerId || !socketOpen) return;
  const b = map.getBounds();
  const sw = b.getSouthWest();
  const ne = b.getNorthEast();
  const span = ne.lng - sw.lng;
  const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;
  if (span >= 360) {
    net.send({ type: 'view', minLat: -90, minLng: -180, maxLat: 90, maxLng: 180 });
  } else {
    net.send({
      type: 'view',
      minLat: sw.lat,
      minLng: wrap(sw.lng),
      maxLat: ne.lat,
      maxLng: wrap(ne.lng),
    });
  }
}

map.on('moveend zoomend', () => {
  clearTimeout(viewTimer);
  viewTimer = window.setTimeout(sendView, 250);
});

// ---- networking ----

const net = new Net(handleMessage, () => {
  socketOpen = true;
  // On (re)connect, authenticate with the current Firebase token if we have one.
  if (idToken) net.send({ type: 'auth', idToken, name: pendingName ?? undefined });
});
net.connect();

function authWithServer() {
  if (idToken && socketOpen) {
    net.send({ type: 'auth', idToken, name: pendingName ?? undefined });
  }
}

function handleMessage(msg: ServerMsg) {
  if (msg.type === 'welcome') {
    pendingName = null;
    myPlayerId = msg.playerId;
    showGame(msg.name, msg.email);
    $('#admin-btn').classList.toggle('hidden', !msg.isAdmin);
    sendView(); // subscribe the server to our current viewport
  } else if (msg.type === 'adminStats') {
    renderAdmin(msg);
  } else if (msg.type === 'leaderboard') {
    renderBoard(msg);
  } else if (msg.type === 'needName') {
    // Authenticated, but this account has no empire yet — ask for a name.
    showNameForm();
  } else if (msg.type === 'ack') {
    // Correlated action result (mutations carry an aid now). Success is
    // reflected by the follow-up state push; only failures need surfacing.
    // IN_FLIGHT means a duplicate was suppressed — nothing to show.
    if (!msg.ok && msg.error && msg.error !== 'IN_FLIGHT') {
      if (isPlacing()) {
        pendingFound = null;
        foundError(msg.error);
      } else toast(msg.error);
    }
  } else if (msg.type === 'error') {
    if (!myPlayerId) {
      showAuthError(msg.message);
      return;
    }
    // While placing a city, surface founding problems loudly on the banner.
    if (isPlacing()) {
      pendingFound = null;
      foundError(msg.message);
    } else toast(msg.message);
  } else if (msg.type === 'state') {
    clockSkew = msg.now - Date.now();
    // Full snapshot: reset the world store.
    worldStore.cities = new Map(msg.world.cities.map((c) => [c.id, c]));
    worldStore.nodes = new Map(msg.world.nodes.map((n) => [n.id, n]));
    worldStore.armies = new Map(msg.world.armies.map((a) => [a.id, a]));
    worldStore.caravans = new Map(msg.world.caravans.map((v) => [v.id, v]));
    worldStore.roads = msg.world.roads;
    applyServerUpdate(msg.now, msg.me, msg.world.playerCount);
  } else if (msg.type === 'delta') {
    clockSkew = msg.now - Date.now();
    // Incremental update: fold changes into the world store.
    for (const c of msg.upsert.cities ?? []) worldStore.cities.set(c.id, c);
    for (const n of msg.upsert.nodes ?? []) worldStore.nodes.set(n.id, n);
    for (const a of msg.upsert.armies ?? []) worldStore.armies.set(a.id, a);
    for (const v of msg.upsert.caravans ?? []) worldStore.caravans.set(v.id, v);
    for (const id of msg.remove.cities ?? []) worldStore.cities.delete(id);
    for (const id of msg.remove.nodes ?? []) worldStore.nodes.delete(id);
    for (const id of msg.remove.armies ?? []) worldStore.armies.delete(id);
    for (const id of msg.remove.caravans ?? []) worldStore.caravans.delete(id);
    if (msg.roads) worldStore.roads = msg.roads;
    applyServerUpdate(msg.now, msg.me, msg.playerCount);
  }
}

/** Client-side world state, kept current by full snapshots + deltas. */
const worldStore = {
  cities: new Map<string, CityView>(),
  nodes: new Map<string, NodeView>(),
  armies: new Map<string, ArmyView>(),
  caravans: new Map<string, CaravanView>(),
  roads: [] as StateMsg['world']['roads'],
};

/** Rebuild the render-facing `state` from the store and render. */
function applyServerUpdate(now: number, me: StateMsg['me'], playerCount: number) {
  const prevCityCount = myCities().length;
  state = {
    type: 'state',
    now,
    me,
    world: {
      cities: [...worldStore.cities.values()],
      nodes: [...worldStore.nodes.values()],
      armies: [...worldStore.armies.values()],
      caravans: [...worldStore.caravans.values()],
      roads: worldStore.roads,
      playerCount,
    },
  };
  // After founding a new city, jump to it and leave placement mode.
  if (placingCity && me.cities.length > prevCityCount) {
    placingCity = false;
    const newest = me.cities[me.cities.length - 1];
    selectedCityId = newest.id;
    flownToCity = false; // trigger a fly-to below
  }
  render();
}

// ---- auth UI ----

function showAuthForms() {
  $('#join-overlay').classList.remove('hidden');
  $('#auth-forms').classList.remove('hidden');
  $('#name-form').classList.add('hidden');
  $('#auth-loading').classList.add('hidden');
  $('#topbar').classList.add('hidden');
  $('#sidebar').classList.add('hidden');
  $('#log').classList.add('hidden');
}

function showNameForm() {
  $('#join-overlay').classList.remove('hidden');
  $('#auth-forms').classList.add('hidden');
  $('#name-form').classList.remove('hidden');
  $('#auth-loading').classList.add('hidden');
  $('#signed-email').textContent = currentEmail() ?? guestEmail ?? '';
  ($('#empire-input') as HTMLInputElement).focus();
}

function showLoading() {
  $('#auth-forms').classList.add('hidden');
  $('#name-form').classList.add('hidden');
  $('#auth-loading').classList.remove('hidden');
}

function showGame(name: string, email: string | null) {
  $('#join-overlay').classList.add('hidden');
  $('#topbar').classList.remove('hidden');
  $('#log').classList.remove('hidden');
  $('#chat').classList.remove('hidden');
  $('#empire-name').textContent = `🌍 ${name}`;
  $('#account-email').textContent = email ?? '';
}

function showAuthError(text: string) {
  // Put the message in whichever panel is currently visible.
  const slot = $('#name-form').classList.contains('hidden') ? '#auth-error' : '#name-error';
  $(slot).textContent = text;
}

// ---- guest / dev login (no Firebase) ----
// A local play mode that sends a test:<uid> token instead of a Firebase token.
// The server accepts it only when started with ALLOW_TEST_AUTH=1. Lets anyone
// run the full game on a fresh clone with no Firebase project or account setup.
// Enabled in dev, or in a build with VITE_ALLOW_GUEST=1.
const GUEST_ENABLED = import.meta.env.DEV || import.meta.env.VITE_ALLOW_GUEST === '1';
let guestEmail: string | null = null;

function guestUid(): string {
  let id = localStorage.getItem('ww-guest-uid');
  if (!id) {
    id = 'guest-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('ww-guest-uid', id);
  }
  return id;
}

function loginAsGuest() {
  const uid = guestUid();
  guestEmail = `${uid}@guest.local`;
  idToken = `test:${uid}:${guestEmail}`;
  localStorage.setItem('ww-guest-active', '1');
  if (!myPlayerId) showLoading();
  authWithServer();
}

if (GUEST_ENABLED) {
  $('#guest-section').classList.remove('hidden');
  $('#guest-btn').addEventListener('click', loginAsGuest);
}

// No Firebase project configured → hide the account sign-in forms; guest only.
if (!firebaseConfigured) {
  $('#firebase-forms').classList.add('hidden');
  $('#guest-divider').classList.add('hidden');
}

// React to Firebase auth state. Fires on load (restoring a saved session),
// after sign-in, on sign-out, and whenever the ID token refreshes (~hourly).
watchToken(async (user: User | null) => {
  if (user) {
    idToken = await user.getIdToken();
    if (!myPlayerId) showLoading();
    authWithServer();
  } else {
    idToken = null;
    myPlayerId = null;
    state = null;
    flownToCity = false;
    // Restore a guest session if one was active (no Firebase user to fire).
    if (GUEST_ENABLED && localStorage.getItem('ww-guest-active')) {
      loginAsGuest();
      return;
    }
    showAuthForms();
  }
});

// Email/password + Google handlers
$('#google-btn').addEventListener('click', async () => {
  $('#auth-error').textContent = '';
  try {
    await signInWithGoogle();
  } catch (err) {
    $('#auth-error').textContent = authErrorMessage(err);
  }
});

$('#signin-btn').addEventListener('click', () => doEmailAuth(false));
$('#register-btn').addEventListener('click', () => doEmailAuth(true));
$('#password').addEventListener('keydown', (e) => {
  if ((e as KeyboardEvent).key === 'Enter') doEmailAuth(false);
});

async function doEmailAuth(register: boolean) {
  const email = ($('#email') as HTMLInputElement).value.trim();
  const password = ($('#password') as HTMLInputElement).value;
  $('#auth-error').textContent = '';
  if (!email || !password) {
    $('#auth-error').textContent = 'Enter your email and password.';
    return;
  }
  try {
    if (register) await registerWithEmail(email, password);
    else await signInWithEmail(email, password);
  } catch (err) {
    $('#auth-error').textContent = authErrorMessage(err);
  }
}

// Naming a brand-new empire
$('#name-btn').addEventListener('click', submitName);
$('#empire-input').addEventListener('keydown', (e) => {
  if ((e as KeyboardEvent).key === 'Enter') submitName();
});

function submitName() {
  const name = ($('#empire-input') as HTMLInputElement).value.trim();
  if (name.length < 2) {
    $('#name-error').textContent = 'Pick a name with at least 2 characters.';
    return;
  }
  pendingName = name;
  authWithServer();
}

function handleSignOut() {
  // Clear a guest session (Firebase's watchToken won't fire for guests), then
  // reset local state and sign out of Firebase too (a no-op for guests).
  localStorage.removeItem('ww-guest-active');
  guestEmail = null;
  idToken = null;
  myPlayerId = null;
  state = null;
  flownToCity = false;
  void logOut();
  showAuthForms();
}
$('#signout-link').addEventListener('click', handleSignOut);
$('#topbar-signout').addEventListener('click', handleSignOut);

// ---- soundtrack (generative, see music.ts) ----

const music = new Soundtrack();
let musicOn = localStorage.getItem('ww-music') !== '0'; // on by default

function renderMusicBtn() {
  const b = $('#music-btn');
  b.textContent = musicOn ? '🎵' : '🔇';
  b.title = musicOn ? 'Music: on (click to mute)' : 'Music: off (click to play)';
  b.classList.toggle('muted', !musicOn);
}
renderMusicBtn();

$('#music-btn').addEventListener('click', () => {
  musicOn = !musicOn;
  localStorage.setItem('ww-music', musicOn ? '1' : '0');
  if (musicOn) music.start();
  else music.stop();
  renderMusicBtn();
});

// ---- chat ----

let lastChatKey = '';
function renderChat() {
  const chat = state?.me.chat ?? [];
  const key = chat.length ? `${chat.length}:${chat[chat.length - 1].at}` : '0';
  if (key === lastChatKey) return;
  lastChatKey = key;
  const box = $('#chat-msgs');
  box.innerHTML = chat
    .map(
      (m) =>
        `<div class="cm${m.scope === 'alliance' ? ' ally' : ''}"><span class="who">${m.scope === 'alliance' ? '🤝' : ''}${escapeHtml(m.fromName)}:</span> ${escapeHtml(m.text)}</div>`,
    )
    .join('');
  box.scrollTop = box.scrollHeight;
}

$('#chat-input').addEventListener('keydown', (e) => {
  if ((e as KeyboardEvent).key !== 'Enter') return;
  const input = $('#chat-input') as HTMLInputElement;
  const text = input.value.trim();
  if (!text) return;
  const scope = ($('#chat-scope') as HTMLSelectElement).value as 'global' | 'alliance';
  net.send({ type: 'chat', text, scope });
  input.value = '';
});

// ---- leaderboard ----

$('#board-btn').addEventListener('click', () => {
  $('#board-overlay').classList.remove('hidden');
  net.send({ type: 'leaderboard' });
});
$('#board-close').addEventListener('click', () => $('#board-overlay').classList.add('hidden'));
$('#board-overlay').addEventListener('click', (e) => {
  if (e.target === $('#board-overlay')) $('#board-overlay').classList.add('hidden');
});

// How-to-play panel (static content in index.html).
$('#help-btn').addEventListener('click', () => $('#help-overlay').classList.remove('hidden'));
$('#help-close').addEventListener('click', () => $('#help-overlay').classList.add('hidden'));
$('#help-overlay').addEventListener('click', (e) => {
  if (e.target === $('#help-overlay')) $('#help-overlay').classList.add('hidden');
});

function renderBoard(msg: LeaderboardMsg) {
  const inAlliance = !!state?.me.alliance;
  const rows = msg.rows
    .map(
      (r) => `<tr${r.playerId === myPlayerId ? ' style="color:var(--accent)"' : ''}>
        <td>${r.rank}</td><td>${r.tag ? `[${escapeHtml(r.tag)}] ` : ''}${escapeHtml(r.name)}</td>
        <td class="num">${r.cities}</td><td class="num">${r.outposts}</td><td class="num">${r.score}</td></tr>`,
    )
    .join('');
  const youRow =
    msg.you && msg.you.rank > 20
      ? `<tr style="color:var(--accent)"><td>${msg.you.rank}</td><td>you</td><td class="num">${msg.you.cities}</td><td class="num">${msg.you.outposts}</td><td class="num">${msg.you.score}</td></tr>`
      : '';
  const alliances = msg.alliances.length
    ? `<h3 style="margin-top:12px">Alliances</h3><table class="admin-table"><thead><tr><th>Tag</th><th>Name</th><th>Members</th><th></th></tr></thead><tbody>` +
      msg.alliances
        .map(
          (a) =>
            `<tr><td>[${escapeHtml(a.tag)}]</td><td>${escapeHtml(a.name)}</td><td class="num">${a.members}</td>
             <td>${inAlliance ? '' : `<button class="mini-join" data-join-al="${a.id}">Join</button>`}</td></tr>`,
        )
        .join('') +
      '</tbody></table>'
    : '';
  $('#board-body').innerHTML =
    `<table class="admin-table"><thead><tr><th>#</th><th>Empire</th><th>Cities</th><th>Outposts</th><th>Score</th></tr></thead><tbody>${rows}${youRow}</tbody></table>` +
    alliances;
  $('#board-body')
    .querySelectorAll<HTMLButtonElement>('[data-join-al]')
    .forEach((b) => {
      b.onclick = () => {
        net.send({ type: 'allianceJoin', allianceId: b.dataset.joinAl! });
        $('#board-overlay').classList.add('hidden');
      };
    });
}

// Browsers block audio until a user gesture — begin on the first one.
function startMusicOnGesture() {
  if (musicOn && !music.playing) music.start();
  window.removeEventListener('pointerdown', startMusicOnGesture);
  window.removeEventListener('keydown', startMusicOnGesture);
}
window.addEventListener('pointerdown', startMusicOnGesture);
window.addEventListener('keydown', startMusicOnGesture);

// ---- admin panel (usage stats; server-gated by ADMIN_EMAILS) ----

let adminTimer: number | undefined;

function openAdmin() {
  $('#admin-overlay').classList.remove('hidden');
  net.send({ type: 'adminStats' });
  clearInterval(adminTimer);
  adminTimer = window.setInterval(() => net.send({ type: 'adminStats' }), 5000);
}

function closeAdmin() {
  $('#admin-overlay').classList.add('hidden');
  clearInterval(adminTimer);
}

$('#admin-btn').addEventListener('click', openAdmin);
$('#admin-close').addEventListener('click', closeAdmin);
$('#admin-overlay').addEventListener('click', (e) => {
  if (e.target === $('#admin-overlay')) closeAdmin();
});

/** "2h 5m" style total; whole minutes are enough for usage reporting. */
function fmtOnline(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function fmtWhen(t: number | null): string {
  if (!t) return '—';
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderAdmin(msg: AdminStatsMsg) {
  const t = msg.totals;
  $('#admin-totals').textContent =
    `${t.players} empires · ${t.online} online · ${t.cities} cities · ${t.outposts} outposts · ` +
    `${t.armies} armies · ${t.caravans} caravans · ${t.roads} roads`;
  const rows = msg.players
    .map((p) => {
      const recent = p.sessions
        .slice(-5)
        .reverse()
        .map((s) => `${fmtWhen(s.at)} · ${fmtOnline(s.durMs)}`)
        .join('\n');
      const online = p.online
        ? `<span class="online">● online ${fmtOnline(p.currentSessionMs)}</span>`
        : fmtWhen(p.lastSeenAt);
      return `<tr>
        <td>${escapeHtml(p.name)}</td>
        <td class="dim">${escapeHtml(p.email ?? '—')}</td>
        <td class="num">${p.cities}</td>
        <td class="num">${p.logins}</td>
        <td title="${escapeHtml(recent)}">${fmtWhen(p.lastLoginAt)}</td>
        <td class="num">${fmtOnline(p.totalOnlineMs + p.currentSessionMs)}</td>
        <td>${online}</td>
        <td class="dim">${fmtWhen(p.createdAt)}</td>
      </tr>`;
    })
    .join('');
  $('#admin-body').innerHTML = `<table class="admin-table">
    <thead><tr>
      <th>Empire</th><th>Email</th><th>Cities</th><th>Logins</th>
      <th title="Hover a row's last login for the 5 most recent sessions">Last login</th>
      <th>Time played</th><th>Last seen</th><th>Joined</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

// ---- founding a city ----

map.on('click', (e: L.LeafletMouseEvent) => {
  if (!state || !myPlayerId) return;
  const wrapped = e.latlng.wrap();

  // Road-drawing mode: each click drops a waypoint (snapping to nearby network).
  if (drawingRoad) {
    const s = snapPoint(wrapped.lat, wrapped.lng);
    drawingRoad.waypoints.push({ lat: s.lat, lng: s.lng, snapped: s.snapped });
    updateDrawOverlay();
    return;
  }

  if (!isPlacing()) return;
  // Pick the spot, then ask for a name before founding.
  clearTimeout(bannerErrorTimer);
  bannerErrorTimer = undefined;
  pendingFound = { lat: wrapped.lat, lng: wrapped.lng };
  showNamingBanner();
});

/** Naming prompt shown after you pick a spot for a new city. */
function showNamingBanner() {
  if (!state || !pendingFound) return;
  const first = myCities().length === 0;
  const def = `${state.me.name}'s ${first ? 'Capital' : 'Colony'}`;
  const banner = $('#banner');
  banner.classList.remove('banner-error', 'hidden');
  banner.innerHTML = `📍 Name your ${first ? 'capital' : 'city'}: <input id="found-name" maxlength="24" placeholder="${escapeHtml(def)}" /> <button id="found-go">Found</button> <button id="found-cancel">Cancel</button>`;
  const input = banner.querySelector<HTMLInputElement>('#found-name')!;
  input.focus();
  const go = () => {
    if (!pendingFound) return;
    const name = input.value.trim() || def;
    net.send({ type: 'found', lat: pendingFound.lat, lng: pendingFound.lng, cityName: name });
    pendingFound = null;
    banner.textContent = first ? '⏳ Founding your capital…' : '⏳ Settling your new city…';
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') go();
    if (e.key === 'Escape') {
      pendingFound = null;
      renderBanner();
    }
  };
  banner.querySelector<HTMLButtonElement>('#found-go')!.onclick = go;
  banner.querySelector<HTMLButtonElement>('#found-cancel')!.onclick = () => {
    pendingFound = null;
    renderBanner();
  };
}

// ---- road drawing ----

const drawLayer = L.layerGroup().addTo(map);

/** Snap a clicked point to a nearby city, outpost, or existing road (a junction). */
function snapPoint(lat: number, lng: number): { lat: number; lng: number; snapped: boolean } {
  if (!state) return { lat, lng, snapped: false };
  const thresholdKm = 35; // matches the server weld radius
  let best = { lat, lng, snapped: false, d: Infinity };
  const consider = (p: { lat: number; lng: number }) => {
    const d = haversineKm(lat, lng, p.lat, p.lng);
    if (d < best.d && d < thresholdKm) best = { lat: p.lat, lng: p.lng, snapped: true, d };
  };
  for (const c of state.world.cities) consider({ lat: c.lat, lng: c.lng });
  for (const n of state.world.nodes) consider({ lat: n.lat, lng: n.lng });
  for (const road of state.world.roads) {
    const pts =
      road.path && road.path.length >= 2
        ? road.path
        : [
            { lat: road.fromLat, lng: road.fromLng },
            { lat: road.toLat, lng: road.toLng },
          ];
    for (let i = 1; i < pts.length; i++) consider(projectSeg({ lat, lng }, pts[i - 1], pts[i]));
  }
  return { lat: best.lat, lng: best.lng, snapped: best.snapped };
}

/** Nearest point on segment ab to p (planar approx). */
function projectSeg(
  p: { lat: number; lng: number },
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): { lat: number; lng: number } {
  const dx = b.lng - a.lng;
  const dy = b.lat - a.lat;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return { lat: a.lat, lng: a.lng };
  let t = ((p.lng - a.lng) * dx + (p.lat - a.lat) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return { lat: a.lat + dy * t, lng: a.lng + dx * t };
}

function fullDrawPath(): { lat: number; lng: number }[] {
  if (!drawingRoad) return [];
  // A connector ends wherever you draw (last waypoint); others end at a fixed city/node.
  return drawingRoad.end
    ? [drawingRoad.start, ...drawingRoad.waypoints, drawingRoad.end]
    : [drawingRoad.start, ...drawingRoad.waypoints];
}

function drawPathKm(): number {
  const pts = fullDrawPath();
  let km = 0;
  for (let i = 1; i < pts.length; i++) {
    km += haversineKm(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
  }
  return km;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function startDrawingRoad(opts: {
  kind: 'city' | 'outpost' | 'connect';
  aId: string;
  bId: string;
  start: { lat: number; lng: number };
  end?: { lat: number; lng: number };
  endLabel: string;
}) {
  placingCity = false;
  drawingRoad = { ...opts, waypoints: [] };
  map.closePopup();
  if (opts.end) {
    map.flyToBounds(
      L.latLngBounds([opts.start.lat, opts.start.lng], [opts.end.lat, opts.end.lng]).pad(0.3),
      { maxZoom: 7 },
    );
  } else {
    map.flyTo([opts.start.lat, opts.start.lng], Math.max(map.getZoom(), 6));
  }
  updateDrawOverlay();
}

function cancelDrawingRoad() {
  drawingRoad = null;
  drawLayer.clearLayers();
  $('#banner').classList.add('hidden');
  render();
}

function finishDrawingRoad() {
  if (!drawingRoad) return;
  const path = fullDrawPath();
  if (drawingRoad.kind === 'city') {
    net.send({ type: 'cityRoad', aCityId: drawingRoad.aId, bCityId: drawingRoad.bId, path });
  } else if (drawingRoad.kind === 'connect') {
    if (path.length < 2) {
      toast('Draw at least one point ending on an existing road.');
      return;
    }
    net.send({ type: 'roadConnect', fromCityId: drawingRoad.aId, path });
  } else {
    net.send({ type: 'road', nodeId: drawingRoad.aId, path });
  }
  cancelDrawingRoad();
}

/** Rough road cost estimate from length (mirrors the server's roadCost at level 1). */
function roadCostEstimate(km: number): string {
  return `🪵${Math.round(km * 2)} 🪨${Math.round(km * 3)} 🪙${Math.round(km * 0.5)}`;
}

function updateDrawOverlay() {
  if (!drawingRoad) return;
  drawLayer.clearLayers();
  const pts = fullDrawPath();
  L.polyline(
    pts.map((p) => [p.lat, p.lng]) as [number, number][],
    { color: '#e0c060', weight: 3, dashArray: '4 6', opacity: 0.9 },
  ).addTo(drawLayer);
  // Endpoints and waypoint dots.
  L.circleMarker([drawingRoad.start.lat, drawingRoad.start.lng], { radius: 5, color: '#fff', fillColor: '#46a758', fillOpacity: 1, weight: 2 }).addTo(drawLayer);
  if (drawingRoad.end) {
    L.circleMarker([drawingRoad.end.lat, drawingRoad.end.lng], { radius: 5, color: '#fff', fillColor: '#e5484d', fillOpacity: 1, weight: 2 }).addTo(drawLayer);
  }
  for (const w of drawingRoad.waypoints) {
    // Junction waypoints (snapped to a road/city) are shown in cyan.
    L.circleMarker([w.lat, w.lng], {
      radius: w.snapped ? 6 : 4,
      color: '#fff',
      fillColor: w.snapped ? '#3fc0d0' : '#e0c060',
      fillOpacity: 1,
      weight: w.snapped ? 2 : 1,
    }).addTo(drawLayer);
  }
  const junctions = drawingRoad.waypoints.filter((w) => w.snapped).length;
  const km = Math.round(drawPathKm());
  const lead =
    drawingRoad.kind === 'connect'
      ? `🔗 Connecting ${escapeHtml(drawingRoad.endLabel)} to the network — click waypoints, end on a road`
      : `🛤 Drawing road to ${escapeHtml(drawingRoad.endLabel)} — click to add waypoints`;
  const banner = $('#banner');
  banner.classList.remove('banner-error', 'hidden');
  banner.innerHTML = `${lead} (${drawingRoad.waypoints.length}${junctions ? `, 🔗${junctions}` : ''}) · ${km} km · ~${roadCostEstimate(km)} &nbsp; <button id="draw-finish">Finish</button> <button id="draw-undo">Undo</button> <button id="draw-cancel">Cancel</button>`;
  banner.querySelector<HTMLButtonElement>('#draw-finish')!.onclick = finishDrawingRoad;
  banner.querySelector<HTMLButtonElement>('#draw-cancel')!.onclick = cancelDrawingRoad;
  banner.querySelector<HTMLButtonElement>('#draw-undo')!.onclick = () => {
    drawingRoad!.waypoints.pop();
    updateDrawOverlay();
  };
}

// ---- rendering ----

let toastTimer: number | undefined;
function toast(text: string) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 3500);
}

function fmt(n: number): string {
  return n >= 100000 ? `${Math.floor(n / 1000)}k` : Math.floor(n).toLocaleString();
}

const RES_ICON = { food: '🌾', wood: '🪵', stone: '🪨', gold: '🪙' } as const;

/** Compact cost label showing only the resources that cost something. */
function costLabel(cost: { food: number; wood: number; stone: number; gold: number }): string {
  const parts = (['food', 'wood', 'stone', 'gold'] as const)
    .filter((r) => cost[r] > 0)
    .map((r) => `${RES_ICON[r]}${fmt(cost[r])}`);
  return parts.length ? parts.join(' ') : 'free';
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function render() {
  if (!state) return;
  renderTopbar();
  renderBanner();
  renderSidebar();
  renderLog();
  renderChat();
  renderCities();
  renderNodes();
  renderRoads();
  renderMovements();
}

function renderTopbar() {
  const city = selectedCity();
  $('#player-count').textContent = String(state!.world.playerCount);
  if (!city) {
    // No city yet — clear any stale resource figures from a previous account.
    for (const r of ['food', 'wood', 'stone', 'gold'] as const) $(`#res-${r}`).textContent = '0';
    $('#res-cap').textContent = '0';
    return;
  }
  $('#res-cap').textContent = fmt(city.storageCap);
}

// Interpolate the selected city's resources between server pushes.
setInterval(() => {
  const city = selectedCity();
  if (!city || !state) return;
  const hours = (serverNow() - state.now) / 3_600_000;
  for (const r of ['food', 'wood', 'stone', 'gold'] as const) {
    const value = Math.min(city.storageCap, city.resources[r] + city.productionPerHour[r] * hours);
    $(`#res-${r}`).textContent = fmt(value);
  }
}, 500);

let bannerErrorTimer: number | undefined;

function renderBanner() {
  const banner = $('#banner');
  // The road-drawing overlay, naming prompt, and founding errors own the banner.
  if (drawingRoad || pendingFound) return;
  if (bannerErrorTimer !== undefined) return;
  if (myCities().length === 0) {
    banner.textContent = '📍 Click a landmass (not the sea) to found your capital';
    banner.classList.remove('banner-error', 'hidden');
  } else if (placingCity) {
    const cost = state!.me.newCity?.cost;
    banner.textContent = cost
      ? `📍 Click a coastal spot to settle a new city (costs ${costLabel(cost)} from your capital)`
      : '📍 Click land to settle a new city';
    banner.classList.remove('banner-error', 'hidden');
  } else {
    banner.classList.add('hidden');
    banner.classList.remove('banner-error');
  }
}

/** Show a founding failure prominently, right where the player is looking. */
function foundError(text: string) {
  const banner = $('#banner');
  banner.textContent = `⚠️ ${text}`;
  banner.classList.add('banner-error');
  banner.classList.remove('hidden');
  clearTimeout(bannerErrorTimer);
  bannerErrorTimer = window.setTimeout(() => {
    bannerErrorTimer = undefined;
    banner.classList.remove('banner-error');
    if (state) renderBanner();
  }, 4500);
}

function renderLog() {
  const entries = $('#log-entries');
  entries.innerHTML = state!.me.reports
    .slice(0, 25)
    .map(
      (r) =>
        `<div class="log-entry"><span class="time">${new Date(r.at).toLocaleTimeString()}</span> ${escapeHtml(r.text)}</div>`,
    )
    .join('');
}

// ---- sidebar (my city) ----

function renderSidebar() {
  const sidebar = $('#sidebar');
  const cities = myCities();
  const city = selectedCity();
  if (!city) {
    sidebar.classList.add('hidden');
    return;
  }
  sidebar.classList.remove('hidden');

  if (!flownToCity) {
    flownToCity = true;
    map.flyTo([city.lat, city.lng], 6);
  }

  const now = serverNow();
  let html = '';

  // City switcher (only when you hold more than one).
  if (cities.length > 1) {
    html += `<div class="city-tabs">${cities
      .map(
        (c) =>
          `<button class="city-tab${c.id === city.id ? ' active' : ''}" data-city="${c.id}">${c.id === state!.me.capitalId ? '🏛 ' : '🏙 '}${escapeHtml(c.name)}</button>`,
      )
      .join('')}</div>`;
  }

  // Expansion control. Wealth gates the slots: more gold → more cities.
  const nc = state!.me.newCity;
  if (nc && !nc.atCap) {
    html += `<button class="newcity-btn${placingCity ? ' active' : ''}" data-newcity>${
      placingCity
        ? '✕ Cancel — pick a spot on the map'
        : `＋ Found a new city (${cities.length}/${nc.allowed} unlocked · max ${nc.maxCities})`
    }</button>`;
    if (nc.goldNeeded > 0) {
      html += `<div class="sub dim" style="margin:-4px 0 8px">🪙 Next city slot unlocks when your empire holds ${fmt(nc.goldNeeded)} gold (have ${fmt(nc.goldHeld)}).</div>`;
    }
  } else if (nc && nc.atCap) {
    html += `<div class="sub dim" style="margin-bottom:8px">🏙 City limit reached (${nc.maxCities}).</div>`;
  }

  html += `<h2>${city.id === state!.me.capitalId ? '🏛' : '🏙'} ${escapeHtml(city.name)}</h2><div class="sub dim">Town Hall level ${city.size}${city.coastal ? ' · ⚓️ coastal' : ''}</div>`;

  html += '<h3>Buildings</h3>';
  const busy = !!city.buildQueue;
  for (const b of BUILDING_IDS) {
    const level = city.buildings[b];
    const info = BUILDING_INFO[b];
    if (b === 'harbor' && !city.coastal) continue;
    const up = city.upgrades[b];
    const building = city.buildQueue?.building === b ? city.buildQueue : null;

    let status: string;
    let disabled = busy;
    if (building) {
      status = `<div class="sub">→ lv ${building.toLevel} in ${fmtDuration(building.finishAt - now)}</div>
        <div class="progress"><div style="width:${remainingProgress(building.finishAt, now)}%"></div></div>`;
      disabled = true;
    } else if (up.locked) {
      status = `<div class="sub locked">🔒 ${up.locked}</div>`;
      disabled = true;
    } else {
      status = `<div class="sub cost${up.affordable ? '' : ' unaffordable'}">${costLabel(up.cost)} · ⏱ ${fmtDuration(up.timeSec * 1000)}</div>`;
      if (!up.affordable) disabled = true;
    }

    html += `<div class="row">
      <div class="info">
        <div class="name">${info.icon} ${info.name} <span class="dim">lv ${level}</span></div>
        <div class="sub">${info.desc}</div>
        ${status}
      </div>
      <button data-upgrade="${b}" ${disabled ? 'disabled' : ''}>Upgrade${building || up.locked ? '' : ` → ${up.toLevel}`}</button>
    </div>`;
  }

  html += '<h3>Army & Fleet</h3>';
  if (city.buildings.barracks < 1 && city.buildings.harbor < 1) {
    html += `<div class="sub dim">Build a Barracks (or a Harbor if coastal) to train units.</div>`;
  } else {
    for (const u of UNIT_IDS) {
      const needsHarbor = u === 'galley';
      if (needsHarbor && city.buildings.harbor < 1) continue;
      if (!needsHarbor && city.buildings.barracks < 1) continue;
      const info = UNIT_INFO[u];
      const uc = city.unitCosts[u];
      html += `<div class="row">
        <div class="info">
          <div class="name">${info.icon} ${info.name} <span class="dim">× ${city.units[u]}</span></div>
          <div class="sub">${info.desc}</div>
          <div class="sub cost">each ${costLabel(uc.cost)}</div>
        </div>
        <input type="number" min="1" max="500" value="5" data-key="count-${u}" data-count="${u}" />
        <button data-train="${u}">Train</button>
      </div>`;
    }
    for (const t of city.trainQueue) {
      html += `<div class="sub dim">⏳ ${t.count} ${UNIT_INFO[t.unit].name}(s) — ${fmtDuration(t.finishAt - now)}</div>`;
    }
    // Merchant Ships carry cargo across sea roads.
    if (city.buildings.harbor >= 1) {
      html += `<div class="row">
        <div class="info">
          <div class="name">⛵ Merchant Ship <span class="dim">× ${city.merchantShips}</span></div>
          <div class="sub">Carries ${city.shipCapacity} goods across a sea road</div>
          <div class="sub cost">each ${costLabel(city.shipCost)}</div>
        </div>
        <input type="number" min="1" max="100" value="2" data-key="ship-count" data-shipcount />
        <button data-buildships ${city.shipBuild ? 'disabled' : ''}>Build</button>
      </div>`;
      if (city.shipBuild) {
        html += `<div class="sub dim">⏳ ${city.shipBuild.count} Merchant Ship(s) — ${fmtDuration(city.shipBuild.finishAt - now)}</div>`;
      }
    }
  }

  // My outposts
  const mine = state!.world.nodes.filter((n) => n.outpost && n.outpost.ownerId === myPlayerId);
  html += `<h3>Outposts <span class="dim">(${mine.length})</span></h3>`;
  if (!mine.length) {
    html += `<div class="sub dim">Claim the resource nodes around your city (🌲 ⛰️ ✨ 🌾 🐟 on the map). Caravans haul the goods home — guard them!</div>`;
  }
  for (const n of mine) {
    const o = n.outpost!;
    const info = NODE_INFO[n.type];
    const building = o.readyAt > now;
    html += `<div class="row">
      <div class="info">
        <div class="name">${info.icon} ${info.name} <span class="dim">${info.res}</span></div>
        <div class="sub">${
          building
            ? `under construction — ${fmtDuration(o.readyAt - now)}`
            : `stock ${fmt(o.stock)} · +${fmt(n.perHour)}/h${n.type !== 'fish' ? ` · road lv ${o.roadLevel}` : ' · by sea'}`
        }${o.roadBuild ? ` · 🛠 road lv ${o.roadBuild.level} in ${fmtDuration(o.roadBuild.finishAt - now)}` : ''}</div>
      </div>
      <button data-focus-node="${n.id}">View</button>
    </div>`;
  }

  // Trade & logistics (needs at least two of your own cities)
  if (cities.length >= 2) {
    const others = cities.filter((c) => c.id !== city.id);
    html += '<h3>Trade & Logistics</h3>';
    const escortable = UNIT_IDS.filter((u) => city.units[u] > 0);
    html += `<div class="trade-box">
      <div class="sub">🚚 Ship resources from ${escapeHtml(city.name)} to
        <select data-key="ship-dest">${others.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select>
      </div>
      <div class="ship-amounts">
        ${(['food', 'wood', 'stone', 'gold'] as const)
          .map(
            (r) =>
              `<label>${RES_ICON[r]}<input type="number" min="0" value="0" data-key="ship-${r}" data-ship="${r}" /></label>`,
          )
          .join('')}
      </div>
      ${
        escortable.length
          ? `<div class="sub" style="margin-top:6px">🛡 Escort (fights off raiders):</div>
             <div class="ship-amounts">${escortable
               .map(
                 (u) =>
                   `<label>${UNIT_INFO[u].icon}<input type="number" min="0" max="${city.units[u]}" value="0" data-key="esc-${u}" data-esc="${u}" /></label>`,
               )
               .join('')}</div>`
          : ''
      }
      <button data-ship-send>Send shipment</button>
    </div>`;

    // Existing interconnections
    for (const road of state!.me.cityRoads) {
      const label = road.bCityId ? `${escapeHtml(road.aName)} ↔ ${escapeHtml(road.bName)}` : `${escapeHtml(road.aName)} → ${escapeHtml(road.bName)}`;
      html += `<div class="row">
        <div class="info">
          <div class="name">🛤 ${label} <span class="dim">lv ${road.level}</span></div>
          <div class="sub">${
            road.building
              ? `🛠 → lv ${road.building.level} in ${fmtDuration(road.building.finishAt - now)}`
              : `${road.distanceKm} km · +${road.level * 40}% shipment speed`
          }</div>
        </div>
        ${road.level < 2 && !road.building ? `<button data-road-up="${road.id}">Upgrade</button>` : ''}
      </div>`;
    }
    html += `<div class="trade-box">
      <div class="sub">🛤 Build/upgrade a road from ${escapeHtml(city.name)} to
        <select data-key="road-dest">${others.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select>
      </div>
      <div class="sub dim" style="margin-top:4px">Cost scales with length. Draw across the sea to cross water (both cities need a ⚓️ Harbor + ⛵ ships).</div>
      <button data-road-build>Build road</button>
      <button data-road-connect class="secondary" style="margin-top:6px">🔗 Cheap connector to an existing road</button>
    </div>`;

    // Standing supply routes (auto-ship on repeat)
    for (const rt of state!.me.supplyRoutes) {
      const amt = costLabel(rt.cargo);
      const trib = rt.kind === 'tribute';
      html += `<div class="row">
        <div class="info">
          <div class="name">${trib ? '💰' : '🔁'} ${escapeHtml(rt.fromName)} → ${escapeHtml(rt.toName)}${trib ? ' <span class="dim">(tribute)</span>' : ''}</div>
          <div class="sub">${amt} / trip${rt.inFlight ? ' · 🚚 in transit' : ' · idle'}</div>
        </div>
        <button class="danger" data-route-cancel="${rt.id}">${trib ? 'Defy' : 'Stop'}</button>
      </div>`;
    }
    html += `<div class="trade-box">
      <div class="sub">🔁 Auto-supply route from ${escapeHtml(city.name)} to
        <select data-key="route-dest">${others.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select>
        <span class="dim">(ships automatically each trip)</span>
      </div>
      <div class="ship-amounts">
        ${(['food', 'wood', 'stone', 'gold'] as const)
          .map(
            (r) =>
              `<label>${RES_ICON[r]}<input type="number" min="0" value="0" data-key="route-${r}" data-route="${r}" /></label>`,
          )
          .join('')}
      </div>
      <button data-route-create>Open supply route</button>
    </div>`;
  }

  // ---- onboarding checklist for new players ----
  if (cities.length <= 1) {
    const c0 = cities[0];
    const myOutposts = state!.world.nodes.filter((n) => n.outpost?.ownerId === myPlayerId).length;
    const steps: [boolean, string][] = [
      [cities.length >= 1, 'Found your capital (click land on the map)'],
      [myOutposts >= 1, 'Claim a resource node 🌲 with an outpost'],
      [!!c0 && (c0.buildings.barracks ?? 0) >= 1, 'Build a Barracks'],
      [!!c0 && c0.units.militia > 0, 'Train Militia to defend yourself'],
      [(state!.me.diplo.relations.length + state!.me.diplo.outgoing.length) > 0 || !!state!.me.alliance, 'Make a friend: offer a truce or join an alliance 🏆'],
    ];
    html += '<h3>Getting started</h3>' + steps
      .map(([done, label]) => `<div class="sub ${done ? 'check' : 'todo-step'}">${done ? '✓' : '○'} ${label}</div>`)
      .join('');
  }

  // ---- alliance ----
  const al = state!.me.alliance;
  html += '<h3>Alliance</h3>';
  if (al) {
    html += `<div class="row"><div class="info">
      <div class="name">[${escapeHtml(al.tag)}] ${escapeHtml(al.name)}</div>
      <div class="sub">${al.members.map((m) => escapeHtml(m.name) + (m.id === al.leaderId ? ' 👑' : '')).join(', ')}</div>
    </div><button class="danger" data-al-leave>Leave</button></div>
    <div class="sub dim">Allies share a chat channel. Attacking an ally expels and brands you.</div>`;
  } else {
    html += `<div class="trade-box">
      <div class="sub">Found an alliance:</div>
      <div class="row"><label class="dim">Name</label><input data-key="al-name" maxlength="24" placeholder="Northern League"/></div>
      <div class="row"><label class="dim">Tag</label><input data-key="al-tag" maxlength="4" placeholder="NL" style="width:64px"/></div>
      <button data-al-create>🤝 Create alliance</button>
      <div class="sub dim" style="margin-top:4px">…or join one from the 🏆 leaderboard.</div>
    </div>`;
  }

  // ---- diplomacy ----
  const diplo = state!.me.diplo;
  if (diplo.oathbreakerUntil || diplo.relations.length || diplo.incoming.length || diplo.outgoing.length) {
    html += '<h3>Diplomacy</h3>';
    if (diplo.oathbreakerUntil) {
      html += `<div class="sub" style="color:#e5484d;margin-bottom:6px">🚩 You are marked an OATHBREAKER — every ruler can see it.</div>`;
    }
    for (const rel of diplo.relations) {
      const parts: string[] = [];
      if (rel.truceUntil) parts.push(rel.truceUntil > 3e15 ? '🕊 permanent peace' : `🕊 truce until ${new Date(rel.truceUntil).toLocaleTimeString()}`);
      if (rel.tribute) {
        parts.push(rel.tribute.payerId === myPlayerId ? `💰 you pay ${rel.tribute.cargoTotal}/trip` : `💰 they pay ${rel.tribute.cargoTotal}/trip`);
      }
      html += `<div class="row"><div class="info">
        <div class="name">${escapeHtml(rel.playerName)}</div>
        <div class="sub">${parts.join(' · ')}</div>
      </div></div>`;
    }
    for (const p of diplo.incoming) {
      const what =
        p.kind === 'tribute'
          ? `demands ${p.cargo ? costLabel(p.cargo) : '?'} per trip for ${p.durationHrs}h`
          : p.kind === 'peace'
            ? 'offers permanent peace'
            : `offers a ${p.durationHrs}h truce`;
      html += `<div class="row"><div class="info">
        <div class="name">📨 ${escapeHtml(p.fromName)}</div>
        <div class="sub">${what}</div>
      </div>
      <button data-dip-accept="${p.id}">✓</button>
      <button class="danger" data-dip-reject="${p.id}">✗</button></div>`;
    }
    for (const p of diplo.outgoing) {
      html += `<div class="row"><div class="info">
        <div class="name">📤 to ${escapeHtml(p.toName)}</div>
        <div class="sub">${p.kind} · awaiting answer</div>
      </div></div>`;
    }
  }

  // ---- Market: local order book for this city ----
  {
    const q = city.market ?? {};
    const fmt = (v: number | null | undefined) => (v == null ? '—' : `${v}g`);
    html += `<h3>📈 Market</h3>
      <div class="sub dim">Local prices (last · bid · ask). Sells escrow goods; buys escrow gold. Goods arrive by caravan.</div>`;
    for (const res of ['food', 'wood', 'stone'] as const) {
      const mq = q[res];
      html += `<div class="row"><div class="info"><div class="name">${res}</div>
        <div class="sub">${fmt(mq?.last)} · bid ${fmt(mq?.bid)} · ask ${fmt(mq?.ask)}</div></div></div>`;
    }
    html += `<div class="row">
      <select data-key="mkt-res"><option>food</option><option>wood</option><option>stone</option></select>
      <select data-key="mkt-side"><option value="sell">sell</option><option value="buy">buy</option></select>
      <input data-key="mkt-qty" type="number" min="1" value="50" style="width:4.5em" title="Quantity" />
      <input data-key="mkt-price" type="number" min="0.01" step="0.01" value="1" style="width:4.5em" title="Gold per unit" />
      <button data-mkt-post>Post</button>
    </div>`;
    const orders = state?.me.orders ?? [];
    for (const o of orders) {
      html += `<div class="row"><div class="info">
        <div class="name">${o.side} ${o.qty} ${o.res} @ ${o.price}g</div>
        <div class="sub">${escapeHtml(o.cityName)}</div></div>
        <button class="danger" data-mkt-cancel="${o.id}">✗</button></div>`;
    }
  }

  html += `<h3>How to play</h3>
    <div class="sub dim">Claim nodes → caravans haul goods home → raid enemy caravans and capture outposts. Ship resources between your cities (or send tribute to others by clicking their city). Click an enemy city for diplomacy: demand tribute, offer truces. Roads speed shipments. Armies can't cross the sea without War Galleys.</div>`;

  // Preserve in-progress input values across the periodic re-render.
  const snap: Record<string, string> = {};
  let focusedKey: string | null = null;
  sidebar.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]').forEach((el) => {
    snap[el.dataset.key!] = el.value;
    if (el === document.activeElement) focusedKey = el.dataset.key!;
  });

  sidebar.innerHTML = html;

  sidebar.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]').forEach((el) => {
    if (el.dataset.key! in snap) el.value = snap[el.dataset.key!];
  });
  if (focusedKey) sidebar.querySelector<HTMLElement>(`[data-key="${focusedKey}"]`)?.focus();

  sidebar.querySelectorAll<HTMLButtonElement>('[data-upgrade]').forEach((btn) => {
    btn.onclick = () =>
      net.send({ type: 'upgrade', cityId: city.id, building: btn.dataset.upgrade as BuildingId });
  });
  sidebar.querySelectorAll<HTMLButtonElement>('[data-train]').forEach((btn) => {
    btn.onclick = () => {
      const unit = btn.dataset.train as UnitId;
      const input = sidebar.querySelector<HTMLInputElement>(`[data-count="${unit}"]`)!;
      net.send({ type: 'train', cityId: city.id, unit, count: Number(input.value) });
    };
  });
  const shipsBtn = sidebar.querySelector<HTMLButtonElement>('[data-buildships]');
  if (shipsBtn) {
    shipsBtn.onclick = () => {
      const input = sidebar.querySelector<HTMLInputElement>('[data-shipcount]')!;
      net.send({ type: 'buildShips', cityId: city.id, count: Number(input.value) });
    };
  }
  const alCreate = sidebar.querySelector<HTMLButtonElement>('[data-al-create]');
  if (alCreate) {
    alCreate.onclick = () => {
      const name = sidebar.querySelector<HTMLInputElement>('[data-key="al-name"]')!.value;
      const tag = sidebar.querySelector<HTMLInputElement>('[data-key="al-tag"]')!.value;
      net.send({ type: 'allianceCreate', name, tag });
    };
  }
  const alLeave = sidebar.querySelector<HTMLButtonElement>('[data-al-leave]');
  if (alLeave) alLeave.onclick = () => net.send({ type: 'allianceLeave' });
  const mktPost = sidebar.querySelector<HTMLButtonElement>('[data-mkt-post]');
  if (mktPost) {
    mktPost.onclick = () => {
      const val = (k: string) => sidebar.querySelector<HTMLInputElement>(`[data-key="${k}"]`)!.value;
      net.send({
        type: 'marketOrder',
        cityId: city.id,
        res: val('mkt-res') as 'food' | 'wood' | 'stone',
        side: val('mkt-side') as 'buy' | 'sell',
        qty: Number(val('mkt-qty')),
        price: Number(val('mkt-price')),
      });
    };
  }
  sidebar.querySelectorAll<HTMLButtonElement>('[data-mkt-cancel]').forEach((btn) => {
    btn.onclick = () => net.send({ type: 'marketCancel', orderId: btn.dataset.mktCancel! });
  });
  sidebar.querySelectorAll<HTMLButtonElement>('[data-dip-accept]').forEach((btn) => {
    btn.onclick = () => net.send({ type: 'diploRespond', proposalId: btn.dataset.dipAccept!, accept: true });
  });
  sidebar.querySelectorAll<HTMLButtonElement>('[data-dip-reject]').forEach((btn) => {
    btn.onclick = () => net.send({ type: 'diploRespond', proposalId: btn.dataset.dipReject!, accept: false });
  });
  sidebar.querySelectorAll<HTMLButtonElement>('[data-focus-node]').forEach((btn) => {
    btn.onclick = () => {
      const n = state!.world.nodes.find((x) => x.id === btn.dataset.focusNode);
      if (n) map.flyTo([n.lat, n.lng], Math.max(map.getZoom(), 7));
    };
  });
  sidebar.querySelectorAll<HTMLButtonElement>('[data-city]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.city === selectedCityId) return;
      selectedCityId = btn.dataset.city!;
      placingCity = false;
      flownToCity = false; // fly to the newly selected city
      render();
    };
  });
  const newBtn = sidebar.querySelector<HTMLButtonElement>('[data-newcity]');
  if (newBtn) {
    newBtn.onclick = () => {
      placingCity = !placingCity;
      render();
    };
  }
  const shipBtn = sidebar.querySelector<HTMLButtonElement>('[data-ship-send]');
  if (shipBtn) {
    shipBtn.onclick = () => {
      const dest = sidebar.querySelector<HTMLSelectElement>('[data-key="ship-dest"]')!.value;
      const cargo: Record<string, number> = {};
      sidebar.querySelectorAll<HTMLInputElement>('[data-ship]').forEach((input) => {
        const n = Number(input.value);
        if (n > 0) cargo[input.dataset.ship!] = n;
      });
      const escort: Record<string, number> = {};
      sidebar.querySelectorAll<HTMLInputElement>('[data-esc]').forEach((input) => {
        const n = Number(input.value);
        if (n > 0) escort[input.dataset.esc!] = n;
      });
      net.send({ type: 'ship', fromCityId: city.id, toCityId: dest, cargo, escort });
    };
  }
  const routeCreateBtn = sidebar.querySelector<HTMLButtonElement>('[data-route-create]');
  if (routeCreateBtn) {
    routeCreateBtn.onclick = () => {
      const dest = sidebar.querySelector<HTMLSelectElement>('[data-key="route-dest"]')!.value;
      const cargo: Record<string, number> = {};
      sidebar.querySelectorAll<HTMLInputElement>('[data-route]').forEach((input) => {
        const n = Number(input.value);
        if (n > 0) cargo[input.dataset.route!] = n;
      });
      net.send({ type: 'routeCreate', fromCityId: city.id, toCityId: dest, cargo });
    };
  }
  sidebar.querySelectorAll<HTMLButtonElement>('[data-route-cancel]').forEach((btn) => {
    btn.onclick = () => net.send({ type: 'routeCancel', routeId: btn.dataset.routeCancel! });
  });
  const roadBuildBtn = sidebar.querySelector<HTMLButtonElement>('[data-road-build]');
  if (roadBuildBtn) {
    roadBuildBtn.onclick = () => {
      const dest = sidebar.querySelector<HTMLSelectElement>('[data-key="road-dest"]')!.value;
      const destCity = myCities().find((c) => c.id === dest);
      if (!destCity) return;
      startDrawingRoad({
        kind: 'city',
        aId: city.id,
        bId: dest,
        start: { lat: city.lat, lng: city.lng },
        end: { lat: destCity.lat, lng: destCity.lng },
        endLabel: destCity.name,
      });
    };
  }
  const roadConnectBtn = sidebar.querySelector<HTMLButtonElement>('[data-road-connect]');
  if (roadConnectBtn) {
    roadConnectBtn.onclick = () => {
      startDrawingRoad({
        kind: 'connect',
        aId: city.id,
        bId: '',
        start: { lat: city.lat, lng: city.lng },
        endLabel: city.name,
      });
    };
  }
  sidebar.querySelectorAll<HTMLButtonElement>('[data-road-up]').forEach((btn) => {
    btn.onclick = () => net.send({ type: 'roadUpgrade', roadId: btn.dataset.roadUp! });
  });
}

function remainingProgress(finishAt: number, now: number): number {
  const remaining = finishAt - now;
  return Math.max(2, Math.min(98, 100 - (remaining / 60000) * 100));
}

// ---- attack form (shared by city/outpost/caravan popups) ----

function attackForm(
  el: HTMLElement,
  targetType: 'city' | 'outpost' | 'caravan' | 'road',
  targetId: string,
  label: string,
) {
  const myCity = selectedCity();
  if (!myCity) return;
  const wrap = document.createElement('div');
  wrap.className = 'popup-attack';
  let html = myCities().length > 1 ? `<div class="dim" style="margin:4px 0">Launching from 🏙 ${escapeHtml(myCity.name)} — switch cities in the panel to send from another.</div>` : '';
  for (const u of UNIT_IDS) {
    if (myCity.units[u] < 1) continue;
    html += `<div class="unit-row">
      <span>${UNIT_INFO[u].icon} ${UNIT_INFO[u].name} <span class="dim">(have ${myCity.units[u]})</span></span>
      <input type="number" min="0" max="${myCity.units[u]}" value="0" data-atk="${u}" />
    </div>`;
  }
  if (UNIT_IDS.every((u) => myCity.units[u] < 1)) {
    wrap.innerHTML = `<div class="dim" style="margin-top:6px">No troops in ${escapeHtml(myCity.name)}. Train some, or switch to a city that has an army.</div>`;
    el.appendChild(wrap);
    return;
  }
  // City attacks let you choose intent: raid (loot), sack (demolish), conquer (take it).
  if (targetType === 'city') {
    html += `<div class="intent" style="margin-top:6px">
      <label><input type="radio" name="intent" value="raid" checked /> 🗡 Raid <span class="dim">— loot & wreck garrison</span></label>
      <label><input type="radio" name="intent" value="sack" /> 🔥 Sack <span class="dim">— demolish buildings (needs 🏹 catapults)</span></label>
      <label><input type="radio" name="intent" value="conquer" /> 🏰 Conquer <span class="dim">— take the city (catapults must breach the walls; needs an empire slot free)</span></label>
    </div>`;
  }
  html += `<button class="danger" data-send style="width:100%;margin-top:6px">${label}</button>`;
  wrap.innerHTML = html;
  wrap.querySelector<HTMLButtonElement>('[data-send]')!.addEventListener('click', () => {
    const units: Partial<Record<UnitId, number>> = {};
    wrap.querySelectorAll<HTMLInputElement>('[data-atk]').forEach((input) => {
      const n = Number(input.value);
      if (n > 0) units[input.dataset.atk as UnitId] = n;
    });
    const intent =
      (wrap.querySelector<HTMLInputElement>('input[name="intent"]:checked')?.value as
        | 'raid'
        | 'sack'
        | 'conquer') ?? 'raid';
    net.send({ type: 'attack', cityId: myCity.id, targetType, targetId, units, intent });
    map.closePopup();
  });
  el.appendChild(wrap);
}

// ---- world cities ----

const cityMarkers = new Map<string, L.Marker>();

function renderCities() {
  const seen = new Set<string>();
  for (const city of state!.world.cities) {
    seen.add(city.id);
    const mine = city.ownerId === myPlayerId;
    const html = `<div class="city-marker ${mine ? 'mine' : ''}">${mine ? '🏰' : '🏯'}<div class="label">${escapeHtml(city.name)}</div></div>`;
    let marker = cityMarkers.get(city.id);
    if (!marker) {
      marker = L.marker([city.lat, city.lng], {
        icon: L.divIcon({ className: '', html, iconSize: [90, 36], iconAnchor: [45, 18] }),
      }).addTo(cityLayer);
      cityMarkers.set(city.id, marker);
    } else {
      marker.setIcon(L.divIcon({ className: '', html, iconSize: [90, 36], iconAnchor: [45, 18] }));
    }
    marker.unbindPopup();
    marker.bindPopup(cityPopup(city, mine), { minWidth: 220 });
  }
  for (const [id, marker] of cityMarkers) {
    if (!seen.has(id)) {
      marker.remove();
      cityMarkers.delete(id);
    }
  }
}

function cityPopup(city: CityView, mine: boolean): () => HTMLElement {
  return () => {
    const el = document.createElement('div');
    el.innerHTML = `<b>${escapeHtml(city.name)}</b>${city.oathbreaker ? ' <span title="This ruler broke a truce">🚩</span>' : ''}<br/>
      <span class="dim">${city.tag ? `[${escapeHtml(city.tag)}] ` : ''}${mine ? 'Your city' : escapeHtml(city.ownerName)} · size ${city.size}${city.oathbreaker ? ' · <span style="color:#e5484d">oathbreaker</span>' : ''}</span>`;
    if (mine) {
      if (city.id !== selectedCityId) {
        const btn = document.createElement('button');
        btn.style.cssText = 'width:100%;margin-top:8px';
        btn.textContent = '⚙️ Manage this city';
        btn.onclick = () => {
          selectedCityId = city.id;
          placingCity = false;
          map.closePopup();
          render();
        };
        el.appendChild(btn);
      }
    } else {
      attackForm(el, 'city', city.id, '⚔️ Attack city');
      tributeForm(el, city);
      diploForm(el, city);
    }
    return el;
  };
}

/** Diplomacy with another empire: demand tribute, offer a truce, offer peace. */
function diploForm(el: HTMLElement, target: CityView) {
  const wrap = document.createElement('div');
  wrap.className = 'popup-attack';
  wrap.innerHTML =
    `<div class="dim" style="margin:6px 0 2px">🕊 Diplomacy with ${escapeHtml(target.ownerName)}:</div>` +
    `<div class="unit-row"><span>Demand 🪙</span><input type="number" min="1" value="100" data-dip-gold /></div>` +
    `<div class="unit-row"><span>Duration (game h)</span><input type="number" min="1" value="72" data-dip-hrs /></div>` +
    `<button data-dip="tribute" style="width:100%;margin-top:4px">💰 Demand tribute</button>` +
    `<button data-dip="truce" class="secondary" style="width:100%;margin-top:4px">🕊 Offer truce</button>` +
    `<button data-dip="peace" class="secondary" style="width:100%;margin-top:4px">🕊 Offer permanent peace</button>`;
  wrap.querySelectorAll<HTMLButtonElement>('[data-dip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.dip as 'tribute' | 'truce' | 'peace';
      const durationHrs = Number(wrap.querySelector<HTMLInputElement>('[data-dip-hrs]')!.value) || 72;
      const gold = Number(wrap.querySelector<HTMLInputElement>('[data-dip-gold]')!.value) || 0;
      net.send({
        type: 'diplo',
        toPlayerId: target.ownerId,
        kind,
        durationHrs,
        ...(kind === 'tribute' ? { cargo: { gold } } : {}),
      });
      map.closePopup();
    });
  });
  el.appendChild(wrap);
}

/** Send tribute (resources) to another player's city. */
function tributeForm(el: HTMLElement, target: CityView) {
  const from = selectedCity();
  if (!from) return;
  const wrap = document.createElement('div');
  wrap.className = 'popup-attack';
  wrap.innerHTML =
    `<div class="dim" style="margin:6px 0 2px">🎁 Send tribute from ${escapeHtml(from.name)}:</div>` +
    (['food', 'wood', 'stone', 'gold'] as const)
      .map(
        (r) =>
          `<div class="unit-row"><span>${RES_ICON[r]} <span class="dim">(have ${fmt(from.resources[r])})</span></span>
        <input type="number" min="0" max="${from.resources[r]}" value="0" data-trib="${r}" /></div>`,
      )
      .join('') +
    `<button data-trib-send style="width:100%;margin-top:6px">🎁 Send tribute</button>`;
  wrap.querySelector<HTMLButtonElement>('[data-trib-send]')!.addEventListener('click', () => {
    const cargo: Record<string, number> = {};
    wrap.querySelectorAll<HTMLInputElement>('[data-trib]').forEach((input) => {
      const n = Number(input.value);
      if (n > 0) cargo[input.dataset.trib!] = n;
    });
    net.send({ type: 'ship', fromCityId: from.id, toCityId: target.id, cargo });
    map.closePopup();
  });
  el.appendChild(wrap);
}

// ---- resource nodes ----

const nodeMarkers = new Map<string, L.Marker>();

function renderNodes() {
  const seen = new Set<string>();
  for (const node of state!.world.nodes) {
    seen.add(node.id);
    const info = NODE_INFO[node.type];
    const o = node.outpost;
    const mine = o && o.ownerId === myPlayerId;
    const cls = o ? (mine ? 'node-marker owned' : 'node-marker enemy') : 'node-marker free';
    const flag = o ? `<div class="label">${mine ? '⛺ yours' : `⛺ ${escapeHtml(o.ownerName)}`}</div>` : '';
    const html = `<div class="${cls}">${info.icon}${flag}</div>`;
    let marker = nodeMarkers.get(node.id);
    if (!marker) {
      marker = L.marker([node.lat, node.lng], {
        icon: L.divIcon({ className: '', html, iconSize: [80, 34], iconAnchor: [40, 17] }),
      }).addTo(nodeLayer);
      nodeMarkers.set(node.id, marker);
    } else {
      marker.setIcon(L.divIcon({ className: '', html, iconSize: [80, 34], iconAnchor: [40, 17] }));
    }
    marker.unbindPopup();
    marker.bindPopup(nodePopup(node.id), { minWidth: 230 });
  }
  for (const [id, marker] of nodeMarkers) {
    if (!seen.has(id)) {
      marker.remove();
      nodeMarkers.delete(id);
    }
  }
}

function nodePopup(nodeId: string): () => HTMLElement {
  return () => {
    const el = document.createElement('div');
    const node = state?.world.nodes.find((n) => n.id === nodeId);
    if (!node) return el;
    const info = NODE_INFO[node.type];
    const now = serverNow();
    const o = node.outpost;
    let html = `<b>${info.icon} ${info.name}</b><br/>
      <span class="dim">${info.res} · +${fmt(node.perHour)}/h when claimed</span>`;
    if (o) {
      const mine = o.ownerId === myPlayerId;
      html += `<br/><span class="dim">⛺ ${mine ? 'Your outpost' : `${escapeHtml(o.ownerName)}'s outpost`}${
        o.readyAt > now ? ` (building, ${fmtDuration(o.readyAt - now)})` : ` · stock ${fmt(o.stock)}`
      }${node.type !== 'fish' ? ` · road lv ${o.roadLevel}` : ''}</span>`;
    }
    el.innerHTML = html;
    const sc = selectedCity();
    if (!o && sc) {
      const btn = document.createElement('button');
      btn.style.cssText = 'width:100%;margin-top:8px';
      btn.textContent = '⛺ Build outpost (100🌾 250🪵 150🪨 50🪙)';
      btn.onclick = () => {
        net.send({ type: 'outpost', cityId: sc.id, nodeId });
        map.closePopup();
      };
      el.appendChild(btn);
      if (myCities().length > 1) {
        const note = document.createElement('div');
        note.className = 'dim';
        note.style.cssText = 'margin-top:6px;font-size:11px';
        note.textContent = `Claimed by 🏙 ${sc.name} (must be within 600 km).`;
        el.appendChild(note);
      }
    } else if (o && o.ownerId === myPlayerId) {
      if (node.type !== 'fish' && o.roadLevel < 2 && !o.roadBuild && o.readyAt <= now) {
        const btn = document.createElement('button');
        btn.style.cssText = 'width:100%;margin-top:8px';
        const first = o.roadLevel === 0;
        btn.textContent = first
          ? '🛤 Draw supply road to your city'
          : `🛤 Upgrade road to level ${o.roadLevel + 1} (+40% caravan speed)`;
        const ownerCity = myCities().find((c) => c.id === o.cityId);
        btn.onclick = () => {
          if (first && ownerCity) {
            startDrawingRoad({
              kind: 'outpost',
              aId: node.id,
              bId: ownerCity.id,
              start: { lat: node.lat, lng: node.lng },
              end: { lat: ownerCity.lat, lng: ownerCity.lng },
              endLabel: ownerCity.name,
            });
          } else {
            net.send({ type: 'road', nodeId });
            map.closePopup();
          }
        };
        el.appendChild(btn);
      }
    } else if (o) {
      attackForm(el, 'outpost', nodeId, '🚩 Capture outpost');
    }
    return el;
  };
}

// ---- roads ----

let roadShapes: L.Polyline[] = [];

function renderRoads() {
  for (const r of roadShapes) r.remove();
  roadShapes = [];
  for (const road of state!.world.roads) {
    const enemyCityRoad = road.city && road.ownerId && road.ownerId !== myPlayerId;
    const pts =
      road.path && road.path.length >= 2
        ? road.path
        : [
            { lat: road.fromLat, lng: road.fromLng },
            { lat: road.toLat, lng: road.toLng },
          ];
    const bindRaze = (line: L.Polyline) => {
      if (!enemyCityRoad || !road.id) return;
      const roadId = road.id;
      const label = `${road.ownerName}'s road`;
      line.bindPopup(() => {
        const el = document.createElement('div');
        el.innerHTML = `<b>🛤 ${escapeHtml(label)}</b> <span class="dim">lv ${road.level}</span><br/>
          <span class="dim">Raze it to strip the shipment speed bonus. Catapults level it in one hit.</span>`;
        attackForm(el, 'road', roadId, '🧨 Raze road');
        return el;
      });
    };
    // Draw each segment; segments over water render as a dashed blue sea lane.
    for (let i = 1; i < pts.length; i++) {
      const sea = road.water ? !!road.water[i - 1] : false;
      const style: L.PolylineOptions = sea
        ? { color: '#4aa3d6', weight: 2 + road.level, opacity: 0.85, dashArray: '2 9', interactive: !!enemyCityRoad }
        : road.city
          ? { color: '#e0c060', weight: 2 + road.level, opacity: 0.85, interactive: !!enemyCityRoad }
          : { color: '#b08d57', weight: 1.5 + road.level, opacity: 0.7, interactive: false };
      const seg = L.polyline(
        [
          [pts[i - 1].lat, pts[i - 1].lng],
          [pts[i].lat, pts[i].lng],
        ],
        style,
      ).addTo(roadLayer);
      bindRaze(seg);
      roadShapes.push(seg);
    }
  }
}

// ---- moving things (armies & caravans) ----

interface MoveGfx {
  line: L.Polyline;
  dot: L.Marker | L.CircleMarker;
  path: PathPoint[];
  departAt: number;
}

const moveGfx = new Map<string, MoveGfx>();

function renderMovements() {
  const seen = new Set<string>();

  for (const army of state!.world.armies) {
    const key = `a:${army.id}`;
    seen.add(key);
    const mine = army.ownerId === myPlayerId;
    const hostile = !mine && army.mission === 'attack';
    const color = mine ? '#f0b429' : hostile ? '#e5484d' : '#7a8194';
    upsertMove(key, army.path, army.departAt, color, '6 6', () => {
      const el = document.createElement('div');
      el.innerHTML = `<b>${mine ? 'Your army' : `${escapeHtml(army.ownerName)}'s army`}</b><br/>
        <span class="dim">${army.mission === 'attack' ? 'attacking' : 'returning'} · arrives ${fmtDuration(army.arriveAt - serverNow())}</span>
        ${army.units ? `<br/><span class="dim">${UNIT_IDS.filter((u) => army.units![u] > 0).map((u) => `${UNIT_INFO[u].icon}${army.units![u]}`).join(' ')}</span>` : ''}`;
      return el;
    });
  }

  const caravanLabel = { harvest: 'caravan', transfer: 'transfer', tribute: 'tribute', trade: 'trade shipment' } as const;
  const caravanEmoji = { harvest: '📦', transfer: '🚚', tribute: '🎁', trade: '📈' } as const;
  for (const caravan of state!.world.caravans) {
    const key = `v:${caravan.id}`;
    seen.add(key);
    const mine = caravan.ownerId === myPlayerId;
    const color = mine ? '#46a758' : '#c88f4a';
    const emoji = caravanEmoji[caravan.kind];
    upsertMove(
      key,
      caravan.path,
      caravan.departAt,
      color,
      '2 6',
      () => {
        const el = document.createElement('div');
        const guard = caravan.escortTotal > 0 ? ` · 🛡 escort ×${caravan.escortTotal}` : '';
        el.innerHTML = `<b>${emoji} ${mine ? 'Your' : `${escapeHtml(caravan.ownerName)}'s`} ${caravanLabel[caravan.kind]}</b><br/>
          <span class="dim">${caravan.cargoTotal} goods${guard} · arrives ${fmtDuration(caravan.arriveAt - serverNow())}</span>`;
        if (!mine) {
          if (caravan.escortTotal > 0) {
            const warn = document.createElement('div');
            warn.className = 'dim';
            warn.style.cssText = 'margin-top:4px;color:#e0b050';
            warn.textContent = `⚠️ Guarded by ${caravan.escortTotal} troops — bring a stronger force.`;
            el.appendChild(warn);
          }
          attackForm(el, 'caravan', caravan.id, '🏴 Raid it');
        }
        return el;
      },
      emoji,
    );
  }

  for (const [key, gfx] of moveGfx) {
    if (!seen.has(key)) {
      gfx.line.remove();
      gfx.dot.remove();
      moveGfx.delete(key);
    }
  }
}

function upsertMove(
  key: string,
  path: PathPoint[],
  departAt: number,
  color: string,
  dash: string,
  popup: () => HTMLElement,
  emoji?: string,
) {
  const latlngs = path.map((p) => [p.lat, p.lng]) as [number, number][];
  let gfx = moveGfx.get(key);
  if (!gfx) {
    const line = L.polyline(latlngs, { color, weight: 2, dashArray: dash, opacity: 0.75 }).addTo(
      moveLineLayer,
    );
    const start = pathPosAt(path, serverNow() - departAt);
    const dot = emoji
      ? L.marker([start.lat, start.lng], {
          icon: L.divIcon({ className: '', html: `<div class="cargo-marker">${emoji}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
        }).addTo(moveDotLayer)
      : L.circleMarker([start.lat, start.lng], {
          radius: 6,
          color: '#fff',
          weight: 2,
          fillColor: color,
          fillOpacity: 1,
        }).addTo(moveDotLayer);
    gfx = { line, dot, path, departAt };
    moveGfx.set(key, gfx);
  } else {
    gfx.path = path;
    gfx.departAt = departAt;
    gfx.line.setLatLngs(latlngs);
    gfx.line.setStyle({ color });
    if (gfx.dot instanceof L.CircleMarker) gfx.dot.setStyle({ fillColor: color });
  }
  gfx.dot.unbindPopup();
  gfx.dot.bindPopup(popup, { minWidth: 220 });
}

// Animate army/caravan dots along their paths.
setInterval(() => {
  const now = serverNow();
  for (const gfx of moveGfx.values()) {
    const pos = pathPosAt(gfx.path, now - gfx.departAt);
    gfx.dot.setLatLng([pos.lat, pos.lng]);
  }
}, 250);

// Re-render countdowns in the sidebar every second.
setInterval(() => {
  const city = selectedCity();
  if (!city || !state) return;
  const busy =
    city.buildQueue ||
    city.trainQueue.length ||
    city.shipBuild ||
    state.world.nodes.some(
      (n) => n.outpost && n.outpost.ownerId === myPlayerId && (n.outpost.readyAt > serverNow() || n.outpost.roadBuild),
    );
  if (busy) renderSidebar();
}, 1000);
