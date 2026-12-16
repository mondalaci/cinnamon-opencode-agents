// Polls every discovered opencode v2 server and merges the answers into one
// model.
//
// Per server the sweep is:
//   GET /api/project?archived=true         -> project names (cached with a TTL)
//   GET /api/session/active                -> the sessions a turn runs for now
//   GET /api/debug/location                -> the materialized project directories
//   GET /api/permission/request?location[directory]=<dir>  -> who waits for a human
//   GET /api/form?location[directory]=<dir>                -> ... and who asks a question
//   GET /api/session/<id>                  -> title/agent/model/cost for those ids
//
// The session list is deliberately *not* swept: `/api/session/active` is the
// only authoritative answer to "is it working right now", and a pending
// request is per-location, so the loaded locations are what has to be read for
// one. That keeps a poll to a handful of requests whatever the project count.
//
// The monitor reports the live world only (blocked or working). Whether a
// session that has just finished shows as "done" is the panel's business - see
// lib/state.js.

const GLib = imports.gi.GLib;

const OpencodeClient = imports.lib.client.OpencodeClient;
const Discovery = imports.lib.discovery;

function now() {
    return Date.now();
}

/**
 * How long a first-seen finish waits before the panel calls it a green tile.
 *
 * A routine push ends with a viewed marker posted by the quiet-push plug-in,
 * and that mark races the poll that first names the finish. A finish already
 * on screen is settled by its own fresh read; only the first appearance needs
 * this pause, and a second is far longer than the plug-in's git check.
 */
const QUIET_FINISH_SETTLE_MS = 1000;

