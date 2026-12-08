import init, { Game } from '../pkg/ballkingdom_core.js';
import { createAdmin } from './admin.js';

// Rendering and input. The simulation (population, gold, tiers, alliances,
// spawning, combat) runs in Rust, compiled to WebAssembly. The admin console
// lives in admin.js.
const MAP_SIZE = 120;      // square (cube-shaped) map, in tiles
const TILE = 16;           // world pixels per tile
const MIN_ZOOM = 0.02;     // zoom out far enough to see the whole map on small screens
const MAX_ZOOM = 4;

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const hud = document.getElementById('hud');

const cam = { x: (MAP_SIZE * TILE) / 2, y: (MAP_SIZE * TILE) / 2, zoom: 1 };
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

function toScreen(x, y) {
  return [
    (x * TILE - cam.x) * cam.zoom + canvas.width / 2,
    (y * TILE - cam.y) * cam.zoom + canvas.height / 2,
  ];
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

async function boot() {
  try {
    await init();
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

function draw() {
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = '#0b0f1e';
  ctx.fillRect(0, 0, W, H);

  const [x0, y0] = toScreen(0, 0);
  const [x1, y1] = toScreen(MAP_SIZE, MAP_SIZE);

  ctx.fillStyle = '#1d2440';
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);

  if (TILE * cam.zoom >= 6) {
    ctx.strokeStyle = '#2c3558';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= MAP_SIZE; i++) {
      const sx = toScreen(i, 0)[0];
      const sy = toScreen(0, i)[1];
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
    const size = 4 * TILE * cam.zoom;
    const [cx, cy] = toScreen(k.capital.x - 2, k.capital.y - 2);
    ctx.globalAlpha = k.alive ? 1 : 0.3;
    ctx.fillStyle = k.color;
    ctx.fillRect(cx, cy, size, size);
    ctx.strokeStyle = '#f5f1e6';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx, cy, size, size);
    drawBar(cx, cy - 10, size, 6, k.hp / k.maxHp, '#f5f1e6');
    ctx.globalAlpha = 1;
  }

  // Troops
  for (const u of state.units) {
    const color = state.kingdoms[u.kingdom].color;
    const [sx, sy] = toScreen(u.x, u.y);
    const r = Math.max(2, u.radius * TILE * cam.zoom);
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#f5f1e6';
    ctx.stroke();
    if (u.hp < u.maxHp && r > 3) drawBar(sx - r, sy - r - 5, r * 2, 3, u.hp / u.maxHp, '#38b000');
  }

  // Slashes: a kingdom-colored beam with a white core, fading out
  for (const s of state.slashes) {
    const [ax, ay] = toScreen(s.x1, s.y1);
    const [bx, by] = toScreen(s.x2, s.y2);
    const fade = clamp(s.life / s.maxLife, 0, 1);
    const width = Math.max(6, s.width * TILE * cam.zoom);
    ctx.lineCap = 'butt';

    ctx.globalAlpha = fade * 0.55;
    ctx.strokeStyle = state.kingdoms[s.kingdom].color;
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
  draw();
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
