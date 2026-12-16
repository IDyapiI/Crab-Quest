// Reads every transcript under ~/.claude/projects (subagents included) into
// the session history, so stats and villager ranks cover sessions that ran
// while the server was off. With { rewards: true } the tool calls that were
// never credited also earn XP; nothing is ever credited twice.

const fs = require('fs');
const os = require('os');
const path = require('path');
const transcript = require('./transcript');
const profile = require('./profile');

const PROJECTS_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

async function syncTranscripts({ rewards = false } = {}) {
  const levelBefore = profile.snapshot().level;
  const report = {
    rewards, transcripts: 0, skipped: 0, newSessions: 0, newCalls: 0,
    credited: { calls: 0, agents: 0, sessions: 0, tokens: 0 },
    xp: 0, gold: 0, achievements: [],
  };
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { /* no projects yet */ }

  for (const dir of dirs) {
    const folder = path.join(PROJECTS_DIR, dir.name);
    for (const file of fs.readdirSync(folder).filter(f => f.endsWith('.jsonl'))) {
      const full = path.join(folder, file);
      const sum = transcript.summarize(full);
      transcript.forget(full); // don't keep every transcript in memory
      if (!sum || (!sum.toolCalls && !sum.tokens.total)) { report.skipped++; continue; }
      const r = profile.importSession(path.basename(file, '.jsonl'), {
        title: sum.title,
        project: sum.cwd ? path.basename(sum.cwd) : null,
        startedAt: sum.firstAt,
        endedAt: sum.lastAt,
        toolCalls: sum.toolCalls,
        tokens: sum.tokens.total,
        costUsd: +sum.estimatedCost.toFixed(4),
        tools: sum.tools,
        days: sum.days,
      }, { rewards });
      report.transcripts++;
      if (r.isNew) report.newSessions++;
      report.newCalls += r.newCalls;
      report.credited.calls += r.gained.calls;
      report.credited.agents += r.gained.agents;
      report.credited.tokens += r.gained.tokens;
      if (r.gained.session) report.credited.sessions++;
      report.xp += r.outcome.xp;
      report.gold += r.outcome.gold;
      report.achievements.push(...r.outcome.achievements.map(a => a.name));
      await new Promise(done => setImmediate(done)); // stay responsive
    }
  }

  profile.flush();
  const after = profile.snapshot();
  report.level = { before: levelBefore, after: after.level };
  return report;
}

module.exports = { syncTranscripts };
