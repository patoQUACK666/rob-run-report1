"use strict";
require("dotenv").config();

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const Database = require("better-sqlite3");

// ---------- Configuração ----------
const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "rob-run.db");
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || "";
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || "";
const TWITCH_ID_BASE = process.env.TWITCH_ID_BASE || "https://id.twitch.tv";
const TWITCH_API_BASE = process.env.TWITCH_API_BASE || "https://api.twitch.tv/helix";
const TWITCH_GAME_NAME = process.env.TWITCH_GAME_NAME || "ROB RUN";
const MARGIN_SECONDS = 15; // quanto antes do momento o link do vídeo começa
const COOKIE_SECURE = BASE_URL.startsWith("https://");
const SESSION_DAYS = 14;

let SESSION_SECRET = process.env.SESSION_SECRET || "";
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString("hex");
  console.warn("SESSION_SECRET não definido: os logins serão desfeitos a cada reinício.");
}

const KINDS = {
  death: "morreu",
  knocked_out: "foi nocauteado",
  arrested: "foi preso",
  escaped: "escapou da cidade",
};
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map((o) => o.trim()).filter(Boolean);

// ---------- Banco de dados ----------
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS streamers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    twitch_id    TEXT NOT NULL UNIQUE,
    login        TEXT NOT NULL COLLATE NOCASE,
    display_name TEXT NOT NULL,
    key_hash     TEXT UNIQUE,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE IF NOT EXISTS moments (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    streamer_id    INTEGER NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    kind           TEXT NOT NULL,
    occurred_at    TEXT NOT NULL,
    stream_id      TEXT NOT NULL,
    offset_seconds INTEGER NOT NULL,
    video_id       TEXT,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_moments_time ON moments (occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_moments_streamer ON moments (streamer_id, occurred_at DESC);
  CREATE INDEX IF NOT EXISTS idx_streamers_login ON streamers (login);
  CREATE TABLE IF NOT EXISTS kills (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    killer_name    TEXT NOT NULL COLLATE NOCASE,
    channel_login  TEXT NOT NULL COLLATE NOCASE,
    channel_name   TEXT NOT NULL,
    occurred_at    TEXT NOT NULL,
    offset_seconds INTEGER NOT NULL,
    video_id       TEXT NOT NULL,
    ip_hash        TEXT NOT NULL,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_kills_time ON kills (occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_kills_killer ON kills (killer_name);
  CREATE INDEX IF NOT EXISTS idx_kills_channel ON kills (channel_login);
  CREATE INDEX IF NOT EXISTS idx_kills_ip ON kills (ip_hash, created_at);
`);

const FEED_SQL = `
  SELECT 'death' AS type, m.id AS id, s.display_name AS subject, s.login AS channel_login,
         s.display_name AS channel_name, m.kind AS kind, m.occurred_at AS occurred_at,
         m.offset_seconds AS offset_seconds, m.video_id AS video_id
  FROM moments m JOIN streamers s ON s.id = m.streamer_id
  UNION ALL
  SELECT 'kill', k.id, k.killer_name, k.channel_login, k.channel_name, 'kill',
         k.occurred_at, k.offset_seconds, k.video_id
  FROM kills k`;

const JOIN = "SELECT m.*, s.login, s.display_name FROM moments m JOIN streamers s ON s.id = m.streamer_id";
const q = {
  upsertStreamer: db.prepare(`
    INSERT INTO streamers (twitch_id, login, display_name) VALUES (@twitch_id, @login, @display_name)
    ON CONFLICT(twitch_id) DO UPDATE SET login = excluded.login, display_name = excluded.display_name
  `),
  streamerByTwitch: db.prepare("SELECT * FROM streamers WHERE twitch_id = ?"),
  streamerById: db.prepare("SELECT * FROM streamers WHERE id = ?"),
  streamerByKey: db.prepare("SELECT * FROM streamers WHERE key_hash = ?"),
  setKey: db.prepare("UPDATE streamers SET key_hash = ? WHERE id = ?"),
  insertMoment: db.prepare(`
    INSERT INTO moments (streamer_id, kind, occurred_at, stream_id, offset_seconds, video_id)
    VALUES (@streamer_id, @kind, @occurred_at, @stream_id, @offset_seconds, @video_id)
  `),
  recentSame: db.prepare(
    "SELECT 1 FROM moments WHERE streamer_id = ? AND kind = ? AND occurred_at BETWEEN ? AND ? LIMIT 1"
  ),
  momentById: db.prepare(JOIN + " WHERE m.id = ?"),
  mine: db.prepare(JOIN + " WHERE m.streamer_id = ? ORDER BY m.occurred_at DESC, m.id DESC LIMIT 10"),
  feedAll: db.prepare(`SELECT * FROM (${FEED_SQL}) ORDER BY occurred_at DESC, id DESC LIMIT ?`),
  feedBeforeAt: db.prepare(`SELECT * FROM (${FEED_SQL}) WHERE occurred_at < ? ORDER BY occurred_at DESC, id DESC LIMIT ?`),
  searchFeed: db.prepare(
    `SELECT * FROM (${FEED_SQL}) WHERE subject LIKE @like ESCAPE '\\' OR channel_login LIKE @like ESCAPE '\\'
     OR channel_name LIKE @like ESCAPE '\\' ORDER BY occurred_at DESC, id DESC LIMIT @limit`
  ),
  insertKill: db.prepare(`
    INSERT INTO kills (killer_name, channel_login, channel_name, occurred_at, offset_seconds, video_id, ip_hash)
    VALUES (@killer_name, @channel_login, @channel_name, @occurred_at, @offset_seconds, @video_id, @ip_hash)
  `),
  killById: db.prepare(
    "SELECT 'kill' AS type, id, killer_name AS subject, channel_login, channel_name, 'kill' AS kind, occurred_at, offset_seconds, video_id FROM kills WHERE id = ?"
  ),
  recentKill: db.prepare(
    "SELECT 1 FROM kills WHERE killer_name = ? AND channel_login = ? AND occurred_at BETWEEN ? AND ? LIMIT 1"
  ),
  killsByIp: db.prepare("SELECT COUNT(*) AS n FROM kills WHERE ip_hash = ? AND created_at > ?"),
  countMoments: db.prepare("SELECT (SELECT COUNT(*) FROM moments) + (SELECT COUNT(*) FROM kills) AS n"),
  countStreamers: db.prepare(
    "SELECT COUNT(*) AS n FROM (SELECT LOWER(s.login) AS c FROM streamers s WHERE s.id IN (SELECT streamer_id FROM moments) UNION SELECT LOWER(channel_login) FROM kills)"
  ),
  pending: db.prepare(`
    SELECT m.id, m.stream_id, s.twitch_id FROM moments m JOIN streamers s ON s.id = m.streamer_id
    WHERE m.video_id IS NULL AND m.created_at > ? ORDER BY m.id DESC LIMIT 100
  `),
  setVideo: db.prepare("UPDATE moments SET video_id = ? WHERE id = ?"),
};

// ---------- Helpers ----------
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const b64u = (buf) => Buffer.from(buf).toString("base64url");

function twitchLink(m) {
  if (!m.video_id) return null;
  const t = Math.max(0, m.offset_seconds - MARGIN_SECONDS);
  const h = Math.floor(t / 3600), min = Math.floor((t % 3600) / 60), s = t % 60;
  return `https://www.twitch.tv/videos/${encodeURIComponent(m.video_id)}?t=${h}h${min}m${s}s`;
}

const toDto = (m) => ({
  id: m.id,
  streamer: { login: m.login, name: m.display_name },
  platform: "twitch",
  kind: m.kind,
  label: KINDS[m.kind] || m.kind,
  occurredAt: m.occurred_at,
  offsetSeconds: m.offset_seconds,
  clipUrl: twitchLink(m),
  channelUrl: "https://www.twitch.tv/" + encodeURIComponent(m.login),
});

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);
function cleanText(v, max = 40) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s && s.length <= max && !/[\u0000-\u001f]/.test(s) ? s : null;
}
function parseLimit(v, def = 30) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : def;
}