/** Resolve after `ms`, on the main loop. */
function sleep(ms) {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function emptyModel() {
    return { at: 0, servers: [], sessions: [], active: 0, blocked: 0, working: 0, done: 0, errors: [] };
}

// Run `worker` over `items` with at most `limit` in flight, preserving order.
async function mapLimit(items, limit, worker) {
    let results = new Array(items.length);
    let next = 0;
    let workers = [];
    let count = Math.max(1, Math.min(limit, items.length));
    for (let i = 0; i < count; i++) {
        workers.push((async function () {
            while (true) {
                let index = next++;
                if (index >= items.length) {
                    return;
                }
                results[index] = await worker(items[index], index);
            }
        })());
    }
    await Promise.all(workers);
    return results;
}

// "permission: bash" - the short reason a session is blocked, for the menu.
// A question is just a question.
function blockedReason(entry) {
    if (entry.kind === "question") {
        return "question";
    }
    return "permission: " + (entry.action || "approval");
}

function blockedDetail(entry) {
    if (entry.kind === "question") {
        return entry.title || null;
    }
    if (entry.message) {
        return entry.message;
    }
    if (entry.resources && entry.resources.length) {
        return entry.resources.join(", ");
    }
    return entry.action || null;
}

var Monitor = class Monitor {
    // options: { intervalSeconds, metadataTtlSeconds, maxLocations,
    //            discoverOptions, onUpdate, onError, log, watchdogSeconds }
    constructor(options) {
        let opts = options || {};
        this.intervalMs = Math.max(500, (opts.intervalSeconds || 2) * 1000);
        // The poll timer is checked by a second, slower timer: Cinnamon's shell
        // can silently drop a GSource whose callback GJS has to run during a
        // garbage-collection sweep (it logs "The offending callback was
        // SourceFunc()"), and without a check the panel just stops updating for
        // the rest of the session. Three intervals is enough to notice one lost
        // tick without spending anything noticeable.
        this.watchdogMs = opts.watchdogSeconds === undefined
            ? Math.max(1000, this.intervalMs * 3)
            : Math.max(1000, opts.watchdogSeconds * 1000);
        this.metadataTtlMs = (opts.metadataTtlSeconds === undefined ? 30 : opts.metadataTtlSeconds) * 1000;
        this.maxLocations = opts.maxLocations || 12;
        this.discoverOptions = opts.discoverOptions || {};
        this.onUpdate = opts.onUpdate || function () {};
        this.onError = opts.onError || function () {};
        this.log = opts.log || function () {};

        this._timer = 0;
        this._watchdog = 0;
        this._rearms = 0;
        this._busy = false;
        this._stopped = true;
        this._servers = [];
        this._projectCache = {};
        this._sessionCache = {};
        // Per server, the unread finishes the last sweep reported as a green
        // tile. They are re-read until the server says somebody has seen them,
        // even after they stop being their project's newest conversation. See
        // _scanServer.
        this._tracked = {};
        // A session's title is filled in by the server shortly after it starts,
        // so a record that arrived without one is re-read on the next poll
        // rather than trusted for the whole metadata TTL.
        this._titlelessTtlMs = Math.max(1000, this.intervalMs);
        this._model = emptyModel();
    }

    get running() {
        return !this._stopped;
    }

    get model() {
        return this._model;
    }

    start() {
        if (!this._stopped) {
            return;
        }
        this._stopped = false;
        this.refresh();
        this._armPoll();
        this._armWatchdog();
    }

    stop() {
        this._stopped = true;
        this._disarm("_timer");
        this._disarm("_watchdog");
    }

    // ---- the poll loop -------------------------------------------------
    //
    // Both timers watch each other. A source the shell has taken away can be
    // noticed only by a source that is still running, so whichever of the two
    // survives a lost tick arms a fresh copy of the other - and of itself, if
    // the id it remembers is the one that went missing.

    _armPoll() {
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.intervalMs, () => {
            if (this._stopped) {
                return GLib.SOURCE_REMOVE;
            }
            this.refresh();
            this._ensureTimers("a poll");
            return GLib.SOURCE_CONTINUE;
        });
    }

    _armWatchdog() {
        this._watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.watchdogMs, () => {
            if (this._stopped) {
                return GLib.SOURCE_REMOVE;
            }
            this._ensureTimers("the watchdog");
            return GLib.SOURCE_CONTINUE;
        });
    }

    _ensureTimers(who) {
        if (!this._isArmed(this._timer)) {
            this._armPoll();
            this._rearms++;
            this.log("opencode-agents: the poll timer was lost to " + who +
                " check; re-armed (" + this.intervalMs + " ms)");
            // The tick that went missing is not coming, so do not wait for the
            // next one to pick the change up.
            this.refresh();
        }
        if (!this._isArmed(this._watchdog)) {
            this._armWatchdog();
            this.log("opencode-agents: the watchdog timer was lost to " + who + " check; re-armed");
        }
    }

    // Whether an id still names a live source in the shell's main context. A
    // source that GJS dropped is gone from there; an id that cannot be checked
    // is trusted, because arming a second timer is worse than one late poll.
    _isArmed(id) {
        if (!id) {
            return false;
        }
        try {
            return GLib.MainContext.default().find_source_by_id(id) !== null;
        } catch (e) {
            return true;
        }
    }

    _disarm(slot) {
        let id = this[slot];
        if (!id) {
            return;
        }
        this[slot] = 0;
        try {
            GLib.source_remove(id);
        } catch (e) {
            // the shell took it already
        }
    }

    // Force a sweep, ignoring the interval. Resolves with the model.
    async refresh() {
        if (this._stopped || this._busy) {
            return this._model;
        }
        this._busy = true;
        try {
            let servers = Discovery.discover(this.discoverOptions);
            this._servers = servers;
            let results = await mapLimit(servers, 4, (server) => this._scanServer(server));
            this._pruneCaches();
            this._model = this._buildModel(servers, results);
            this.onUpdate(this._model);
            return this._model;
        } catch (e) {
            this.onError(e);
            return this._model;
        } finally {
            this._busy = false;
        }
    }

    // Drop the per-session info that has not been asked for in a long while, so
    // a panel left running for days does not grow a cache without bound.
    _pruneCaches() {        let cutoff = now() - Math.max(this.metadataTtlMs * 10, 60000);
        for (let key in this._sessionCache) {
            if (this._sessionCache[key].at < cutoff) {
                delete this._sessionCache[key];
            }
        }
    }

    // Tell the server this conversation's finish has been looked at, so every
    // other client (the studio, the TUI) drops its own green dot for it too.
    // Best effort: the panel has already acknowledged it locally.
    async view(session) {
        if (!session || !session.id || !session.idle) {
            return false;
        }
        let server = null;
        for (let i = 0; i < this._servers.length; i++) {
            if (this._servers[i].id === session.serverId) {
                server = this._servers[i];
                break;
            }
        }
        if (!server) {
            return false;
        }
        try {
            await new OpencodeClient(server).viewSession(session.id, session.idle);
            // The cached copy still says "unviewed"; forget it so the next poll
            // asks the server again rather than trusting the stale record.
            delete this._sessionCache[server.id + "|" + session.id];
            return true;
        } catch (e) {
            this.log("opencode-agents: " + server.id + " could not mark " + session.id + " viewed: " + e.message);
            return false;
        }
    }

    // The known projects of a server, cached for a while: the list is
    // machine-wide and changes rarely, while the status poll runs every tick.
    async _projects(client, server) {
        let cached = this._projectCache[server.id];
        if (cached && now() - cached.at < this.metadataTtlMs) {
            return cached;
        }
        let list = await client.projects();
        let names = {};
        let count = 0;
        for (let i = 0; i < list.length; i++) {
            let project = list[i];
            if (!project || !project.canonical || project.time && project.time.archived) {
                continue;
            }
            count++;
            if (project.name) {
                names[project.canonical] = project.name;
            }
        }
        let entry = { at: now(), names: names, count: count };
        this._projectCache[server.id] = entry;
        return entry;
    }

    // Session info for an id, refreshed when it is stale. One id at a time:
    // the panel only ever asks about the handful of sessions that are live.
    // A record without a title is already stale: the server names a
    // conversation a moment after it starts, so the title would otherwise be
    // pinned to the session id for the whole metadata TTL. `fresh` bypasses
    // the cache for a conversation whose `viewed` marker is the point of the
    // read - a cached record would keep the panel's green tile up for a whole
    // TTL after somebody read the finish elsewhere.
    async _session(client, server, id, fresh) {
        let key = server.id + "|" + id;
        let cached = this._sessionCache[key];
        if (cached && !fresh) {
            let ttl = cached.info && cached.info.title ? this.metadataTtlMs : this._titlelessTtlMs;
            if (now() - cached.at < ttl) {
                return cached.info;
            }
        }
        let info = null;
        try {
            info = await client.session(id);
        } catch (e) {
            this.log("opencode-agents: " + server.id + " session " + id + " failed: " + e.message);
        }
        this._sessionCache[key] = { at: now(), info: info };
        return info;
    }

    // The pending permissions and questions of one project directory.
    async _blocked(client, server, directory) {
        let blocked = {};
        let results = await mapLimit(["permissions", "forms"], 2, async (kind) => {
            try {
                return { kind: kind, list: kind === "permissions" ? await client.permissions(directory) : await client.forms(directory) };
            } catch (e) {
                this.log("opencode-agents: " + server.id + " " + kind + " for " + directory + " failed: " + e.message);
                return { kind: kind, list: [], failed: true };
            }
        });
        for (let i = 0; i < results.length; i++) {
            let kind = results[i].kind;
            let list = results[i].list;
            for (let j = 0; j < list.length; j++) {
                let request = list[j];
                if (!request || !request.sessionID) {
                    continue;
                }
                let entry = kind === "permissions"
                    ? { kind: "permission", action: request.action, resources: request.resources, message: request.message, id: request.id }
                    : { kind: "question", title: request.title, id: request.id };
                entry.directory = directory;
                // A permission beats a question for the same session: it is the
                // one that stopped the tool call.
                if (!blocked[request.sessionID] || kind === "permissions") {
                    blocked[request.sessionID] = entry;
                }
            }
        }
        return blocked;
    }

    async _scanServer(server) {
        let client = new OpencodeClient(server);
        let result = {
            server: server,
            ok: false,
            error: null,
            sessions: [],
            projectCount: 0,
        };

        let projects = { names: {}, count: 0 };
        try {
            projects = await this._projects(client, server);
        } catch (e) {
            this.log("opencode-agents: " + server.id + " /api/project failed: " + e.message);
        }
        result.projectCount = projects.count;

        // The active read is the reachability probe as well as the status: a v2
        // server always answers it, so a failure means the server is down or
        // refuses the credentials.
        let active = {};
        try {
            active = await client.activeSessions();
        } catch (e) {
            result.error = e.message;
            return result;
        }

        let locations = [];
        try {
            locations = (await client.locations()).slice(0, this.maxLocations);
        } catch (e) {
            // A server too old for the debug endpoint still reports its own
            // directory.
            this.log("opencode-agents: " + server.id + " /api/debug/location failed: " + e.message);
        }
        if (locations.length === 0 && server.cwd) {
            locations = [server.cwd];
        }

        // Who waits for a human, by session. A subagent asks in a session of its
        // own, so the request is merged here like any other and the assembly
        // below is what dresses only a root conversation in it.
        let blockedBySession = {};
        let blockedCount = 0;
        let locationResults = await mapLimit(locations, 4, (directory) => this._blocked(client, server, directory));
        for (let i = 0; i < locationResults.length; i++) {
            let blocked = locationResults[i];
            for (let id in blocked) {
                if (!blockedBySession[id] || blocked[id].kind === "permission") {
                    blockedBySession[id] = blocked[id];
                }
            }
        }

        let ids = {};
        let order = [];
        for (let id in active) {
            if (!ids[id]) {
                ids[id] = true;
                order.push(id);
            }
        }
        for (let id in blockedBySession) {
            if (!ids[id]) {
                ids[id] = true;
                order.push(id);
            }
        }

        // The newest root conversation of every project - the row the studio's
        // dot belongs to - whether or not anybody has read it. A finish nobody
        // has read is a green tile; one that has been read is reported as plain
        // idle, which is what stops the panel inventing a green tile for a
        // conversation the studio already shows grey. The list is ordered by
        // activity, so the first entry seen for a directory is that project's
        // newest conversation.
        let doneIds = {};
        let seenIds = {};
        let known = {};
        let tracked = this._tracked[server.id] || {};
        try {
            let roots = await client.sessions({ limit: 200, order: "desc", rootsOnly: true });
            for (let i = 0; i < roots.length; i++) {
                let info = roots[i];
                if (!info || !info.id || ids[info.id]) {
                    continue;
                }
                let directory = info.location && info.location.directory;
                if (directory) {
                    if (known[directory]) {
                        continue;
                    }
                    known[directory] = true;
                }
                let time = info.time || {};
                if (!time.idle) {
                    continue;
                }
                // "Seen" is the server's own marker: a viewer posts the idle
                // transition it looked at, and time.viewed records it. Nothing
                // else can tell a finish somebody has read from one they have
                // not - it is what the studio's dot means too.
                if (time.viewed && time.viewed >= time.idle) {
                    seenIds[info.id] = info;
                } else {
                    doneIds[info.id] = info;
                }
                ids[info.id] = true;
                order.push(info.id);
            }
        } catch (e) {
            this.log("opencode-agents: " + server.id + " recent session list failed: " + e.message);
        }

        // A finish is not a tile the moment the roots list names it. A routine
        // push ends with the quiet-push plug-in posting the server's viewed
        // marker, and that mark races the poll that first sees the finish -
        // what the roots list read a moment ago still says "unviewed". Give
        // the mark a beat and read the newcomers again before drawing them; a
        // tile already on screen is settled by its own fresh read below.
        let newcomers = [];
        for (let id in doneIds) {
            if (!tracked[id]) {
                newcomers.push(id);
            }
        }
        if (newcomers.length) {
            await sleep(QUIET_FINISH_SETTLE_MS);
            if (this._stopped) {
                return result;
            }
            let settled = await mapLimit(newcomers, 6, (id) => this._session(client, server, id, true));
            for (let i = 0; i < newcomers.length; i++) {
                let id = newcomers[i];
                let info = settled[i];
                let time = info && info.time ? info.time : {};
                if (!info || !time.idle) {
                    delete doneIds[id];
                } else if (time.viewed && time.viewed >= time.idle) {
                    delete doneIds[id];
                    seenIds[id] = info;
                } else {
                    doneIds[id] = info;
                }
            }
        }

        // An unread finish the panel is already showing as a green tile has to
        // be followed until somebody reads it, even after it stops being its
        // project's newest conversation. Otherwise a finish that is displaced
        // from that slot (a suspended conversation's `updated` moves ahead,
        // another conversation starts in the project) simply stops being
        // reported: the panel's fallback keeps its green tile, and a view
        // posted from the studio - or the web chat - can never reach it. These
        // are read fresh, because the `viewed` marker is exactly what settles
        // them. Only a `done` session is tracked: a running or blocked one is
        // re-reported by the active/blocked sweep while it lasts, and its
        // finish reaches the root list at the moment it happens.
        let trackedFresh = {};
        for (let id in tracked) {
            if (!ids[id]) {
                ids[id] = true;
                order.push(id);
                trackedFresh[id] = true;
            }
        }

        let infos = await mapLimit(order, 6, (id) => doneIds[id] || this._session(client, server, id, trackedFresh[id]));
        // Settle the tracked ones: still finished and unread keeps the green
        // tile, read turns it into the plain idle row the panel drops, and a
        // 404 leaves no done flag either, so the tile goes as well.
        for (let i = 0; i < order.length; i++) {
            let id = order[i];
            if (!trackedFresh[id]) {
                continue;
            }
            let info = infos[i];
            let time = info && info.time ? info.time : {};
            if (info && time.idle) {
                if (time.viewed && time.viewed >= time.idle) {
                    seenIds[id] = info;
                } else {
                    doneIds[id] = info;
                }
            }
        }

        let nextTracked = {};
        for (let i = 0; i < order.length; i++) {
            let id = order[i];
            let info = infos[i];
            // A subagent's session is a conversation of its own, marked with the
            // `parentID` of the turn that spawned it, and `/api/session/active`
            // lists it beside its parent exactly like one a human started. The
            // panel is about the conversations a human starts, so a child gets no
            // tile of its own - neither its sweep, nor the red of a permission it
            // is waiting on, which is answered in its parent's turn anyway.
            if (info && info.parentID) {
                continue;
            }
            let blocked = blockedBySession[id] || null;
            let done = !!doneIds[id];
            let running = !!active[id];
            if (blocked) {
                blockedCount++;
            }
            result.sessions.push(this._buildSession(id, {
                active: running,
                blocked: blocked,
                done: done,
                seen: !!seenIds[id],
                info: info,
                server: server,
                projects: projects.names,
            }));
            if (done) {
                nextTracked[id] = true;
            }
        }
        this._tracked[server.id] = nextTracked;

        result.blockedCount = blockedCount;
        result.ok = true;
        return result;
    }

    _buildSession(id, ctx) {
        let info = ctx.info;
        let blocked = ctx.blocked;
        let directory = (info && info.location && info.location.directory) || (blocked && blocked.directory) || ctx.server.cwd || null;
        let project = null;
        if (directory) {
            project = ctx.projects[directory] || null;
            if (!project) {
                project = directory.split("/").filter(function (part) { return part.length > 0; }).pop() || directory;
            }
        }
        let model = info && info.model ? (info.model.id || info.model.modelID || null) : null;
        return {
            id: id,
            title: info && info.title ? info.title : id,
            project: project,
            directory: directory,
            agent: info && info.agent ? info.agent : null,
            model: model,
            status: ctx.active ? "running" : "idle",
            blocked: !!blocked,
            done: !!ctx.done,
            // Finished and already read: reported so the panel knows the
            // conversation is not news, never shown as a green tile of its own.
            seen: !!ctx.seen,
            blockedReason: blocked ? blockedReason(blocked) : null,
            blockedDetail: blocked ? blockedDetail(blocked) : null,
            cost: info && typeof info.cost === "number" ? info.cost : null,
            tokens: info && info.tokens ? info.tokens : null,
            created: info && info.time ? info.time.created : null,
            updated: info && info.time ? info.time.updated : null,
            // The idle transition this conversation is sitting on, and whether
            // somebody has already looked at it.
            idle: info && info.time ? info.time.idle : null,
            viewed: info && info.time ? info.time.viewed : null,
            serverId: ctx.server.id,
            serverLabel: Discovery.label(ctx.server),
            serverSource: ctx.server.source,
        };
    }

    _buildModel(servers, results) {
        // One row per session id: two servers can both know about a session
        // (a restarted service, a hand-started twin), and the panel should not
        // list it twice. A blocked report beats a running one.
        let byId = {};
        let order = [];
        let serverModels = [];
        let errors = [];

        for (let i = 0; i < results.length; i++) {
            let result = results[i];
            let server = result.server;
            serverModels.push({
                id: server.id,
                host: server.host,
                port: server.port,
                source: server.source,
                pid: server.pid,
                ok: result.ok,
                error: result.error,
                projectCount: result.projectCount,
                activeCount: result.sessions.length,
                blockedCount: result.blockedCount || 0,
            });
            if (result.error) {
                errors.push(server.id + ": " + result.error);
            }
            for (let s = 0; s < result.sessions.length; s++) {
                let session = result.sessions[s];
                let existing = byId[session.id];
                if (!existing) {
                    byId[session.id] = session;
                    order.push(session.id);
                    continue;
                }
                // A blocked report wins over a running one.
                let preferred = session.blocked && !existing.blocked ? session : existing;
                let other = preferred === session ? existing : session;
                preferred.reportedBy = (preferred.reportedBy || [preferred.serverId]).concat(other.reportedBy || [other.serverId]);
                byId[session.id] = preferred;
            }
        }

        let sessions = [];
        let blocked = 0;
        let working = 0;
        let done = 0;
        for (let i = 0; i < order.length; i++) {
            let session = byId[order[i]];
            if (session.blocked) {
                blocked++;
            } else if (session.done) {
                done++;
            } else if (session.status === "running") {
                working++;
            }
            sessions.push(session);
        }

        // Most interesting first: a session waiting for a human, then working,
        // then a finish nobody has read, then the quiet ones, then newest.
        let rank = function (session) {
            if (session.blocked) {
                return 0;
            }
            if (session.status === "running") {
                return 1;
            }
            return session.done ? 2 : 3;
        };
        sessions.sort(function (a, b) {
            let ra = rank(a);
            let rb = rank(b);
            if (ra !== rb) {
                return ra - rb;
            }
            return (b.updated || 0) - (a.updated || 0);
        });

        // Keep every server's own tally in step with what the menu shows. Only
        // the live sessions count as active; a finished one is its own thing.
        for (let i = 0; i < serverModels.length; i++) {
            serverModels[i].activeCount = sessions.filter(function (session) {
                return session.serverId === serverModels[i].id && (session.blocked || session.status === "running");
            }).length;
        }

        return {
            at: now(),
            servers: serverModels,
            sessions: sessions,
            active: blocked + working,
            blocked: blocked,
            working: working,
            done: done,
            errors: errors,
        };
    }
};
