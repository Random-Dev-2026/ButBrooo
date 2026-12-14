// But Brooo Lifts: a live "who's lifting" board for the league.
// No build step. Firebase Firestore keeps everyone in sync.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, setDoc, addDoc, deleteDoc,
  onSnapshot, query, orderBy, limit
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

/* ---------- constants ---------- */
const TYPES = ["Lift", "Run", "Cardio", "Other"];
const DEVICES = ["Apple Watch", "WHOOP", "Other", "None"];
const PALETTE = [
  ["#2C3A10", "#C8FF3C"], ["#4A2622", "#FFC2B9"], ["#1B2E4A", "#A9CBFF"],
  ["#33264A", "#D3BDFF"], ["#4A3A16", "#FFD98A"], ["#143B38", "#9DEBE2"]
];
const DEFAULT_ACTIONS = ["Let's go", "Beast", "Save me a spot", "One more set"];
const EXERCISES = [
  "Push-ups", "Squats", "Pull-ups", "Lunges", "Dips", "Sit-ups",
  "Bench press", "Dumbbell curl", "Dumbbell press", "Dumbbell row", "Shoulder press",
  "Deadlift", "Back squat", "Lat pulldown", "Leg press", "Tricep extension"
];
const BODYWEIGHT = new Set(["Push-ups", "Squats", "Pull-ups", "Lunges", "Dips", "Sit-ups"]);
const STALE_MS = 10 * 60 * 1000;      // a "live" person with no heartbeat for 10 min counts as gone
const HEARTBEAT_MS = 90 * 1000;
const WATCH_FRESH_MS = 70 * 1000;
const MUSIC_HOSTS = ["open.spotify.com", "spotify.link", "music.apple.com", "geo.music.apple.com", "itunes.apple.com"];
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const LEAGUE_RE = /^[a-z0-9-]{4,30}$/;

const ICON = {
  bell: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
  music: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
};

/* ---------- tiny helpers ---------- */
const $ = (s) => document.querySelector(s);
const app = $("#app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } }
};
const pad = (n) => String(n).padStart(2, "0");
const trimNum = (n) => String(Math.round(Number(n) * 100) / 100);
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(x)}` : `${pad(m)}:${pad(x)}`;
}
function ago(ts) {
  if (!ts) return "a while ago";
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
const initials = (n) => {
  const p = String(n || "?").trim().split(/\s+/);
  return ((p[0]?.[0] || "?") + (p.length > 1 ? p[p.length - 1][0] : p[0]?.[1] || "")).toUpperCase();
};
const colorOf = (m) => PALETTE[(m?.color ?? 0) % PALETTE.length];
const isLive = (m) => !!(m && m.live && Date.now() - (m.lastSeen || 0) < STALE_MS);
const fmtSet = (s) => (s.w > 0 ? `${s.ex} · ${trimNum(s.w)} ${s.u || "lb"} × ${s.r}` : `${s.ex} · ${s.r} reps`);
const setsOf = (m) => (Array.isArray(m?.log) ? m.log : []);
const people = () => Object.values(S.members).filter((m) => m.username);   // hides old test entries with no login

/* ---------- state ---------- */
const S = {
  me: store.get("lifts.me", null),
  members: {}, workouts: [], actions: [], pings: [], watchers: [],
  alerts: store.get("lifts.alerts", { all: true, ids: {} }),
  draft: {}, pd: null, mode: "signup", err: "", ok: "", notice: "", busy: false, unseen: 0,
  unsub: [], watchUnsub: null, loaded: { members: false, pings: false },
  liveTimer: null, watchTimer: null, watching: null
};
let db = null;
let LG = S.me?.league || "";
let wakeLock = null;

const setLeague = (code) => { LG = code; };
const col = (...p) => collection(db, "leagues", LG, ...p);
const dref = (...p) => doc(db, "leagues", LG, ...p);
const meDoc = () => S.members[S.me?.id];
const meLive = () => !!meDoc()?.live;
const patchMe = (data) => setDoc(dref("members", S.me.id), data, { merge: true }).catch(fail);

function fail(err) {
  console.error(err);
  toast("Can't reach the league right now. Check your connection.");
}

/* ---------- passwords (hashed, never stored in plain text) ---------- */
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const newSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));
async function hashPw(pw, salt) {
  if (!crypto?.subtle) throw new Error("no-crypto");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}
async function getAccount(username) {
  const s = await getDoc(dref("accounts", username));
  return s.exists() ? s.data() : null;
}

/* ---------- music links ---------- */
function safeMusic(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && MUSIC_HOSTS.includes(u.hostname);
  } catch { return false; }
}
function titleFromSlug(u) {
  const seg = u.pathname.split("/").filter(Boolean);
  const i = seg.findIndex((s) => ["album", "playlist", "song", "station", "artist"].includes(s));
  const slug = i >= 0 ? seg[i + 1] : "";
  if (!slug || /^\d+$/.test(slug) || slug.startsWith("pl.")) return "Apple Music";
  try {
    return decodeURIComponent(slug).replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 80);
  } catch { return "Apple Music"; }
}
// Accepts a bare link or a whole "Check out this song https://..." share message.
function parseMusic(raw) {
  const text = (raw || "").trim();
  if (!text) return null;
  const found = text.match(/https?:\/\/[^\s]+/);
  const link = found ? found[0].replace(/^http:\/\//i, "https://") : text;
  if (!safeMusic(link)) return { bad: true };
  const u = new URL(link);
  const spotify = u.hostname.includes("spotify");
  return { url: u.href, source: spotify ? "Spotify" : "Apple Music", title: spotify ? "Spotify link" : titleFromSlug(u) };
}
async function fillSpotifyTitle(music) {
  if (!music || !music.url.startsWith("https://open.spotify.com/")) return;
  try {
    const r = await fetch("https://open.spotify.com/oembed?url=" + encodeURIComponent(music.url));
    if (!r.ok) return;
    const j = await r.json();
    if (j.title && meLive()) patchMe({ music: { ...music, title: String(j.title).slice(0, 80) } });
  } catch { /* keep the generic title */ }
}

/* ---------- notifications ---------- */
const wantAlert = (id) => S.alerts.all || !!S.alerts.ids[id];
function toast(text, hash) {
  const box = $("#toast");
  const el = document.createElement(hash ? "a" : "div");
  if (hash) el.href = hash;
  el.textContent = text;
  el.addEventListener("click", () => el.remove());
  box.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}
function push(title, body, hash) {
  S.unseen++;
  toast(`${title}: ${body}`, hash);
  try { navigator.vibrate?.(120); } catch { /* not supported */ }
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    navigator.serviceWorker?.ready
      .then((r) => r.showNotification(title, { body, icon: "icon-192.png", badge: "icon-192.png", data: { hash } }))
      .catch(() => {});
  }
  refresh();
}
const notifyLive = (m) => m.username && wantAlert(m.id) && push(`${m.name} is live`, `${m.title || m.type} just started`, `#/u/${m.id}`);
const notifyPing = (p) => push(p.fromName || "A bro", p.text, "#/live");

