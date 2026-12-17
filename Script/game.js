import init, { Game } from '../pkg/ballkingdom_core.js';
import { createAdmin } from './admin.js';

// Rendering and input. The simulation (population, gold, tiers, alliances,
// spawning, combat) runs in Rust, compiled to WebAssembly. Unit positions are
// read straight from WebAssembly memory. The admin console lives in admin.js.
const MAP_SIZE = 120;      // square (cube-shaped) map, in tiles
const TILE = 16;           // world pixels per tile
const MIN_ZOOM = 0.02;     // zoom out far enough to see the whole map on small screens
const MAX_ZOOM = 4;
const UNIT_STRIDE = 6;     // must match UNIT_STRIDE in rust/src/lib.rs

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const hud = document.getElementById('hud-body');
const hudPanel = document.getElementById('hud');
const hudToggle = document.getElementById('hud-toggle');

const cam = { x: (MAP_SIZE * TILE) / 2, y: (MAP_SIZE * TILE) / 2, zoom: 1 };
let wasm = null;
let sim = null;
let state = null;
let kingdomDefs = [];
let troopDefs = [];
let last = 0;
let drag = null;
let fitted = false;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Numbers past about 1e6 are shown in scientific notation so they stay readable.
function fmt(n) {
  if (!Number.isFinite(n)) return String(n);
  if (Math.abs(n) >= 1e6) return n.toExponential(2).replace('+', '');
  return Math.floor(n).toLocaleString();
}

