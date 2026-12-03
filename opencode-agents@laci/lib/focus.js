// Keyboard focus for the tile row.
//
// The panel's shortcut puts the row into a keyboard focus mode: the applet takes
// the keyboard, a number appears over each session tile (the first nine, one per
// digit key), a digit opens that tile's conversation in the studio, and Escape
// lets go. The shortcut pressed again while the row is focused opens the
// leftmost conversation on screen that waits for a human - a green finish nobody
// has looked at yet, or a red block whose agent cannot go on without an answer -
// whichever the row puts first.
//
// The row is the ids of the tiles as they are drawn, left to right, including
// the two markers (the idle icon and the +N count) that frame no conversation.
// Pure: no Cinnamon, no actors - the test suite covers it directly.

const Tiles = imports.lib.tiles;

// A tile is chosen by a single digit key, so only nine tiles can be numbered. A
// row longer than that (tiles-max goes to 20) leaves the rest unnumbered rather
// than inventing a two-key chord.
var MAX_NUMBERS = 9;

// X11 key symbols, which are what Clutter reports for a key press: the top row's
// digits are ASCII '0'..'9', the keypad's are 0xffb0..0xffb9. Spelled out here
// so the module stays free of Clutter (and testable under plain gjs).
var DIGIT_ZERO = 0x30;
var DIGIT_NINE = 0x39;
var KEYPAD_ZERO = 0xffb0;
var KEYPAD_NINE = 0xffb9;

// The session ids in the row as drawn, left to right. The idle icon and the +N
// marker frame no conversation, so they are skipped and the numbers of the
// tiles after them close up.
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

// The number drawn over the tile at `index` (0-based), or 0 for a tile past the
// ninth: it gets no number, and no key selects it.
function numberForIndex(index) {
    let number = Math.floor(index) + 1;
    return number >= 1 && number <= MAX_NUMBERS ? number : 0;
}

// The digit a key symbol stands for, 0..9, or -1 for any other key. Both the top
// row and the keypad count; 0 is a digit even though no tile carries it, so the
// applet can swallow it instead of letting it fall through.
function numberFromSymbol(symbol) {
    if (symbol >= DIGIT_ZERO && symbol <= DIGIT_NINE) {
        return symbol - DIGIT_ZERO;
    }
    if (symbol >= KEYPAD_ZERO && symbol <= KEYPAD_NINE) {
        return symbol - KEYPAD_ZERO;
    }
    return -1;
}

// The tile a pressed number selects, or null. Numbers are 1-based, as they are
// drawn, and only the tiles that are on screen can be picked.
function idForNumber(order, number) {
    let wanted = Math.floor(number);
    if (!(wanted >= 1 && wanted <= MAX_NUMBERS)) {
        return null;
    }
    let ids = rowIds(order);
    return wanted <= ids.length ? ids[wanted - 1] : null;
}

// The first tile on screen in `state`. Null when the row has none.
function firstInState(order, entries, state) {
    let ids = rowIds(order);
    for (let i = 0; i < ids.length; i++) {
        let entry = Tiles.entryFor(ids[i], entries);
        if (entry && entry.state === state) {
            return ids[i];
        }
    }
    return null;
}

// The states that wait for a human: a green finish nobody has read yet, or a
// red block whose agent stopped for an answer.
var WAITING = ["blocked", "done"];

// The tile the shortcut opens when pressed again while the row is focused: the
// leftmost conversation that waits for a human. The row decides, not the state -
// a red block to the left of a green finish is the one that opens - so the tile
// is the first one the eye meets that wants attention. Null when nothing waits,
// which leaves the mode open.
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