/* ---------- Firestore listeners ---------- */
function stopListen() {
  S.unsub.forEach((f) => f());
  S.unsub = [];
  stopWatchersListen();
}
function listen() {
  stopListen();
  S.loaded = { members: false, pings: false };
  S.unsub.push(onSnapshot(col("members"), (snap) => {
    const first = !S.loaded.members;
    snap.docChanges().forEach((ch) => {
      const id = ch.doc.id;
      if (ch.type === "removed") { delete S.members[id]; return; }
      const m = { ...ch.doc.data(), id };
      const wasLive = isLive(S.members[id]);
      S.members[id] = m;
      if (id === S.me.id) {
        syncMe(m);
        m.live ? ensureLiveServices() : stopLiveServices();
      } else if (!first && isLive(m) && !wasLive) notifyLive(m);
    });
    S.loaded.members = true;
    if (!S.members[S.me.id]) ensureMember();
    refresh();
  }, fail));
  S.unsub.push(onSnapshot(query(col("members", S.me.id, "pings"), orderBy("ts", "desc"), limit(20)), (snap) => {
    const first = !S.loaded.pings;
    snap.docChanges().forEach((ch) => { if (ch.type === "added" && !first) notifyPing(ch.doc.data()); });
    S.pings = snap.docs.map((d) => d.data());
    S.loaded.pings = true;
    refresh();
  }, fail));
  S.unsub.push(onSnapshot(query(col("workouts"), orderBy("endedAt", "desc"), limit(6)), (snap) => {
    S.workouts = snap.docs.map((d) => d.data());
    refresh();
  }, fail));
  S.unsub.push(onSnapshot(query(col("actions"), orderBy("ts", "asc")), (snap) => {
    S.actions = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
    refresh();
  }, fail));
}
function stopWatchersListen() { S.watchUnsub?.(); S.watchUnsub = null; S.watchers = []; }

// Keep this device's copy of my details matching what's saved (e.g. after editing on another phone).
function syncMe(m) {
  const next = {
    ...S.me,
    name: m.name || S.me.name, device: m.device || S.me.device,
    unit: m.unit || S.me.unit, username: m.username || S.me.username
  };
  if (JSON.stringify(next) !== JSON.stringify(S.me)) { S.me = next; store.set("lifts.me", S.me); }
}
function ensureMember() {
  patchMe({
    id: S.me.id, username: S.me.username, name: S.me.name, device: S.me.device,
    color: S.me.color, unit: S.me.unit || "lb", live: false, lastSeen: Date.now()
  });
}