const feedDto = (r) => ({
  type: r.type,
  id: r.id,
  subject: r.subject,
  label: r.type === "kill" ? "matou" : KINDS[r.kind] || r.kind,
  channel: { login: r.channel_login, name: r.channel_name },
  occurredAt: r.occurred_at,
  offsetSeconds: r.offset_seconds,
  clipUrl: twitchLink(r),
  reportedByPlayer: r.type === "kill",
});

// Nome de conta informado pelo jogador: texto simples, sem links nem caracteres de controle.
function cleanKiller(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim();
  if (s.length < 2 || s.length > 32) return null;
  if (/[\u0000-\u001f\u007f<>]/.test(s) || /https?:|www\.|\.(com|net|org|gg|tv)\b/i.test(s)) return null;
  return s;
}
// Aceita "tfue", "@tfue" ou "twitch.tv/tfue".
function parseChannel(v) {
  if (typeof v !== "string") return null;
  let s = v.trim().replace(/^@/, "");
  const m = /^(?:https?:\/\/)?(?:www\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?$/i.exec(s);
  if (m) s = m[1];
  return /^[A-Za-z0-9_]{3,25}$/.test(s) ? s.toLowerCase() : null;
}
// Devolve o horário em ms ou null se for inválido.
function parseWhen(w) {
  const now = Date.now();
  if (!w || typeof w !== "object") return null;
  if (w.mode === "now") return now;
  if (w.mode === "ago") {
    const min = Number(w.minutes);
    return Number.isFinite(min) && min >= 0 && min <= 1440 ? now - Math.round(min * 60000) : null;
  }
  if (w.mode === "at") {
    const t = new Date(w.at).getTime();
    return Number.isFinite(t) && t <= now + 5000 && t >= now - 7 * 86400000 ? Math.min(t, now) : null;
  }
  return null;
}

// ---------- Cookies e sessão (sem dependências extras) ----------
function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) {
      try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* ignora */ }
    }
  });
  return out;
}
function sign(obj) {
  const body = b64u(JSON.stringify(obj));
  const mac = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return body + "." + mac;
}
function verify(token) {
  if (typeof token !== "string") return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  const a = Buffer.from(mac), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return obj && obj.exp > Date.now() ? obj : null;
  } catch { return null; }
}
function setCookie(res, name, value, maxAgeSec) {
  let c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  if (COOKIE_SECURE) c += "; Secure";
  res.append("Set-Cookie", c);
}
const clearCookie = (res, name) => setCookie(res, name, "", 0);

