// Runs the bundled QuestList and Questify side by side, each in a context of its own as in the loader, against a
// stand-in for Discord's server and a clock the test moves. `node --test questlist/questify.test.mjs`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const [listCode, questifyCode] = await Promise.all(["questList", "questify"].map(name =>
    readFile(new URL(`../dist/plugins/${name}.js`, import.meta.url), "utf8")));
const BEGIN = Date.UTC(2026, 11, 27, 12);
const DAY = 86_400_000;

function quest(id, type, target, enrolled = false, progress = 0) {
    return {
        id,
        config: {
            starts_at: new Date(BEGIN - DAY).toISOString(),
            expires_at: new Date(BEGIN + Number(id) * DAY).toISOString(),
            application: { id: "1", name: `Game ${id}` },
            messages: { quest_name: `Game ${id} Quest`, game_title: `Game ${id}` },
            task_config_v2: { tasks: { [type]: { type, target } } },
            rewards_config: { rewards_expire_at: new Date(BEGIN + 30 * DAY).toISOString(), rewards: [{ type: 4, orb_quantity: 200 }] },
        },
        user_status: enrolled ? { quest_id: id, enrolled_at: new Date(BEGIN).toISOString(), progress: { [type]: { value: progress } } } : null,
    };
}

async function run(quests, { enabled = true, questify = {}, refuse = () => false } = {}) {
    let now = BEGIN, nextTimer = 1;
    const timers = new Map(), contexts = [], app = { posts: [], toasts: [], opened: [], modal: undefined };
    const schedule = repeat => (fn, delay = 0, ...args) => (timers.set(nextTimer, { at: now + delay, fn, args, every: repeat ? Math.max(1, delay) : 0 }), nextTimer++);
    const clear = id => void timers.delete(id);
    const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    app.advance = async ms => {
        const end = now + ms;
        await flush();
        for (;;) {
            const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
            if (!due) break;
            const [id, timer] = due;
            now = Math.max(now, timer.at);
            if (timer.every) timer.at = now + timer.every;
            else timers.delete(id);
            timer.fn(...timer.args);
            await flush();
        }
        now = end;
    };
    class Clock extends Date {
        constructor(...args) { super(...args.length ? args : [now]); }
        static now() { return now; }
    }
    const emit = (event, data) => {
        for (const context of contexts) {
            const copy = JSON.parse(JSON.stringify(data));
            context.plugin.gateway?.[event]?.(copy);
            for (const handler of context.listeners.get(event) ?? []) handler(copy);
        }
    };
    const server = quests;
    const post = async ({ url, body }) => {
        const [, , id, what] = url.split("/");
        app.posts.push(`${what} ${id}${body?.terminal ? " terminal" : ""}`);
        await Promise.resolve();
        if (refuse(what, id)) throw new Error("made-up refusal");
        const found = server.find(quest => quest.id === id);
        const [[type, { target }]] = Object.entries(found.config.task_config_v2.tasks);
        const status = found.user_status ??= { quest_id: id, progress: {} };
        if (what === "enroll") status.enrolled_at = new Clock().toISOString();
        else if (!body.terminal) {
            const before = status.progress[type]?.value ?? 0;
            const value = Math.min(target, what === "video-progress" ? body.timestamp : status.beat ? before + 20 : before);
            status.beat = true;
            status.progress[type] = { value };
            if (value >= target) status.completed_at = new Clock().toISOString();
        }
        setTimer(() => emit("QUESTS_USER_STATUS_UPDATE", { user_status: status }), 0);
        return { body: structuredClone(status) };
    };
    const setTimer = schedule(false);
    const Settings = { plugins: { Questify: undefined } };

    function load(code, name) {
        const context = { listeners: new Map(), plugin: undefined };
        const equicord = {
            OptionType: { BOOLEAN: "boolean" },
            definePlugin: plugin => context.plugin = plugin,
            definePluginSettings: def => {
                const store = Object.fromEntries(Object.entries(def).map(([key, option]) => [key, option.default]));
                if (name === "Questify") Object.assign(store, { questButtonDisplay: "never", notifyOnQuestComplete: false }, questify, { enabled });
                if (name === "Questify") Settings.plugins.Questify = store;
                return { def, store };
            },
            Settings,
            SettingsStore: { addPrefixChangeListener() { }, removePrefixChangeListener() { } },
            gateway: {
                before() { }, beforeSend() { }, onSend() { }, send() { }, dispatch() { },
                on(event, handler) {
                    const set = context.listeners.get(event) ?? new Set();
                    context.listeners.set(event, set.add(handler));
                    return () => set.delete(handler);
                },
            },
            RestAPI: { get: async () => ({ body: { quests: structuredClone(server) } }), post },
            stores: { me: () => ({ premium_type: 0 }) },
            log: { info() { }, warn() { }, error() { } },
            native: {
                questList: message => void setTimer(() => emit("equicord:questlist", message), 0),
                openExternal: url => app.opened.push(url),
                showToast: text => app.toasts.push(text),
            },
            ui: {
                contextMenus: new Proxy({}, { get: () => () => () => { } }),
                serverList: { add: (_, meta) => (app.button = meta, () => { }), update() { }, remove() { }, list() { }, openMenu() { } },
                overlay: { viewport: () => ({ width: 1280, height: 720 }), draw() { } },
                modals: { open: options => (app.modal = { ...options }, { native: true, update: next => Object.assign(app.modal, next), close() { } }), alert() { }, confirm() { } },
            },
        };
        const deep = new Proxy(() => deep, { get: (_, key) => key === "then" || typeof key === "symbol" ? undefined : deep });
        runInNewContext(code, {
            equicord: new Proxy(equicord, { get: (target, key) => target[key] ?? deep }),
            fetch: async () => ({ ok: false }), URL, Date: Clock, console,
            setTimeout: schedule(false), setInterval: schedule(true), clearTimeout: clear, clearInterval: clear,
        });
        contexts.push(context);
        return context.plugin;
    }

    const list = load(listCode, "QuestList");
    app.questify = load(questifyCode, "Questify");
    app.store = Settings.plugins.Questify;
    list.start();
    if (enabled) app.questify.start();
    await app.advance(100);
    app.button.onClick();
    await app.advance(100);

    const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
    app.nodes = id => nodes(app.modal.body).filter(node => node.type === "scroll")[0].children
        .find(row => nodes(row).some(node => node.text === `Game ${id}`));
    /** The words on a quest's button. */
    app.words = id => {
        const all = nodes(app.nodes(id));
        const button = all.find(node => node.type === "button");
        return button ? button.label : all.find(node => node.action?.startsWith("stop:")).children[0].children[0].text;
    };
    app.color = id => nodes(app.nodes(id)).find(node => node.action === `stop:${id}`)?.children?.[0]?.background;
    app.fill = id => nodes(app.nodes(id)).find(node => node.height === 4 && node.flexGrow !== undefined)?.flexGrow;
    app.click = async id => {
        const found = nodes(app.nodes(id)).find(node => /^(start|stop|accept|open):/.test(node.action ?? ""));
        app.modal.onAction(found.action);
        await app.advance(50);
    };
    app.count = text => app.posts.filter(post => post === text).length;
    return app;
}