/* ---------- my live session services ---------- */
async function lockScreen() {
  try {
    if ("wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    }
  } catch { /* not allowed */ }
}
function ensureLiveServices() {
  if (!S.liveTimer) S.liveTimer = setInterval(() => patchMe({ lastSeen: Date.now() }), HEARTBEAT_MS);
  if (!S.watchUnsub) {
    S.watchUnsub = onSnapshot(col("members", S.me.id, "watchers"), (snap) => {
      S.watchers = snap.docs.map((d) => d.data());
      refresh();
    }, () => {});
  }
  lockScreen();
}
function stopLiveServices() {
  clearInterval(S.liveTimer); S.liveTimer = null;
  stopWatchersListen();
  wakeLock?.release?.().catch?.(() => {}); wakeLock = null;
}
function touch() {
  if (S.me && S.members[S.me.id]) patchMe({ lastSeen: Date.now() });
}

/* ---------- watching someone ---------- */
function startWatching(id) {
  if (S.watching === id) return;
  stopWatching();
  S.watching = id;
  const beat = () => setDoc(dref("members", id, "watchers", S.me.id), { name: S.me.name, ts: Date.now() }).catch(() => {});
  beat();
  S.watchTimer = setInterval(beat, 25000);
}
function stopWatching() {
  if (!S.watching) return;
  clearInterval(S.watchTimer); S.watchTimer = null;
  deleteDoc(dref("members", S.watching, "watchers", S.me.id)).catch(() => {});
  S.watching = null;
}

/* ---------- views ---------- */
function header(opts = {}) {
  const left = opts.back
    ? `<a class="back" href="${opts.back}" aria-label="Back">${ICON.back}</a><span class="brand" style="flex:1">${esc(opts.title || "")}</span>`
    : `<a class="brand" href="../">BUT BROOO <span>LIFTS</span></a>`;
  const bell = opts.bell === false ? "" :
    `<a class="bell" href="#/alerts" aria-label="Alerts${S.unseen ? ", " + S.unseen + " new" : ""}">${ICON.bell}${S.unseen ? `<span class="badge">${S.unseen}</span>` : ""}</a>`;
  let avatar = "";
  if (opts.avatar !== false && S.me) {
    const [bg, fg] = colorOf(S.me);
    avatar = `<a class="bell" href="#/profile" aria-label="Your profile" style="background:${bg};color:${fg};border-color:${bg};font-weight:600;font-size:14px">${esc(initials(S.me.name))}</a>`;
  }
  return `<header class="hd">${left}<div class="hd-r">${bell}${avatar}</div></header>`;
}
const stat = (label, val) => `<div><div class="lab">${label}</div><div class="val">${val}</div></div>`;

function musicRow(m) {
  if (!m || !safeMusic(m.url)) return "";
  return `<a class="music" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(m.title)} in ${esc(m.source)}">
    <span class="mi">${ICON.music}</span><div class="mt"><b>${esc(m.title)}</b><span>${esc(m.source)}</span></div><span class="go">Open</span></a>`;
}
function tile(m, mine) {
  const [bg, fg] = colorOf(m);
  const music = m.music && safeMusic(m.music.url) ? m.music : null;
  const href = mine ? "#/live" : `#/u/${esc(m.id)}`;
  const log = setsOf(m);
  const last = log[log.length - 1];
  return `<article class="tile${mine ? " mine" : ""}">
    <a class="tile-top" href="${href}">
      <div class="who">
        <span class="av" style="background:${bg};color:${fg}">${esc(initials(m.name))}</span>
        <div class="who-t"><div class="nm">${esc(m.name)}${mine ? " (you)" : ""}</div><div class="sub">${esc(m.title || m.type)} · ${esc(m.device || "")}</div></div>
        <span class="livetag"><i></i>LIVE</span>
      </div>
      <div class="stats">
        ${stat("Time", `<span data-since="${Number(m.startedAt) || Date.now()}">${fmtDur(Date.now() - (m.startedAt || Date.now()))}</span>`)}
        ${stat("Sets", log.length || Number(m.sets) || 0)}
        ${stat("Heart", m.hr ? `<span class="hr">${Number(m.hr)}</span>` : `<span class="dash">--</span>`)}
      </div>
      ${last ? `<div class="nowset"><span class="lab">Last set</span><b>${esc(fmtSet(last))}</b></div>` : ""}
    </a>
    ${musicRow(music)}
    ${mine ? "" : `<div class="acts"><a class="btn" href="${href}">Watch</a>${music ? `<a class="btn lime" href="${esc(music.url)}" target="_blank" rel="noopener noreferrer">Join music</a>` : ""}</div>`}
  </article>`;
}

function viewJoin() {
  const d = S.draft, signup = S.mode !== "signin", dev = d.device || "Apple Watch";
  const input = (id, label, key, attrs, hint) => `<div class="field"><label class="lab" for="${id}">${label}</label>
    <input id="${id}" ${attrs} value="${esc(d[key] || "")}" data-draft="${key}">${hint ? `<p class="hint">${hint}</p>` : ""}</div>`;
  return `<div class="wrap narrow">${header({ bell: false, avatar: false })}
    <h1 class="t" tabindex="-1">${signup ? "Join the floor" : "Welcome back"}</h1>
    <p class="lead">${signup ? "Make a login so your workouts follow you to any phone." : "Sign in to pick up where you left off."}</p>
    ${S.notice ? `<div class="note">${esc(S.notice)}</div>` : ""}
    <form id="joinForm" class="stack" novalidate>
      ${signup ? input("jn", "Display name", "name", 'type="text" maxlength="20" autocomplete="nickname"', "What everyone sees on your tile.") : ""}
      ${input("ju", "Username", "username", 'type="text" maxlength="20" autocapitalize="none" autocorrect="off" autocomplete="username"', signup ? "Letters, numbers and underscores. You sign in with this." : "")}
      ${input("jp", "Your password", "password", `type="password" autocomplete="${signup ? "new-password" : "current-password"}"`, signup ? "At least 6 characters. Only you know this one." : "")}
      ${input("jl", "League password", "league", 'type="password" maxlength="30" autocapitalize="none" autocomplete="off"', "Same for everyone in the league. Ask the organizer.")}
      ${signup ? `<div class="field"><div class="lab" id="dv">What do you wear?</div>
        <div class="pills" role="group" aria-labelledby="dv">${DEVICES.map((x) => `<button type="button" class="pill" data-act="pickDevice" data-v="${esc(x)}" aria-pressed="${x === dev}">${esc(x)}</button>`).join("")}</div>
        <p class="hint">Just a label on your tile. You tap Go live to start.</p></div>` : ""}
      ${S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : ""}
      <button class="btn lime big block" type="submit"${S.busy ? " disabled" : ""}>${S.busy ? "One sec..." : signup ? "Create login" : "Sign in"}</button>
      <button type="button" class="btn block" data-act="toggleMode">${signup ? "I already have a login" : "Create a new login"}</button>
    </form></div>`;
}

function viewHome() {
  const all = people();
  const live = all.filter((m) => m.id !== S.me.id && isLive(m)).sort((a, b) => b.startedAt - a.startedAt);
  const mine = meDoc();
  const iLive = meLive();
  const others = all.filter((m) => m.id !== S.me.id && !isLive(m)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  const count = live.length + (iLive ? 1 : 0);
  const recent = S.workouts.filter((w) => S.members[w.uid]?.username);
  return `<div class="wrap">${header()}
    <h1 class="t" tabindex="-1">Who's lifting</h1>
    <p class="lead">${count === 0 ? "Nobody is live right now." : `${count} ${count === 1 ? "bro" : "bros"} live right now`} · ${all.length} in the league</p>
    ${count === 0 ? `<div class="empty"><b>It's quiet</b><p>Start a workout and your tile shows up here for everyone.</p></div>` : ""}
    <div class="grid">${iLive && mine ? tile(mine, true) : ""}${live.map((m) => tile(m, false)).join("")}</div>
    ${others.length ? `<h2 class="sec">In the league</h2><div class="card">${others.map((m) => {
      const [bg, fg] = colorOf(m);
      return `<a class="rowi" href="#/u/${esc(m.id)}"><span class="av" style="background:${bg};color:${fg}">${esc(initials(m.name))}</span><div class="grow"><b>${esc(m.name)}</b><span>Active ${ago(m.lastSeen)}</span></div></a>`;
    }).join("")}</div>` : ""}
    ${recent.length ? `<h2 class="sec">Recent lifts</h2><div class="card">${recent.map((w) => {
      const m = S.members[w.uid];
      const [bg, fg] = colorOf(m);
      return `<div class="rowi"><span class="av" style="background:${bg};color:${fg}">${esc(initials(m.name))}</span><div class="grow"><b>${esc(m.name)} finished ${esc(w.title || w.type)}</b><span>${Math.max(1, Math.round((w.durationMs || 0) / 60000))} min${w.sets ? ` · ${Number(w.sets)} sets` : ""} · ${ago(w.endedAt)}</span></div></div>`;
    }).join("")}</div>` : ""}
    <div class="stickybar"><div class="in">${iLive
      ? `<a class="btn lime big" href="#/live">Back to your workout</a>`
      : `<a class="btn lime big" href="#/start">${ICON.plus} Start workout</a>`}</div></div>
  </div>`;
}

function viewStart() {
  const d = S.draft;
  const type = d.type || "Lift";
  const sm = d.shareMusic !== false, sh = d.shareHr !== false;
  const others = people().filter((m) => m.id !== S.me.id).length;
  const sw = (act, on, label) => `<button type="button" class="sw" role="switch" aria-checked="${on}" aria-label="${label}" data-act="${act}"><i></i></button>`;
  return `<div class="wrap narrow">${header({ back: "#/", title: "New workout", bell: false, avatar: false })}
    <form id="startForm" class="stack" novalidate>
      <div class="field"><div class="lab" id="ty">What are you doing?</div>
        <div class="pills" role="group" aria-labelledby="ty">${TYPES.map((x) => `<button type="button" class="pill" data-act="pickType" data-v="${x}" aria-pressed="${x === type}">${x}</button>`).join("")}</div></div>
      <div class="field"><label class="lab" for="st">Name it (optional)</label>
        <input id="st" type="text" maxlength="30" placeholder="Push day" value="${esc(d.title || "")}" data-draft="title"></div>
      <div class="field"><label class="lab" for="sm">What are you listening to? (optional)</label>
        <input id="sm" type="text" inputmode="url" autocapitalize="none" autocorrect="off" placeholder="Paste a Spotify or Apple Music link" value="${esc(d.music || "")}" data-draft="music">
        <p class="hint">In Spotify or Apple Music tap Share, then Copy Link. Bros can tap it to open it.</p></div>
      <div class="field"><div class="lab">What bros see</div>
        <div class="card">
          <div class="rowi"><div class="grow"><b>Now playing</b></div>${sw("toggleShareMusic", sm, "Show now playing")}</div>
          <div class="rowi"><div class="grow"><b>Heart rate</b><span>You type it in during the workout</span></div>${sw("toggleShareHr", sh, "Show heart rate")}</div>
        </div></div>
      ${S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : ""}
      <div class="note">${ICON.bell}<span>${others ? "Going live pings everyone in the league who has alerts on." : "You're the first one here. Others get pinged when they join."}</span></div>
      <button class="btn lime big block" type="submit">Go live</button>
    </form></div>`;
}

function viewLive() {
  const m = meDoc();
  if (!m) return `<div class="wrap">${header()}<p class="lead">Loading...</p></div>`;
  const watchers = S.watchers.filter((w) => Date.now() - w.ts < WATCH_FRESH_MS);
  const recent = S.pings.filter((p) => Date.now() - p.ts < 3 * 3600 * 1000);
  const share = S.me.share || { music: true, hr: true };
  const log = setsOf(m);
  return `<div class="wrap narrow">${header()}
    <h1 class="t" tabindex="-1">${esc(m.title || m.type)}</h1>
    <p class="lead">You're live. This is the tile everyone sees.</p>
    <div class="grid" style="grid-template-columns:1fr">${tile(m, true)}</div>
    <div class="stack" style="gap:10px;margin-top:16px">
      <button class="btn lime big block" data-act="sheetLog">${ICON.plus} Log a set</button>
      <div class="two">
        ${log.length ? `<button class="btn" data-act="repeatLast">Repeat last</button>` : ""}
        ${share.hr ? `<button class="btn" data-act="sheetHr">Heart rate</button>` : ""}
        <button class="btn" data-act="sheetSong">Song</button>
      </div>
    </div>
    ${log.length ? `<h2 class="sec">Your sets</h2><div class="card">${log.map((s, i) => ({ s, i })).reverse().map(({ s, i }) =>
      `<div class="rowi"><div class="grow"><b>${esc(fmtSet(s))}</b><span>Set ${i + 1} · ${ago(s.t)}</span></div><button class="btn" style="flex:none;min-height:44px;padding:0 16px" data-act="editSet" data-i="${i}" aria-label="Edit set ${i + 1}">Edit</button></div>`).join("")}</div>` : ""}
    <h2 class="sec">Watching you</h2>
    ${watchers.length ? `<div class="card">${watchers.map((w) => `<div class="rowi"><div class="grow"><b>${esc(w.name)} is watching</b></div></div>`).join("")}</div>` : `<p class="hint" style="margin-top:0">Nobody yet.</p>`}
    <h2 class="sec">Reactions</h2>
    ${recent.length ? `<div class="card">${recent.map((p) => `<div class="rowi"><div class="grow"><b>${esc(p.fromName)}</b><span>${esc(p.text)} · ${ago(p.ts)}</span></div></div>`).join("")}</div>` : `<p class="hint" style="margin-top:0">Nothing yet. Reactions from the league land here.</p>`}
    <div class="stickybar"><div class="in">
      <a class="btn big" href="#/">See who else</a>
      <button class="btn coral big" data-act="sheetEnd">End</button>
    </div></div></div>`;
}

function viewDetail(id) {
  const m = S.members[id];
  if (!m || !m.username) return `<div class="wrap">${header({ back: "#/", title: "Back" })}<p class="lead">That bro isn't in the league.</p></div>`;
  const live = isLive(m);
  const [bg, fg] = colorOf(m);
  const music = live && m.music && safeMusic(m.music.url) ? m.music : null;
  const log = setsOf(m);
  const labels = new Set(DEFAULT_ACTIONS.map((x) => x.toLowerCase()));
  const custom = S.actions.filter((a) => !labels.has(String(a.label).toLowerCase()));
  const chip = (t) => `<button class="chip" data-act="ping" data-text="${esc(t)}">${esc(t)}</button>`;
  return `<div class="wrap narrow">${header({ back: "#/", title: m.name })}
    <div class="who" style="margin-top:4px"><span class="av" style="background:${bg};color:${fg}">${esc(initials(m.name))}</span>
      <div class="who-t"><h1 class="t" tabindex="-1" style="font-size:28px">${esc(live ? (m.title || m.type) : m.name)}</h1>
      <div class="sub">${live ? `${esc(m.device || "")} · started ${ago(m.startedAt)}` : `Offline · active ${ago(m.lastSeen)}`}</div></div>
      ${live ? `<span class="livetag"><i></i>LIVE</span>` : ""}</div>
    ${live ? `<div class="grid2">
      <div class="box"><div class="lab">Time</div><div class="val"><span data-since="${Number(m.startedAt)}">${fmtDur(Date.now() - m.startedAt)}</span></div></div>
      <div class="box"><div class="lab">Sets</div><div class="val">${log.length || Number(m.sets) || 0}</div></div>
      <div class="box"><div class="lab">Heart rate</div><div class="val">${m.hr ? `<span style="color:var(--coral)">${Number(m.hr)}</span>` : `<span style="color:var(--mu)">--</span>`}</div></div>
      <div class="box"><div class="lab">Type</div><div class="val" style="font-size:26px">${esc(m.type)}</div></div>
    </div>` : `<div class="empty"><b>Not lifting right now</b><p>Turn on alerts and you'll know when ${esc(m.name)} goes live.</p></div>`}
    ${music ? `<div style="margin-top:12px">${musicRow(music)}</div>` : ""}
    <div class="two" style="margin-top:16px">
      ${music ? `<a class="btn lime big" href="${esc(music.url)}" target="_blank" rel="noopener noreferrer">Join music</a>` : ""}
      <button class="btn big" data-act="toggleAlertFor" data-id="${esc(m.id)}">${wantAlert(m.id) ? "Alerts on" : "Alert me"}</button>
    </div>
    ${live && log.length ? `<h2 class="sec">Their sets</h2><div class="card">${log.map((s, i) => ({ s, i })).reverse().slice(0, 8).map(({ s, i }) =>
      `<div class="rowi"><div class="grow"><b>${esc(fmtSet(s))}</b><span>Set ${i + 1} · ${ago(s.t)}</span></div></div>`).join("")}</div>` : ""}
    <h2 class="sec">Send a reaction</h2>
    <div class="chips">
      ${DEFAULT_ACTIONS.map(chip).join("")}
      ${custom.map((a) => a.by === S.me.id
        ? `<span class="chip" style="padding-right:4px"><button class="chip" style="padding:0 6px;background:transparent" data-act="ping" data-text="${esc(a.label)}">${esc(a.label)}</button><button class="chip" style="padding:0 10px;background:transparent" aria-label="Remove ${esc(a.label)}" data-act="delAction" data-id="${esc(a.id)}"><span class="x">&times;</span></button></span>`
        : chip(a.label)).join("")}
      <button class="chip add" data-act="sheetNewAction">${ICON.plus} New</button>
      <button class="chip add" data-act="sheetMessage">Message</button>
    </div>
    <p class="hint">New reactions are shared. Everyone in the league can use them.</p>
  </div>`;
}

function viewAlerts() {
  const all = people().filter((m) => m.id !== S.me.id);
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  let permHtml;
  if (perm === "granted") permHtml = `<div class="note">${ICON.bell}<span>Phone alerts are on. Keep Lifts open (it can sit in the background).</span></div>`;
  else if (perm === "denied") permHtml = `<div class="note"><span>Alerts are blocked. Turn them back on in your phone's Settings for this app.</span></div>`;
  else if (perm === "unsupported" || (!standalone && /iPhone|iPad/.test(navigator.userAgent)))
    permHtml = `<div class="note"><span>To get phone alerts on iPhone, first add Lifts to your Home Screen (Share, then Add to Home Screen) and open it from there.</span></div>`;
  else permHtml = `<button class="btn lime big block" data-act="enableNotifs">Turn on phone alerts</button>`;
  const sw = (on, label, attrs) => `<button class="sw" role="switch" aria-checked="${on}" aria-label="${esc(label)}" ${attrs}><i></i></button>`;
  return `<div class="wrap narrow">${header({ back: "#/", title: "Alerts", bell: false })}
    <p class="lead">Get pinged when someone goes live. Keep this app open for alerts to arrive.</p>
    <div style="margin-top:20px">${permHtml}</div>
    <h2 class="sec">Who pings you</h2>
    <div class="card">
      <div class="rowi"><div class="grow"><b>Everyone in the league</b></div>${sw(S.alerts.all, "Alerts for everyone", 'data-act="toggleAlertAll"')}</div>
      ${all.map((m) => `<div class="rowi"><div class="grow"><b>${esc(m.name)}</b><span class="${isLive(m) ? "on" : ""}">${isLive(m) ? "Live now" : "Offline"}</span></div>${sw(S.alerts.all || !!S.alerts.ids[m.id], "Alerts for " + m.name, `data-act="toggleAlertFor" data-id="${esc(m.id)}"` + (S.alerts.all ? " disabled" : ""))}</div>`).join("")}
    </div>
  </div>`;
}

function viewProfile() {
  const d = S.pd;
  const [bg, fg] = colorOf(S.me);
  const text = (id, label, key, attrs, hint) => `<div class="field"><label class="lab" for="${id}">${label}</label>
    <input id="${id}" ${attrs} value="${esc(d[key] || "")}" data-pd="${key}">${hint ? `<p class="hint">${hint}</p>` : ""}</div>`;
  const pills = (label, key, opts) => `<div class="field"><div class="lab" id="l-${key}">${label}</div>
    <div class="pills" role="group" aria-labelledby="l-${key}">${opts.map((x) => `<button type="button" class="pill" data-act="pdPick" data-k="${key}" data-v="${esc(x)}" aria-pressed="${x === d[key]}">${esc(x)}</button>`).join("")}</div></div>`;
  return `<div class="wrap narrow">${header({ back: "#/", title: "Profile", bell: false, avatar: false })}
    <div class="who" style="margin-top:8px"><span class="av" style="width:56px;height:56px;font-size:18px;background:${bg};color:${fg}">${esc(initials(S.me.name))}</span>
      <div class="who-t"><h1 class="t" tabindex="-1" style="font-size:26px">${esc(S.me.name)}</h1><div class="sub">@${esc(S.me.username)}</div></div></div>
    <form id="profileForm" class="stack" novalidate>
      ${text("pn", "Display name", "name", 'type="text" maxlength="20" autocomplete="nickname"', "What everyone sees on your tile.")}
      ${text("pu", "Username", "username", 'type="text" maxlength="20" autocapitalize="none" autocorrect="off" autocomplete="username"', "What you sign in with.")}
      ${pills("What do you wear?", "device", DEVICES)}
      ${pills("Weight units", "unit", ["lb", "kg"])}
      <div class="field"><div class="lab">Change password (optional)</div>
        <input id="pnp" type="password" autocomplete="new-password" placeholder="New password" aria-label="New password" value="${esc(d.newPw || "")}" data-pd="newPw">
        <p class="hint">At least 6 characters.</p></div>
      <div class="field"><label class="lab" for="pcp">Current password</label>
        <input id="pcp" type="password" autocomplete="current-password" value="${esc(d.curPw || "")}" data-pd="curPw">
        <p class="hint">Only needed if you change your username or password.</p></div>
      ${S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : ""}
      ${S.ok ? `<p class="hint" role="status" style="color:var(--lime);margin:0">${esc(S.ok)}</p>` : ""}
      <button class="btn lime big block" type="submit"${S.busy ? " disabled" : ""}>${S.busy ? "Saving..." : "Save changes"}</button>
    </form>
    <div class="stack" style="gap:12px;margin-top:24px">
      <button class="btn block" data-act="signOut">Sign out</button>
      <button class="btn block" data-act="sheetDelete">Delete my account</button>
    </div>
  </div>`;
}

function viewSetup() {
  return `<div class="wrap narrow">${header({ bell: false, avatar: false })}<h1 class="t">One setup step left</h1>
    <p class="lead">Open <b>lifts/firebase-config.js</b>, paste your Firebase keys, and upload it again. The README walks through it.</p></div>`;
}

/* ---------- routing + rendering ---------- */
function go(hash) { location.hash = hash; }
function current() {
  const parts = (location.hash || "#/").split("/");
  return { a: parts[1] || "", b: decodeURIComponent(parts[2] || "") };
}
function html() {
  if (!S.me) return viewJoin();
  const { a, b } = current();
  const live = meLive();
  if (a !== "u") stopWatching();
  if (a !== "profile") S.pd = null;
  if (a === "start") { if (live) { go("#/live"); return ""; } return viewStart(); }
  if (a === "live") { if (S.loaded.members && !live) { go("#/"); return ""; } return viewLive(); }
  if (a === "alerts") { S.unseen = 0; return viewAlerts(); }
  if (a === "profile") {
    S.pd = S.pd || { name: S.me.name, username: S.me.username, device: S.me.device, unit: S.me.unit || "lb", newPw: "", curPw: "" };
    return viewProfile();
  }
  if (a === "u" && b) {
    if (b === S.me.id) { go(live ? "#/live" : "#/"); return ""; }
    if (isLive(S.members[b])) startWatching(b); else stopWatching();
    return viewDetail(b);
  }
  return viewHome();
}
function render(focusTitle) {
  const out = html();
  if (out === "") return;
  app.innerHTML = out;
  tick();
  if (focusTitle) app.querySelector("h1")?.focus({ preventScroll: true });
}
function refresh() {
  if (!S.me) return;
  const { a } = current();
  if (a === "start" || a === "profile") return;   // don't wipe what someone is typing
  render(false);
}
function tick() {
  document.querySelectorAll("[data-since]").forEach((el) => {
    el.textContent = fmtDur(Date.now() - Number(el.dataset.since));
  });
}

/* ---------- sheets ---------- */
function openSheet({ title, body, cta, danger, onSubmit }) {
  const el = $("#sheet");
  el.innerHTML = `<div class="scrim" data-act="closeSheet"></div>
    <form class="panel" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>${body || ""}
      <div class="row"><button type="button" class="btn" data-act="closeSheet">Cancel</button><button class="btn ${danger ? "coral" : "lime"}">${esc(cta)}</button></div>
    </form>`;
  el.hidden = false;
  const f = el.querySelector("form");
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f));
    if (onSubmit(v) !== false) closeSheet();
  });
  setTimeout(() => f.querySelector("input:not([type=hidden]):not([hidden])")?.focus(), 50);
}
function closeSheet() { const el = $("#sheet"); el.hidden = true; el.innerHTML = ""; }
const textField = (name, label, attrs = "") => `<div class="field"><label class="lab" for="sf-${name}">${label}</label><input id="sf-${name}" name="${name}" type="text" ${attrs}></div>`;

