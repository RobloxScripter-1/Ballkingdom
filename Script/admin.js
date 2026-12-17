// Admin console and panel.
// Open the browser console (F12) and run:  REQUEST("ADMIN")
// Then use ADMIN.ui("true") to show the panel, or ADMIN.ui("false") to hide it.
//
// Note: JavaScript numbers are 64-bit floats. They stay exact up to 2^53
// (about 9 quadrillion), beyond that they lose precision, and past about 1.8e308 they become Infinity.

const PANEL_CSS = `
#admin-panel {
  position: fixed; top: 10px; right: 10px; width: 260px; max-width: 90vw;
  background: rgba(11, 15, 30, 0.95); border: 2px solid #f2c14e; border-radius: 10px;
  padding: 10px; color: #f5f1e6; font: 13px/1.4 "Nunito", system-ui, sans-serif;
  z-index: 10; display: none;
}
#admin-panel.open { display: block; }
#admin-panel.minimized > :not(.ap-head) { display: none; }
#admin-panel .ap-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
#admin-panel .ap-head strong { font: 18px "Lilita One", cursive; color: #f2c14e; }
#admin-panel .ap-head .ap-buttons { display: flex; gap: 4px; }
#admin-panel button {
  background: #f2c14e; color: #0b0f1e; border: 0; border-radius: 6px;
  padding: 4px 10px; font-weight: 800; cursor: pointer;
}
#admin-panel .ap-head button[data-act="minimize"] { padding: 2px 8px; font-size: 14px; }
#admin-panel fieldset { border: 1px solid #2c3558; border-radius: 8px; margin: 6px 0; padding: 6px; }
#admin-panel legend { padding: 0 4px; }
#admin-panel label { display: block; margin: 4px 0; }
#admin-panel select, #admin-panel input {
  width: 100%; box-sizing: border-box; background: #1d2440; color: #f5f1e6;
  border: 1px solid #2c3558; border-radius: 6px; padding: 3px;
}
#admin-panel .ap-log { margin-top: 6px; min-height: 1.4em; font-size: 12px; opacity: 0.9; }
#admin-panel .ap-log.error { color: #ff6b6b; }
`;

const PANEL_HTML = `
  <div class="ap-head">
    <strong>ADMIN</strong>
    <span class="ap-buttons">
      <button data-act="minimize" title="Minimize">−</button>
      <button data-act="close">Close</button>
    </span>
  </div>
  <label>Kingdom <select data-k></select></label>
  <fieldset>
    <legend>Spawn troops</legend>
    <label>Troop <select data-t></select></label>
    <label>Count <input type="number" min="1" value="10" data-count></label>
    <button data-act="spawn">Spawn</button>
  </fieldset>
  <fieldset>
    <legend>Set value</legend>
    <label>Field
      <select data-field>
        <option value="gold">gold</option>
        <option value="population">population</option>
        <option value="hp">hp</option>
        <option value="perCapita">perCapita</option>
      </select>
    </label>
    <label>Value <input data-value value="1000000"></label>
    <button data-act="set">Set</button>
  </fieldset>
  <button data-act="restart">Restart game</button>
  <div class="ap-log" data-log></div>
`;

function parseFlag(v) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  throw new Error('ui() takes "true" or "false"');
}

/**
 * Creates the admin console. `host` connects it to the game:
 *   sim()        -> the current Rust Game instance
 *   kingdoms()   -> the kingdom definitions array (mutable)
 *   troops()     -> the troop definitions array (mutable)
 *   restart()    -> rebuilds the game from the current definitions (throws on bad data)
 *   refresh()    -> re-reads the state after an admin change
 */
