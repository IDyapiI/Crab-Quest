const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const store = require('./store');
const { normalize } = require('./events');
const profile = require('./profile');
const progress = require('./progress');
const api = require('./api');
const createPermissions = require('./permissions');

const PORT = Number(process.env.PORT) || 7777;
const TOKEN_REFRESH_MS = 5000;

const app = express();
const server = http.createServer(app);
// Only this machine's pages may talk to the server: other websites open in the
// browser must not read session activity or inject events.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const wss = new WebSocket.Server({
  server,
  verifyClient: ({ origin, req }) => LOCAL_HOST.test(req.headers.host || '') && (!origin || LOCAL_ORIGIN.test(origin)),
});

app.use((req, res, next) => {
  if (!LOCAL_HOST.test(req.headers.host || '')) return res.status(403).end();
  if (req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) return res.status(403).end();
  next();
});
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---- websocket fan-out ----
// Clients subscribe with ?session=<id>; without it they watch every session.

const watchers = new Map(); // sessionId | '*' -> Set<ws>

function subscribe(key, ws) {
  ws.key = key;
  ws.visible = true;
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'presence') ws.visible = !!msg.visible;
    } catch { /* ignore */ }
  });
  if (!watchers.has(key)) watchers.set(key, new Set());
  watchers.get(key).add(ws);
  ws.on('close', () => {
    const set = watchers.get(key);
    if (set) { set.delete(ws); if (!set.size) watchers.delete(key); }
  });
}

function broadcast(sessionId, message) {
  const data = JSON.stringify(message);
  for (const key of [sessionId, '*']) {
    for (const ws of watchers.get(key) || []) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }
}