function sessionStreamer(req) {
  const s = verify(parseCookies(req.headers.cookie).rr_session);
  return s ? q.streamerById.get(s.sid) || null : null;
}
function requireSession(req, res, next) {
  const origin = req.get("origin");
  if (origin && origin !== new URL(BASE_URL).origin) {
    return res.status(403).json({ error: "Origem não permitida." });
  }
  const st = sessionStreamer(req);
  if (!st) return res.status(401).json({ error: "Faça login com a Twitch." });
  req.streamer = st;
  next();
}

// ---------- Twitch ----------
let appToken = { value: "", exp: 0 };
async function getAppToken(force) {
  if (!force && appToken.value && appToken.exp > Date.now() + 60000) return appToken.value;
  const r = await fetch(`${TWITCH_ID_BASE}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET, grant_type: "client_credentials",
    }),
  });
  if (!r.ok) throw new Error("Falha ao obter token da Twitch");
  const j = await r.json();
  appToken = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return appToken.value;
}
async function helix(pathAndQuery, retry = true) {
  const token = await getAppToken(!retry);
  const r = await fetch(TWITCH_API_BASE + pathAndQuery, {
    headers: { Authorization: "Bearer " + token, "Client-Id": TWITCH_CLIENT_ID },
  });
  if (r.status === 401 && retry) return helix(pathAndQuery, false);
  if (!r.ok) throw new Error("Twitch respondeu " + r.status);
  return r.json();
}
async function getLiveStream(twitchId) {
  const j = await helix("/streams?user_id=" + encodeURIComponent(twitchId));
  return (j.data && j.data[0]) || null;
}
async function listVods(twitchId) {
  const j = await helix("/videos?user_id=" + encodeURIComponent(twitchId) + "&type=archive&first=20");
  return j.data || [];
}

// ----- Streamers ao vivo na categoria do jogo (com cache de 1 minuto) -----
let gameCache = { id: process.env.TWITCH_GAME_ID || "", missAt: 0 };
async function getGameId() {
  if (gameCache.id) return gameCache.id;
  if (Date.now() - gameCache.missAt < 10 * 60 * 1000) return null;
  const j = await helix("/games?name=" + encodeURIComponent(TWITCH_GAME_NAME));
  const g = j.data && j.data[0];
  if (g) { gameCache.id = g.id; return g.id; }
  gameCache.missAt = Date.now();
  return null;
}
let liveCache = { at: 0, data: null };
let liveInflight = null;
async function loadLive() {
  const id = await getGameId();
  if (!id) return { available: false, channels: [] };
  const channels = [];
  let after = null;
  for (let page = 0; page < 3; page++) {
    const j = await helix("/streams?game_id=" + encodeURIComponent(id) + "&first=100" + (after ? "&after=" + encodeURIComponent(after) : ""));
    (j.data || []).forEach((st) => channels.push({
      login: String(st.user_login || "").toLowerCase(),
      name: st.user_name,
      title: String(st.title || "").slice(0, 140),
      viewers: st.viewer_count || 0,
      language: st.language || "",
      startedAt: st.started_at,
    }));
    after = j.pagination && j.pagination.cursor;
    if (!after || !(j.data || []).length) break;
  }
  return { available: true, game: TWITCH_GAME_NAME, count: channels.length, channels, updatedAt: new Date().toISOString() };
}
async function getLiveRobRun() {
  if (liveCache.data && Date.now() - liveCache.at < 60000) return liveCache.data;
  if (!liveInflight) {
    liveInflight = loadLive()
      .then((d) => { liveCache = { at: Date.now(), data: d }; return d; })
      .finally(() => { liveInflight = null; });
  }
  return liveInflight;
}

async function getUserByLogin(login) {
  const j = await helix("/users?login=" + encodeURIComponent(login));
  return (j.data && j.data[0]) || null;
}
function parseDuration(s) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(String(s || ""));
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}
// Procura, nas gravações do canal, a que cobre o horário informado.
async function findVodAt(userId, whenMs) {
  const j = await helix("/videos?user_id=" + encodeURIComponent(userId) + "&type=archive&first=100");
  for (const v of j.data || []) {
    const start = Date.parse(v.created_at);
    const end = start + parseDuration(v.duration) * 1000;
    if (whenMs >= start - 5000 && whenMs <= end + 90000) {
      return { status: "ok", video: v, offset: Math.max(0, Math.round((whenMs - start) / 1000)) };
    }
  }
  let live = null;
  try { live = await getLiveStream(userId); } catch { /* ignora */ }
  if (live && whenMs >= Date.parse(live.started_at) - 5000) return { status: "no_vod" };
  return { status: "none" };
}

// Registra um momento: só vale se o streamer estiver ao vivo agora.
async function recordMoment(streamer, kind, whenMs) {
  if (!KINDS[kind]) return { status: 400, body: { error: "Evento inválido. Use: " + Object.keys(KINDS).join(", ") } };
  if (!TWITCH_CLIENT_ID) return { status: 503, body: { error: "Twitch não configurada no servidor." } };
  const iso = new Date(whenMs).toISOString();
  const lo = new Date(whenMs - 3000).toISOString(), hi = new Date(whenMs + 3000).toISOString();
  if (q.recentSame.get(streamer.id, kind, lo, hi)) return { status: 200, body: { saved: false, reason: "duplicate" } };

  let stream;
  try { stream = await getLiveStream(streamer.twitch_id); }
  catch (e) { console.error(e.message); return { status: 502, body: { error: "Não foi possível consultar a Twitch agora." } }; }
  if (!stream) return { status: 200, body: { saved: false, reason: "offline" } };

  const offset = Math.max(0, Math.round((whenMs - Date.parse(stream.started_at)) / 1000));
  let videoId = null;
  try {
    const vod = (await listVods(streamer.twitch_id)).find((v) => v.stream_id === stream.id);
    if (vod) videoId = vod.id;
  } catch { /* o resolvedor tenta de novo depois */ }

  const info = q.insertMoment.run({
    streamer_id: streamer.id, kind, occurred_at: iso, stream_id: stream.id, offset_seconds: offset, video_id: videoId,
  });
  return { status: 201, body: { saved: true, moment: toDto(q.momentById.get(info.lastInsertRowid)) } };
}

// Completa o link do vídeo de momentos cujo VOD ainda não existia quando foram salvos.
let resolving = false;
async function resolvePending() {
  if (resolving || !TWITCH_CLIENT_ID) return;
  resolving = true;
  try {
    const rows = q.pending.all(new Date(Date.now() - 6 * 3600 * 1000).toISOString());
    const byStreamer = new Map();
    rows.forEach((r) => {
      if (!byStreamer.has(r.twitch_id)) byStreamer.set(r.twitch_id, []);
      byStreamer.get(r.twitch_id).push(r);
    });
    for (const [twitchId, list] of byStreamer) {
      try {
        const vods = await listVods(twitchId);
        list.forEach((m) => {
          const v = vods.find((x) => x.stream_id === m.stream_id);
          if (v) q.setVideo.run(v.id, m.id);
        });
      } catch { /* tenta no próximo ciclo */ }
    }
  } finally { resolving = false; }
}

// ---------- App ----------
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
// O player da Twitch roda dentro de um iframe, então precisa ser liberado no frame-src.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "frame-src": ["https://player.twitch.tv"],
    },
  },
}));
const siteCors = cors({
  origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false,
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"],
});
// O app do streamer (Overwolf) chama /api/ingest de outra origem. Essas rotas
// são protegidas por chave no header (sem cookies), então podem aceitar qualquer origem.
const ingestCors = cors({
  origin: "*",
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 86400,
});
app.use((req, res, next) => (req.path.startsWith("/api/ingest") ? ingestCors : siteCors)(req, res, next));
app.use(express.json({ limit: "10kb" }));

const mkLimiter = (limit, keyGenerator) => rateLimit({
  windowMs: 60 * 1000, limit, standardHeaders: "draft-8", legacyHeaders: false,
  message: { error: "Muitas requisições. Tente novamente em instantes." },
  ...(keyGenerator ? { keyGenerator } : {}),
});
const readLimiter = mkLimiter(120);
const authLimiter = mkLimiter(30);
const ingestLimiter = mkLimiter(60, (req) => {
  const a = req.get("authorization");
  return a ? "k:" + sha256(a) : ipKeyGenerator(req.ip);
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

// ----- Login com a Twitch -----
function twitchConfigured(res) {
  if (TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET) return true;
  res.status(503).send("Login com a Twitch ainda não configurado no servidor.");
  return false;
}

app.get("/auth/twitch/login", authLimiter, (req, res) => {
  if (!twitchConfigured(res)) return;
  const state = crypto.randomBytes(16).toString("hex");
  setCookie(res, "rr_state", sign({ state, exp: Date.now() + 10 * 60 * 1000 }), 600);
  const url = new URL(TWITCH_ID_BASE + "/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: TWITCH_CLIENT_ID,
    redirect_uri: BASE_URL + "/auth/twitch/callback",
    response_type: "code",
    scope: "",
    state,
  }).toString();
  res.redirect(url.toString());
});

app.get("/auth/twitch/callback", authLimiter, async (req, res) => {
  if (!twitchConfigured(res)) return;
  const saved = verify(parseCookies(req.headers.cookie).rr_state);
  clearCookie(res, "rr_state");
  if (req.query.error || !saved || typeof req.query.state !== "string" || req.query.state !== saved.state || typeof req.query.code !== "string") {
    return res.redirect("/?erro=login");
  }
  try {
    const tr = await fetch(`${TWITCH_ID_BASE}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET, code: req.query.code,
        grant_type: "authorization_code", redirect_uri: BASE_URL + "/auth/twitch/callback",
      }),
    });
    if (!tr.ok) throw new Error("token " + tr.status);
    const { access_token } = await tr.json();
    const ur = await fetch(TWITCH_API_BASE + "/users", {
      headers: { Authorization: "Bearer " + access_token, "Client-Id": TWITCH_CLIENT_ID },
    });
    if (!ur.ok) throw new Error("users " + ur.status);
    const u = ((await ur.json()).data || [])[0];
    if (!u) throw new Error("usuário não retornado");
    // O token do usuário é descartado: guardamos só a identidade.
    q.upsertStreamer.run({ twitch_id: String(u.id), login: u.login, display_name: u.display_name });
    const st = q.streamerByTwitch.get(String(u.id));
    setCookie(res, "rr_session", sign({ sid: st.id, exp: Date.now() + SESSION_DAYS * 86400000 }), SESSION_DAYS * 86400);
    res.redirect("/#painel");
  } catch (e) {
    console.error("Erro no login:", e.message);
    res.redirect("/?erro=login");
  }
});

