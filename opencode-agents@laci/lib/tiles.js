// Works out how the panel tile row changes between two polls, so the applet can
// animate only what actually appeared or disappeared instead of rebuilding the
// whole row (a rebuild would restart every animation).
//
// The row is described as a list of ids. Sessions use their session id; the two
// non-session tiles use reserved ids so they animate like everything else:
//
//   IDLE     - shown when nothing is running
//   OVERFLOW - shown when more sessions run than the tile limit allows
//
// Pure: no Cinnamon, no actor - the test suite covers it directly.

var IDLE = "\u0000idle";
var OVERFLOW = "\u0000overflow";

// previous: ids currently in the row ([] on the first run)
// entries: the displayed entries, most interesting first, each with an `id`
// maxTiles: how many sessions fit in the row
function plan(previous, entries, maxTiles) {
    let limit = Math.max(1, maxTiles);
    let list = entries || [];
    let shown = list.slice(0, limit);
    let order = shown.map(function (entry) { return entry.id; });

    if (shown.length === 0) {
        order.push(IDLE);
    } else if (list.length > shown.length) {
        order.push(OVERFLOW);
    }

    let before = previous || [];
    let added = order.filter(function (id) { return before.indexOf(id) < 0; });
    let removed = before.filter(function (id) { return order.indexOf(id) < 0; });

    return {
        order: order,
        added: added,
        removed: removed,
        overflow: Math.max(0, list.length - shown.length),
        idle: shown.length === 0,
    };
}

// Keeps a tile whose fill is ending in the row while the colour retracts, so
// the read-status transition reads like the studio's sidebar: the fill sweeps
// away in place instead of the whole tile leaving at once. A held tile is
// returned as an idle entry at its own position, so the row does not reflow
// under the sweep; the applet drops it once the sweep finishes.
//
// previous: ids currently in the row ([] on the first run)
// entries: the displayed entries, most interesting first, each with an `id`
// filled: { id: true } for tiles whose fill is on or already retracting
// held: { id: true } - filled in with the ids that are being held
function hold(previous, entries, filled, held) {
    let list = entries || [];
    let result = list.slice();
    let present = {};
    for (let i = 0; i < list.length; i++) {
        present[list[i].id] = true;
    }
    let before = previous || [];
    for (let i = 0; i < before.length; i++) {
        let id = before[i];
        if (present[id] || isMarker(id) || !filled || !filled[id]) {
            continue;
        }
        if (held) {
            held[id] = true;
        }
        result.splice(Math.min(i, result.length), 0, { id: id, state: "idle" });
        present[id] = true;
    }
    return result;
}

// How far each tile that stays in the row moves left when tiles leave it, so
// the applet can slide the rest of the row after them while the leaving tiles
// are still occupying their slots. `previous` is the row as drawn, `removed`
// maps a leaving id to the width it frees (its own width plus the row spacing)
// and `order` is the new row. A tile moves by everything that left before it;
// one that was already ahead of every removal does not move at all. Pure, so
// the test suite covers it directly.
function shifts(previous, order, removed) {
    let before = previous || [];
    let gone = removed || {};
    let stays = {};
    for (let i = 0; i < (order || []).length; i++) {
        stays[order[i]] = true;
    }
    let result = {};
    let freed = 0;
    for (let i = 0; i < before.length; i++) {
        let id = before[i];
        if (gone[id] !== undefined) {
            freed += gone[id];
            continue;
        }
        if (stays[id] && freed > 0) {
            result[id] = freed;
        }
    }
    return result;
}

// Reserved id for a session slot, or null when the id is a real session.
function isMarker(id) {
    return id === IDLE || id === OVERFLOW;
}

// Spreads a horizontal budget over the widths a row of tiles would like to
// have. Every tile gets at most its desire, and the slack a short tile leaves
// is handed to the greedy ones, so a row of brief projects does not starve the
// one long conversation that could use the room. Only when the budget cannot
// cover every desire does a tile fall short of it - which is exactly where its
// text starts to ellipsize. Pure, so the test suite covers it directly.
function fitWidths(desires, budget) {
    let list = desires || [];
    let count = list.length;
    let widths = new Array(count);
    if (count === 0) {
        return widths;
    }

    let wants = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
        let want = Math.max(0, list[i] || 0);
        wants.push(want);
        total += want;
    }

    let room = Math.max(0, budget);
    if (room >= total) {
        for (let i = 0; i < count; i++) {
            widths[i] = wants[i];
        }
        return widths;
    }

    // Water-filling: whoever fits under the current equal share takes their
    // desire and steps out; the rest split what is left, which lifts the share
    // for the ones still in. Repeat until the remaining wants are all larger
    // than the share they get.
    let undecided = [];
    for (let i = 0; i < count; i++) {
        undecided.push(i);
    }
    let remaining = room;
    while (undecided.length > 0) {
        let share = remaining / undecided.length;
        let settled = [];
        let rest = [];
        for (let k = 0; k < undecided.length; k++) {
            let i = undecided[k];
            (wants[i] <= share ? settled : rest).push(i);
        }
        if (settled.length === 0) {
            for (let k = 0; k < rest.length; k++) {
                widths[rest[k]] = share;
            }
            break;
        }
        for (let k = 0; k < settled.length; k++) {
            widths[settled[k]] = wants[settled[k]];
            remaining -= wants[settled[k]];
        }
        undecided = rest;
    }
    return widths;
}

// What the tile for an id should look like - used to notice that a kept tile
// needs its texts or bar refreshed.
function entryFor(id, entries) {
    if (isMarker(id)) {
        return null;
    }
    for (let i = 0; i < (entries || []).length; i++) {
        if (entries[i].id === id) {
            return entries[i];
        }
    }
    return null;
}

// The session tile a press on the applet's own border belongs to, or null.
//
// The tile row leaves a few pixels of themed padding around itself and a small
// gap between two tiles. A click there is meant for a tile, so the closest one
// takes it - on either side of the row, and either side of a gap. A marker (the
// idle icon, the +N count) frames no conversation, though: a press that is
// closest to one belongs to the applet and opens the menu, the marker's own
// border included. A press on a session tile answers with that tile, although
// the tile's own handler should have claimed it before the applet sees it.
//
// rects: [{ id, x, y, width, height, marker }] in stage coordinates
// point: [x, y] in the same coordinates (the press's)
function atBorder(rects, point) {
    let list = rects || [];
    let x = point ? point[0] : 0;
    let y = point ? point[1] : 0;
    let nearest = null;
    let nearestDistance = Infinity;
    for (let i = 0; i < list.length; i++) {
        let rect = list[i];
        let dx = Math.max(rect.x - x, 0, x - (rect.x + rect.width));
        let dy = Math.max(rect.y - y, 0, y - (rect.y + rect.height));
        let distance = dx * dx + dy * dy;
        if (distance < nearestDistance) {
            nearest = rect;
            nearestDistance = distance;
        }
    }
    return nearest && !nearest.marker ? nearest.id : null;
}
