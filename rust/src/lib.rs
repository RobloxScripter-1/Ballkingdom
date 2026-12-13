//! Ballkingdom simulation core, compiled to WebAssembly.
//! Rendering and input stay in JavaScript. This crate owns population, gold,
//! education/healthcare tiers, alliances, troop spawning, combat, and slashes.
//!
//! Unit positions are shared with JavaScript through WebAssembly memory (see
//! `unit_data_ptr`), so no per-frame JSON is built for units.

use serde::Deserialize;
use serde_json::json;
use wasm_bindgen::prelude::*;

const MAP_SIZE: f64 = 120.0;
const SIGHT: f64 = 14.0;
const MAX_UNITS: usize = 2600;

// Spatial grid: cells are one sight range wide, so a 3x3 neighborhood covers
// everything a unit can see or splash.
const GRID_CELL: f64 = SIGHT;
const GRID_N: usize = 10;

// Floats per unit in the shared buffer: x, y, hp, maxHp, radius, kingdom index.
const UNIT_STRIDE: usize = 6;

const START_POPULATION: f64 = 1000.0;
const START_PER_CAPITA: f64 = 1.1;
const POP_GROWTH_MIN: f64 = 3.0;
const POP_GROWTH_MAX: f64 = 15.0;
const POOR_POP_GROWTH_MIN: f64 = 6.0;
const POOR_POP_GROWTH_MAX: f64 = 7.0;

const SLASH_LIFE: f64 = 0.5; // seconds a slash stays on screen

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TroopDef {
    id: String,
    cost: f64,
    hp: f64,
    damage: f64,
    range: f64,
    speed: f64,
    cooldown: f64,
    radius: f64,
    #[serde(default)]
    splash: f64,
    /// Chance (0 to 1) that an incoming hit is blocked, including slashes.
    #[serde(default)]
    parry: f64,
    /// Sword damage as a fraction of the target's max HP (troop or capital). 0 means no sword.
    #[serde(default)]
    sword_fraction: f64,
    /// Every N swings, launch a slash. 0 means never.
    #[serde(default)]
    slash_after: u32,
    /// Most troops one slash can kill.
    #[serde(default)]
    slash_kills: usize,
    #[serde(default)]
    slash_length: f64,
    #[serde(default)]
    slash_width: f64,
    /// Fraction of a kingdom's max HP that a slash deals to its capital.
    #[serde(default)]
    slash_capital_fraction: f64,
    /// Rare spawn: on average 1 in N spawns is this troop. 0 means never.
    #[serde(default)]
    spawn_odds: f64,
}

#[derive(Deserialize, Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Deserialize, Clone)]
struct RosterEntry {
    troop: String,
    weight: f64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct KingdomDef {
    id: String,
    name: String,
    color: String,
    capital: Point,
    capital_hp: f64,
    capital_radius: f64,
    start_gold: f64,
    spawn_interval: f64,
    roster: Vec<RosterEntry>,
}

#[derive(Clone, Copy, PartialEq)]
enum Tier {
    Best,
    Middle,
    Worst,
}

impl Tier {
    fn per_capita_growth(self) -> f64 {
        match self {
            Tier::Best => 1.01,    // +1% per second
            Tier::Middle => 1.008, // +0.8% per second
            Tier::Worst => 1.0009, // +0.09% per second
        }
    }

    fn name(self) -> &'static str {
        match self {
            Tier::Best => "best",
            Tier::Middle => "middle",
            Tier::Worst => "worst",
        }
    }
}

struct Kingdom {
    def: KingdomDef,
    roster: Vec<(usize, f64)>, // (troop index, weight)
    gold: f64,
    hp: f64,
    timer: f64,
    alive: bool,
    population: f64,
    per_capita: f64,
    pop_growth: f64,
    tier: Tier,
    allies: Vec<usize>,
}

struct Unit {
    kid: usize,
    troop: usize,
    x: f64,
    y: f64,
    hp: f64,
    max_hp: f64,
    cd: f64,
    swings: u32,
}

