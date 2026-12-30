// NFL Playoff Pickems: background worker (Supabase Edge Function named "pickems")
// Runs every minute: pulls DraftKings lines and scores from ESPN, grades props, sends alerts.
const env = (k: string) => Deno.env.get(k) ?? "";
const ESPN = env("ESPN_BASE") || "https://site.api.espn.com/apis/site/v2/sports/football/nfl/";
const BREVO = env("BREVO_BASE") || "https://api.brevo.com/v3/";
let key = env("SUPABASE_SERVICE_ROLE_KEY");
try { key = JSON.parse(env("SUPABASE_SECRET_KEYS")).default || key; } catch { /* older projects */ }

async function rpc(fn: string, args: unknown = {}) {
  const h: Record<string, string> = { "Content-Type": "application/json", apikey: key };
  if (!key.startsWith("sb_")) h.Authorization = "Bearer " + key;
  const r = await fetch(env("SUPABASE_URL") + "/rest/v1/rpc/" + fn, { method: "POST", headers: h, body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) throw new Error(fn + ": " + t);
  return t ? JSON.parse(t) : null;
}
const get = async (u: string) => {
  const r = await fetch(ESPN + u, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("ESPN answered " + r.status);
  return await r.json();
};

// ---------- lines and scores ----------
const TEAMS = new Set("ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WSH".split(" "));
const ROUNDS = ["Wild Card", "Divisional", "Conference Championship", "Super Bowl", "Super Bowl"];
// deno-lint-ignore no-explicit-any
type J = any;
async function games(phase: string) {
  const weeks = phase === "playoffs" ? [1, 2, 3, 4, 5].map((w) => [3, w]) : [[2, phase === "w17" ? 17 : 18]];
  const out: J[] = [];
  await Promise.all(weeks.map(async ([type, w]) => {
    const d = await get(`scoreboard?dates=2026&seasontype=${type}&week=${w}`);
    for (const e of d.events ?? []) {
      const c = e.competitions[0], h = c.competitors.find((t: J) => t.homeAway === "home"), a = c.competitors.find((t: J) => t.homeAway === "away");
      if (!TEAMS.has(h?.team?.abbreviation) || !TEAMS.has(a?.team?.abbreviation)) continue;
      const o = (c.odds ?? []).find((x: J) => /draft\s*kings/i.test(x?.provider?.name ?? "") && !/live/i.test(x.provider.name));
      const s = e.status.type, tbd = c.timeValid === false;
      out.push({
        id: e.id, round: type === 3 ? ROUNDS[w - 1] : "Week " + w, a: a.team.abbreviation, h: h.team.abbreviation, an: a.team.name, hn: h.team.name,
        // ESPN uses midnight when the time isn't set yet. Noon keeps picks open until the real time is known.
        k: new Date(Date.parse(e.date) + (tbd ? 12 * 36e5 : 0)).toISOString(), tbd,
        spread: Number.isFinite(o?.spread) ? o.spread : null, total: Number.isFinite(o?.overUnder) ? o.overUnder : null,
        as: +a.score || 0, hs: +h.score || 0, st: s.state === "in" ? "live" : s.state === "post" && s.completed ? "final" : "pre", detail: s.shortDetail ?? null,
      });
    }
  }));
  return out;
}

// ---------- Super Bowl props: "A" is the first answer on the page, "B" the second, "" means nobody gets it ----------
export function grade(q: J) {
  const comp = q.header.competitions[0], side = (w: string) => comp.competitors.find((c: J) => c.homeAway === w);
  const P: J[] = q.scoringPlays ?? [], away = side("away"), home = side("home");
  const half = (c: J) => (c.linescores ?? []).slice(0, 2).reduce((n: number, x: J) => n + +x.displayValue, 0);
  const isTD = (p: J) => p.scoringType?.name === "touchdown", tds = P.filter(isTD);
  const fg = Math.max(0, ...P.filter((p) => p.scoringType?.name === "field-goal").map((p) => +(/(\d+)\s*Y(ar)?ds?/i.exec(p.text ?? "")?.[1] ?? 0)));
  const to = (q.boxscore?.teams ?? []).reduce((n: number, t: J) => n + +(t.statistics.find((s: J) => s.name === "turnovers")?.displayValue ?? 0), 0);
  const ha = half(away), hh = half(home), ab = (b: boolean) => (b ? "A" : "B");
  return {
    0: P.length ? ab(P[0].team.abbreviation === away.team.abbreviation) : "", 1: P.length ? ab(isTD(P[0])) : "",
    2: ha === hh ? "" : ab(ha > hh), 3: ab(tds.length > 5.5), 4: ab(fg > 46.5), 5: ab(to > 2.5),
    6: ab(tds.some((p) => /return|blocked/i.test(p.type?.text ?? ""))),
  };
}

// ---------- phone alerts (Web Push: RFC 8291 encryption, RFC 8292 identification) ----------
const te = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const un64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const EC = { name: "ECDH", namedCurve: "P-256" }, ES = { name: "ECDSA", namedCurve: "P-256" };
export async function newVapid() {
  const k = await crypto.subtle.generateKey(ES, true, ["sign", "verify"]) as CryptoKeyPair;
  return { pub: b64(await crypto.subtle.exportKey("raw", k.publicKey)), jwk: await crypto.subtle.exportKey("jwk", k.privateKey) };
}
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) {
  const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, k, n * 8));
}
export async function encrypt(text: string, p256dh: string, auth: string) {
  const ua = un64(p256dh), me = await crypto.subtle.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const as = new Uint8Array(await crypto.subtle.exportKey("raw", me.publicKey));
  const pub = await crypto.subtle.importKey("raw", ua, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, me.privateKey, 256));
  const ikm = await hkdf(un64(auth), shared, cat(te.encode("WebPush: info\0"), ua, as), 32), salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16), iv = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const ck = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, ck, cat(te.encode(text), new Uint8Array([2])) as BufferSource));
  return cat(salt, new Uint8Array([0, 0, 16, 0, 65]), as, ct);
}
async function push(sub: J, msg: J, v: J) {
  const head = b64(te.encode('{"typ":"JWT","alg":"ES256"}'));
  const body = b64(te.encode(JSON.stringify({ aud: new URL(sub.e).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: "mailto:" + env("SENDER_EMAIL") })));
  const k = await crypto.subtle.importKey("jwk", v.jwk, ES, false, ["sign"]);
  const sig = b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, te.encode(head + "." + body)));
  const r = await fetch(sub.e, {
    method: "POST", signal: AbortSignal.timeout(10000), body: await encrypt(JSON.stringify(msg), sub.p, sub.a) as BodyInit,
    headers: { Authorization: `vapid t=${head}.${body}.${sig}, k=${v.pub}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "3600", Urgency: "high" },
  });
  await r.body?.cancel();
  return r.status;
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";");
async function email(to: string, name: string, title: string, body: string, site: string) {
  const r = await fetch(BREVO + "smtp/email", {
    method: "POST", signal: AbortSignal.timeout(10000), headers: { "api-key": env("BREVO_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({
      sender: { name: "NFL Playoff Pickems", email: env("SENDER_EMAIL") }, to: [{ email: to, name }], subject: title,
      htmlContent: `<div style="font:16px/1.5 sans-serif"><h2>${esc(title)}</h2><p>${esc(body).replace(/\n/g, "<br>")}</p><p><a href="${esc(site)}">Open Pickems</a></p></div>`,
    }),
  });
  if (!r.ok) throw new Error("Email: " + (await r.text()).slice(0, 200));
  await r.body?.cancel();
}

export async function tick(secret: string) {
  const p = await rpc("svc_begin", { secret });
  if (!p) return new Response("Not allowed", { status: 401 });
  const v = p.vapid ?? await rpc("svc_vapid", { k: await newVapid() });
  if (p.sync) {
    try { await rpc("svc_apply", { p_phase: p.phase, p_games: await games(p.phase), p_error: null }); }
    catch (e) { await rpc("svc_apply", { p_phase: p.phase, p_games: [], p_error: String(e).slice(0, 200) }); }
  }
  if (p.grade) {
    try { await rpc("svc_props", { p_phase: p.phase, p_res: grade(await get("summary?event=" + p.grade)) }); } catch (e) { console.error(e); }
  }
  const msgs: J[] = await rpc("svc_due"), sent: J[] = [], dead: string[] = [];
  await Promise.all(msgs.map(async (m) => {
    let via = "none", error: string | null = null;
    for (const s of m.subs) {
      try {
        const c = await push(s, { title: m.title, body: m.body, url: p.site }, v);
        if (c >= 200 && c < 300) via = "push"; else { error = "Push answered " + c; if (c === 404 || c === 410) dead.push(s.e); }
      } catch (e) { error = String(e).slice(0, 200); }
    }
    if (via === "none" && m.email) { try { await email(m.email, m.name, m.title, m.body, p.site); via = "email"; } catch (e) { error = String(e).slice(0, 200); } }
    if (error) console.error(m.id, error);
    sent.push({ id: m.id, via, error });
  }));
  if (sent.length) await rpc("svc_done", { p: { sent, dead } });
  return Response.json({ ok: true, synced: p.sync, sent: sent.length });
}
if (!env("NO_SERVE")) {
  Deno.serve(async (req) => {
    try { return await tick(req.headers.get("x-cron-secret") ?? ""); }
    catch (e) { console.error(e); return Response.json({ error: "Worker failed. See the function logs." }, { status: 500 }); }
  });
}