// ----- Painel do streamer -----
app.get("/api/me", readLimiter, (req, res) => {
  const st = sessionStreamer(req);
  const twitchEnabled = !!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET);
  if (!st) return res.json({ loggedIn: false, twitchEnabled });
  res.json({
    loggedIn: true,
    twitchEnabled,
    streamer: { login: st.login, name: st.display_name, hasKey: !!st.key_hash },
    moments: q.mine.all(st.id).map(toDto),
  });
});

app.post("/api/me/key", authLimiter, requireSession, (req, res) => {
  const key = "rrk_" + crypto.randomBytes(24).toString("base64url");
  q.setKey.run(sha256(key), req.streamer.id);
  res.json({ key, note: "Guarde esta chave. Ela não será mostrada de novo." });
});

app.post("/api/me/test", authLimiter, requireSession, async (req, res) => {
  const r = await recordMoment(req.streamer, "death", Date.now());
  res.status(r.status).json(r.body);
});

app.post("/api/me/logout", authLimiter, requireSession, (req, res) => {
  clearCookie(res, "rr_session");
  res.json({ ok: true });
});

// ----- Recebe eventos do app do streamer -----
function streamerFromKey(req) {
  const m = /^Bearer\s+(rrk_[A-Za-z0-9_-]{20,80})$/.exec(req.get("authorization") || "");
  return m ? q.streamerByKey.get(sha256(m[1])) : null;
}

