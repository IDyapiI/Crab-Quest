#!/usr/bin/env node
// Brings every Claude Code session on this machine into Crab Quest: history,
// stats and villager ranks. Add --rewards to also earn XP and gold for tool
// calls that were never counted (running it again never counts them twice).
//
//   npm run sync
//   npm run sync -- --rewards
//
// Goes through the running server when there is one, so both never write the
// profile at the same time; otherwise updates data/ directly.

const http = require('http');

const rewards = process.argv.includes('--rewards');
const PORT = Number(process.env.PORT) || 7777;

function viaServer() {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/sync', method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          if (res.statusCode !== 200) reject(new Error(data.error || `HTTP ${res.statusCode}`));
          else resolve(data);
        } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ rewards }));
  });
}

async function main() {
  let report, where;
  try {
    report = await viaServer();
    where = `the running server (port ${PORT})`;
  } catch (err) {
    if (err.code !== 'ECONNREFUSED') throw err;
    report = await require('../server/sync').syncTranscripts({ rewards });
    where = 'data/ (server not running)';
  }

  const fmt = n => n.toLocaleString('en-US');
  console.log(`Synced through ${where}.`);
  console.log(`  ${fmt(report.transcripts)} transcripts read, ${fmt(report.skipped)} empty skipped`);
  console.log(`  ${fmt(report.newSessions)} new sessions in the history`);
  console.log(`  ${fmt(report.newCalls)} tool calls added to villager ranks`);
  if (report.rewards) {
    const c = report.credited;
    console.log(`  Credited: ${fmt(c.calls)} tool calls, ${fmt(c.agents)} sub-agents, ${fmt(c.sessions)} sessions, ${fmt(c.tokens)} tokens`);
    console.log(`  Earned: +${fmt(report.xp)} XP, +${fmt(report.gold)} gold` +
      (report.level.after > report.level.before ? `, level ${report.level.before} → ${report.level.after}` : ''));
    if (report.achievements.length) console.log(`  Achievements: ${report.achievements.join(', ')}`);
  } else {
    console.log('  No XP or gold given. Run `npm run sync -- --rewards` to credit uncounted tool calls.');
  }
}

main().catch(err => {
  console.error(`Sync failed: ${err.message}`);
  process.exit(1);
});