// The "log a set" sheet: pick an exercise, set weight and reps. Used for new sets and for editing one.
function logSheet(index) {
  const m = meDoc();
  const log = setsOf(m);
  const editing = Number.isInteger(index) && log[index];
  const unit = S.me.unit || "lb";
  const step = unit === "kg" ? 2.5 : 5;
  const base = editing ? log[index] : (log[log.length - 1] || { ex: "Bench press", w: 0, r: 10 });
  const isCustom = !EXERCISES.includes(base.ex);
  const picked = isCustom ? "Other" : base.ex;
  const chips = [...EXERCISES, "Other"].map((x) =>
    `<button type="button" class="chip" data-act="lsEx" data-v="${esc(x)}" aria-pressed="${x === picked}">${esc(x)}</button>`).join("");
  const stepper = (id, name, label, val, d, extra) => `<div class="field"><label class="lab" for="${id}">${label}</label>
    <div class="stepper"><button type="button" data-act="lsStep" data-t="${name}" data-d="-${d}" aria-label="Less ${name === "w" ? "weight" : "reps"}">&minus;</button>
    <input id="${id}" name="${name}" type="number" inputmode="decimal" min="0" step="any" value="${trimNum(val)}">
    <button type="button" data-act="lsStep" data-t="${name}" data-d="${d}" aria-label="More ${name === "w" ? "weight" : "reps"}">+</button></div>${extra || ""}</div>`;
  openSheet({
    title: editing ? `Edit set ${index + 1}` : "Log a set", cta: editing ? "Save set" : "Log set",
    body: `<input type="hidden" name="ex" value="${esc(picked)}">
      <div class="field"><div class="lab">Exercise</div><div class="chips" role="group" aria-label="Exercise">${chips}</div>
        <input id="ls-o" name="exo" type="text" maxlength="30" placeholder="Name the exercise" aria-label="Exercise name" value="${isCustom ? esc(base.ex) : ""}" ${isCustom ? "" : "hidden"} style="margin-top:10px"></div>
      ${stepper("ls-w", "w", `Weight (${unit})`, base.w || 0, step, `<p class="hint">0 means bodyweight.</p>`)}
      ${stepper("ls-r", "r", "Reps", base.r || 10, 1)}
      ${editing ? `<button type="button" class="btn coral" data-act="lsDelete" data-i="${index}">Delete this set</button>` : ""}`,
    onSubmit: (v) => {
      const ex = v.ex === "Other" ? (v.exo || "").trim().slice(0, 30) : v.ex;
      const w = Math.max(0, parseFloat(v.w) || 0);
      const r = parseInt(v.r, 10);
      if (!ex || !(r >= 1 && r <= 500) || w > 1500) return false;
      const entry = { ex, w, r, u: unit, t: editing ? log[index].t : Date.now() };
      const next = [...log];
      if (editing) next[index] = entry; else next.push(entry);
      patchMe({ log: next, sets: next.length, lastSeen: Date.now() });
    }
  });
}