// O app usa esta rota para confirmar que a chave colada está certa.
app.get("/api/ingest/check", ingestLimiter, (req, res) => {
  const st = streamerFromKey(req);
  if (!st) return res.status(401).json({ error: "Chave inválida." });
  res.json({ ok: true, streamer: { login: st.login, name: st.display_name } });
});

app.post("/api/ingest", ingestLimiter, async (req, res) => {
  const streamer = streamerFromKey(req);
  if (!streamer) return res.status(401).json({ error: "Chave inválida." });

  const body = req.body || {};
  const kind = cleanText(body.event, 20);
  let when = Date.now();
  if (body.occurredAt != null) {
    const t = new Date(body.occurredAt).getTime();
    // Aceita o horário do PC do streamer só se estiver coerente com o do servidor.
    if (Number.isFinite(t) && t <= when + 5000 && t >= when - 10 * 60 * 1000) when = Math.min(t, when);
  }
  const r = await recordMoment(streamer, kind, when);
  res.status(r.status).json(r.body);
});

// ----- Abates informados pelos jogadores (sem login) -----
const killLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false,
  message: { error: "Muitos registros em pouco tempo. Tente de novo em alguns minutos." },
});

app.post("/api/kills", killLimiter, async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ saved: false, reason: "ignored" }); // campo-armadilha para robôs
  const killer = cleanKiller(b.killer);
  if (!killer) return res.status(400).json({ error: "Informe o nome da sua conta (2 a 32 caracteres, sem links)." });
  const login = parseChannel(b.channel);
  if (!login) return res.status(400).json({ error: "Informe o canal da Twitch do streamer, por exemplo: tfue." });
  const when = parseWhen(b.when);
  if (when == null) return res.status(400).json({ error: "Horário inválido. Use até 7 dias atrás e não use o futuro." });
  if (!TWITCH_CLIENT_ID) return res.status(503).json({ error: "Twitch não configurada no servidor." });

  const ipHash = sha256(SESSION_SECRET + "|" + req.ip);
  if (q.killsByIp.get(ipHash, new Date(Date.now() - 86400000).toISOString()).n >= 40) {
    return res.status(429).json({ error: "Limite diário de registros atingido." });
  }
  try {
    const user = await getUserByLogin(login);
    if (!user) return res.status(404).json({ error: "Não encontrei esse canal na Twitch." });
    const hit = await findVodAt(user.id, when);
    if (hit.status === "no_vod") {
      return res.status(422).json({ error: "O canal estava ao vivo, mas não tem gravação (VOD) ativada. Sem o vídeo não dá para criar o link." });
    }
    if (hit.status !== "ok") {
      return res.status(422).json({ error: "Não encontrei uma live gravada desse canal nesse horário. Confira o canal e o horário." });
    }
    const iso = new Date(when).toISOString();
    if (q.recentKill.get(killer, user.login, new Date(when - 60000).toISOString(), new Date(when + 60000).toISOString())) {
      return res.status(200).json({ saved: false, reason: "duplicate" });
    }
    const info = q.insertKill.run({
      killer_name: killer, channel_login: user.login, channel_name: user.display_name,
      occurred_at: iso, offset_seconds: hit.offset, video_id: hit.video.id, ip_hash: ipHash,
    });
    res.status(201).json({ saved: true, item: feedDto(q.killById.get(info.lastInsertRowid)) });
  } catch (e) {
    console.error("Erro ao registrar abate:", e.message);
    res.status(502).json({ error: "Não foi possível consultar a Twitch agora. Tente de novo." });
  }
});

