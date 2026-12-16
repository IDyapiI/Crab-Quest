// Profile, shop, achievements and stats for the single local player.

const express = require('express');
const profile = require('./profile');
const { syncTranscripts } = require('./sync');
const { villages, placeDecor } = require('./villages');

function statsFor(days) {
  const since = days ? Date.now() - days * 86400000 : 0;
  // Local calendar days: a session at 00:30 belongs to that day, not the previous UTC one.
  const dayKey = d => d.toLocaleDateString('en-CA');
  const sinceKey = since ? dayKey(new Date(since)) : '';
  const weekKey = key => {
    const m = new Date(`${key}T12:00:00Z`);
    m.setUTCDate(m.getUTCDate() - ((m.getUTCDay() + 6) % 7));
    return m.toISOString().slice(0, 10);
  };
  // Sessions recorded per day (from their transcript) count where the work
  // happened; older ones without that detail are spread from start to end.
  const perDay = s => {
    if (s.days && Object.keys(s.days).length) {
      const total = Object.values(s.days).reduce((n, d) => n + d.tokens, 0) || 1;
      return Object.entries(s.days).map(([day, d]) => ({ day, tokens: d.tokens, tools: d.tools, cost: (s.costUsd || 0) * (d.tokens / total) }));
    }
    const start = new Date(s.startedAt), end = s.endedAt ? new Date(s.endedAt) : start;
    const span = Math.max(1, Math.round((Date.parse(dayKey(end)) - Date.parse(dayKey(start))) / 86400000) + 1);
    return Array.from({ length: span }, (_, d) => ({
      day: dayKey(new Date(start.getTime() + d * 86400000)), tokens: s.tokens / span, tools: s.toolCalls / span, cost: (s.costUsd || 0) / span,
    }));
  };
  const list = profile.history().filter(s => s.startedAt && (Date.parse(s.startedAt) >= since || (s.endedAt && Date.parse(s.endedAt) >= since)));
  const bucket = () => ({ tokens: 0, tools: 0, sessions: 0, cost: 0 });
  const daily = {}, weekly = {}, monthly = {}, tools = {}, projects = {};
  const today = new Date();
  for (let i = 29; i >= 0; i--) daily[dayKey(new Date(today - i * 86400000))] = bucket();
  for (let i = 11; i >= 0; i--) weekly[weekKey(dayKey(new Date(today - i * 7 * 86400000)))] = bucket();
  const totals = bucket();

  for (const s of list) {
    const p = projects[s.project || 'Other'] || (projects[s.project || 'Other'] = bucket());
    let counted = false;
    for (const d of perDay(s)) {
      if (d.day < sinceKey) continue;
      counted = true;
      for (const b of [daily[d.day], weekly[weekKey(d.day)], monthly[d.day.slice(0, 7)] || (monthly[d.day.slice(0, 7)] = bucket()), p, totals]) {
        if (!b) continue;
        b.tokens += d.tokens; b.tools += d.tools; b.cost += d.cost;
      }
    }
    if (!counted) continue;
    const start = dayKey(new Date(s.startedAt));
    if (daily[start]) daily[start].sessions++;
    if (weekly[weekKey(start)]) weekly[weekKey(start)].sessions++;
    if (monthly[start.slice(0, 7)]) monthly[start.slice(0, 7)].sessions++;
    p.sessions++; totals.sessions++;
    for (const [t, n] of Object.entries(s.tools || {})) tools[t] = (tools[t] || 0) + n;
  }

  // Show empty months too, so the time axis stays honest.
  const months = Object.keys(monthly).sort();
  if (months.length) {
    const end = dayKey(today).slice(0, 7);
    for (let m = months[0]; m <= end; ) {
      if (!monthly[m]) monthly[m] = bucket();
      const [y, mo] = m.split('-').map(Number);
      m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
    }
  }

  const round = b => ({ tokens: Math.round(b.tokens), tools: Math.round(b.tools), sessions: b.sessions, cost: +b.cost.toFixed(2) });
  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    daily: Object.entries(daily).map(([date, b]) => ({ date, ...round(b) })),
    weekly: Object.entries(weekly).map(([week, b]) => ({ week, ...round(b) })),
    monthly: Object.entries(monthly).sort().map(([month, b]) => ({ month, ...round(b) })),
    topTools: top(tools, 15).map(([name, count]) => ({ name, count })),
    topProjects: Object.entries(projects).sort((a, b) => b[1].tokens - a[1].tokens).slice(0, 10).map(([name, b]) => ({ name, ...round(b) })),
    totals: round(totals),
  };
}

module.exports = function api(onProfileChange) {
  const r = express.Router();
  const reply = (res, result, outcome) => {
    console.log(`${new Date().toLocaleTimeString()} [profile] ${res.req.path} ${JSON.stringify(res.req.body)} → ${result.error || 'ok'}`);
    if (result.error) return res.status(400).json(result);
    onProfileChange(outcome || null);
    res.json({ ...result, profile: profile.snapshot() });
  };

  r.get('/profile', (_req, res) => res.json(profile.snapshot()));
  r.get('/shop', (_req, res) => res.json({ items: profile.catalog.items, profile: profile.snapshot() }));
  r.get('/achievements', (_req, res) => res.json(profile.achievementList()));
  r.get('/history', (_req, res) => res.json(profile.history().slice(0, 500)));
  r.get('/stats', (req, res) => res.json(statsFor(req.query.days === 'all' ? 0 : Number(req.query.days) || 90)));
  r.get('/fish', (_req, res) => res.json(profile.catalog.fish));
  r.get('/villages', (_req, res) => res.json(villages()));

  r.post('/shop/buy', (req, res) => {
    const result = profile.buy(req.body.itemId);
    reply(res, result, result.ok ? result : null);
  });
  r.post('/shop/use', (req, res) => reply(res, profile.use(req.body.itemId)));
  r.post('/villages/decor', (req, res) => reply(res, placeDecor(req.body.village, req.body.slot, req.body.itemId)));
  r.post('/loadout', (req, res) => reply(res, profile.equip(req.body.slot, req.body.itemId || null)));
  r.post('/fish', (req, res) => {
    const result = profile.fish(req.body.fishId);
    reply(res, result, result.ok ? result : null);
  });
  r.post('/sync', async (req, res) => {
    try {
      const report = await syncTranscripts({ rewards: !!(req.body && req.body.rewards) });
      res.json({ ok: true, ...report, profile: profile.snapshot() });
      onProfileChange(null);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