async function fetchJson(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${e.message})`);
  }
}

async function loadFolder(folder) {
  const files = await fetchJson(`${folder}/index.json`);
  return Promise.all(files.map(f => fetchJson(`${folder}/${f}`)));
}

// Builds a fresh simulation from the current kingdom and troop definitions.
function newGame() {
  const seed = Math.floor(Math.random() * 2 ** 32);
  sim = new Game(JSON.stringify(kingdomDefs), JSON.stringify(troopDefs), seed);
  state = JSON.parse(sim.snapshot());
}

// Connects the admin console to the game.
createAdmin({
  sim: () => sim,
  kingdoms: () => kingdomDefs,
  troops: () => troopDefs,
  restart: () => newGame(),
  refresh: () => { state = JSON.parse(sim.snapshot()); },
});

// Leaderboard minimize button. Rebuilding the rows doesn't touch the button.
hudToggle.addEventListener('click', () => {
  const collapsed = hudPanel.classList.toggle('collapsed');
  hudToggle.textContent = collapsed ? '+' : '−';
  hudToggle.title = collapsed ? 'Show leaderboard' : 'Hide leaderboard';
});

async function boot() {
  try {
    wasm = await init();
    [troopDefs, kingdomDefs] = await Promise.all([loadFolder('Troops'), loadFolder('Kingdoms')]);
    newGame();
    resize();
    requestAnimationFrame(loop);

    // Opened through /adminspecial (which redirects here with ?admin=1): show the admin panel.
    if (new URLSearchParams(location.search).has('admin')) {
      window.REQUEST('ADMIN');
      window.ADMIN.ui('true');
    }
  } catch (err) {
    hud.textContent = 'Load error: ' + (err?.message ?? err);
    console.error(err);
  }
}

function draw(units) {
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = '#0b0f1e';
  ctx.fillRect(0, 0, W, H);

  const ox = canvas.width / 2 - cam.x * cam.zoom;
  const oy = canvas.height / 2 - cam.y * cam.zoom;
  const s = TILE * cam.zoom;
  const x0 = ox, y0 = oy, x1 = ox + MAP_SIZE * s, y1 = oy + MAP_SIZE * s;

  ctx.fillStyle = '#1d2440';
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);

  if (s >= 6) {
    ctx.strokeStyle = '#2c3558';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= MAP_SIZE; i++) {
      const sx = ox + i * s;
      const sy = oy + i * s;
      ctx.moveTo(sx, y0); ctx.lineTo(sx, y1);
      ctx.moveTo(x0, sy); ctx.lineTo(x1, sy);
    }
    ctx.stroke();
  }

  ctx.strokeStyle = '#f2c14e';
  ctx.lineWidth = 3;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

  // Capitals
  for (const k of state.kingdoms) {
    const size = 4 * s;
    const cx = ox + (k.capital.x - 2) * s;
    const cy = oy + (k.capital.y - 2) * s;
    ctx.globalAlpha = k.alive ? 1 : 0.3;
    ctx.fillStyle = k.color;
    ctx.fillRect(cx, cy, size, size);
    ctx.strokeStyle = '#f5f1e6';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx, cy, size, size);
    drawBar(cx, cy - 10, size, 6, k.hp / k.maxHp, '#f5f1e6');
    ctx.globalAlpha = 1;
  }

  // Troops: one path per kingdom, so each color is filled and stroked once.
  const n = units.length / UNIT_STRIDE;
  for (let k = 0; k < state.kingdoms.length; k++) {
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const o = i * UNIT_STRIDE;
      if (units[o + 5] !== k) continue;
      const sx = ox + units[o] * s;
      const sy = oy + units[o + 1] * s;
      const r = Math.max(2, units[o + 4] * s);
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fillStyle = state.kingdoms[k].color;
    ctx.fill();
    ctx.strokeStyle = '#f5f1e6';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // Health bars for damaged troops
  for (let i = 0; i < n; i++) {
    const o = i * UNIT_STRIDE;
    const hp = units[o + 2], maxHp = units[o + 3];
    if (hp >= maxHp) continue;
    const r = Math.max(2, units[o + 4] * s);
    if (r <= 3) continue;
    const sx = ox + units[o] * s;
    const sy = oy + units[o + 1] * s;
    drawBar(sx - r, sy - r - 5, r * 2, 3, hp / maxHp, '#38b000');
  }

  // Slashes: a kingdom-colored beam with a white core, fading out
  for (const sl of state.slashes) {
    const ax = ox + sl.x1 * s, ay = oy + sl.y1 * s;
    const bx = ox + sl.x2 * s, by = oy + sl.y2 * s;
    const fade = clamp(sl.life / sl.maxLife, 0, 1);
    const width = Math.max(6, sl.width * s);
    ctx.lineCap = 'butt';

    ctx.globalAlpha = fade * 0.55;
    ctx.strokeStyle = state.kingdoms[sl.kingdom].color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();

    ctx.globalAlpha = fade;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2, width * 0.15);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

function drawBar(x, y, w, h, ratio, color) {
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w * clamp(ratio, 0, 1), h);
}

function updateHud() {
  const rows = state.kingdoms.map(k => `<div class="row ${k.alive ? '' : 'dead'}">
      <span class="dot" style="background:${k.color}"></span>
      <strong>${k.name}</strong>
      <span>HP ${fmt(Math.ceil(k.hp))}</span>
      <span>Gold ${fmt(k.gold)}</span>
      <span>Pop ${fmt(k.population)}</span>
      <span>Per cap ${k.perCapita.toFixed(2)}</span>
      <span>${k.tier}</span>
      <span>Allies ${k.allies.join(', ') || '-'}</span>
      <span>Troops ${k.troops}</span>
    </div>`).join('');
  const banner = state.over
    ? `<div class="winner">${state.winner !== null ? state.kingdoms[state.winner].name + ' rules the realm!' : 'No one survives.'}</div>`
    : '';
  hud.innerHTML = banner + rows;
}

function resize() {
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  if (!fitted) {
    // Start zoomed out so the whole map fits on screen, whatever the device size.
    cam.zoom = (Math.min(canvas.width, canvas.height) / (MAP_SIZE * TILE)) * 0.9;
    fitted = true;
  }
}

function loop(ts) {
  const dt = Math.min(0.05, (ts - (last || ts)) / 1000);
  last = ts;
  sim.step(dt);
  state = JSON.parse(sim.snapshot());

  // Read unit positions straight from WebAssembly memory. The view is rebuilt
  // each frame because the buffer can move or memory can grow.
  const count = sim.unit_count();
  const units = new Float64Array(wasm.memory.buffer, sim.unit_data_ptr(), count * UNIT_STRIDE);

  draw(units);
  updateHud();
  requestAnimationFrame(loop);
}

// Pan (drag) and zoom (wheel)
canvas.addEventListener('pointerdown', e => {
  drag = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', e => {
  if (!drag) return;
  cam.x = clamp(drag.cx - (e.clientX - drag.x) / cam.zoom, 0, MAP_SIZE * TILE);
  cam.y = clamp(drag.cy - (e.clientY - drag.y) / cam.zoom, 0, MAP_SIZE * TILE);
});
canvas.addEventListener('pointerup', () => (drag = null));
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  cam.zoom = clamp(cam.zoom * (e.deltaY < 0 ? 1.1 : 0.9), MIN_ZOOM, MAX_ZOOM);
}, { passive: false });
window.addEventListener('resize', resize);

boot();
