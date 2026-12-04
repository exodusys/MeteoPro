// Météo Pro — proxy MET Norway sur Cloudflare Workers (cache partagé + User-Agent identifiant).
// Le navigateur appelle  https://<ton-worker>/locationforecast/2.0/compact?lat=..&lon=..  (mêmes chemins que MET).
const BASE = "https://api.met.no/weatherapi/";
const ROUTES = {
  "locationforecast/2.0/compact":  ["lat", "lon", "altitude"],
  "locationforecast/2.0/complete": ["lat", "lon", "altitude"],
  "sunrise/3.0/sun":               ["lat", "lon", "date", "offset"],
};
const COORD_DEC = 2;            // 2 décimales ≈ 1,1 km : partage le cache entre utilisateurs proches (MET accepte ≤ 4)
const STALE_EXTRA = 6 * 3600e3; // on garde l'entrée 6 h de plus pour servir une version périmée si MET est en panne
const inflight = new Map();
const MET_PER_SEC = 18;         // MET Norway : 18 requêtes au maximum par seconde, toutes origines confondues (limiteur global : Durable Object)
const MAX_WAIT = 20e3;          // au-delà de 20 s d'attente avant de pouvoir interroger MET : on répond 503 (le navigateur réessaiera)

/* Limiteur : fenêtres fixes d'1 s ; 18 places par seconde, les suivantes sont reportées à la seconde d'après, et ainsi de suite. */
function takeSlot(st, now) {
  if (st.w == null || now >= st.w + 1000) { st.w = Math.floor(now / 1000) * 1000; st.n = 0; }   // nouvelle seconde
  while (st.n >= MET_PER_SEC) { st.w += 1000; st.n = 0; if (st.w < now - 1000) st.w = Math.floor(now / 1000) * 1000; }
  st.n++;
  return Math.max(0, st.w - now);   // ms à attendre avant de partir (0 = tout de suite)
}
/* ---------- Statistiques globales (tous les utilisateurs, depuis minuit UTC+1 ; aucune donnée personnelle : seulement des compteurs et des positions arrondies à ~1 km) ---------- */
const TZ_MS = 3600e3;   // heure des stats : UTC+1 (fixe, sans heure d'été)
const loc = () => new Date(Date.now() + TZ_MS);
const day = () => loc().toISOString().slice(0, 10);
const month = () => loc().toISOString().slice(0, 7);
/* même structure pour le jour, le mois et le total : h[heure UTC+1] = [envoyées à MET, servies par le cache, erreurs] */
const freshDay = d => ({ day: d, req: 0, st: { HIT: 0, MISS: 0, REVALIDATED: 0, COALESCED: 0 }, stale: 0, route: {}, up: {}, met: 0, hit: 0, err: 0,
  ums: 0, un: 0, umax: 0, ms: 0, mn: 0, msmax: 0, views: 0, users: 0, delayed: 0, wmax: 0, peak: 0, places: 0, ctry: {}, h: Array.from({ length: 24 }, () => [0, 0, 0]) });