/* ---------- accounts ---------- */
const authError = (err) => (String(err?.message) === "no-crypto"
  ? "Your browser can't secure passwords here. Open the site with https://."
  : "Can't reach the league right now. Check your connection.");

function finishLogin(me) {
  S.me = me;
  store.set("lifts.me", me);
  setLeague(me.league);
  S.draft = {}; S.err = ""; S.notice = ""; S.busy = false;
  listen();
  location.hash = "#/";
  render(true);
}

async function createAccount(p) {
  try {
    const salt = newSalt();
    const hash = await hashPw(p.password, salt);
    const id = hex(crypto.getRandomValues(new Uint8Array(8)));
    const color = Math.floor(Math.random() * PALETTE.length);
    await setDoc(dref("accounts", p.username), { uid: id, salt, hash, createdAt: Date.now() });
    await setDoc(dref("members", id), {
      id, username: p.username, name: p.name, device: p.device, color, unit: "lb",
      live: false, lastSeen: Date.now()
    });
    finishLogin({ id, username: p.username, name: p.name, league: p.league, device: p.device, color, unit: "lb", share: { music: true, hr: true } });
  } catch (err) { S.err = authError(err); S.busy = false; render(); }
}

async function signUp() {
  const d = S.draft;
  const p = {
    name: (d.name || "").trim().slice(0, 20), username: (d.username || "").trim().toLowerCase(),
    password: d.password || "", league: (d.league || "").trim().toLowerCase(), device: d.device || "Apple Watch"
  };
  if (!p.name) { S.err = "Put in a display name."; return render(); }
  if (!USERNAME_RE.test(p.username)) { S.err = "Username is 3 to 20 letters, numbers or underscores."; return render(); }
  if (p.password.length < 6) { S.err = "Your password needs at least 6 characters."; return render(); }
  if (!LEAGUE_RE.test(p.league)) { S.err = "League password is 4 to 30 letters, numbers or dashes."; return render(); }
  S.err = ""; S.busy = true; render();
  try {
    setLeague(p.league);
    if (await getAccount(p.username)) { S.err = "That username is taken. Try another."; S.busy = false; return render(); }
    const anyone = await getDocs(query(col("accounts"), limit(1)));
    if (anyone.empty) {
      // Nobody has used this league password yet: likely a typo, unless this is the organizer.
      S.busy = false; render();
      openSheet({
        title: "Start a new league?", cta: "Create it",
        body: `<p>Nobody has used this league password yet. If you're the first one, tap Create it. If you expected friends here, go back and check the password.</p>`,
        onSubmit: () => { S.busy = true; render(); createAccount(p); }
      });
      return;
    }
    await createAccount(p);
  } catch (err) { S.err = authError(err); S.busy = false; render(); }
}

