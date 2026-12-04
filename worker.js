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
/* Statistiques globales (tous les utilisateurs, depuis minuit UTC) : requêtes envoyées à MET, réponses servies par le cache, pic par seconde. */
const day = () => new Date().toISOString().slice(0, 10);
function bump(S, kind, now) {
  if (S.day !== day()) { S.day = day(); S.met = 0; S.hit = 0; S.peak = 0; }
  if (kind === "met") S.met++; else if (kind === "hit") S.hit++;
}
export class Limiter {   // Durable Object unique « met » : un seul exemplaire dans le monde, donc compteurs partagés par tous les isolats
  constructor(state) {
    this.state = state; this.st = { w: null, n: 0 }; this.S = { day: day(), met: 0, hit: 0, peak: 0 };
    state.blockConcurrencyWhile(async () => { const v = await state.storage.get("S"); if (v) this.S = v; });
  }
  async fetch(req) {
    const p = new URL(req.url).pathname, now = Date.now();
    if (p === "/hit") { bump(this.S, "hit", now); this.state.storage.put("S", this.S); return new Response("ok"); }
    if (p === "/stats") {
      bump(this.S, "", now);
      const cur = this.st.w != null && now < this.st.w + 1000 ? this.st.n : 0;
      return new Response(JSON.stringify({ ...this.S, cur, limit: MET_PER_SEC, now }), { headers: { "Content-Type": "application/json" } });
    }
    const wait = takeSlot(this.st, now); bump(this.S, "met", now);
    if (wait === 0 && this.st.n > this.S.peak) this.S.peak = this.st.n;
    else if (wait > 0) this.S.peak = Math.max(this.S.peak, MET_PER_SEC);
    this.state.storage.put("S", this.S);
    return new Response(String(wait));
  }
}
const localSt = { w: null, n: 0 }, localS = { day: day(), met: 0, hit: 0, peak: 0 };   // repli si le Durable Object n'est pas configuré (limite alors par isolat seulement)
async function metSlot(env) {
  let wait;
  if (env.LIMITER) { const r = await env.LIMITER.get(env.LIMITER.idFromName("met")).fetch("https://limiter/"); wait = +(await r.text()); }
  else { wait = takeSlot(localSt, Date.now()); bump(localS, "met"); localS.peak = Math.max(localS.peak, localSt.n); }
  if (wait > MAX_WAIT) throw Object.assign(new Error("MET : file d'attente pleine"), { status: 429 });
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}     // coalescence des requêtes identiques dans un même isolat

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
  h.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Accept, If-Modified-Since");
  h.set("Access-Control-Expose-Headers", "Expires, Last-Modified, X-Cache");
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
  const r = await fetch(target, { headers: h });
  const now = Date.now();
  const lat = +o.get("lat"), lon = +o.get("lon");
  const ttl = () => {
    const e = Date.parse(r.headers.get("expires") || "");
    return Math.max(isFinite(e) ? e - now : 0, minTtl(route, lat, lon)) + Math.random() * 2 * 60e3;
  };
  if (r.status === 304 && old) return { ...old, exp: now + ttl(), fresh: true };
  if (!r.ok) throw Object.assign(new Error("MET " + r.status), { status: r.status });
  return { body: await r.text(), ctype: r.headers.get("content-type") || "application/json", lm: r.headers.get("last-modified") || "", exp: now + ttl(), fresh: true };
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
      if (old && Date.now() - old.exp < STALE_EXTRA) return { ...old, exp: Date.now() + 60e3, stale: true };   // MET en panne : version périmée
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
    if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method" }, 405, Object.fromEntries(cors));
    if (!corsOK) return json({ error: "origin non autorisée" }, 403, {});
    const url = new URL(req.url);
    const route = url.pathname.replace(/^\/+/, "");
    if (route === "") return new Response("Météo Pro proxy · données : MET Norway (CC BY 4.0)", { headers: cors });
    if (route === "stats") {   // statistiques publiques (aucune donnée personnelle) pour les Réglages de l'appli
      let j;
      if (env.LIMITER) j = await (await env.LIMITER.get(env.LIMITER.idFromName("met")).fetch("https://limiter/stats")).json();
      else { bump(localS, ""); j = { ...localS, cur: localSt.w != null && Date.now() < localSt.w + 1000 ? localSt.n : 0, limit: MET_PER_SEC, now: Date.now(), local: true }; }
      return json(j, 200, { ...Object.fromEntries(cors), "Cache-Control": "public, max-age=10" });
    }
    if (!ROUTES[route]) return json({ error: "route inconnue" }, 404, Object.fromEntries(cors));
    const o = normalize(route, url.searchParams);
    if (!o) return json({ error: "paramètres invalides" }, 400, Object.fromEntries(cors));
    try {
      const { e, st } = await load(route, o, env, ctx);
      if (st === "HIT" && route.startsWith("locationforecast")) { if (env.LIMITER) ctx.waitUntil(env.LIMITER.get(env.LIMITER.idFromName("met")).fetch("https://limiter/hit")); else bump(localS, "hit"); }
      const h = new Headers(cors);
      h.set("Expires", new Date(e.exp).toUTCString());
      h.set("Cache-Control", "public, max-age=" + Math.max(0, Math.floor((e.exp - Date.now()) / 1000)));
      h.set("X-Cache", st + (e.stale ? "-STALE" : ""));
      if (e.lm) h.set("Last-Modified", e.lm);
      const ims = Date.parse(req.headers.get("If-Modified-Since") || "");
      if (e.lm && isFinite(ims) && Date.parse(e.lm) <= ims) return new Response(null, { status: 304, headers: h });
      h.set("Content-Type", e.ctype || "application/json");
      return new Response(req.method === "HEAD" ? null : e.body, { status: 200, headers: h });
    } catch (err) {
      const s = err.status === 429 || err.status === 403 ? 503 : 502;
      return json({ error: String(err.message || err) }, s, { ...Object.fromEntries(cors), "Retry-After": "300" });
    }
  },
};