const norm = (o, d) => Object.assign(freshDay(d), o || {});
function addSlot(S, wait, n, hr) {
  S.met++; S.h[hr][0]++;
  if (wait > 0) { S.delayed++; if (wait > S.wmax) S.wmax = wait; S.peak = Math.max(S.peak, MET_PER_SEC); } else if (n > S.peak) S.peak = n;
}
function addEv(S, i, hr) {
  S.req++; if (S.st[i.st] != null) S.st[i.st]++;
  if (i.stale) S.stale++;
  if (i.route) S.route[i.route] = (S.route[i.route] || 0) + 1;
  if (i.st === "HIT" || i.st === "COALESCED") { S.hit++; S.h[hr][1]++; }
  if (i.us != null) { const k = i.us >= 500 ? "5xx" : String(i.us); S.up[k] = (S.up[k] || 0) + 1; }
  if (i.ums != null) { S.ums += i.ums; S.un++; if (i.ums > S.umax) S.umax = i.ums; }
  if (i.ms != null) { S.ms += i.ms; S.mn++; if (i.ms > S.msmax) S.msmax = i.ms; }
  if (i.err) { S.err++; S.h[hr][2]++; }
  if (i.c) S.ctry[i.c] = (S.ctry[i.c] || 0) + 1;   // pays de l'utilisateur (code à 2 lettres vu par Cloudflare ; aucune adresse IP conservée)
}
class Agg {
  constructor() { this.S = freshDay(day()); this.hist = []; this.M = {}; this.T = freshDay("total"); this.P = {}; this.PM = {}; this.PT = {}; this.ID = { d: {}, m: {}, t: {} }; this.U = { v: 0, ids: {}, n: 0 }; this.since = Date.now(); this.last = {}; this.V = 0; this.dirty = false; this.pdirty = false; }
  mon() {   // compteurs du mois en cours (24 mois conservés)
    const k = month();
    if (!this.M[k]) { this.M[k] = freshDay(k); this.PM = {}; this.ID.m = {}; this.pdirty = true; const ks = Object.keys(this.M).sort(); while (ks.length > 24) delete this.M[ks.shift()]; }
    return this.M[k];
  }
  roll() {
    const d = day(); if (this.S.day === d) return;
    const s = this.S; this.hist.push({ d: s.day, req: s.req, met: s.met, hit: s.hit, err: s.err, views: s.views, places: s.places }); if (this.hist.length > 62) this.hist.shift();
    this.S = freshDay(d); this.P = {}; this.ID.d = {}; this.pdirty = true;
  }
  reset(scope) {   // « day » : jours (aujourd'hui + historique) · « month » : mois · « total » : statistique générale · « all » : tout
    if (scope === "day" || scope === "all") { this.S = freshDay(day()); this.hist = []; this.P = {}; this.ID.d = {}; }
    if (scope === "month" || scope === "all") { this.M = {}; this.PM = {}; this.ID.m = {}; }
    if (scope === "total" || scope === "all") { this.T = freshDay("total"); this.T.since = Date.now(); this.PT = {}; this.ID.t = {}; }
    if (scope === "all") this.last = {};
    this.dirty = this.pdirty = true;
  }
  view() { this.roll(); this.S.views++; this.mon().views++; this.T.views++; this.dirty = true; }   // consultation de la page de statistiques
  slot(wait, n) {   // une requête vers MET vient d'obtenir sa place
    this.roll(); const hr = loc().getUTCHours();
    for (const t of [this.S, this.mon(), this.T]) addSlot(t, wait, n, hr);
    this.last.met = Date.now(); this.dirty = true;
  }
  ev(i) {   // une requête d'un utilisateur vient d'être traitée
    this.roll(); const hr = loc().getUTCHours(), M = this.mon();
    for (const t of [this.S, M, this.T]) addEv(t, i, hr);
    if (i.err) this.last.err = { t: Date.now(), s: i.err, m: String(i.msg || "").slice(0, 120) };
    if (i.key) {   // lieux distincts (arrondis à ~1 km) : jour, mois, total
      if (!this.P[i.key] && this.S.places < 3000) { this.P[i.key] = 1; this.S.places++; this.pdirty = true; }
      if (!this.PM[i.key] && M.places < 5000) { this.PM[i.key] = 1; M.places++; this.pdirty = true; }
      if (!this.PT[i.key] && this.T.places < 20000) { this.PT[i.key] = 1; this.T.places++; this.pdirty = true; }
    }
    if (i.u) this.addUser(i.u, M);
    this.dirty = true;
  }
  addUser(u, M) {   // utilisateurs distincts (identifiant anonyme aléatoire de l'appli, sans lien avec l'adresse IP) : jour, mois, total
    M = M || this.mon();
    if (!this.ID.d[u] && this.S.users < 20000) { this.ID.d[u] = 1; this.S.users++; this.pdirty = true; }
    if (!this.ID.m[u] && M.users < 50000) { this.ID.m[u] = 1; M.users++; this.pdirty = true; }
    if (!this.ID.t[u] && this.T.users < 100000) { this.ID.t[u] = 1; this.T.users++; this.pdirty = true; }
    this.dirty = true;
  }
  setV(v) { if (v !== this.V) { this.U = { v, ids: {}, n: 0 }; this.pdirty = true; } this.V = v; this.dirty = true; }
  done(u, v) {   // un appareil confirme avoir rechargé le fichier villes pour la demande en cours
    if (!u || !(this.V > 0) || +v !== this.V || this.U.ids[u] || this.U.n >= 100000) return;
    this.U.ids[u] = 1; this.U.n++; this.pdirty = true;
  }
  json(cur) {
    this.roll(); const M = this.mon(), months = {};
    for (const [k, v] of Object.entries(this.M)) months[k] = { req: v.req, met: v.met, hit: v.hit, err: v.err, views: v.views, places: v.places };
    return { day: this.S, month: M, total: { ...this.T, since: this.T.since || this.since }, hist: this.hist, months, since: this.since, last: this.last, villesV: this.V, villesU: { v: this.V, n: this.U.n }, cur, now: Date.now(),
      cfg: { limit: MET_PER_SEC, maxWait: MAX_WAIT, ttlH: 3, staleH: 6, coordDec: COORD_DEC } };
  }
}
export class Limiter {   // Durable Object unique « met » : un seul exemplaire dans le monde, donc limiteur et compteurs partagés par tous les isolats
  constructor(state) {
    this.state = state; this.st = { w: null, n: 0 }; this.A = new Agg();
    state.blockConcurrencyWhile(async () => {
      const a = await state.storage.get("A");
      if (a) {
        const A = this.A; A.S = norm(a.S, day()); A.hist = a.hist || []; A.since = a.since || A.since; A.last = a.last || {}; A.V = a.V || 0;
        A.ID = (await state.storage.get("ID")) || { d: {}, m: {}, t: {} }; A.U = (await state.storage.get("U")) || { v: A.V, ids: {}, n: 0 };
        A.M = {}; for (const [k, v] of Object.entries(a.M || {})) A.M[k] = norm(v, k);
        A.T = norm(a.T, "total"); A.T.since = (a.T && a.T.since) || A.since;
        A.P = (await state.storage.get("P")) || {}; A.PM = (await state.storage.get("PM")) || {}; A.PT = (await state.storage.get("PT")) || {};
      }
    });
  }
  save() {
    const A = this.A;
    if (A.dirty) { this.state.storage.put("A", { S: A.S, hist: A.hist, since: A.since, last: A.last, M: A.M, T: A.T, V: A.V }); A.dirty = false; }
    if (A.pdirty) { this.state.storage.put("P", A.P); this.state.storage.put("PM", A.PM); this.state.storage.put("PT", A.PT); this.state.storage.put("ID", A.ID); this.state.storage.put("U", A.U); A.pdirty = false; }
  }
  async fetch(req) {
    const p = new URL(req.url).pathname, now = Date.now();
    if (p === "/vset") { this.A.setV(+new URL(req.url).searchParams.get("v") || 0); this.save(); return new Response("ok"); }
    if (p === "/user") { this.A.roll(); this.A.addUser(new URL(req.url).searchParams.get("u")); this.save(); return new Response("ok"); }
    if (p === "/udone") { const q = new URL(req.url).searchParams; this.A.done(q.get("u"), q.get("v")); this.save(); return new Response("ok"); }
    if (p === "/vget") return new Response(String(this.A.V));
    if (p === "/reset") { this.A.reset(new URL(req.url).searchParams.get("scope")); this.save(); return new Response("ok"); }
    if (p === "/ev") { this.A.ev(await req.json()); this.save(); return new Response("ok"); }
    if (p === "/stats") { this.A.view(); this.save(); const cur = this.st.w != null && now < this.st.w + 1000 ? this.st.n : 0; return new Response(JSON.stringify(this.A.json(cur)), { headers: { "Content-Type": "application/json" } }); }
    const wait = takeSlot(this.st, now); this.A.slot(wait, this.st.n); this.save();
    return new Response(String(wait));
  }
}
let vMemo = null;
/* date (ms) de la dernière mise à jour du fichier villes demandée (0 = aucune) ; mémorisée 60 s pour ménager le Durable Object */
async function getV(env) {
  if (!vMemo || Date.now() - vMemo.t > 60e3) vMemo = { t: Date.now(), v: env.LIMITER ? +(await (await stub(env).fetch("https://limiter/vget")).text()) : localA.V };
  return vMemo.v;
}
const localSt = { w: null, n: 0 }, localA = new Agg();   // repli si le Durable Object n'est pas configuré (limite et compteurs alors par isolat seulement)
const stub = env => env.LIMITER.get(env.LIMITER.idFromName("met"));
async function metSlot(env) {
  let wait;
  if (env.LIMITER) wait = +(await (await stub(env).fetch("https://limiter/")).text());
  else { wait = takeSlot(localSt, Date.now()); localA.slot(wait, localSt.n); }
  if (wait > MAX_WAIT) throw Object.assign(new Error("MET : file d'attente pleine"), { status: 429 });
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}
function sendEv(env, ctx, info) { if (env.LIMITER) ctx.waitUntil(stub(env).fetch("https://limiter/ev", { method: "POST", body: JSON.stringify(info) }).catch(() => {})); else localA.ev(info); }
const shortRoute = r => r.replace("locationforecast/2.0/", "prévisions ").replace("sunrise/3.0/sun", "lever/coucher du soleil");