// ----- Dados públicos -----
app.get("/api/stats", readLimiter, (req, res) => {
  res.json({ moments: q.countMoments.get().n, streamers: q.countStreamers.get().n, platforms: 3 });
});

// Streamers transmitindo agora na categoria do jogo.
app.get("/api/live", readLimiter, async (req, res) => {
  if (!TWITCH_CLIENT_ID) return res.json({ available: false, channels: [] });
  try { res.json(await getLiveRobRun()); }
  catch (e) { console.error("Erro ao listar lives:", e.message); res.status(502).json({ error: "Não foi possível consultar a Twitch agora." }); }
});

// Feed misto (mortes dos streamers + abates informados). Paginação: ?limit=30&before=<occurredAt>
app.get("/api/feed", readLimiter, (req, res) => {
  const limit = parseLimit(req.query.limit);
  const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before))
    ? new Date(req.query.before).toISOString() : null;
  const rows = before ? q.feedBeforeAt.all(before, limit) : q.feedAll.all(limit);
  res.json({ items: rows.map(feedDto) });
});

// Pesquisa por nome do jogador (abatedor) ou do canal do streamer.
app.get("/api/search", readLimiter, (req, res) => {
  const nick = cleanText(req.query.nick);
  if (!nick) return res.status(400).json({ error: "Informe um nome válido (até 40 caracteres)." });
  const rows = q.searchFeed.all({ like: "%" + escapeLike(nick) + "%", limit: parseLimit(req.query.limit) });
  res.json({ nick, count: rows.length, items: rows.map(feedDto) });
});

// ----- Front-end estático -----
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) app.use(express.static(publicDir));

app.use("/api", (req, res) => res.status(404).json({ error: "Rota não encontrada." }));

app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido." });
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Corpo da requisição grande demais." });
  console.error(err);
  res.status(500).json({ error: "Erro interno." });
});

const server = app.listen(PORT, () => console.log(`ROB RUN REPORT rodando na porta ${PORT}`));
const timer = setInterval(() => resolvePending().catch(() => {}), 2 * 60 * 1000);

function shutdown() {
  clearInterval(timer);
  server.close(() => { db.close(); process.exit(0); });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
