// The keyboard shortcut for the tile row.
//
// The panel's shortcut opens the leftmost conversation on screen that waits for
// a human - a green finish nobody has looked at yet, or a red block whose agent
// cannot go on without an answer - whichever the row puts first. Nothing is
// focused or modal, and no keys are taken from the rest of the desktop.
//
// The row is the ids of the tiles as they are drawn, left to right, including
// the two markers (the idle icon and the +N count) that frame no conversation.
// Pure: no Cinnamon, no actors - the test suite covers it directly.

const Tiles = imports.lib.tiles;

// The session ids in the row as drawn, left to right. The idle icon and the +N
// marker frame no conversation, so they are skipped.
function rowIds(order) {
    let ids = [];
    let list = order || [];
    for (let i = 0; i < list.length; i++) {
        if (!Tiles.isMarker(list[i])) {
            ids.push(list[i]);
        }
    }
    return ids;
}

// The states that wait for a human: a green finish nobody has read yet, or a
// red block whose agent stopped for an answer.
var WAITING = ["blocked", "done"];

// The leftmost conversation that waits for a human. The row decides, not the
// state - a red block to the left of a green finish is the one that opens - so
// the tile is the first one the eye meets that wants attention. Null when
// nothing waits, which leaves the shortcut with nothing to open.
function firstWaiting(order, entries) {
    let ids = rowIds(order);
    for (let i = 0; i < ids.length; i++) {
        let entry = Tiles.entryFor(ids[i], entries);
        if (entry && WAITING.indexOf(entry.state) >= 0) {
            return ids[i];
        }
    }
    return null;
}
