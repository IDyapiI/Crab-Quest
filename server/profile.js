// The single local player: progression, inventory and per-session history,
// persisted as JSON in data/. Every mutation goes through this module.

const fs = require('fs');
const path = require('path');
const { ACHIEVEMENTS, SHOP_ITEMS, FISH, LOADOUT_SLOTS, DAILY_TEMPLATES, DAILY_BONUS } = require('./catalog');
const { parseMcp } = require('./events');

const DATA_DIR = process.env.CRAB_QUEST_DATA || path.join(__dirname, '..', 'data');
const PROFILE_FILE = path.join(DATA_DIR, 'profile.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

const ITEMS = Object.fromEntries(SHOP_ITEMS.map(it => [it.id, it]));

function freshProfile() {
  return {
    version: 1,
    name: 'Clawd',
    xp: 0,
    gold: 0,
    stats: { toolCalls: 0, tokens: 0, sessions: 0, compacts: 0, subagents: 0, fishCaught: 0, fishGold: 0, bosses: 0 },
    toolCounts: null, // lifetime uses per tool, built from history on first load
    mcpSlots: null,   // MCP server -> guild plaza slot
    uniqueTools: [],
    achievements: {}, // id -> ISO date unlocked
    inventory: {},    // item id -> quantity
    loadout: { skin: null, hat: null, map_theme: null, effect: null, companion: null, title: null },
    daily: null,
    settings: { permissions: { enabled: false, wait: 45 } },
    effects: [],      // active consumables: { itemId, type, data, expiresAt }
    pets: {},         // companion item id -> tool calls made while equipped (evolution)
    villageDecor: {}, // village key -> [decor item id or null] per slot
    day: null,        // today's tokens and how many token-tier bosses came: { date, tokens, bosses }
    createdAt: new Date().toISOString(),
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

let profile = load(readJson(PROFILE_FILE, {}));

// Older saves lack newer fields: fill them from a fresh profile.
function load(saved) {
  const base = freshProfile();
  return {
    ...base, ...saved,
    stats: { ...base.stats, ...saved.stats },
    pets: { ...saved.pets },
    villageDecor: { ...saved.villageDecor },
    loadout: { ...base.loadout, ...saved.loadout },
    settings: { permissions: { ...base.settings.permissions, ...(saved.settings && saved.settings.permissions) } },
  };
}
let sessions = readJson(SESSIONS_FILE, {});

// ---- persistence: debounced, atomic (write + rename) ----

let saveTimer = null;
function writeAtomic(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}
function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  writeAtomic(PROFILE_FILE, profile);
  writeAtomic(SESSIONS_FILE, sessions);
}
// While the Claude Code mod plays, it owns these files too: every change is
// written at once and fresh data is read before each change (see reload).
let immediate = false;
function save() {
  if (immediate) return flush();
  if (!saveTimer) saveTimer = setTimeout(flush, 1000);
}

// Re-reads both files, dropping what is in memory: the mod wrote them.
function reload() {
  clearTimeout(saveTimer);
  saveTimer = null;
  profile = load(readJson(PROFILE_FILE, {}));
  sessions = readJson(SESSIONS_FILE, {});
}

function setShared(on) {
  if (on && saveTimer) flush();
  immediate = !!on;
}
process.on('exit', () => { if (saveTimer) flush(); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (saveTimer) flush(); process.exit(0); });

// ---- levels ----

const xpForLevel = level => Math.floor(100 * Math.pow(level, 1.5));
function levelFromXp(xp) {
  let level = 1;
  while (xp >= xpForLevel(level + 1)) level++;
  return level;
}

// ---- effects ----

function activeEffects() {
  const now = Date.now();
  const before = profile.effects.length;
  profile.effects = profile.effects.filter(e => e.expiresAt > now);
  if (profile.effects.length !== before) save();
  return profile.effects;
}

function multiplier(type) {
  return activeEffects().filter(e => e.type === type).reduce((m, e) => Math.max(m, e.data.multiplier || 1), 1);
}

// ---- economy; every gain returns what happened so the game can celebrate ----

function newOutcome() {
  return { xp: 0, gold: 0, levelUp: null, achievements: [], daily: [] };
}

// ---- daily quests: three per local day, drawn from a seeded shuffle ----

function today() {
  return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
}

function seeded(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) / 4294967296);
}