/* Durées minimales MET (Locationforecast) : 30 min région nordique, 3 h ailleurs. Ici on garde 3 h partout (voir minTtl). */
function nordic(lat, lon) {
  if (lon < 4.5 || lon > 31.3 || lat < 55.3 || lat > 71.5) return false;
  if (lat < 59.6 && lon > 20.5) return false;
  if (lat < 61 && lon > 26.5) return false;
  return true;
}
function minTtl(route, lat, lon) {
  if (!route.startsWith("locationforecast")) return 3600e3;
  return 3 * 3600e3;   // 3 h partout, région nordique comprise (minimum MET : 3 h ailleurs, 30 min au nord ; on garde 3 h pour limiter les requêtes)
}
function normalize(route, q) {
  const o = new URLSearchParams();
  for (const k of ROUTES[route]) {
    let v = q.get(k); if (v == null) continue;
    if (k === "lat" || k === "lon") { const n = +v; if (!isFinite(n)) return null; v = n.toFixed(COORD_DEC); }
    else if (k === "altitude") { const n = Math.round(+v / 10) * 10; if (!isFinite(n)) return null; v = String(n); }
    else if (k === "date") { if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null; }
    else if (k === "offset") { if (!/^[+-]\d{2}:\d{2}$/.test(v)) return null; }
    o.set(k, v);
  }
  if (!o.has("lat") || !o.has("lon")) return null;
  if (Math.abs(+o.get("lat")) > 90 || Math.abs(+o.get("lon")) > 180) return null;
  return o;
}
function corsHeaders(origin, env) {
  const h = new Headers();
  const allow = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (origin && (allow.includes("*") || allow.includes(origin))) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Vary", "Origin");
  }
  h.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Accept, If-Modified-Since, Content-Type, X-Key, X-Uid");
  h.set("Access-Control-Expose-Headers", "Expires, Last-Modified, X-Cache, X-Villes");
  h.set("Access-Control-Max-Age", "86400");
  return h;
}
const json = (obj, status, extra) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

