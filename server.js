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
`);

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
  feed: db.prepare(JOIN + " ORDER BY m.occurred_at DESC, m.id DESC LIMIT ?"),
  feedBefore: db.prepare(JOIN + " WHERE m.id < ? ORDER BY m.occurred_at DESC, m.id DESC LIMIT ?"),
  search: db.prepare(
    JOIN + ` WHERE s.login LIKE @like ESCAPE '\\' OR s.display_name LIKE @like ESCAPE '\\'
    ORDER BY m.occurred_at DESC, m.id DESC LIMIT @limit`
  ),
  countMoments: db.prepare("SELECT COUNT(*) AS n FROM moments"),
  countStreamers: db.prepare("SELECT COUNT(DISTINCT streamer_id) AS n FROM moments"),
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
app.use(helmet());
app.use(cors({
  origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false,
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));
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
app.post("/api/ingest", ingestLimiter, async (req, res) => {
  const m = /^Bearer\s+(rrk_[A-Za-z0-9_-]{20,80})$/.exec(req.get("authorization") || "");
  const streamer = m ? q.streamerByKey.get(sha256(m[1])) : null;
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

// ----- Dados públicos -----
app.get("/api/stats", readLimiter, (req, res) => {
  res.json({ moments: q.countMoments.get().n, streamers: q.countStreamers.get().n, platforms: 3 });
});

app.get("/api/moments", readLimiter, (req, res) => {
  const limit = parseLimit(req.query.limit);
  const before = parseInt(req.query.before, 10);
  const rows = Number.isFinite(before) ? q.feedBefore.all(before, limit) : q.feed.all(limit);
  res.json({ moments: rows.map(toDto) });
});

app.get("/api/search", readLimiter, (req, res) => {
  const nick = cleanText(req.query.nick);
  if (!nick) return res.status(400).json({ error: "Informe um nome válido (até 40 caracteres)." });
  const rows = q.search.all({ like: "%" + escapeLike(nick) + "%", limit: parseLimit(req.query.limit) });
  res.json({ nick, count: rows.length, moments: rows.map(toDto) });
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