function daily() {
  const date = today();
  if (profile.daily && profile.daily.date === date) return profile.daily;
  const r = seeded(date);
  const pool = [...DAILY_TEMPLATES].sort(() => r() - 0.5).slice(0, 3);
  profile.daily = {
    date,
    bonusClaimed: false,
    unique: [],
    quests: pool.map((t, idx) => {
      const n = Math.round(t.min + r() * (t.max - t.min));
      const tool = t.tools ? t.tools[Math.floor(r() * t.tools.length)] : null;
      return {
        id: `${date}-${idx}`, type: t.type, tool, target: n, progress: 0, done: false,
        gold: Math.round(t.gold[0] + ((n - t.min) / Math.max(1, t.max - t.min)) * (t.gold[1] - t.gold[0])),
        text: t.text.replace('{n}', n).replace('{tool}', tool),
      };
    }),
  };
  save();
  return profile.daily;
}

function dailyTick(type, amount, out, match = () => true) {
  const d = daily();
  for (const q of d.quests) {
    if (q.done || q.type !== type || !match(q)) continue;
    q.progress = Math.min(q.target, q.progress + amount);
    if (q.progress >= q.target) {
      q.done = true;
      gainGold(q.gold, out, { boost: false });
      out.daily.push({ text: q.text, gold: q.gold });
    }
  }
  if (!d.bonusClaimed && d.quests.every(q => q.done)) {
    d.bonusClaimed = true;
    gainGold(DAILY_BONUS, out, { boost: false });
    out.daily.push({ text: 'All daily quests complete!', gold: DAILY_BONUS });
  }
}

function gainXp(amount, out, { boost = true, daily: countsForDaily = true } = {}) {
  const gained = Math.round(amount * (boost ? multiplier('xp_boost') : 1));
  const before = levelFromXp(profile.xp);
  profile.xp += gained;
  out.xp += gained;
  if (countsForDaily) dailyTick('xp', gained, out);
  const after = levelFromXp(profile.xp);
  if (after > before) {
    let bonus = 0;
    for (let l = before + 1; l <= after; l++) if (l % 5 === 0) bonus += 50;
    profile.gold += bonus;
    out.gold += bonus;
    out.levelUp = { level: after, gold: bonus };
  }
  return gained;
}

function gainGold(amount, out, { boost = true } = {}) {
  const gained = Math.round(amount * (boost ? multiplier('gold_boost') : 1));
  profile.gold += gained;
  out.gold += gained;
  return gained;
}

function statValue(stat) {
  if (stat === 'level') return levelFromXp(profile.xp);
  if (stat === 'uniqueTools') return profile.uniqueTools.length;
  return profile.stats[stat] || 0;
}

// Rewards can level you up, which can unlock more: loop until stable.
function checkAchievements(out) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const ach of ACHIEVEMENTS) {
      if (profile.achievements[ach.id] || statValue(ach.stat) < ach.threshold) continue;
      profile.achievements[ach.id] = new Date().toISOString();
      gainGold(ach.gold, out, { boost: false });
      if (ach.xp) gainXp(ach.xp, out, { boost: false });
      out.achievements.push({ id: ach.id, name: ach.name, gold: ach.gold, xp: ach.xp });
      changed = true;
    }
  }
}

function finish(out) {
  checkAchievements(out);
  save();
  return out;
}

// Lifetime uses per tool (villager levels), with MCP tools counted per
// server as "mcp:<server>". Seeded once from the history.
function countKey(tool) {
  const mcp = parseMcp(tool);
  return mcp ? `mcp:${mcp.server}` : tool;
}

function toolCounts() {
  if (!profile.toolCounts) {
    profile.toolCounts = {};
    for (const s of Object.values(sessions)) {
      for (const [t, n] of Object.entries(s.tools || {})) profile.toolCounts[countKey(t)] = (profile.toolCounts[countKey(t)] || 0) + n;
    }
    save();
  }
  return profile.toolCounts;
}

// ---- the MCP guild: each server keeps its plaza slot for good ----

const MCP_SLOT_COUNT = 6;

function mcpSlots() {
  if (!profile.mcpSlots) {
    // First run: the most used servers get the plaza.
    const ranked = Object.entries(toolCounts()).filter(([t]) => t.startsWith('mcp:')).sort((a, b) => b[1] - a[1]);
    profile.mcpSlots = Object.fromEntries(ranked.slice(0, MCP_SLOT_COUNT).map(([t], i) => [t.slice(4), i]));
    save();
  }
  return profile.mcpSlots;
}

// Slot for a server, assigned on first sight; -1 once the plaza is full.
function ensureMcpSlot(server) {
  const slots = mcpSlots();
  if (slots[server] != null) return slots[server];
  const used = new Set(Object.values(slots));
  for (let i = 0; i < MCP_SLOT_COUNT; i++) {
    if (!used.has(i)) { slots[server] = i; save(); return i; }
  }
  return -1;
}