export function createAdmin(host) {
  let panel = null;

  const indexOfDef = (list, id, what) => {
    const i = list.findIndex(d => d.id === id);
    if (i < 0) throw new Error(`no ${what} with id "${id}"`);
    return i;
  };

  const editDef = (list, index, patch) => {
    const backup = list[index];
    list[index] = { ...backup, ...patch, id: backup.id };
    try {
      host.restart();
    } catch (err) {
      list[index] = backup;
      throw err;
    }
    return `updated ${backup.id}; game restarted with the new definitions`;
  };

  // ---- Panel ------------------------------------------------------------

  function populate(select, items) {
    select.replaceChildren(...items.map(item => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name ? `${item.name} (${item.id})` : item.id;
      return option;
    }));
  }

  function buildPanel() {
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    document.head.appendChild(style);

    const el = document.createElement('div');
    el.id = 'admin-panel';
    el.innerHTML = PANEL_HTML;
    document.body.appendChild(el);

    const $ = sel => el.querySelector(sel);
    const log = (msg, isError = false) => {
      const box = $('[data-log]');
      box.textContent = msg;
      box.classList.toggle('error', isError);
    };
    const run = fn => {
      try {
        log(fn());
      } catch (err) {
        log(err.message, true);
      }
    };

    el.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) return;
      switch (button.dataset.act) {
        case 'minimize': {
          const minimized = el.classList.toggle('minimized');
          button.textContent = minimized ? '+' : '−';
          button.title = minimized ? 'Expand' : 'Minimize';
          break;
        }
        case 'close':
          hidePanel();
          break;
        case 'spawn':
          run(() => ADMIN.spawn($('[data-k]').value, $('[data-t]').value, Number($('[data-count]').value)));
          break;
        case 'set':
          run(() => ADMIN.set($('[data-k]').value, $('[data-field]').value, $('[data-value]').value));
          break;
        case 'restart':
          run(() => ADMIN.restart());
          break;
      }
    });
    return el;
  }

  function showPanel() {
    panel = panel ?? buildPanel();
    populate(panel.querySelector('[data-k]'), host.kingdoms());
    populate(panel.querySelector('[data-t]'), host.troops());
    panel.classList.add('open');
  }

  function hidePanel() {
    panel?.classList.remove('open');
  }

  // ---- Console API --------------------------------------------------------

  const ADMIN = {
    list() {
      console.table(host.kingdoms().map(k => ({ id: k.id, name: k.name, startGold: k.startGold, spawnInterval: k.spawnInterval })));
      console.table(host.troops().map(t => ({ id: t.id, cost: t.cost, hp: t.hp, damage: t.damage, range: t.range })));
    },

    spawn(kingdomId, troopId, count = 1) {
      host.sim().admin_spawn(
        indexOfDef(host.kingdoms(), kingdomId, 'kingdom'),
        indexOfDef(host.troops(), troopId, 'troop'),
        Number(count),
      );
      host.refresh();
      return `spawned ${count} ${troopId} for ${kingdomId}`;
    },

    // field: "gold", "population", "hp", or "perCapita"
    set(kingdomId, field, value) {
      host.sim().admin_set(indexOfDef(host.kingdoms(), kingdomId, 'kingdom'), field, Number(value));
      host.refresh();
      return `${kingdomId}.${field} = ${value}`;
    },

    // Changes take effect when the game restarts, which happens automatically.
    kingdom(id, patch) {
      return editDef(host.kingdoms(), indexOfDef(host.kingdoms(), id, 'kingdom'), patch);
    },

    troop(id, patch) {
      return editDef(host.troops(), indexOfDef(host.troops(), id, 'troop'), patch);
    },

    restart() {
      host.restart();
      host.refresh();
      return 'game restarted';
    },

    // ADMIN.ui("true") shows the panel, ADMIN.ui("false") hides it.
    ui(flag) {
      const on = parseFlag(flag);
      if (on) showPanel();
      else hidePanel();
      return `admin panel ${on ? 'shown' : 'hidden'}`;
    },
  };

  window.REQUEST = function (name) {
    if (name !== 'ADMIN') throw new Error(`unknown request "${name}"`);
    window.ADMIN = ADMIN;
    console.log('Admin enabled. Try: ADMIN.ui("true"), ADMIN.list(), ADMIN.spawn("ember", "knight", 10), ADMIN.set("ember", "gold", 1e12)');
    return ADMIN;
  };

  return ADMIN;
}