// Progression is global: every open window hears about it.
function broadcastProfile(outcome) {
  const data = JSON.stringify({ type: 'profile', profile: profile.snapshot(), outcome: outcome || null });
  for (const set of watchers.values()) {
    for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

function applyProgress(outcome, always = false) {
  if (always || !progress.isEmpty(outcome)) broadcastProfile(outcome);
}

function broadcastAll(message) {
  const data = JSON.stringify(message);
  for (const set of watchers.values()) {
    for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

const permissions = createPermissions({
  getSettings: () => profile.settings().permissions,
  broadcastAll,
  visibleWindows: sessionId => [sessionId, '*'].some(k => [...(watchers.get(k) || [])].some(ws => ws.visible && ws.readyState === WebSocket.OPEN)),
});

// ---- the Claude Code mod ----
// When the crab-quest mod plays in Claude Code, it is the one that counts: it
// sends each event with what it scored (header x-crab-source: mod) and writes
// the shared profile files itself. Meanwhile this server ignores its own curl
// hooks, never scores, and re-reads the profile before showing or changing it.

const MOD_TTL_MS = 60 * 1000;
const MOD_FILE = path.join(profile.dataDir, 'mod-active.json');
let modUntil = 0;
let modWasActive = false;
let modWrittenAt = 0;
try { modUntil = JSON.parse(fs.readFileSync(MOD_FILE, 'utf8')).until || 0; } catch { /* never seen */ }

function modActive() {
  const active = Date.now() < modUntil;
  if (active !== modWasActive) {
    modWasActive = active;
    profile.setShared(active); // first: it saves progress still waiting to be written
    profile.reload();
    console.log(`${new Date().toLocaleTimeString()} [mod] ${active ? 'the Claude Code mod plays: it counts, this server shows' : 'the mod went quiet: this server counts again'}`);
  }
  return active;
}

function modSeen(req) {
  if (req.get('x-crab-source') !== 'mod') return false;
  modUntil = Date.now() + MOD_TTL_MS;
  if (Date.now() - modWrittenAt > 10000) {
    modWrittenAt = Date.now();
    try { fs.writeFileSync(MOD_FILE, JSON.stringify({ until: modUntil })); } catch { /* read-only data folder */ }
  }
  modActive();
  return true;
}

// An event the mod already scored: shown, never counted again.
function onModHook(body) {
  const mod = body._mod || {};
  delete body._mod;
  profile.reload();
  if (body.hook_event_name === 'ProfileChanged') return broadcastProfile(mod.outcome || null);
  if (!body.session_id || isDuplicate(body)) return;
  const evt = normalize(body);
  if (evt.mcp) evt.mcp.slot = mod.mcpSlot != null ? mod.mcpSlot : (profile.snapshot().mcpSlots[evt.mcp.server] ?? -1);
  const s = store.recordHook(body, evt);
  const b = mod.boss || null;
  if (b) s.fight.boss = ['spawn', 'hit', 'heal'].includes(b.event) ? { id: b.id, name: b.name, hp: b.hp, max: b.max, since: b.since, hits: b.hits } : null;
  broadcast(s.id, { type: 'event', event: evt, session: store.snapshot(s), boss: b });
  broadcastProfile(mod.outcome || null);
  log(evt);
}

function syncMessage(s) {
  return { type: 'sync', session: store.snapshot(s), recent: s.events.slice(-12) };
}

wss.on('connection', (ws, req) => {
  if (modActive()) profile.reload();
  const sessionId = new URL(req.url, 'http://localhost').searchParams.get('session');
  subscribe(sessionId || '*', ws);
  const targets = sessionId ? (store.has(sessionId) ? [store.get(sessionId)] : []) : store.list();
  ws.send(JSON.stringify({ type: 'profile', profile: profile.snapshot(), outcome: null }));
  for (const request of permissions.list()) ws.send(JSON.stringify({ type: 'permission', request }));
  for (const s of targets) ws.send(JSON.stringify(syncMessage(s)));
});

// ---- hook + status line ingestion ----

// The plugin and `npm run setup` install the same hooks; if both are active,
// every event arrives twice. Drop exact repeats seen within a few seconds.
const recentKeys = new Map();
function isDuplicate(body) {
  const key = [body.session_id, body.hook_event_name, body.tool_use_id, body.agent_id, body.prompt, body.message].join('|');
  const now = Date.now();
  for (const [k, t] of recentKeys) if (now - t > 3000) recentKeys.delete(k);
  if (recentKeys.has(key)) return true;
  recentKeys.set(key, now);
  return false;
}

app.post('/hook', (req, res) => {
  res.json({ ok: true }); // never make Claude Code wait on the game
  const body = req.body || {};
  if (modSeen(req)) return onModHook(body);
  if (modActive()) return; // the mod sends this same event, already scored
  if (!body.session_id || isDuplicate(body)) return;
  const evt = normalize(body);
  const s = store.recordHook(body, evt);
  const { outcome, bossEvent } = progress.fromEvent(evt, store.snapshot(s), s);
  broadcast(s.id, { type: 'event', event: evt, session: store.snapshot(s), boss: bossEvent });
  applyProgress(outcome);
  log(evt);
});

// Long-polled by scripts/permission-hook.js.
app.post('/permission', async (req, res) => {
  if (modActive()) return res.json({}); // the mod asks the game itself
  res.json(await permissions.wait(req.body || {}));
});

// The mod's own endpoints: a heartbeat, and permission prompts it relays.
app.post('/api/mod/ping', (req, res) => {
  modSeen(req);
  const dir = req.body && req.body.dataDir;
  if (dir && path.resolve(dir) !== path.resolve(profile.dataDir)) {
    console.log(`${new Date().toLocaleTimeString()} [mod] warning: the mod plays from ${dir}, this server from ${profile.dataDir}; point both at one folder to share the profile`);
  }
  res.json({ ok: true, dataDir: profile.dataDir });
});
app.post('/api/mod/permission', (req, res) => {
  modSeen(req);
  res.json({ id: permissions.fromMod(req.body || {}) });
});
app.get('/api/mod/permission/:id', async (req, res) => {
  res.json({ behavior: await permissions.modDecision(req.params.id, Number(req.query.wait) || 0) });
});
app.post('/api/mod/permission/:id/done', (req, res) => {
  permissions.modDone(req.params.id, req.body && req.body.behavior);
  res.json({ ok: true });
});
// While the mod plays, the files on disk are the truth: read them first.
app.use('/api', (_req, _res, next) => {
  if (modActive()) profile.reload();
  next();
});
app.get('/api/token', permissions.token);
app.post('/api/permission/:id', permissions.decide);
app.get('/api/settings', (_req, res) => res.json(profile.settings()));
app.post('/api/settings', (req, res) => {
  if (req.get('x-quest-token') !== permissions.token.value) return res.status(403).json({ error: 'forbidden' });
  res.json(profile.updateSettings(req.body || {}));
});

app.post('/statusline', (req, res) => {
  res.json({ ok: true });
  const body = req.body || {};
  if (!body.session_id) return;
  const s = store.recordStatusline(body);
  const snap = store.snapshot(s);
  broadcast(s.id, { type: 'stats', session: snap });
  if (!modActive()) applyProgress(progress.fromUsage(s.id, snap));
});

// ---- read API ----

app.use('/api', api(outcome => applyProgress(outcome || { xp: 0, gold: 0, levelUp: null, achievements: [], daily: [] }, true)));

app.get('/api/sessions', (_req, res) => {
  res.json(store.list().map(store.snapshot));
});

app.get('/api/sessions/:id', (req, res) => {
  if (!store.has(req.params.id)) return res.status(404).json({ error: 'unknown session' });
  const s = store.get(req.params.id);
  store.refreshSummary(s);
  res.json(syncMessage(s));
});

// Token counts come from the transcript, which grows between hook calls.
setInterval(() => {
  for (const s of store.list()) {
    if (Date.now() - s.lastSeen > 10 * 60 * 1000) continue;
    const before = s.summary && s.summary.tokens && s.summary.tokens.total;
    store.refreshSummary(s);
    const after = s.summary && s.summary.tokens && s.summary.tokens.total;
    if (after === before) continue;
    const snap = store.snapshot(s);
    broadcast(s.id, { type: 'stats', session: snap });
    if (!modActive()) applyProgress(progress.fromUsage(s.id, snap));
  }
}, TOKEN_REFRESH_MS).unref();

setInterval(store.sweep, 60 * 60 * 1000).unref();

function log(evt) {
  const who = evt.sessionId.slice(0, 8);
  const what = [evt.hook, evt.tool, evt.detail].filter(Boolean).join(' · ');
  console.log(`${new Date(evt.at).toLocaleTimeString()} [${who}] ${what}`);
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is already in use: Crab Quest is probably running already.`);
    process.exit(0);
  }
  throw err;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Crab Quest → http://localhost:${PORT}`);
});
