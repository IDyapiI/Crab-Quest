// The world map: every project's village at a glance, most recent first.
// A village with a running session can be entered; one left alone for a
// month is overgrown.

import { canvas, paint } from './sprites.js';
import { blazon, buildingsFor, buildingCanvas, BUILDING_TOP, BUILDING_GROUND, BUILDING_LEVELS } from './village.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n || 0));
const money = n => '$' + (n || 0).toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 2 });
function ago(iso) {
  if (!iso) return 'never';
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
}

const W = 160, H = 64, GROUND = 56;

function seeded(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) / 4294967296);
}

// A small picture of the village: its flag and its buildings on a field.
function thumbnail(v) {
  const c = canvas(W, H);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const r = seeded(v.key);
  ctx.fillStyle = v.dormant ? '#5d6b45' : '#4e8a3a';
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < 40; i++) {
    ctx.fillStyle = v.dormant ? '#4a5636' : '#3f7a2e';
    ctx.fillRect(Math.floor(r() * W), Math.floor(r() * GROUND), 2, 2);
  }
  ctx.fillStyle = v.dormant ? '#8a8268' : '#c9b48a';
  ctx.fillRect(0, GROUND, W, H - GROUND);

  // Flag.
  ctx.fillStyle = '#4a2e18';
  ctx.fillRect(8, 22, 2, 34);
  const b = blazon(v.name);
  paint(ctx, b.rows, b.pal, 10, 22, 2);

  buildingsFor(v).forEach(({ id }, i) => {
    ctx.drawImage(buildingCanvas(id, 0), 22 + i * 46, GROUND - BUILDING_TOP - BUILDING_GROUND);
  });

  if (v.dormant) {
    // Overgrown: vines up the walls and tall weeds along the path.
    for (let i = 0; i < 70; i++) {
      const x = Math.floor(r() * W), h = 2 + Math.floor(r() * 10);
      ctx.fillStyle = r() > 0.5 ? '#3c5a2a' : '#5b7f34';
      ctx.fillRect(x, GROUND - h + 4, 2, h);
    }
    ctx.fillStyle = 'rgba(40, 46, 30, 0.35)';
    ctx.fillRect(0, 0, W, H);
  }
  return c.toDataURL();
}

export function renderWorld(el, villages, liveSessions) {
  const live = new Map();
  for (const s of liveSessions) {
    const key = (s.project || '').trim().toLowerCase();
    if (key && !live.has(key)) live.set(key, s.id); // most recent first
  }
  const awake = villages.filter(v => !v.dormant).length;
  el.innerHTML = `
    <p class="world-intro muted">${villages.length} villages · ${awake} awake · buildings come at village level ${BUILDING_LEVELS.join(', ')}, from the work done there</p>
    <ul class="world-grid">${villages.map(v => {
      const id = live.get(v.key);
      const buildings = buildingsFor(v).map(b => b.name).join(' · ') || 'No buildings yet';
      return `<li class="win village-card${v.dormant ? ' dormant' : ''}${id ? ' live' : ''}" ${id ? `tabindex="0" data-session="${esc(id)}"` : ''}>
        <img class="village-pic" src="${thumbnail(v)}" alt="">
        <div class="village-info">
          <h3>${esc(v.name)} <span class="lvl">LV.${v.level}</span></h3>
          <p>${esc(buildings)}</p>
          <p class="muted">${v.sessions} sessions · ${fmt(v.toolCalls)} tools · ${fmt(v.tokens)} tokens · <b class="cost">${money(v.costUsd)}</b></p>
          <p class="when">${id ? '▶ LIVE NOW · ENTER' : v.dormant ? `ASLEEP · last visit ${ago(v.lastSeen)}` : `Last visit ${ago(v.lastSeen)}`}</p>
        </div>
      </li>`;
    }).join('')}</ul>`;
}
