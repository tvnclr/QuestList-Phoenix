// Runs the bundled plugin against a stand-in for the loader. `node questlist/test.mjs`, after the plugins are bundled.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const code = await readFile(new URL("../dist/plugins/questList.js", import.meta.url), "utf8");
const HOUR = 3_600_000;
const at = offset => new Date(Date.now() + offset).toISOString();
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

export function quest(id, title, status, { ends = 48 * HOUR, reward = { orb_quantity: 1700, premium_orb_quantity: 2000 }, value = 0 } = {}) {
    return {
        id,
        config: {
            expires_at: at(ends),
            application: { name: title },
            assets: { game_tile_dark: "tile.png" },
            messages: { quest_name: `${title} Quest`, game_title: title, game_publisher: "Made Up Games" },
            task_config_v2: { tasks: { PLAY_ON_DESKTOP: { type: "PLAY_ON_DESKTOP", target: 900 } } },
            rewards_config: { rewards_expire_at: at(ends + 240 * HOUR), rewards: [reward] },
        },
        user_status: status && { quest_id: id, progress: { PLAY_ON_DESKTOP: { value, event_name: "PLAY_ON_DESKTOP" } }, ...status },
    };
}

export const QUESTS = [
    quest("1", "Expired Game", null, { ends: -HOUR }),
    quest("2", "Claimed Game", { enrolled_at: at(-9 * HOUR), completed_at: at(-8 * HOUR), claimed_at: at(-7 * HOUR) }),
    quest("3", "New Later", null, { ends: 72 * HOUR }),
    quest("4", "Pokémon Sooner", null, { ends: 24 * HOUR }),
    quest("5", "Running Game", { enrolled_at: at(-HOUR) }, { value: 450 }),
    quest("6", "Finished Game", { enrolled_at: at(-HOUR), completed_at: at(0) }, { reward: { messages: { name: "Avatar Decoration" } } }),
    quest("7", "Ignored Game", null),
];

export function start({ quests = QUESTS, get, post, questify, native = true, open, settings } = {}) {
    const app = { modal: undefined, closes: 0, button: undefined, calls: [], opened: [], toasts: [], timers: new Set() };
    const Settings = { plugins: { Questify: questify ?? {} } };
    app.settings = Settings.plugins;
    const equicord = {
        OptionType: { BOOLEAN: "boolean" },
        definePlugin: plugin => app.plugin = plugin,
        definePluginSettings: def => ({ def, store: Object.fromEntries(Object.entries(def).map(([key, option]) => [key, settings?.[key] ?? option.default])) }),
        Settings,
        SettingsStore: { addPrefixChangeListener() { }, removePrefixChangeListener() { } },
        RestAPI: {
            get: get ?? (async () => ({ body: { quests: structuredClone(quests) } })),
            post: async request => (app.calls.push(request), post ? post(request) : { body: { quest_id: "4", enrolled_at: at(0) } }),
        },
        stores: { me: () => ({ premium_type: 0 }) },
        log: { info() { }, warn() { }, error() { } },
        native: { openExternal: url => app.opened.push(url), showToast: text => app.toasts.push(text), questListOpen: open },
        ui: {
            serverList: {
                add: (_, meta) => (app.button = meta, () => app.button = undefined),
                update: (_, meta) => Object.assign(app.button, meta),
                remove() { }, list() { }, openMenu: (_, items) => app.menu = items(),
            },
            overlay: { viewport: () => ({ width: 1280, height: 720 }), draw() { } },
            modals: {
                open(options) {
                    // Like the loader: the window before it is told, a little later, that it closed.
                    const before = app.known;
                    if (before) setTimeout(() => before.onClose(), 5);
                    const modal = app.known = app.modal = { ...options };
                    return {
                        native,
                        update: next => Object.assign(modal, next),
                        // Phoenix closes a little later, and takes whatever window is there then.
                        close() {
                            if (app.known !== modal) return;
                            app.closes++;
                            setTimeout(() => app.known = app.modal = undefined, 5);
                        },
                    };
                },
                alert: (title, body) => app.alert = body,
                confirm() { },
            },
        },
    };
    const deep = new Proxy(() => deep, { get: (_, key) => key === "then" || typeof key === "symbol" ? undefined : deep });
    runInNewContext(code, {
        equicord: new Proxy(equicord, { get: (target, key) => target[key] ?? deep }),
        fetch: async url => ({ ok: url.includes("/assets/quests/") }),
        setTimeout: (...args) => (args[0] = setTimeout(...args), app.timers.add(args[0]), args[0]),
        setInterval: (...args) => (args[0] = setInterval(...args), app.timers.add(args[0]), args[0]),
        clearTimeout, clearInterval, console,
    });
    app.stop = () => (app.plugin.stop(), app.timers.forEach(clearInterval));
    app.plugin.start();
    return app;
}

const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
const all = (app, type) => nodes(app.modal.body).filter(node => node.type === type);
const list = app => all(app, "scroll")[0].children;
const titles = app => list(app).map(row => nodes(row).find(node => node.type === "text")?.text);
const texts = app => all(app, "text").map(node => node.text);