struct Slash {
    kid: usize,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width: f64,
    life: f64,
}

// SplitMix64: a small deterministic RNG, seeded from JavaScript.
struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform number in [0, 1).
    fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn to_js<E: std::fmt::Display>(e: E) -> JsValue {
    JsValue::from_str(&e.to_string())
}

/// Grid column or row for a world coordinate.
fn cell_coord(v: f64) -> usize {
    ((v / GRID_CELL) as usize).min(GRID_N - 1)
}

#[wasm_bindgen]
pub struct Game {
    kingdoms: Vec<Kingdom>,
    troops: Vec<TroopDef>,
    units: Vec<Unit>,
    slashes: Vec<Slash>,
    grid: Vec<Vec<usize>>, // unit indices per cell
    buf: Vec<f64>,         // shared with JavaScript: UNIT_STRIDE floats per unit
    over: bool,
    winner: Option<usize>,
    rng: Rng,
}

#[wasm_bindgen]
impl Game {
    /// Builds a game from the raw kingdom and troop JSON arrays.
    #[wasm_bindgen(constructor)]
    pub fn new(kingdoms_json: &str, troops_json: &str, seed: f64) -> Result<Game, JsValue> {
        let troops: Vec<TroopDef> = serde_json::from_str(troops_json).map_err(to_js)?;
        let defs: Vec<KingdomDef> = serde_json::from_str(kingdoms_json).map_err(to_js)?;
        let mut rng = Rng(seed as u64);

        let mut kingdoms = Vec::with_capacity(defs.len());
        for def in defs {
            if def.roster.is_empty() {
                return Err(JsValue::from_str(&format!("kingdom {} has an empty roster", def.id)));
            }
            let mut roster = Vec::with_capacity(def.roster.len());
            for entry in &def.roster {
                let idx = troops
                    .iter()
                    .position(|t| t.id == entry.troop)
                    .ok_or_else(|| {
                        JsValue::from_str(&format!("kingdom {} uses unknown troop {}", def.id, entry.troop))
                    })?;
                roster.push((idx, entry.weight));
            }
            let pop_growth = POP_GROWTH_MIN + rng.unit() * (POP_GROWTH_MAX - POP_GROWTH_MIN);
            kingdoms.push(Kingdom {
                gold: def.start_gold,
                hp: def.capital_hp,
                timer: 0.0,
                alive: true,
                population: START_POPULATION,
                per_capita: START_PER_CAPITA,
                pop_growth,
                tier: Tier::Middle,
                allies: Vec::new(),
                roster,
                def,
            });
        }

        let mut game = Game {
            kingdoms,
            troops,
            units: Vec::new(),
            slashes: Vec::new(),
            grid: vec![Vec::new(); GRID_N * GRID_N],
            buf: Vec::new(),
            over: false,
            winner: None,
            rng,
        };
        game.assign_tiers();
        Ok(game)
    }

    /// Advances the simulation by `dt` seconds.
    pub fn step(&mut self, dt: f64) {
        if self.over {
            return;
        }

        for ki in 0..self.kingdoms.len() {
            if !self.kingdoms[ki].alive {
                continue;
            }
            self.update_economy(ki, dt);
            let fire = {
                let k = &mut self.kingdoms[ki];
                k.timer += dt;
                if k.timer >= k.def.spawn_interval {
                    k.timer = 0.0;
                    true
                } else {
                    false
                }
            };
            if fire && self.units.len() < MAX_UNITS {
                self.spawn(ki);
            }
        }

        self.rebuild_grid();
        for ui in 0..self.units.len() {
            self.step_unit(ui, dt);
        }
        self.units.retain(|u| u.hp > 0.0);
        self.slashes.retain_mut(|s| {
            s.life -= dt;
            s.life > 0.0
        });

        for k in &mut self.kingdoms {
            if k.alive && k.hp <= 0.0 {
                k.alive = false;
                k.hp = 0.0;
            }
        }
        let alive: Vec<usize> = (0..self.kingdoms.len())
            .filter(|&i| self.kingdoms[i].alive)
            .collect();
        if alive.len() <= 1 {
            self.over = true;
            self.winner = alive.first().copied();
        }

        self.sync_buffer();
    }

