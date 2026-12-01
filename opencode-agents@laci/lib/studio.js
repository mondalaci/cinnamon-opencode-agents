// The panel's side of the jump to the opencode project studio.
//
// A tile is one conversation, so clicking it should land on that conversation
// instead of on an empty studio. Two things make that happen:
//
//   - a studio that is already running answers on its loopback endpoint:
//     `/focus?session=…` raises the window and opens the conversation (see
//     electron/status-server.cjs in the studio);
//   - one that is not running yet reads KPS_OPEN_SESSION when it starts, so the
//     click can launch it straight onto the conversation.
//
// A studio too old to know `/focus` simply focuses its window when it is
// launched again; the conversation is then a menu click away.
//
// Pure: no Cinnamon, no Soup - the test suite covers it directly.

const GLib = imports.gi.GLib;

var DEFAULT_ENDPOINT = "http://127.0.0.1:45998";
var SESSION_ENV = "KPS_OPEN_SESSION";

// Session ids are `ses_` followed by URL-safe characters. Nothing else is a
// session, so nothing else is pasted into a URL or handed to the studio.
var SESSION_ID = /^ses_[A-Za-z0-9_-]+$/;

function isSessionID(id) {
    return typeof id === "string" && SESSION_ID.test(id);
}

// The configured endpoint without its trailing slashes, so the paths below
// concatenate cleanly. An empty setting means the studio's fixed port.
function endpoint(value) {
    let text = typeof value === "string" ? value.trim() : "";
    if (!text) {
        return DEFAULT_ENDPOINT;
    }
    return text.replace(/\/+$/, "");
}

// The loopback URL a running studio answers on.
function focusUrl(value, sessionID) {
    return endpoint(value) + "/focus?session=" + encodeURIComponent(sessionID);
}

// The argv that starts the studio on a conversation: the configured launch
// command, with the session in its environment. Empty when no command is set,
// which means "only talk to a studio that is already running".
function launchArgv(command, sessionID) {
    let line = typeof command === "string" ? command.trim() : "";
    if (!line) {
        return [];
    }
    let argv = null;
    try {
        [, argv] = GLib.shell_parse_argv(line);
    } catch (e) {
        return [];
    }
    if (!argv || argv.length === 0) {
        return [];
    }
    return ["env", SESSION_ENV + "=" + sessionID].concat(argv);
}
