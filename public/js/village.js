// The village of a project: its blazon, and buildings that reflect the kind
// of work done there (edits build a workshop, shell commands a forge, reading
// a library). Data comes from /api/villages, refreshed once a minute.

import { STILE, canvas, paint } from './sprites.js';
import { FURNITURE } from './house.js';

const at = (x, y) => [x * STILE, y * STILE];

// ---- data ----

let cache = { at: 0, list: [] };
let loading = null;

function refresh() {
  if (loading || Date.now() - cache.at < 60000) return loading || Promise.resolve();
  loading = fetch('/api/villages').then(r => r.json())
    .then(list => { cache = { at: Date.now(), list }; })
    .catch(() => { cache.at = Date.now(); })
    .finally(() => { loading = null; });
  return loading;
}

// Resolves once the village list has been fetched at least once.
export const villagesLoaded = () => refresh();

// Fetches the list again now (after a change such as placing furniture).
export async function reloadVillages() {
  await loading;
  cache.at = 0;
  return refresh();
}

// The village of a project, or null (scratch folders and the like have none).
export function villageFor(project) {
  refresh();
  if (!project) return null;
  const key = project.trim().toLowerCase();
  return cache.list.find(v => v.key === key) || null;
}

// ---- buildings: unlocked by village level, in order of how much work of
// their kind was done there ----

export const BUILDING_LEVELS = [2, 5, 10];
const MIN_USES = 10;
// Each building is two tiles wide, starting at its slot, and stands on that row.
const SLOTS = [[5, 6], [3, 10], [10, 9]];

const BASE = [
  '................',
  '................',
  '.....RRRRRR.....',
  '....RRRRRRRR....',
  '...RRRRRRRRRR...',
  '..RRRRRRRRRRRR..',
  '.rrrrrrrrrrrrrr.',
  '..WWWWWWWWWWWW..',
  '..WggWWWWWWggW..',
  '..WggWWWWWWggW..',
  '..WWWWWddWWWWW..',
  '..WWWWWddWWWWW..',
  '..wwwwwddwwwww..',
];

const BUILDINGS = {
  workshop: {
    name: 'Workshop',
    pal: { R: '#a0522d', r: '#6b3a1e', W: '#d9b38c', w: '#a8865f', g: '#5b8cc9', d: '#5a3a22' },
    extra: (ctx, px, py) => {
      // A pile of planks and a hammer sign.
      paint(ctx, ['AAAAA', 'aaaaa', 'AAAAA'], { A: '#c89a62', a: '#8c6239' }, px + 36, py + 39);
      paint(ctx, ['kkk', '.k.', '.k.'], { k: '#3d3550' }, px + 21, py + 21);
    },
  },
  forge: {
    name: 'Forge',
    pal: { R: '#555566', r: '#33333f', W: '#8d8a9c', w: '#5f5c6e', g: '#ff9a3c', d: '#2b1a12' },
    extra: (ctx, px, py, tick) => {
      // Chimney with rising smoke, a glowing door and an anvil.
      paint(ctx, ['kk', 'kk', 'kk', 'kk'], { k: '#3d3a48' }, px + 33, py);
      for (let i = 0; i < 3; i++) {
        const t = (tick / 2 + i * 14) % 42;
        ctx.fillStyle = `rgba(200,200,210,${0.6 - t / 80})`;
        ctx.fillRect(px + 34 + Math.sin((t + i) / 6) * 3, py - t / 2, 4, 4);
      }
      ctx.fillStyle = tick % 30 < 15 ? '#ff7b00' : '#ffb347';
      ctx.fillRect(px + 21, py + 30, 6, 6);
      paint(ctx, ['kkkkk', '.kkk.', '.k.k.'], { k: '#2b2b3a' }, px + 2, py + 39);
    },
    light: [24, 32, 55],
  },
  library: {
    name: 'Library',
    pal: { R: '#3b6fa8', r: '#24476e', W: '#efe2c4', w: '#c9b896', g: '#f2c14e', d: '#5a3a22' },
    extra: (ctx, px, py) => {
      // An open book over the door and a stack of books.
      paint(ctx, ['bb.bb', 'bWbWb', 'bbbbb'], { b: '#7a2e3a', W: '#f4efe6' }, px + 18, py + 18);
      paint(ctx, ['rrrr', 'gggg', 'bbbb'], { r: '#c1121f', g: '#2f8f4e', b: '#3b6fa8' }, px + 37, py + 39);
    },
  },
};

export function buildingsFor(v) {
  if (!v) return [];
  return Object.entries(v.families)
    .filter(([, n]) => n >= MIN_USES)
    .sort((a, b) => b[1] - a[1])
    .slice(0, BUILDING_LEVELS.filter(l => v.level >= l).length)
    .map(([id]) => ({ id, name: BUILDINGS[id].name }));
}

// ---- blazon: colours and pattern drawn from the project name ----