    /// Number of live units. JavaScript reads that many entries from `unit_data_ptr`.
    pub fn unit_count(&self) -> usize {
        self.units.len()
    }

    /// Address of the shared unit buffer in WebAssembly memory. It holds
    /// UNIT_STRIDE floats per unit: x, y, hp, maxHp, radius, kingdom index.
    /// Re-read this after every `step`, since the buffer can move.
    pub fn unit_data_ptr(&self) -> usize {
        self.buf.as_ptr() as usize
    }

    /// Admin: spawn `count` troops of troop index `troop` at kingdom index `kingdom`.
    /// Ignores gold and the unit cap.
    pub fn admin_spawn(&mut self, kingdom: usize, troop: usize, count: u32) -> Result<(), JsValue> {
        if kingdom >= self.kingdoms.len() || troop >= self.troops.len() {
            return Err(JsValue::from_str("unknown kingdom or troop index"));
        }
        for _ in 0..count {
            self.place_unit(kingdom, troop);
        }
        self.sync_buffer();
        Ok(())
    }

    /// Admin: set one live value on a kingdom.
    /// Fields: "gold", "population", "hp", "perCapita".
    pub fn admin_set(&mut self, kingdom: usize, field: &str, value: f64) -> Result<(), JsValue> {
        let k = self
            .kingdoms
            .get_mut(kingdom)
            .ok_or_else(|| JsValue::from_str("unknown kingdom index"))?;
        match field {
            "gold" => k.gold = value,
            "population" => k.population = value,
            "hp" => k.hp = value,
            "perCapita" => k.per_capita = value,
            _ => return Err(JsValue::from_str(&format!("unknown field {field}"))),
        }
        Ok(())
    }

    /// Kingdoms, slashes, and the winner as JSON, for the HUD and renderer.
    /// Units are not included; read them through `unit_data_ptr`.
    pub fn snapshot(&self) -> String {
        // One pass over the units, instead of one pass per kingdom.
        let mut troop_counts = vec![0usize; self.kingdoms.len()];
        for u in &self.units {
            troop_counts[u.kid] += 1;
        }

        let kingdoms: Vec<_> = self
            .kingdoms
            .iter()
            .enumerate()
            .map(|(i, k)| {
                json!({
                    "id": k.def.id,
                    "name": k.def.name,
                    "color": k.def.color,
                    "capital": { "x": k.def.capital.x, "y": k.def.capital.y },
                    "capitalRadius": k.def.capital_radius,
                    "hp": k.hp,
                    "maxHp": k.def.capital_hp,
                    "gold": k.gold,
                    "population": k.population,
                    "perCapita": k.per_capita,
                    "tier": k.tier.name(),
                    "alive": k.alive,
                    "allies": k.allies.iter().map(|&a| self.kingdoms[a].def.name.clone()).collect::<Vec<_>>(),
                    "troops": troop_counts[i],
                })
            })
            .collect();

        let slashes: Vec<_> = self
            .slashes
            .iter()
            .map(|s| {
                json!({
                    "kingdom": s.kid,
                    "x1": s.x1,
                    "y1": s.y1,
                    "x2": s.x2,
                    "y2": s.y2,
                    "width": s.width,
                    "life": s.life,
                    "maxLife": SLASH_LIFE,
                })
            })
            .collect();

        json!({
            "over": self.over,
            "winner": self.winner,
            "kingdoms": kingdoms,
            "slashes": slashes,
        })
        .to_string()
    }
}