test("rows go from claimable to expired, the sooner deadline first", async () => {
    const app = start({ questify: { enabled: true, ignoredQuestIDs: { questIDs: ["7"] } } });
    await settle();
    app.button.onClick();
    await settle();
    assert.deepEqual(titles(app), ["Finished Game", "Running Game", "Pokémon Sooner", "New Later", "Claimed Game", "Ignored Game", "Expired Game"]);
    assert.equal(app.button.questList, "4");
    assert(texts(app).includes("Play · 15 min · 50% · ends in 2 days"));
    assert(texts(app).includes("1,700 Orbs"));
    assert(texts(app).includes("Avatar Decoration"));
    assert.equal(all(app, "image")[0].src, "https://cdn.discordapp.com/assets/quests/6/tile.png");
    app.stop();
});

test("a quest is ignored and brought back in the list, without turning Questify on", async () => {
    const app = start();
    app.button.onClick();
    await settle();
    assert.equal(app.button.questList, "5");
    app.modal.onAction("ignore:4");
    assert.deepEqual(structuredClone(app.settings.Questify), { ignoredQuestIDs: { questIDs: ["4"] } });
    assert.equal(app.button.questList, "4");
    assert.equal(titles(app).indexOf("Pokémon Sooner"), titles(app).length - 2);
    const actions = () => nodes(app.modal.body).map(node => node.action).filter(action => /ignore:/.test(action ?? ""));
    assert.deepEqual(actions(), ["ignore:6", "ignore:5", "ignore:3", "ignore:7", "unignore:4"].sort((a, b) => actions().indexOf(a) - actions().indexOf(b)));
    app.modal.onAction("unignore:4");
    assert.deepEqual([...app.settings.Questify.ignoredQuestIDs.questIDs], []);
    assert.equal(app.button.questList, "5");
    app.stop();
});

test("the search ignores accents and also finds hidden claimed quests", async () => {
    const app = start();
    app.button.onClick();
    await settle();
    app.modal.onAction("search", "POKEMON made");
    assert.deepEqual(titles(app), ["Pokémon Sooner"]);
    app.modal.onAction("claimed");
    app.modal.onAction("search", "claimed");
    assert.deepEqual(titles(app), ["Claimed Game"]);
    app.modal.onAction("search", "");
    assert(!titles(app).includes("Claimed Game"));
    app.modal.onAction("search", "zzz");
    assert(texts(app).includes("No quest found"));
    app.stop();
});

test("accepting a quest asks Discord once and moves it to in progress", async () => {
    const app = start();
    app.button.onClick();
    await settle();
    app.modal.onAction("accept:4");
    app.modal.onAction("accept:4");
    await settle();
    assert.equal(app.calls.length, 1);
    assert.equal(app.calls[0].url, "/quests/4/enroll");
    assert(all(app, "button").some(button => button.id === "action-4" && button.label === "Continue"));
    app.stop();
});

test("progress from the gateway fills the bar without another request", async () => {
    const app = start();
    app.button.onClick();
    await new Promise(resolve => setTimeout(resolve, 1500));
    const fill = () => nodes(app.modal.body).find(node => node.height === 4 && node.flexGrow !== undefined).flexGrow;
    assert.equal(fill(), 50);
    app.plugin.gateway.QUESTS_USER_STATUS_UPDATE({ user_status: { quest_id: "5", progress: { PLAY_ON_DESKTOP: { value: 675 } } } });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(fill(), 75);
    app.stop();
});

test("a failed load offers another try and the next one recovers", async () => {
    let fail = true;
    const app = start({ get: async () => { if (fail) throw new Error("made-up failure"); return { body: { quests: QUESTS } }; } });
    app.button.onClick();
    await settle();
    assert(texts(app).includes("made-up failure"));
    fail = false;
    app.modal.onAction("refresh");
    await settle();
    assert.equal(titles(app).length, 7);
    app.stop();
});

test("a row opens its quest on Discord's Quests page and closes the list", async () => {
    const app = start();
    app.button.onClick();
    await settle();
    app.modal.onAction("open:6");
    assert.deepEqual(app.opened, ["discord://-/quest-home#6"]);
    await settle();
    assert.equal(app.modal, undefined);
    app.button.onClick();
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(app.modal.title, "Quests");
    app.stop();
});

const DONE = reward => quest("8", "Done Game", { enrolled_at: at(-HOUR), completed_at: at(-HOUR) }, { reward: { type: 3, messages: { name: "Deco" }, ...reward } });
const claimButton = app => all(app, "button").find(button => button.id === "action-8");
async function openList(options) {
    const app = start({ quests: [DONE(), ...QUESTS.slice(0, 2)], ...options });
    app.button.onClick();
    await settle();
    return app;
}

