# Ballkingdom

A 2D kingdom battle game. Kingdoms and troops are plain JSON files, so you can add new ones without touching code.

Play it: https://robloxscripter-1.github.io/Ballkingdom/

## Project layout

```
Ballkingdom/
├── index.html        The page: canvas and HUD only
├── Kingdoms/         One JSON file per kingdom
├── Troops/           One JSON file per troop type
├── Script/
│   ├── game.js       Rendering, input, and game loop
│   ├── admin.js      Admin console and panel
│   └── build_index.py  Rebuilds the index.json files
├── rust/             The simulation core (economy, tiers, alliances, combat), built to WebAssembly
└── .github/workflows/pages.yml   Builds and deploys the site
```

Each folder has one job. The game logic lives in `rust/`, the content lives in `Kingdoms/` and `Troops/`, and the browser code only draws it.

## Add a kingdom or troop

1. Drop a `.json` file into `Kingdoms/` or `Troops/`.
2. Run `python Script/build_index.py` from the repo root. This registers the new file.
3. Commit, or refresh the page locally.

A kingdom's `roster` can only reference troop ids that exist in `Troops/`.

### Troop example (`Troops/knight.json`)

```json
{
  "id": "knight",
  "name": "Knight Ball",
  "cost": 30,
  "hp": 80,
  "damage": 9,
  "range": 1,
  "speed": 2.8,
  "cooldown": 1.0,
  "radius": 0.6
}
```

`splash` is optional. Set it on a troop (like the catapult) to damage nearby enemies.

### Kingdom example (`Kingdoms/ember.json`)

```json
{
  "id": "ember",
  "name": "Ember",
  "color": "#e4572e",
  "capital": { "x": 15, "y": 15 },
  "capitalHp": 800,
  "capitalRadius": 2,
  "startGold": 60,
  "spawnInterval": 1.5,
  "roster": [
    { "troop": "soldier", "weight": 5 },
    { "troop": "archer", "weight": 3 }
  ]
}
```

`weight` sets how often each troop type is picked when the kingdom spawns.

## Run locally

Two steps, because the simulation has to be built first:

```
wasm-pack build rust --target web --release --out-dir ../pkg
python -m http.server 8000
```

Then open http://localhost:8000. You need Rust and `wasm-pack` installed for the first command. You can skip local testing entirely, since the deploy workflow does the same build on every push.

## Admin console

Open the browser console (F12) and run:

```
REQUEST("ADMIN")
ADMIN.ui("true")          // show the admin panel
ADMIN.ui("false")         // hide it
ADMIN.list()              // list kingdoms and troops
ADMIN.spawn("ember", "knight", 10)
ADMIN.set("ember", "gold", 1e12)   // also: population, hp, perCapita
ADMIN.kingdom("ember", { startGold: 5000 })   // edit, then the game restarts
ADMIN.troop("knight", { cost: 1 })
ADMIN.restart()
```

Edits last until you reload the page. They aren't saved to the JSON files.

## Controls

Drag to pan. Scroll the wheel to zoom. The map starts zoomed out to fit your screen.