async function signIn() {
  const d = S.draft;
  const username = (d.username || "").trim().toLowerCase();
  const league = (d.league || "").trim().toLowerCase();
  if (!username || !d.password || !league) { S.err = "Fill in all three boxes."; return render(); }
  S.err = ""; S.busy = true; render();
  try {
    setLeague(league);
    const acc = await getAccount(username);
    if (!acc || (await hashPw(d.password, acc.salt)) !== acc.hash) {
      S.err = "That didn't match. Check your username, password and the league password.";
      S.busy = false; return render();
    }
    const snap = await getDoc(dref("members", acc.uid));
    const m = snap.exists() ? snap.data() : {};
    finishLogin({
      id: acc.uid, username, league, name: m.name || username, device: m.device || "Apple Watch",
      color: m.color ?? Math.floor(Math.random() * PALETTE.length), unit: m.unit || "lb", share: { music: true, hr: true }
    });
  } catch (err) { S.err = authError(err); S.busy = false; render(); }
}

async function saveProfile() {
  const d = S.pd;
  S.err = ""; S.ok = "";
  const name = (d.name || "").trim().slice(0, 20);
  const username = (d.username || "").trim().toLowerCase();
  const newPw = d.newPw || "";
  if (!name) { S.err = "Display name can't be empty."; return render(); }
  if (!USERNAME_RE.test(username)) { S.err = "Username is 3 to 20 letters, numbers or underscores."; return render(); }
  if (newPw && newPw.length < 6) { S.err = "New password needs at least 6 characters."; return render(); }
  S.busy = true; render();
  try {
    if (username !== S.me.username || newPw) {
      const acc = await getAccount(S.me.username);
      if (!acc || (await hashPw(d.curPw || "", acc.salt)) !== acc.hash) { S.err = "Current password is wrong."; S.busy = false; return render(); }
      if (username !== S.me.username && (await getAccount(username))) { S.err = "That username is taken."; S.busy = false; return render(); }
      const salt = newSalt();
      const hash = await hashPw(newPw || d.curPw, salt);
      await setDoc(dref("accounts", username), { uid: S.me.id, salt, hash, createdAt: acc.createdAt || Date.now() });
      if (username !== S.me.username) await deleteDoc(dref("accounts", S.me.username));
    }
    S.me = { ...S.me, name, username, device: d.device, unit: d.unit };
    store.set("lifts.me", S.me);
    await patchMe({ name, username, device: d.device, unit: d.unit });
    S.pd = null; S.busy = false; S.ok = "Saved.";
    render();
  } catch (err) { S.err = authError(err); S.busy = false; render(); }
}