test("Claim opens the quest on Discord's page and asks Discord for nothing", async () => {
    const pages = [];
    const app = await openList({ open: id => (pages.push(id), true) });
    assert.equal(claimButton(app).label, "Claim");
    app.modal.onAction(claimButton(app).action);
    await settle();
    assert.deepEqual(app.calls, []);
    assert.deepEqual(pages, ["8"]);
    // Claimed there, Discord says so.
    app.plugin.gateway.QUESTS_USER_STATUS_UPDATE({ user_status: { quest_id: "8", claimed_at: at(0) } });
    assert.equal(app.button.questList, "");
    app.stop();
});

async function claimInList(options) {
    const pages = [];
    const app = await openList({ settings: { claimInList: true }, open: id => (pages.push(id), true), ...options });
    app.modal.onAction(claimButton(app).action);
    return { app, pages };
}

test("with the option on, Claim gets the reward in the list with one request", async () => {
    let answer;
    const { app, pages } = await claimInList({ post: () => new Promise(resolve => answer = resolve) });
    app.modal.onAction("claim:8");
    await settle();
    assert.equal(claimButton(app).label, "Claiming…");
    assert(claimButton(app).disabled);
    assert.deepEqual(structuredClone(app.calls), [{ url: "/quests/8/claim-reward", body: { platform: 0, location: 11 } }]);
    answer({ body: { claimed_at: at(0), entitlements: [], errors: [] } });
    await settle();
    assert(all(app, "badge").some(badge => badge.text === "Claimed"));
    assert.equal(app.button.questList, "");
    app.modal.onAction("claim:8");
    await settle();
    assert.equal(app.calls.length, 1);
    assert.deepEqual(pages, []);
    app.stop();
});

test("a claim Discord refuses is asked for once and left to its page", async () => {
    const refusal = (status, body) => async () => { throw Object.assign(new Error(`request failed with status ${status}`), { status, body }); };
    const answers = [
        refusal(403, { code: 10008, message: "Unknown Message" }),
        refusal(400, { captcha_key: ["captcha-required"], captcha_sitekey: "key" }),
        async () => { throw new Error("connection lost"); },
        async () => ({ body: { claimed_at: null, entitlements: [], errors: [{ code: 1, message: "Out of rewards" }] } }),
    ];
    for (const post of answers) {
        const { app, pages } = await claimInList({ post });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(app.calls.length, 1);
        assert.deepEqual(pages, ["8"]);
        assert.equal(app.toasts.length, 1);
        assert.equal(app.button.questList, "1");
        app.button.onClick();
        await settle();
        assert.equal(claimButton(app).label, "Claim");
        app.stop();
    }
});

test("a code or a platform to choose goes to Discord's page even with the option on", async () => {
    const platforms = DONE();
    platforms.config.rewards_config.platforms = [0, 1];
    for (const one of [DONE({ type: 1 }), platforms, DONE({ type: undefined })]) {
        const { app, pages } = await claimInList({ quests: [one] });
        await settle();
        assert.deepEqual([app.calls, pages], [[], ["8"]]);
        app.stop();
    }
});

test("the Quests page opens inside Discord, and by a link that says so when it cannot", async () => {
    const pages = [];
    const app = await openList({ open: id => (pages.push(id), true) });
    app.modal.onAction("open:8");
    await settle();
    app.button.onContextMenu();
    app.menu.find(item => item.id === "home").action();
    assert.deepEqual(pages, ["8", null]);
    assert.deepEqual([app.opened, app.toasts], [[], []]);
    app.stop();

    const refused = await openList({ open: () => false });
    refused.modal.onAction("open:8");
    assert.deepEqual(refused.toasts, ["Opening…"]);
    assert.deepEqual(refused.opened, ["discord://-/quest-home#8"]);
    refused.stop();
});

test("the button opens the list even after Discord took it away without a word", async () => {
    const app = await openList();
    for (let time = 0; time < 3; time++) {
        await new Promise(resolve => setTimeout(resolve, 450));
        app.modal = undefined;
        app.button.onClick();
        await settle();
        assert.equal(app.modal?.title, "Quests");
        // The window that was closed for this one reported by now, and the new one is still the plugin's.
        app.modal.onAction("search", "claimed game");
        assert.deepEqual(titles(app), ["Claimed Game"]);
    }
    app.stop();
});

test("a double click opens one list", async () => {
    const app = start();
    app.button.onClick();
    const first = app.modal;
    app.button.onClick();
    await settle();
    assert.equal(app.modal, first);
    app.stop();
});

test("a click right after the list closed waits until it is gone", async () => {
    const app = await openList({ open: () => true });
    app.modal.onAction("open:8");
    app.button.onClick();
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(app.modal?.title, "Quests");
    await new Promise(resolve => setTimeout(resolve, 450));
    app.modal.onClose();
    app.button.onClick();
    await settle();
    assert.equal(app.modal?.title, "Quests");
    app.stop();
});

test("without native modals the list is shown as text", async () => {
    const app = start({ native: false });
    await settle();
    app.button.onClick();
    assert(app.alert.startsWith("Finished Game: "));
    app.stop();
});