async function fromUpstream(route, o, old, env) {
  if (!env.MET_UA) throw Object.assign(new Error("MET_UA manquant"), { status: 500 });
  const h = { "User-Agent": env.MET_UA, "Accept": "application/json" };
  if (old && old.lm) h["If-Modified-Since"] = old.lm;
  const target = BASE + route + "?" + o.toString();
  await metSlot(env);   // 18 requêtes par seconde maximum vers api.met.no
  const t0 = Date.now(); let r;
  try { r = await fetch(target, { headers: h }); } catch (err) { throw Object.assign(err, { ums: Date.now() - t0 }); }
  const ums = Date.now() - t0, us = r.status, now = Date.now();
  const lat = +o.get("lat"), lon = +o.get("lon");
  const ttl = () => {
    const e = Date.parse(r.headers.get("expires") || "");
    return Math.max(isFinite(e) ? e - now : 0, minTtl(route, lat, lon)) + Math.random() * 2 * 60e3;
  };
  if (r.status === 304 && old) return { ...old, exp: now + ttl(), fresh: true, ums, us };
  if (!r.ok) throw Object.assign(new Error("MET " + r.status), { status: r.status, ums, us });
  return { body: await r.text(), ctype: r.headers.get("content-type") || "application/json", lm: r.headers.get("last-modified") || "", exp: now + ttl(), fresh: true, ums, us };
}