test("a new video quest is accepted and completed with one click", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 33)]);
    assert.equal(app.words("1"), "Complete (00:33)");
    await app.click("1");
    assert.deepEqual(app.posts, ["enroll 1", "video-progress 1"]);
    assert.equal(app.words("1"), "Completing (00:32)");
    assert.equal(app.color("1"), "#f0b232");
    const seen = [];
    for (let i = 0; i < 5; i++) {
        await app.advance(1000);
        seen.push(app.words("1"));
    }
    assert.deepEqual(seen, [32, 31, 30, 29, 28].map(left => `Completing (00:${left})`));
    assert(app.fill("1") > 10);
    await app.advance(30_000);
    assert.equal(app.words("1"), "Claim");
    assert.equal(app.count("enroll 1"), 1);
    assert(app.toasts.some(text => text.startsWith("Questify: completed")));
    await app.click("1");
    assert.deepEqual(app.opened, ["discord://-/quest-home#1"]);
});

test("a running quest stops with a click and resumes from where it was", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 60)]);
    await app.click("1");
    await app.advance(15_000);
    await app.click("1");
    const sent = app.count("video-progress 1");
    assert.equal(app.words("1"), "Resume (00:39)");
    await app.advance(30_000);
    assert.equal(app.count("video-progress 1"), sent);
    await app.click("1");
    assert.match(app.words("1"), /^Completing \(00:3\d\)$/);
    await app.advance(45_000);
    assert.equal(app.words("1"), "Claim");
});