// ---- session history ----

function sessionRecord(id) {
  if (!sessions[id]) {
    sessions[id] = {
      title: null, project: null, startedAt: new Date().toISOString(), endedAt: null,
      toolCalls: 0, tokens: 0, costUsd: 0, compacts: 0, xpEarned: 0, tools: {},
      credited: { session: false, calls: 0, agents: 0, tokens: 0 },
    };
  }
  return sessions[id];
}

// What a session has already given to the progression, kept apart from its
// history so a transcript sync never rewards the same work twice. Records
// from before this field existed were fully credited when they were written.
const AGENT_TOOLS = ['Agent', 'Task'];
function credited(rec) {
  if (!rec.credited) {
    const agents = AGENT_TOOLS.reduce((n, t) => n + ((rec.tools || {})[t] || 0), 0);
    rec.credited = { session: true, calls: rec.toolCalls || 0, agents, tokens: rec.tokens || 0 };
  }
  return rec.credited;
}

// ---- pet evolution: the equipped companion grows with every tool call ----

const PET_STAGES = [{ at: 0, name: 'Baby' }, { at: 300, name: 'Grown' }, { at: 1500, name: 'Ascended' }];
const petStage = xp => PET_STAGES.filter(s => xp >= s.at).length - 1;

function petTick(out) {
  const id = profile.loadout.companion;
  if (!id) return;
  const before = profile.pets[id] || 0;
  profile.pets[id] = before + 1;
  const stage = petStage(before + 1);
  if (stage > petStage(before)) out.petEvolved = { name: ITEMS[id].name, stage, stageName: PET_STAGES[stage].name };
}

function petInfo() {
  return Object.fromEntries(Object.entries(profile.pets).map(([id, xp]) => {
    const stage = petStage(xp), next = PET_STAGES[stage + 1];
    return [id, { xp, stage, stageName: PET_STAGES[stage].name, next: next ? next.at : null }];
  }));
}

// ---- gameplay hooks, called by the store for each event ----

function onToolUsed(sessionId, tool) {
  const out = newOutcome();
  const rec = sessionRecord(sessionId);
  credited(rec).calls++;
  profile.stats.toolCalls++;
  rec.toolCalls++;
  rec.tools[tool] = (rec.tools[tool] || 0) + 1;
  if (!profile.uniqueTools.includes(tool)) profile.uniqueTools.push(tool);
  const counts = toolCounts();
  counts[tool] = (counts[tool] || 0) + 1;
  rec.xpEarned += gainXp(5, out);
  petTick(out);
  const d = daily();
  dailyTick('tools_total', 1, out);
  dailyTick('tool', 1, out, q => q.tool === tool);
  if (tool.startsWith('mcp:')) dailyTick('mcp', 1, out);
  if (!d.unique.includes(tool)) { d.unique.push(tool); dailyTick('unique', 1, out); }
  return finish(out);
}

function onSessionSeen(sessionId, meta = {}) {
  const out = newOutcome();
  const rec = sessionRecord(sessionId);
  if (meta.title) rec.title = meta.title;
  if (meta.project) rec.project = meta.project;
  rec.endedAt = new Date().toISOString();
  const c = credited(rec);
  if (!c.session) { c.session = true; profile.stats.sessions++; }
  return finish(out);
}

function onSubagent(sessionId) {
  const out = newOutcome();
  profile.stats.subagents++;
  const rec = sessionRecord(sessionId);
  credited(rec).agents++;
  rec.xpEarned += gainXp(20, out);
  dailyTick('subagent', 1, out);
  return finish(out);
}

function onCompact(sessionId) {
  const out = newOutcome();
  profile.stats.compacts++;
  const rec = sessionRecord(sessionId);
  rec.compacts++;
  rec.xpEarned += gainXp(100, out);
  return finish(out);
}

// Token totals come from the transcript; only the growth since the last
// reading is added, and the last reading is persisted with the session.
function onUsage(sessionId, tokens, costUsd, days) {
  const out = newOutcome();
  const rec = sessionRecord(sessionId);
  const c = credited(rec);
  if (tokens > c.tokens) {
    profile.stats.tokens += tokens - c.tokens;
    dayRecord().tokens += tokens - c.tokens;
    c.tokens = tokens;
  }
  rec.tokens = Math.max(rec.tokens, tokens);
  if (costUsd != null) rec.costUsd = costUsd;
  if (days) rec.days = days;
  return finish(out);
}