impl Game {
    // Pick one kingdom with the best education and healthcare and one with the worst.
    // Everything else stays in the middle tier. The worst kingdom forms an alliance
    // with a random middle kingdom for protection.
    fn assign_tiers(&mut self) {
        let n = self.kingdoms.len();
        let mut order: Vec<usize> = (0..n).collect();
        for i in (1..n).rev() {
            let j = ((self.rng.unit() * (i + 1) as f64) as usize).min(i);
            order.swap(i, j);
        }

        if n > 0 {
            self.kingdoms[order[0]].tier = Tier::Best;
        }
        if n > 1 {
            let poor = order[1];
            self.kingdoms[poor].tier = Tier::Worst;
            let growth = POOR_POP_GROWTH_MIN + self.rng.unit() * (POOR_POP_GROWTH_MAX - POOR_POP_GROWTH_MIN);
            self.kingdoms[poor].pop_growth = growth;

            let middles: Vec<usize> = (0..n)
                .filter(|&i| self.kingdoms[i].tier == Tier::Middle)
                .collect();
            if !middles.is_empty() {
                let pick = ((self.rng.unit() * middles.len() as f64) as usize).min(middles.len() - 1);
                let ally = middles[pick];
                self.kingdoms[poor].allies.push(ally);
                self.kingdoms[ally].allies.push(poor);
            }
        }
    }

    fn allied(&self, a: usize, b: usize) -> bool {
        self.kingdoms[a].allies.contains(&b)
    }

    fn update_economy(&mut self, ki: usize, dt: f64) {
        let k = &mut self.kingdoms[ki];
        k.population += k.pop_growth * dt;
        // Gold production = population x per-capita gold, per second
        k.gold += k.population * k.per_capita * dt;
        k.per_capita *= k.tier.per_capita_growth().powf(dt);
    }

    fn pick_troop(&mut self, ki: usize) -> usize {
        let roster = self.kingdoms[ki].roster.clone();
        let total: f64 = roster.iter().map(|&(_, w)| w).sum();
        let mut roll = self.rng.unit() * total;
        for &(idx, w) in &roster {
            roll -= w;
            if roll < 0.0 {
                return idx;
            }
        }
        roster[0].0
    }

    fn spawn(&mut self, ki: usize) {
        // Rare troops get a chance on every spawn, before the kingdom's roster.
        let rare: Vec<usize> = (0..self.troops.len())
            .filter(|&i| self.troops[i].spawn_odds > 0.0)
            .collect();
        let mut rare_pick = None;
        for i in rare {
            if self.rng.unit() < 1.0 / self.troops[i].spawn_odds {
                rare_pick = Some(i);
                break;
            }
        }
        let idx = match rare_pick {
            Some(i) => i,
            None => self.pick_troop(ki),
        };

        let cost = self.troops[idx].cost;
        if self.kingdoms[ki].gold < cost {
            return;
        }
        self.kingdoms[ki].gold -= cost;
        self.place_unit(ki, idx);
    }

    fn place_unit(&mut self, ki: usize, idx: usize) {
        let hp = self.troops[idx].hp;
        let angle = self.rng.unit() * std::f64::consts::TAU;
        let (cx, cy, ring) = {
            let k = &self.kingdoms[ki];
            (k.def.capital.x, k.def.capital.y, k.def.capital_radius + 1.0)
        };
        self.units.push(Unit {
            kid: ki,
            troop: idx,
            x: (cx + angle.cos() * ring).clamp(0.0, MAP_SIZE),
            y: (cy + angle.sin() * ring).clamp(0.0, MAP_SIZE),
            hp,
            max_hp: hp,
            cd: 0.0,
            swings: 0,
        });
    }

    /// Copies unit state into the shared buffer that JavaScript reads.
    fn sync_buffer(&mut self) {
        self.buf.clear();
        for u in &self.units {
            let t = &self.troops[u.troop];
            self.buf.extend_from_slice(&[u.x, u.y, u.hp, u.max_hp, t.radius, u.kid as f64]);
        }
    }

    /// Sorts live units into grid cells for fast neighbor lookups.
    fn rebuild_grid(&mut self) {
        for cell in &mut self.grid {
            cell.clear();
        }
        for (i, u) in self.units.iter().enumerate() {
            if u.hp > 0.0 {
                let idx = cell_coord(u.y) * GRID_N + cell_coord(u.x);
                self.grid[idx].push(i);
            }
        }
    }