async function load(route, o, env, ctx) {
  const key = new Request("https://cache.meteopro.invalid/" + route + "?" + o.toString());
  const cache = caches.default, now = Date.now();
  let old = null;
  const hit = await cache.match(key);
  if (hit) {
    old = { body: await hit.text(), ctype: hit.headers.get("Content-Type"), lm: hit.headers.get("X-Lm") || "", exp: +hit.headers.get("X-Exp") };
    if (old.exp > now) return { e: old, st: "HIT" };
  }
  const k = key.url;
  if (inflight.has(k)) return { e: await inflight.get(k), st: "COALESCED" };
  const p = (async () => {
    try {
      const e = await fromUpstream(route, o, old, env);
      const res = new Response(e.body, { headers: {
        "Content-Type": e.ctype, "X-Lm": e.lm, "X-Exp": String(e.exp),
        "Cache-Control": "public, max-age=" + Math.floor((e.exp - Date.now() + STALE_EXTRA) / 1000) } });
      ctx.waitUntil(cache.put(key, res));
      return e;
    } catch (err) {
      if (old && Date.now() - old.exp < STALE_EXTRA) return { ...old, exp: Date.now() + 60e3, stale: true, ums: err.ums, us: err.us };   // MET en panne : version périmée
      throw err;
    }
  })().finally(() => inflight.delete(k));
  inflight.set(k, p);
  return { e: await p, st: old ? "REVALIDATED" : "MISS" };
}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get("Origin");
    const cors = corsHeaders(origin, env);
    const corsOK = !origin || cors.has("Access-Control-Allow-Origin");
    if (req.method === "OPTIONS") return new Response(null, { status: corsOK ? 204 : 403, headers: cors });
    if (req.method !== "GET" && req.method !== "HEAD" && !(req.method === "POST" && ["/stats/reset", "/stats/villes"].includes(new URL(req.url).pathname))) return json({ error: "method" }, 405, Object.fromEntries(cors));
    if (!corsOK) return json({ error: "origin non autorisée" }, 403, {});
    const url = new URL(req.url);
    const route = url.pathname.replace(/^\/+/, "");
    if (route === "") return new Response("Météo Pro proxy · données : MET Norway (CC BY 4.0)", { headers: cors });
    const uid = (url.searchParams.get("u") || "").toLowerCase(), uidOK = /^[a-f0-9]{8}$/.test(uid) ? uid : "";   // identifiant anonyme envoyé une fois par lancement avec la requête « config » (pas d'en-tête personnalisé : pas de requête de pré-vérification CORS)
    if (route === "config") {
      if (uidOK) { if (env.LIMITER) ctx.waitUntil(stub(env).fetch("https://limiter/user?u=" + uidOK).catch(() => {})); else { localA.roll(); localA.addUser(uidOK); } }
      const dn = url.searchParams.get("done");   // l'appareil confirme avoir rechargé le fichier pour cette demande
      if (dn && uidOK) { if (env.LIMITER) ctx.waitUntil(stub(env).fetch("https://limiter/udone?u=" + uidOK + "&v=" + encodeURIComponent(dn)).catch(() => {})); else localA.done(uidOK, dn); }   // public : date de mise à jour du fichier villes demandée (ms ; 0 = aucune) ; mémorisé 60 s pour ménager le Durable Object
      return json({ villesV: await getV(env) }, 200, { ...Object.fromEntries(cors), "Cache-Control": "no-store" });
    }
    if (route === "stats/villes") {   // active / désactive la mise à jour forcée du fichier villes chez les utilisateurs (même mot de passe STATS_KEY)
      const ch = Object.fromEntries(cors);
      if (req.method !== "POST") return json({ error: "method" }, 405, ch);
      if (!env.STATS_KEY) return json({ error: "STATS_KEY non configurée sur le Worker" }, 403, ch);
      if (req.headers.get("X-Key") !== env.STATS_KEY) { await new Promise(r => setTimeout(r, 800)); return json({ error: "mot de passe incorrect" }, 401, ch); }
      let b = {}; try { b = await req.json(); } catch (e) {}
      const v = Math.max(0, Math.floor(+b.t) || 0);   // date et heure (ms) à partir desquelles chaque appareil doit avoir rechargé le fichier ; 0 = aucune mise à jour demandée
      if (v > Date.now() + 366 * 86400e3) return json({ error: "date trop lointaine" }, 400, ch);
      if (env.LIMITER) await stub(env).fetch("https://limiter/vset?v=" + v); else localA.setV(v);
      vMemo = null;
      return json({ ok: true, villesV: v }, 200, ch);
    }
    if (route === "stats/reset") {   // réinitialisation des statistiques : protégée par le secret STATS_KEY (variable secrète Cloudflare)
      const ch = Object.fromEntries(cors);
      if (req.method !== "POST") return json({ error: "method" }, 405, ch);
      if (!env.STATS_KEY) return json({ error: "STATS_KEY non configurée sur le Worker" }, 403, ch);
      if (req.headers.get("X-Key") !== env.STATS_KEY) { await new Promise(r => setTimeout(r, 800)); return json({ error: "mot de passe incorrect" }, 401, ch); }
      let b = {}; try { b = await req.json(); } catch (e) {}
      if (!["day", "month", "total", "all"].includes(b.scope)) return json({ error: "scope invalide" }, 400, ch);
      if (env.LIMITER) await stub(env).fetch("https://limiter/reset?scope=" + b.scope); else localA.reset(b.scope);
      return json({ ok: true, scope: b.scope }, 200, ch);
    }
    if (route === "stats") {   // statistiques publiques (aucune donnée personnelle) pour les Réglages de l'appli
      let j;
      if (env.LIMITER) j = await (await stub(env).fetch("https://limiter/stats")).json();
      else j = { ...(localA.view(), localA).json(localSt.w != null && Date.now() < localSt.w + 1000 ? localSt.n : 0), local: true };
      return json(j, 200, { ...Object.fromEntries(cors), "Cache-Control": "no-store" });
    }
    if (!ROUTES[route]) return json({ error: "route inconnue" }, 404, Object.fromEntries(cors));
    const o = normalize(route, url.searchParams);
    if (!o) return json({ error: "paramètres invalides" }, 400, Object.fromEntries(cors));
    const cc = (req.cf && req.cf.country) || "XX", u = uidOK, t0 = Date.now(), sr = shortRoute(route), key = o.get("lat") + "," + o.get("lon");
    try {
      const { e, st } = await load(route, o, env, ctx);
      const own = st === "MISS" || st === "REVALIDATED";   // seule la requête qui a interrogé MET compte sa durée et son code de réponse
      sendEv(env, ctx, { u, c: cc, st, route: sr, key, ms: Date.now() - t0, stale: !!e.stale, ums: own ? e.ums : null, us: own ? e.us : null });
      const h = new Headers(cors);
      h.set("Expires", new Date(e.exp).toUTCString());
      h.set("Cache-Control", "public, max-age=" + Math.max(0, Math.floor((e.exp - Date.now()) / 1000)));
      h.set("X-Cache", st + (e.stale ? "-STALE" : ""));
      if (uidOK) { try { h.set("X-Villes", String(await getV(env))); } catch (err) {} }   // l'appli (une fois par jour, avec son identifiant « u ») y lit la date de mise à jour des villes
      if (e.lm) h.set("Last-Modified", e.lm);
      const ims = Date.parse(req.headers.get("If-Modified-Since") || "");
      if (e.lm && isFinite(ims) && Date.parse(e.lm) <= ims) return new Response(null, { status: 304, headers: h });
      h.set("Content-Type", e.ctype || "application/json");
      return new Response(req.method === "HEAD" ? null : e.body, { status: 200, headers: h });
    } catch (err) {
      sendEv(env, ctx, { u, c: cc, st: "ERR", route: sr, key, ms: Date.now() - t0, err: err.status || 500, msg: err.message, ums: err.ums, us: err.us });
      const s = err.status === 429 || err.status === 403 ? 503 : 502;
      return json({ error: String(err.message || err) }, s, { ...Object.fromEntries(cors), "Retry-After": "300" });
    }
  },
};