// ---- shop ----

function buy(itemId) {
  const item = ITEMS[itemId];
  if (!item) return { error: 'Unknown item' };
  if (item.drop) return { error: 'Only bosses drop this' };
  if (levelFromXp(profile.xp) < item.level) return { error: `Requires level ${item.level}` };
  if (!item.consumable && profile.inventory[itemId]) return { error: 'Already owned' };
  if (profile.gold < item.price) return { error: 'Not enough gold' };
  profile.gold -= item.price;
  profile.inventory[itemId] = (profile.inventory[itemId] || 0) + 1;
  return { ok: true, ...finish(newOutcome()) };
}

function use(itemId) {
  const item = ITEMS[itemId];
  if (!item || !item.consumable) return { error: 'Not a consumable' };
  if (!profile.inventory[itemId]) return { error: 'None left' };
  if (--profile.inventory[itemId] <= 0) delete profile.inventory[itemId];
  const effect = { itemId, type: item.data.type, data: item.data, expiresAt: Date.now() + (item.data.duration || 300) * 1000 };
  if (effect.type !== 'fireworks') profile.effects.push(effect);
  save();
  return { ok: true, effect };
}

function equip(slot, itemId) {
  if (!LOADOUT_SLOTS.includes(slot)) return { error: 'Unknown slot' };
  // Decorations are shown in the house as soon as they are owned.
  if (itemId) {
    const item = ITEMS[itemId];
    if (!item || item.category !== slot) return { error: 'Item does not fit this slot' };
    if (!profile.inventory[itemId]) return { error: 'Not owned' };
  }
  profile.loadout[slot] = itemId || null;
  save();
  return { ok: true };
}

// Puts an owned furniture item on a village slot (null empties it). An item
// stands in one village at a time: placing it elsewhere moves it there.
function placeVillageDecor(village, slot, itemId) {
  if (itemId) {
    const item = ITEMS[itemId];
    if (!item || item.category !== 'decor') return { error: 'Only furniture can be placed' };
    if (!profile.inventory[itemId]) return { error: 'Not owned' };
    for (const slots of Object.values(profile.villageDecor)) {
      for (let i = 0; i < slots.length; i++) if (slots[i] === itemId) slots[i] = null;
    }
  }
  const slots = profile.villageDecor[village] || (profile.villageDecor[village] = []);
  slots[slot] = itemId || null;
  save();
  return { ok: true };
}

const villageDecor = key => profile.villageDecor[key] || [];

// ---- bosses ----

const { DROPS, tiersReached } = require('./boss');

function dayRecord() {
  if (!profile.day || profile.day.date !== today()) profile.day = { date: today(), tokens: 0, bosses: 0 };
  return profile.day;
}

// The next token tier owed a boss today (1, 2, ...), claimed at once; or 0.
function claimBossTier() {
  const d = dayRecord();
  if (tiersReached(d.tokens) <= d.bosses) return 0;
  d.bosses++;
  save();
  return d.bosses;
}

function bossDefeated(sessionId, boss) {
  const out = newOutcome();
  profile.stats.bosses++;
  const gold = gainGold(40 + boss.max * 4, out);
  sessionRecord(sessionId).xpEarned += gainXp(boss.max * 10, out);
  dailyTick('boss', 1, out);
  const missing = DROPS.filter(id => !profile.inventory[id]);
  if (missing.length && Math.random() < 0.3) {
    const id = missing[Math.floor(Math.random() * missing.length)];
    profile.inventory[id] = 1;
    out.drop = { id, name: ITEMS[id].name };
  }
  out.bossGold = gold;
  return finish(out);
}

// ---- fishing ----

function fish(fishId) {
  const f = FISH.find(x => x.id === fishId);
  if (!f) return { error: 'Unknown fish' };
  const out = newOutcome();
  profile.stats.fishCaught++;
  profile.stats.fishGold += gainGold(f.gold, out);
  gainXp(f.xp, out);
  dailyTick('fish', 1, out);
  if (f.gold >= 8) dailyTick('rare_fish', 1, out);
  return { ok: true, fish: f, ...finish(out) };
}

// ---- settings ----

function settings() {
  return profile.settings;
}

function updateSettings(patch) {
  const p = patch.permissions || {};
  const cur = profile.settings.permissions;
  if (typeof p.enabled === 'boolean') cur.enabled = p.enabled;
  if (Number.isFinite(p.wait)) cur.wait = Math.max(10, Math.min(300, Math.round(p.wait)));
  save();
  return profile.settings;
}

// ---- snapshots ----