function leaveSession() {
  stopWatching(); stopLiveServices(); stopListen();
  store.set("lifts.me", null);
  S.me = null; S.members = {}; S.pd = null; S.draft = {}; S.mode = "signin";
  location.hash = "#/";
  render(true);
}

/* ---------- workout actions ---------- */
async function goLive() {
  const d = S.draft;
  const type = d.type || "Lift";
  const parsed = parseMusic(d.music);
  if (parsed?.bad) { S.err = "That doesn't look like a Spotify or Apple Music link."; return render(); }
  S.err = "";
  S.me.share = { music: d.shareMusic !== false, hr: d.shareHr !== false };
  store.set("lifts.me", S.me);
  const music = parsed && S.me.share.music ? parsed : null;
  const now = Date.now();
  await setDoc(dref("members", S.me.id), {
    id: S.me.id, username: S.me.username, name: S.me.name, device: S.me.device, color: S.me.color,
    live: true, type, title: (d.title || "").trim().slice(0, 30) || type,
    startedAt: now, sets: 0, log: [], hr: null, music, lastSeen: now
  }, { merge: true }).catch(fail);
  S.draft = {};
  fillSpotifyTitle(music);
  go("#/live");
}

async function endWorkout() {
  const m = meDoc();
  if (!m) return;
  const log = setsOf(m);
  await addDoc(col("workouts"), {
    uid: S.me.id, name: S.me.name, type: m.type, title: m.title,
    durationMs: Date.now() - m.startedAt, sets: log.length || m.sets || 0,
    exercises: [...new Set(log.map((s) => s.ex))].slice(0, 8), endedAt: Date.now()
  }).catch(fail);
  await patchMe({ live: false, music: null, hr: null, sets: 0, log: [], startedAt: null, lastSeen: Date.now() });
  stopLiveServices();
  go("#/");
}

function sendPing(toId, text) {
  const t = String(text || "").trim().slice(0, 140);
  if (!t) return false;
  addDoc(col("members", toId, "pings"), { from: S.me.id, fromName: S.me.name, text: t, ts: Date.now() })
    .then(() => toast(`Sent: ${t}`)).catch(fail);
  return true;
}