test("an accepted quest says Complete without progress and Resume with it", async () => {
    const app = await run([quest("1", "PLAY_ON_DESKTOP", 900, true), quest("2", "PLAY_ON_DESKTOP", 900, true, 300)]);
    assert.equal(app.words("1"), "Complete (15:00)");
    assert.equal(app.words("2"), "Resume (10:00)");
    await app.click("2");
    assert.deepEqual(app.posts, ["heartbeat 2"]);
    await app.click("2");
    assert.deepEqual(app.posts, ["heartbeat 2", "heartbeat 2 terminal"]);
});

test("quests wait in line, one at a time, and leave the line with a click", async () => {
    const app = await run(["1", "2", "3", "4"].map(id => quest(id, "WATCH_VIDEO", 30)));
    for (const id of ["1", "2", "3", "4"]) await app.click(id);
    assert.deepEqual(["2", "3", "4"].map(app.words), ["Queued (1)", "Queued (2)", "Queued (3)"]);
    await app.click("2");
    assert.equal(app.words("2"), "Complete (00:30)");
    assert.deepEqual(["3", "4"].map(app.words), ["Queued (1)", "Queued (2)"]);
    await app.advance(32_000);
    assert.equal(app.words("1"), "Claim");
    assert.match(app.words("3"), /^Completing/);
    assert.equal(app.words("4"), "Queued (1)");
    assert.equal(app.count("video-progress 4"), 0);
    await app.click("3");
    assert.match(app.words("3"), /^Resume/);
    assert.match(app.words("4"), /^Completing/);
});

test("ignoring a quest stops it and keeps Questify away from it", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 60, true), quest("2", "WATCH_VIDEO", 60)]);
    await app.click("1");
    await app.advance(3000);
    assert.match(app.words("1"), /^Completing/);
    app.modal.onAction("ignore:1");
    await app.advance(60_000);
    const sent = app.posts.length;
    await app.advance(60_000);
    assert.equal(app.posts.length, sent);
    assert.deepEqual([...app.store.ignoredQuestIDs.questIDs], ["1"]);
    app.modal.onAction("unignore:1");
    await app.advance(1000);
    assert.match(app.words("1"), /^(Complete|Resume)/);
});

test("with simultaneous completion every quest runs at once", async () => {
    const app = await run(["1", "2"].map(id => quest(id, "WATCH_VIDEO", 30)), { questify: { autoCompleteQuestsSimultaneously: true } });
    await app.click("1");
    await app.click("2");
    assert.match(app.words("1"), /^Completing/);
    assert.match(app.words("2"), /^Completing/);
});

test("a quest Discord does not accept says so and gets its button back", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 30)], { refuse: what => what === "enroll" });
    await app.click("1");
    assert.equal(app.words("1"), "Complete (00:30)");
    assert.deepEqual(app.posts, ["enroll 1"]);
    assert.match(app.toasts[0], /did not accept/);
});

test("a report Discord refuses stops the quest, says so and lets the next one start", async () => {
    let refused = false;
    const app = await run(["1", "2"].map(id => quest(id, "WATCH_VIDEO", 60)), { refuse: (what, id) => refused && what === "video-progress" && id === "1" });
    await app.click("1");
    await app.click("2");
    refused = true;
    await app.advance(9000);
    assert.match(app.words("1"), /^Resume/);
    assert.match(app.words("2"), /^Completing/);
    assert(app.toasts.some(text => text.includes("auto-complete failed")));
});

test("quests Questify cannot complete keep their buttons", async () => {
    const app = await run([quest("1", "STREAM_ON_DESKTOP", 900), quest("2", "ACHIEVEMENT_IN_GAME", 1, true)]);
    assert.equal(app.words("1"), "Accept");
    assert.equal(app.words("2"), "Continue");
});

test("with Questify off nothing changes and nothing turns it on", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 30), quest("2", "WATCH_VIDEO", 30, true)], { enabled: false });
    assert.equal(app.words("1"), "Accept");
    assert.equal(app.words("2"), "Continue");
    await app.click("1");
    await app.advance(10_000);
    assert.deepEqual(app.posts, ["enroll 1"]);
    assert.equal(app.store.enabled, false);
});

test("turning Questify off while a quest runs brings the usual buttons back", async () => {
    const app = await run([quest("1", "WATCH_VIDEO", 60)]);
    await app.click("1");
    app.store.enabled = false;
    app.questify.stop();
    await app.advance(100);
    assert.equal(app.words("1"), "Continue");
    const sent = app.posts.length;
    await app.advance(20_000);
    assert.equal(app.posts.length, sent);
});