    /// Nearest enemy unit within sight, using the 3x3 grid neighborhood.
    fn nearest_enemy_unit(&self, kid: usize, ux: f64, uy: f64) -> Option<usize> {
        let (cx, cy) = (cell_coord(ux), cell_coord(uy));
        let mut best = None;
        let mut best_d2 = SIGHT * SIGHT;
        for gy in cy.saturating_sub(1)..=(cy + 1).min(GRID_N - 1) {
            for gx in cx.saturating_sub(1)..=(cx + 1).min(GRID_N - 1) {
                for &oi in &self.grid[gy * GRID_N + gx] {
                    let o = &self.units[oi];
                    if o.kid == kid || o.hp <= 0.0 || self.allied(kid, o.kid) {
                        continue;
                    }
                    let d2 = (o.x - ux).powi(2) + (o.y - uy).powi(2);
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best = Some(oi);
                    }
                }
            }
        }
        best
    }

    /// Applies damage to a unit, unless its troop type parries the hit.
    fn damage_unit(&mut self, ti: usize, amount: f64) {
        let parry = self.troops[self.units[ti].troop].parry;
        if parry > 0.0 && self.rng.unit() < parry {
            return;
        }
        self.units[ti].hp -= amount;
    }

    fn nearest_enemy_capital(&self, kid: usize, x: f64, y: f64) -> Option<usize> {
        let mut best = None;
        let mut best_d = f64::INFINITY;
        for (i, k) in self.kingdoms.iter().enumerate() {
            if !k.alive || i == kid || self.allied(kid, i) {
                continue;
            }
            let d = (k.def.capital.x - x).hypot(k.def.capital.y - y);
            if d < best_d {
                best_d = d;
                best = Some(i);
            }
        }
        best
    }

    fn splash_damage(&mut self, kid: usize, ti: usize, radius: f64, amount: f64) {
        let (ax, ay) = (self.units[ti].x, self.units[ti].y);
        let (cx, cy) = (cell_coord(ax), cell_coord(ay));
        let mut hits = Vec::new();
        for gy in cy.saturating_sub(1)..=(cy + 1).min(GRID_N - 1) {
            for gx in cx.saturating_sub(1)..=(cx + 1).min(GRID_N - 1) {
                for &oi in &self.grid[gy * GRID_N + gx] {
                    if oi == ti {
                        continue;
                    }
                    let o = &self.units[oi];
                    if o.hp <= 0.0 || o.kid == kid || self.allied(kid, o.kid) {
                        continue;
                    }
                    if (o.x - ax).hypot(o.y - ay) <= radius {
                        hits.push(oi);
                    }
                }
            }
        }
        for oi in hits {
            self.damage_unit(oi, amount);
        }
    }

    /// Launches a slash from (ux, uy) toward (tx, ty). It kills up to `slash_kills`
    /// enemy troops in its beam (parries block a kill), and deals a fraction of max HP
    /// to any enemy capital it touches.
    fn fire_slash(&mut self, troop: usize, kid: usize, ux: f64, uy: f64, tx: f64, ty: f64) {
        let (len, width, kills, cap_frac) = {
            let t = &self.troops[troop];
            (t.slash_length, t.slash_width, t.slash_kills, t.slash_capital_fraction)
        };
        let (dx0, dy0) = (tx - ux, ty - uy);
        let norm = dx0.hypot(dy0);
        if norm <= 0.0 {
            return;
        }
        let (dx, dy) = (dx0 / norm, dy0 / norm);
        let half = width / 2.0;
        // Position along the beam, and distance from its center line.
        let project = |px: f64, py: f64| {
            let (rx, ry) = (px - ux, py - uy);
            (rx * dx + ry * dy, (-rx * dy + ry * dx).abs())
        };

        // Nearest enemy troops inside the beam, in order.
        let mut hits: Vec<(f64, usize)> = Vec::new();
        for (oi, o) in self.units.iter().enumerate() {
            if o.kid == kid || o.hp <= 0.0 || self.allied(kid, o.kid) {
                continue;
            }
            let (along, across) = project(o.x, o.y);
            if along >= 0.0 && along <= len && across <= half {
                hits.push((along, oi));
            }
        }
        hits.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

        // Kill them until the limit is reached. A parry saves that troop and doesn't count.
        let mut killed = 0;
        for &(_, oi) in &hits {
            if killed >= kills {
                break;
            }
            let parry = self.troops[self.units[oi].troop].parry;
            if parry > 0.0 && self.rng.unit() < parry {
                continue;
            }
            self.units[oi].hp = 0.0;
            killed += 1;
        }

        // Deal capital damage to enemy kingdoms the beam reaches.
        for c in 0..self.kingdoms.len() {
            if !self.kingdoms[c].alive || c == kid || self.allied(kid, c) {
                continue;
            }
            let cap = self.kingdoms[c].def.capital;
            let r = self.kingdoms[c].def.capital_radius;
            let (along, across) = project(cap.x, cap.y);
            if along >= -r && along <= len + r && across <= half + r {
                let max = self.kingdoms[c].def.capital_hp;
                self.kingdoms[c].hp -= cap_frac * max;
            }
        }

        self.slashes.push(Slash {
            kid,
            x1: ux,
            y1: uy,
            x2: ux + dx * len,
            y2: uy + dy * len,
            width,
            life: SLASH_LIFE,
        });
    }

    fn step_unit(&mut self, ui: usize, dt: f64) {
        let (kid, troop, ux, uy) = {
            let u = &mut self.units[ui];
            u.cd -= dt;
            (u.kid, u.troop, u.x, u.y)
        };
        let (range, speed, cooldown, damage, splash, sword, slash_after) = {
            let t = &self.troops[troop];
            (t.range, t.speed, t.cooldown, t.damage, t.splash, t.sword_fraction, t.slash_after)
        };

        // Prefer the nearest enemy unit in sight; otherwise march on the nearest enemy capital.
        let target = self.nearest_enemy_unit(kid, ux, uy);

        let (tx, ty, reach, cap) = match target {
            Some(ti) => {
                let o = &self.units[ti];
                (o.x, o.y, range, None)
            }
            None => match self.nearest_enemy_capital(kid, ux, uy) {
                None => return,
                Some(c) => {
                    let k = &self.kingdoms[c];
                    (k.def.capital.x, k.def.capital.y, range + k.def.capital_radius, Some(c))
                }
            },
        };

        let d = (tx - ux).hypot(ty - uy);
        if d > reach {
            let step = (speed * dt).min(d - reach);
            let u = &mut self.units[ui];
            u.x += (tx - ux) / d * step;
            u.y += (ty - uy) / d * step;
        } else if self.units[ui].cd <= 0.0 {
            self.units[ui].cd = cooldown;

            // Every `slash_after` swings, the troop launches a slash.
            let mut slash_now = false;
            if slash_after > 0 {
                let u = &mut self.units[ui];
                u.swings += 1;
                if u.swings >= slash_after {
                    u.swings = 0;
                    slash_now = true;
                }
            }

            match (cap, target) {
                (Some(c), _) => {
                    // Sword: 80% of the enemy capital's max HP.
                    let amount = if sword > 0.0 { sword * self.kingdoms[c].def.capital_hp } else { damage };
                    self.kingdoms[c].hp -= amount;
                }
                (None, Some(ti)) => {
                    // Sword: 80% of the enemy troop's max HP.
                    let amount = if sword > 0.0 { sword * self.units[ti].max_hp } else { damage };
                    self.damage_unit(ti, amount);
                    if splash > 0.0 {
                        self.splash_damage(kid, ti, splash, damage * 0.5);
                    }
                }
                (None, None) => {}
            }

            if slash_now {
                self.fire_slash(troop, kid, ux, uy, tx, ty);
            }
        }
    }
}
