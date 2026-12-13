"use strict";
require("dotenv").config();

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const Database = require("better-sqlite3");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY || "";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "rob-run.db");
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const PLATFORMS = ["twitch", "kick", "youtube"];

// ---------- Banco de dados ----------
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    killer      TEXT NOT NULL COLLATE NOCASE,
    victim      TEXT NOT NULL COLLATE NOCASE,
    channel     TEXT NOT NULL,
    platform    TEXT NOT NULL CHECK (platform IN ('twitch','kick','youtube')),
    clip_url    TEXT,
    occurred_at TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_events_killer ON events (killer);
  CREATE INDEX IF NOT EXISTS idx_events_victim ON events (victim);
  CREATE INDEX IF NOT EXISTS idx_events_time   ON events (occurred_at DESC, id DESC);
`);

const insertEvent = db.prepare(`
  INSERT INTO events (killer, victim, channel, platform, clip_url, occurred_at)
  VALUES (@killer, @victim, @channel, @platform, @clip_url, @occurred_at)
`);
const getEvent = db.prepare("SELECT * FROM events WHERE id = ?");
const countEvents = db.prepare("SELECT COUNT(*) AS n FROM events");
const countPlayers = db.prepare(`
  SELECT COUNT(*) AS n FROM (
    SELECT killer AS nick FROM events UNION SELECT victim FROM events
  )
`);

// ---------- Helpers ----------
const toDto = (r) => ({
  id: r.id,
  killer: r.killer,
  victim: r.victim,
  channel: r.channel,
  platform: r.platform,
  clipUrl: r.clip_url,
  occurredAt: r.occurred_at,
});

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);

function cleanNick(v, max = 40) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > max || /[\u0000-\u001f]/.test(s)) return null;
  return s;
}

function parseLimit(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : 30;
}

function requireApiKey(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({ error: "Cadastro de eventos desativado (API_KEY não configurada)." });
  }
  const sent = Buffer.from(String(req.get("x-api-key") || ""));
  const real = Buffer.from(API_KEY);
  if (sent.length !== real.length || !crypto.timingSafeEqual(sent, real)) {
    return res.status(401).json({ error: "Chave de API inválida." });
  }
  next();
}

// ---------- App ----------
const app = express();
app.set("trust proxy", 1); // necessário atrás de Render/Railway/Nginx para o rate limit ver o IP real
app.disable("x-powered-by");

app.use(helmet());
app.use(
  cors({
    origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false,
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "x-api-key"],
  })
);
app.use(express.json({ limit: "10kb" }));

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Muitas requisições. Tente novamente em instantes." },
});
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Muitas requisições. Tente novamente em instantes." },
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

// Estatísticas do topo da página
app.get("/api/stats", readLimiter, (req, res) => {
  res.json({
    events: countEvents.get().n,
    players: countPlayers.get().n,
    platforms: PLATFORMS.length,
  });
});

// Feed de eventos (mais recentes primeiro). Paginação: ?limit=30&before=<id>
app.get("/api/events", readLimiter, (req, res) => {
  const limit = parseLimit(req.query.limit);
  const before = parseInt(req.query.before, 10);
  const rows = Number.isFinite(before)
    ? db
        .prepare("SELECT * FROM events WHERE id < ? ORDER BY occurred_at DESC, id DESC LIMIT ?")
        .all(before, limit)
    : db.prepare("SELECT * FROM events ORDER BY occurred_at DESC, id DESC LIMIT ?").all(limit);
  res.json({ events: rows.map(toDto) });
});

// Pesquisa por nickname (abatedor ou eliminado): ?nick=fulano&limit=30
app.get("/api/search", readLimiter, (req, res) => {
  const nick = cleanNick(req.query.nick);
  if (!nick) return res.status(400).json({ error: "Informe um nickname válido (até 40 caracteres)." });
  const like = "%" + escapeLike(nick) + "%";
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE killer LIKE @like ESCAPE '\\' OR victim LIKE @like ESCAPE '\\'
       ORDER BY occurred_at DESC, id DESC LIMIT @limit`
    )
    .all({ like, limit: parseLimit(req.query.limit) });
  res.json({ nick, count: rows.length, events: rows.map(toDto) });
});

// Cadastro de evento (protegido por x-api-key)
app.post("/api/events", writeLimiter, requireApiKey, (req, res) => {
  const b = req.body || {};
  const killer = cleanNick(b.killer);
  const victim = cleanNick(b.victim);
  const channel = cleanNick(b.channel);
  const platform = typeof b.platform === "string" ? b.platform.toLowerCase() : "";

  if (!killer || !victim || !channel) {
    return res.status(400).json({ error: "killer, victim e channel são obrigatórios (até 40 caracteres)." });
  }
  if (!PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: "platform deve ser: " + PLATFORMS.join(", ") + "." });
  }

  let clip_url = null;
  if (b.clipUrl != null && b.clipUrl !== "") {
    try {
      const u = new URL(String(b.clipUrl));
      if (u.protocol !== "https:" || u.href.length > 300) throw new Error();
      clip_url = u.href;
    } catch {
      return res.status(400).json({ error: "clipUrl deve ser um link https válido." });
    }
  }

  let occurred_at = new Date().toISOString();
  if (b.occurredAt != null) {
    const d = new Date(b.occurredAt);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: "occurredAt inválido (use ISO 8601)." });
    occurred_at = d.toISOString();
  }

  const info = insertEvent.run({ killer, victim, channel, platform, clip_url, occurred_at });
  res.status(201).json({ event: toDto(getEvent.get(info.lastInsertRowid)) });
});

// Front-end estático (coloque o HTML em ./public/index.html)
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) app.use(express.static(publicDir));

app.use("/api", (req, res) => res.status(404).json({ error: "Rota não encontrada." }));

// Express 5 já encaminha erros de handlers para cá
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido." });
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Corpo da requisição grande demais." });
  console.error(err);
  res.status(500).json({ error: "Erro interno." });
});

const server = app.listen(PORT, () => console.log(`ROB RUN REPORT rodando na porta ${PORT}`));

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