function snapshot() {
  const level = levelFromXp(profile.xp);
  return {
    name: profile.name,
    xp: profile.xp,
    level,
    levelXp: xpForLevel(level),
    nextLevelXp: xpForLevel(level + 1),
    gold: profile.gold,
    stats: { ...profile.stats, uniqueTools: profile.uniqueTools.length },
    toolCounts: toolCounts(),
    mcpSlots: mcpSlots(),
    loadout: profile.loadout,
    inventory: profile.inventory,
    effects: activeEffects(),
    pets: petInfo(),
    achievements: { unlocked: Object.keys(profile.achievements).length, total: ACHIEVEMENTS.length },
    daily: (({ date, quests, bonusClaimed }) => ({ date, quests, bonusClaimed, bonus: DAILY_BONUS }))(daily()),
  };
}

function achievementList() {
  return ACHIEVEMENTS.map(ach => ({
    ...ach,
    progress: Math.min(statValue(ach.stat), ach.threshold),
    unlockedAt: profile.achievements[ach.id] || null,
  }));
}

function history() {
  return Object.entries(sessions)
    .map(([id, s]) => ({ id, ...s }))
    .sort((x, y) => (y.startedAt || '').localeCompare(x.startedAt || ''));
}

// Brings a transcript's totals into the history. With rewards, whatever the
// session has not credited yet counts as if it had happened live (+5 XP per
// tool call, +20 per sub-agent), without touching today's daily quests.
function importSession(id, data, { rewards = false } = {}) {
  const out = newOutcome();
  const isNew = !sessions[id];
  const rec = sessionRecord(id);
  const c = credited(rec); // taken before the history grows

  const norm = tools => {
    const m = {};
    for (const [t, n] of Object.entries(tools || {})) m[countKey(t)] = (m[countKey(t)] || 0) + n;
    return m;
  };
  const before = norm(rec.tools), found = norm(data.tools);
  const counts = toolCounts();
  let newCalls = 0;
  for (const [t, n] of Object.entries(found)) {
    const extra = n - (before[t] || 0);
    if (extra > 0) { counts[t] = (counts[t] || 0) + extra; newCalls += extra; } // villager ranks
    before[t] = Math.max(before[t] || 0, n);
  }
  rec.tools = before;
  if (data.title && (isNew || !rec.title)) rec.title = data.title;
  if (data.project && !rec.project) rec.project = data.project;
  if (data.startedAt && (!rec.startedAt || data.startedAt < rec.startedAt)) rec.startedAt = data.startedAt;
  if (data.endedAt && (!rec.endedAt || data.endedAt > rec.endedAt)) rec.endedAt = data.endedAt;
  rec.toolCalls = Math.max(rec.toolCalls, data.toolCalls || 0);
  rec.tokens = Math.max(rec.tokens, data.tokens || 0);
  rec.costUsd = Math.max(rec.costUsd || 0, data.costUsd || 0);
  if (data.days) rec.days = data.days;

  const gained = { calls: 0, agents: 0, tokens: 0, session: false };
  if (rewards) {
    const agents = AGENT_TOOLS.reduce((n, t) => n + (found[t] || 0), 0);
    gained.calls = Math.max(0, (data.toolCalls || 0) - c.calls);
    gained.agents = Math.max(0, agents - c.agents);
    gained.tokens = Math.max(0, (data.tokens || 0) - c.tokens);
    gained.session = !c.session;
    c.calls += gained.calls; c.agents += gained.agents; c.tokens += gained.tokens; c.session = true;
    profile.stats.toolCalls += gained.calls;
    profile.stats.subagents += gained.agents;
    profile.stats.tokens += gained.tokens;
    if (gained.session) profile.stats.sessions++;
    for (const t of Object.keys(found)) if (!profile.uniqueTools.includes(t)) profile.uniqueTools.push(t);
    rec.xpEarned += gainXp(gained.calls * 5 + gained.agents * 20, out, { boost: false, daily: false });
    checkAchievements(out);
  }
  save();
  return { isNew, newCalls, gained, outcome: out };
}

module.exports = {
  onToolUsed, onSessionSeen, onSubagent, onCompact, onUsage, bossDefeated, claimBossTier, ensureMcpSlot,
  buy, use, equip, placeVillageDecor, villageDecor, fish, settings, updateSettings,
  snapshot, achievementList, history, importSession, flush, reload, setShared,
  dataDir: DATA_DIR,
  catalog: { items: SHOP_ITEMS, fish: FISH },
  get raw() { return profile; },
  get sessions() { return sessions; },
};