function hash(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

const PATTERNS = [
  ['AAAAAA', 'AAAAAA', 'BBBBBB', 'BBBBBB'],
  ['AAABBB', 'AAABBB', 'AAABBB', 'AAABBB'],
  ['ABABAB', 'BABABA', 'ABABAB', 'BABABA'],
  ['AAAAAA', 'ABBBBA', 'ABBBBA', 'AAAAAA'],
  ['BAAAAB', 'ABAABA', 'AABBAA', 'AABBAA'],
];

export function blazon(project) {
  const h = hash(project.toLowerCase());
  const hue = h % 360;
  return {
    rows: PATTERNS[(h >>> 9) % PATTERNS.length],
    pal: { A: `hsl(${hue} 65% 50%)`, B: `hsl(${(hue + 150) % 360} 60% 70%)` },
  };
}

// A building drawn at tile scale off screen; callers double it so pixels stay
// crisp. Its ground line is at y = BUILDING_TOP + BUILDING_GROUND.
export const BUILDING_TOP = 12;
export const BUILDING_GROUND = 39;
let offscreen = null;
export function buildingCanvas(id, tick) {
  if (!offscreen) offscreen = canvas(STILE, STILE + BUILDING_TOP);
  const o = offscreen.getContext('2d');
  o.clearRect(0, 0, offscreen.width, offscreen.height);
  const def = BUILDINGS[id];
  paint(o, BASE, def.pal, 0, BUILDING_TOP);
  def.extra(o, 0, BUILDING_TOP, tick);
  return offscreen;
}

// The project's flag on its pole; (x, y) is the top of the pole.
export function drawFlag(ctx, name, x, y, tick) {
  const b = blazon(name);
  ctx.fillStyle = '#4a2e18';
  ctx.fillRect(x, y, 4, 60);
  paint(ctx, b.rows, b.pal, x + 4, y + (Math.floor(tick / 12) % 2) * 2, 5);
}

// ---- furniture from the shop, placed by the player on free tiles ----

export const DECOR_SLOTS = [[7, 3], [11, 3], [8, 6], [5, 7], [6, 10], [13, 9]];
// Heights of the house furniture at scale 1, to stand each piece on its tile.
const FURNITURE_HEIGHT = { poster: 40, plant: 48, castle: 20, lavalamp: 18, globe: 15, guitar: 34, telescope: 34, arcade: 50, disco: 14, neon: 8, throne: 46 };

function drawFurniture(ctx, v, tick) {
  (v.decor || []).slice(0, v.decorSlots).forEach((itemId, i) => {
    const key = itemId && itemId.replace(/^decor_/, '');
    const f = FURNITURE[key];
    if (!f) return;
    const [px, py] = at(...DECOR_SLOTS[i]);
    const h = FURNITURE_HEIGHT[key] || 32;
    const s = h <= 20 && key !== 'neon' ? 2 : 1; // small pieces are doubled so they read on the map (the neon sign is wide already)
    ctx.save();
    ctx.translate(px + 8, py + STILE - 4 - h * s);
    f.draw(ctx, s, tick);
    ctx.restore();
  });
}

// A picture of a furniture piece for the build-mode picker.
const thumbs = new Map();
export function furnitureThumb(itemId) {
  if (thumbs.has(itemId)) return thumbs.get(itemId);
  const key = itemId.replace(/^decor_/, '');
  const f = FURNITURE[key];
  const c = canvas(48, 52);
  if (f) {
    const ctx = c.getContext('2d');
    const h = FURNITURE_HEIGHT[key] || 32;
    const s = h <= 20 && key !== 'neon' ? 2 : 1;
    ctx.translate(4, 52 - h * s);
    f.draw(ctx, s, 0);
  }
  const url = c.toDataURL();
  thumbs.set(itemId, url);
  return url;
}

// The free spot under a map position in build mode, or null.
export function decorSlotAt(v, x, y) {
  if (!v) return null;
  const tx = Math.floor(x / STILE), ty = Math.floor(y / STILE);
  const i = DECOR_SLOTS.findIndex(([sx, sy]) => sx === tx && sy === ty);
  return i >= 0 && i < v.decorSlots ? i : null;
}

// Build mode: unlocked spots blink, the hovered one is solid.
export function drawBuildSlots(ctx, v, tick, hover) {
  if (!v) return;
  for (let i = 0; i < v.decorSlots; i++) {
    const [px, py] = at(...DECOR_SLOTS[i]);
    const on = i === hover || Math.floor(tick / 20) % 2 === 0;
    ctx.fillStyle = `rgba(242, 193, 78, ${i === hover ? 0.3 : 0.15})`;
    ctx.fillRect(px + 3, py + 3, STILE - 6, STILE - 6);
    ctx.strokeStyle = i === hover ? '#f2c14e' : `rgba(242, 193, 78, ${on ? 1 : 0.55})`;
    ctx.lineWidth = 3;
    ctx.setLineDash(i === hover ? [] : [6, 4]);
    ctx.strokeRect(px + 3, py + 3, STILE - 6, STILE - 6);
    ctx.setLineDash([]);
    if (!(v.decor || [])[i]) {
      ctx.fillStyle = `rgba(242, 193, 78, ${on ? 0.9 : 0.4})`;
      ctx.fillRect(px + STILE / 2 - 6, py + STILE / 2 - 1, 12, 3);
      ctx.fillRect(px + STILE / 2 - 1, py + STILE / 2 - 6, 3, 12);
    }
  }
}

// Returns light sources for the night shader.
export function drawVillage(ctx, v, tick) {
  if (!v) return [];
  const lights = [];
  const [fx, fy] = at(3, 5);
  drawFlag(ctx, v.name, fx + 12, fy - 20, tick); // next to the path into the village
  buildingsFor(v).forEach(({ id }, i) => {
    const off = buildingCanvas(id, tick);
    const [px, py] = at(...SLOTS[i]);
    const dy = py + STILE - (BUILDING_TOP + BUILDING_GROUND) * 2;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, px, dy, off.width * 2, off.height * 2);
    const light = BUILDINGS[id].light;
    if (light) lights.push([px + light[0] * 2, dy + (BUILDING_TOP + light[1]) * 2, light[2] * 2]);
  });
  drawFurniture(ctx, v, tick);
  return lights;
}
