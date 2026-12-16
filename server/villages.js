// One village per project, built from the session history: its level comes
// from the tool calls made there, its buildings from the kind of work done.

const profile = require('./profile');

// Folders that are not real projects: scratch sessions, the home folder, config.
const NOT_A_PROJECT = /^(scratch-.*|\.claude|src|dev|docs|demo)$/i;

const FAMILIES = {
  workshop: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
  forge: ['Bash', 'PowerShell'],
  library: ['Read', 'Grep', 'Glob'],
};

const villageKey = project => (project || '').trim().toLowerCase();
const villageLevel = calls => 1 + Math.floor(Math.sqrt(calls / 10));
// Furniture slots: the first at village level 3, one more every 5 levels, up to 6.
const MAX_DECOR_SLOTS = 6;
const decorSlots = level => (level < 3 ? 0 : Math.min(MAX_DECOR_SLOTS, 1 + Math.floor(level / 5)));

function isVillage(project) {
  if (!project || NOT_A_PROJECT.test(project)) return false;
  const home = require('os').userInfo().username;
  return project !== home;
}

function villages() {
  const byKey = {};
  for (const s of profile.history()) {
    if (!isVillage(s.project)) continue;
    const key = villageKey(s.project);
    const v = byKey[key] || (byKey[key] = { key, name: s.project, sessions: 0, toolCalls: 0, tokens: 0, costUsd: 0, families: { workshop: 0, forge: 0, library: 0 }, firstSeen: null, lastSeen: null });
    v.sessions++;
    v.toolCalls += s.toolCalls || 0;
    v.tokens += s.tokens || 0;
    v.costUsd += s.costUsd || 0;
    for (const [fam, tools] of Object.entries(FAMILIES)) {
      for (const t of tools) v.families[fam] += (s.tools || {})[t] || 0;
    }
    const seen = s.endedAt || s.startedAt;
    if (seen && (!v.lastSeen || seen > v.lastSeen)) { v.lastSeen = seen; v.name = s.project; v.lastSessionId = s.id; } // latest spelling wins
    if (s.startedAt && (!v.firstSeen || s.startedAt < v.firstSeen)) v.firstSeen = s.startedAt;
  }
  const DORMANT_MS = 30 * 86400000;
  return Object.values(byKey)
    .map(v => ({ ...v, costUsd: +v.costUsd.toFixed(2), level: villageLevel(v.toolCalls), decorSlots: decorSlots(villageLevel(v.toolCalls)), decor: profile.villageDecor(v.key), dormant: !v.lastSeen || Date.now() - Date.parse(v.lastSeen) > DORMANT_MS }))
    .sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
}

function placeDecor(key, slot, itemId) {
  const v = villages().find(x => x.key === key);
  if (!v) return { error: 'Unknown village' };
  if (!Number.isInteger(slot) || slot < 0 || slot >= v.decorSlots) return { error: 'This slot is not unlocked yet' };
  return profile.placeVillageDecor(key, slot, itemId || null);
}

module.exports = { villages, villageKey, isVillage, placeDecor };