const ACT = {
  toggleMode: () => { S.mode = S.mode === "signin" ? "signup" : "signin"; S.err = ""; render(); },
  pickDevice: (el) => { S.draft.device = el.dataset.v; render(); },
  pickType: (el) => { S.draft.type = el.dataset.v; render(); },
  pdPick: (el) => { S.pd[el.dataset.k] = el.dataset.v; render(); },
  toggleShareMusic: () => { S.draft.shareMusic = S.draft.shareMusic === false; render(); },
  toggleShareHr: () => { S.draft.shareHr = S.draft.shareHr === false; render(); },
  closeSheet,
  sheetLog: () => logSheet(),
  editSet: (el) => logSheet(Number(el.dataset.i)),
  repeatLast: () => {
    const log = setsOf(meDoc());
    const last = log[log.length - 1];
    if (!last) return;
    const next = [...log, { ...last, t: Date.now() }];
    patchMe({ log: next, sets: next.length, lastSeen: Date.now() });
    toast(`Logged: ${fmtSet(last)}`);
  },
  lsEx: (el) => {
    const f = el.closest("form");
    f.querySelectorAll("[data-act=lsEx]").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
    f.elements.ex.value = el.dataset.v;
    const other = f.querySelector("#ls-o");
    other.hidden = el.dataset.v !== "Other";
    if (!other.hidden) { other.focus(); return; }
    const last = [...setsOf(meDoc())].reverse().find((s) => s.ex === el.dataset.v);   // start from last time
    if (last) { f.elements.w.value = trimNum(last.w); f.elements.r.value = trimNum(last.r); }
    else if (BODYWEIGHT.has(el.dataset.v)) f.elements.w.value = "0";
  },
  lsStep: (el) => {
    const inp = el.closest("form").querySelector(`[name=${el.dataset.t}]`);
    inp.value = trimNum(Math.max(0, (parseFloat(inp.value) || 0) + parseFloat(el.dataset.d)));
  },
  lsDelete: (el) => {
    const log = setsOf(meDoc());
    const next = log.filter((_, k) => k !== Number(el.dataset.i));
    patchMe({ log: next, sets: next.length, lastSeen: Date.now() });
    closeSheet();
  },
  sheetHr: () => openSheet({
    title: "Heart rate", cta: "Save",
    body: textField("hr", "Beats per minute (check your watch)", 'inputmode="numeric" maxlength="3" placeholder="148"'),
    onSubmit: (v) => { const n = parseInt(v.hr, 10); if (!(n >= 30 && n <= 230)) return false; patchMe({ hr: n, lastSeen: Date.now() }); }
  }),
  sheetSong: () => openSheet({
    title: "What are you playing?", cta: "Save",
    body: `<div class="field"><label class="lab" for="sf-m">Spotify or Apple Music link</label><input id="sf-m" name="m" type="text" inputmode="url" autocapitalize="none" autocorrect="off" placeholder="https://open.spotify.com/..."><p class="hint">Leave empty to clear it.</p></div>`,
    onSubmit: (v) => {
      const p = parseMusic(v.m);
      if (p?.bad) return false;
      patchMe({ music: p, lastSeen: Date.now() });
      fillSpotifyTitle(p);
    }
  }),
  sheetEnd: () => openSheet({
    title: "End workout?", cta: "End workout", danger: true,
    body: `<p>This takes your tile down and saves it to Recent lifts.</p>`,
    onSubmit: () => { endWorkout(); }
  }),
  sheetMessage: () => {
    const id = current().b;
    const name = S.members[id]?.name || "them";
    openSheet({
      title: `Message ${name}`, cta: "Send",
      body: textField("t", "Message", 'maxlength="140" placeholder="Meet you at the rack"'),
      onSubmit: (v) => sendPing(id, v.t)
    });
  },
  sheetNewAction: () => openSheet({
    title: "New reaction", cta: "Add",
    body: textField("l", "Label (everyone can use it)", 'maxlength="24" placeholder="Spot me"'),
    onSubmit: (v) => {
      const label = (v.l || "").trim().slice(0, 24);
      if (!label) return false;
      addDoc(col("actions"), { label, by: S.me.id, ts: Date.now() }).catch(fail);
    }
  }),
  signOut: () => {
    if (meLive()) { toast("End your workout before signing out."); return; }
    leaveSession();
  },
  sheetDelete: () => openSheet({
    title: "Delete your account?", cta: "Delete", danger: true,
    body: `<p>Your login and your tile are removed. This can't be undone.</p>`,
    onSubmit: async () => {
      await deleteDoc(dref("accounts", S.me.username)).catch(() => {});
      await deleteDoc(dref("members", S.me.id)).catch(() => {});
      leaveSession();
    }
  }),
  ping: (el) => sendPing(current().b, el.dataset.text),
  delAction: (el) => deleteDoc(dref("actions", el.dataset.id)).catch(fail),
  toggleAlertAll: () => { S.alerts.all = !S.alerts.all; store.set("lifts.alerts", S.alerts); render(); },
  toggleAlertFor: (el) => {
    const id = el.dataset.id;
    if (S.alerts.all) { toast("You already get alerts for everyone. Change that in Alerts."); return; }
    S.alerts.ids[id] = !S.alerts.ids[id];
    store.set("lifts.alerts", S.alerts);
    render();
  },
  enableNotifs: async () => {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
    render();
  }
};

/* ---------- events ---------- */
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el || el.disabled) return;
  const fn = ACT[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el, e); }
});
document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset?.draft) S.draft[t.dataset.draft] = t.value;
  if (t.dataset?.pd && S.pd) S.pd[t.dataset.pd] = t.value;
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "joinForm") { e.preventDefault(); if (!S.busy) (S.mode === "signin" ? signIn() : signUp()); }
  if (e.target.id === "startForm") { e.preventDefault(); goLive(); }
  if (e.target.id === "profileForm") { e.preventDefault(); if (!S.busy) saveProfile(); }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#sheet").hidden) closeSheet(); });
window.addEventListener("hashchange", () => { S.err = ""; S.ok = ""; render(true); });
document.addEventListener("visibilitychange", () => {
  if (!S.me || !db) return;
  if (document.hidden) { stopWatching(); return; }
  touch();
  if (meLive()) lockScreen();
  refresh();
});

/* ---------- boot ---------- */
function boot() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
    navigator.serviceWorker.addEventListener("message", (e) => { if (e.data?.hash) location.hash = e.data.hash; });
  }
  if (!firebaseConfig.apiKey || String(firebaseConfig.apiKey).startsWith("PASTE")) {
    app.innerHTML = viewSetup();
    return;
  }
  db = getFirestore(initializeApp(firebaseConfig));
  if (S.me && !S.me.username) {      // saved by the first version, before logins existed
    store.set("lifts.me", null);
    S.me = null;
    S.notice = "Lifts now has logins. Create yours to keep going. Your earlier test workout is gone.";
  }
  if (S.me) { setLeague(S.me.league); listen(); }
  render(false);
  setInterval(tick, 1000);
  setInterval(() => { if (S.me) refresh(); }, 30000);   // re-check who counts as live
}
boot();
