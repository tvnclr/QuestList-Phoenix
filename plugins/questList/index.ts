import { viewport } from "@api/Overlay";
import { RestAPI } from "@api/RestAPI";
import { addServerListElement, openServerListElementMenu, updateServerListElement } from "@api/ServerList";
import { definePluginSettings, SettingsStore } from "@api/Settings";
import { log } from "@utils/Logger";
import { openModal, showAlert } from "@utils/modal";
import { openExternal, showToast } from "@utils/native";
import definePlugin, { OptionType } from "@utils/types";

import { check, completionOf, connect, isRunning, percentRunning, start, stop } from "./completion";
import { buildRows, claimsDirectly, countAvailable, detailOf, EVERY_PLATFORM, Filter, openQuests, parseQuests, percentOf, Quest, Row, setIgnored, tileUrls, titleOf, UserStatus } from "./quests";
import { bodyOf, footerOf, REVEAL, View } from "./view";

const BUTTON = "questlist-button";
const FRAME = 33;
const POLL = 30 * 60_000;
/** Discord is not signed in yet when plugins start, so the first ones follow quickly. */
const RETRIES = [2_000, 3_000, 5_000, 10_000, 30_000, 60_000, 5 * 60_000];
/** What Discord's own Quests page sends as the place a quest was accepted or its reward claimed from. */
const QUESTS_PAGE = 11;
/** How long Phoenix takes at most to close a window it was asked to close. One opened sooner would go with it. */
const CLOSING = 150;
/** And to draw one. A click on the button until then is the second of a double click. */
const DRAWING = 150;

const settings = definePluginSettings({
    useQuestifyColors: {
        type: OptionType.BOOLEAN,
        description: "Use the colors and the order set in Questify while it is enabled.",
        default: true,
        onChange: () => refreshView(),
    },
    showClaimed: {
        type: OptionType.BOOLEAN,
        description: "Show quests whose reward you already claimed.",
        default: true,
        onChange: () => refreshView(),
    },
    showExpired: {
        type: OptionType.BOOLEAN,
        description: "Show expired quests you never completed.",
        default: true,
        onChange: () => refreshView(),
    },
    claimInList: {
        type: OptionType.BOOLEAN,
        description: "Claim rewards right in the list instead of on Discord's Quests page. Still being tested.",
        default: false,
    },
});

let quests: Quest[] | undefined;
let error: string | undefined;
let loading: Promise<void> | undefined;
let modal: Equicord.CustomModalHandle | undefined;
/** How often the list was opened, when that was last, and when it was last closed from here. */
let opens = 0;
let openedAt = 0;
let closedAt = 0;
let reopening: number | undefined;
let removeButton: (() => void) | undefined;
let search = "";
let shownCount = 0;
let shownAt = 0;
let animation: number | undefined;
let retry: number | undefined;
let attempt = 0;
let timers: number[] = [];
let disconnect: (() => void) | undefined;
const asking = new Set<string>();
const bars = new Map<string, number>();
/** Which of a quest's image addresses Discord serves, null while that is looked up or when none answered. */
let tileAddress: number | null | undefined;

function filter(): Filter {
    const { showClaimed, showExpired, useQuestifyColors } = settings.store;
    return { search, claimed: showClaimed, expired: showExpired, questify: useQuestifyColors };
}

function tileOf(quest: Quest): string | undefined {
    const urls = tileUrls(quest);
    if (tileAddress === undefined && urls.length) {
        tileAddress = null;
        void findTileAddress(urls);
    }
    return typeof tileAddress === "number" ? urls[Math.min(tileAddress, urls.length - 1)] : undefined;
}

async function findTileAddress(urls: string[]) {
    for (const [index, url] of urls.entries()) {
        const found = await fetch(url, { method: "HEAD" }).then(response => response.ok, () => false);
        if (!found) continue;
        tileAddress = index;
        draw();
        return;
    }
}

function percentNow(row: Row): number {
    return percentRunning(row.quest.id) ?? percentOf(row);
}

function view(): View {
    return { quests, error, filter: filter(), refreshing: !!loading, asking, age: Date.now() - shownAt, bars, completionOf, percentOf: percentNow, height: viewport()?.height ?? 720, tileOf };
}

function draw() {
    if (!modal) return;
    const now = view();
    modal.update({ body: bodyOf(now), footer: footerOf(now) });
}

/** Moves every bar closer to its quest's progress. True while one is still on its way. */
function moveBars(): boolean {
    let moving = false;
    for (const row of buildRows(quests ?? [], filter())) {
        if (row.stage !== "progress") continue;
        const target = percentNow(row);
        const left = target - (bars.get(row.quest.id) ?? 0);
        const settled = Math.abs(left) < 0.4;
        bars.set(row.quest.id, settled ? target : target - left * 0.82);
        moving ||= !settled;
    }
    return moving;
}

function animate() {
    if (animation !== undefined || !modal) return;
    animation = setInterval(() => {
        const moving = moveBars();
        draw();
        if (moving || !quests && !error || Date.now() - shownAt < REVEAL) return;
        clearInterval(animation);
        animation = undefined;
    }, FRAME);
}

function refreshView() {
    updateButton();
    draw();
    animate();
}

function updateButton() {
    if (!removeButton) return;
    const count = countAvailable(quests ?? []);
    if (count === shownCount) return;
    shownCount = count;
    updateServerListElement(BUTTON, {
        tooltip: count ? `Quest List (${count} available)` : "Quest List",
        questList: count > 99 ? "99+" : count ? String(count) : "",
    });
}

function load(): Promise<void> {
    return loading ??= fetchQuests().finally(() => {
        loading = undefined;
        askQuestify();
        refreshView();
    });
}

function askQuestify() {
    check(openQuests(quests ?? []));
}

function questifyChanged() {
    askQuestify();
    refreshView();
}

async function fetchQuests() {
    try {
        const first = !quests;
        const { body } = await RestAPI.get("/quests/@me");
        quests = parseQuests(body);
        error = undefined;
        attempt = 0;
        tileAddress ??= undefined;
        if (first) shownAt = Date.now();
    } catch (err: any) {
        error = String(err?.message ?? err);
        log.warn(`Could not load the quests: ${error}`);
        if (retry !== undefined || !removeButton) return;
        retry = setTimeout(() => {
            retry = undefined;
            void load();
        }, RETRIES[Math.min(attempt++, RETRIES.length - 1)]);
    }
}

function setStatus(id: string, status: UserStatus) {
    const quest = quests?.find(quest => quest.id === id);
    if (!quest) return void load();
    quest.user_status = { ...quest.user_status, ...status };
    questifyChanged();
}

async function enroll(id: string) {
    const { body } = await RestAPI.post({
        url: `/quests/${id}/enroll`,
        body: { location: QUESTS_PAGE, is_targeted: false, metadata_raw: null },
    }).catch(err => {
        log.warn(`Could not accept quest ${id}: ${err}`);
        throw new Error("Discord did not accept the quest. Try it on the Quests page.");
    });
    setStatus(id, { enrolled_at: new Date().toISOString(), ...body?.user_status ?? body });
}

/** Accepts a quest and, with `complete`, has Questify complete it. */
async function accept(id: string, complete: boolean) {
    if (asking.has(id)) return;
    asking.add(id);
    draw();
    try {
        const find = () => quests?.find(quest => quest.id === id);
        if (!find()?.user_status?.enrolled_at) await enroll(id);
        const quest = find();
        if (!complete) showToast?.("Quest accepted.", "success");
        else if (quest) await start(quest);
    } catch (err: any) {
        showToast?.(String(err?.message ?? err), "danger");
    } finally {
        asking.delete(id);
        draw();
    }
}

/**
 * Claims a reward, once for each click and never on its own. Whatever Discord does not give here is left to its own
 * page: a CAPTCHA that was closed, a code, a platform to choose or a refusal.
 */
async function claim(id: string) {
    const quest = quests?.find(quest => quest.id === id);
    if (!quest || asking.has(id) || quest.user_status?.claimed_at) return;
    if (!settings.store.claimInList || !claimsDirectly(quest)) return openQuestsPage(id);
    asking.add(id);
    draw();
    try {
        const { body } = await RestAPI.post({
            url: `/quests/${id}/claim-reward`,
            body: { platform: EVERY_PLATFORM, location: QUESTS_PAGE },
        });
        // Discord can answer 200 and still name what went wrong.
        if (!body?.claimed_at) throw new Error(body?.errors?.[0]?.message ?? "no reward in the answer");
        setStatus(id, { claimed_at: body.claimed_at });
        showToast?.("Reward claimed.", "success");
    } catch (err: any) {
        log.warn(`Could not claim quest ${id}: ${err?.message ?? err} ${JSON.stringify({ code: err?.body?.code, message: err?.body?.message })}`);
        openQuestsPage(id);
        showToast?.("Discord did not give the reward in the list. Claim it here on the Quests page.", "danger");
        // It may have been given even though the answer got lost.
        void load();
    } finally {
        asking.delete(id);
        draw();
    }
}

/** Questify stopped or finished a quest. Its last report may be newer than what Discord told us. */
function ended(id: string, type: string, progress: number) {
    const quest = quests?.find(quest => quest.id === id);
    if (quest) {
        const known = quest.user_status?.progress?.[type];
        const value = Math.max(progress, known?.value ?? 0);
        quest.user_status = { ...quest.user_status, progress: { ...quest.user_status?.progress, [type]: { ...known, value } } };
    }
    askQuestify();
    void load();
}

function closed() {
    modal = undefined;
    clearInterval(animation);
    animation = undefined;
}

function closeList() {
    if (!modal) return;
    // Closing it from here does not call onClose.
    modal.close();
    closed();
    closedAt = Date.now();
}

function openQuestsPage(id?: string) {
    closeList();
    // Inside Phoenix. The link does the same through a second Discord, which takes seconds to start.
    if ((equicord.native as any).questListOpen?.(id ?? null)) return;
    showToast?.("Opening…");
    openExternal?.(`discord://-/quest-home${id ? `#${id}` : ""}`);
}

/** An ignored quest leaves the counter and goes to the end of the list, and Questify leaves it alone. */
function ignore(id: string, ignored: boolean) {
    if (ignored) stop(id);
    setIgnored(id, ignored);
    questifyChanged();
}

function onAction(action: string, value = "") {
    const [name, id] = action.split(":");
    if (name === "search") {
        search = value;
        draw();
    } else if (name === "claimed") {
        settings.store.showClaimed = !settings.store.showClaimed;
        refreshView();
    } else if (name === "refresh") {
        error = undefined;
        void load().then(() => {
            if (error && quests) showToast?.("Could not refresh the quests.", "danger");
        });
        animate();
    } else if (name === "home") openQuestsPage();
    else if (name === "open") openQuestsPage(id);
    else if (name === "ignore" || name === "unignore") ignore(id, name === "ignore");
    else if (name === "claim") void claim(id);
    else if (name === "accept") void accept(id, false);
    else if (name === "start") void accept(id, true);
    else if (name === "stop") stop(id);
}

function openList() {
    if (modal && Date.now() - openedAt < DRAWING) return;
    // Phoenix takes the list away for a link or a window of its own without telling anyone, so whatever is known about
    // the last one, a click opens the list.
    clearTimeout(reopening);
    const left = closedAt + CLOSING - Date.now();
    if (left > 0) {
        reopening = setTimeout(openList, left);
        return;
    }
    const opening = ++opens;
    openedAt = Date.now();
    search = "";
    shownAt = Date.now();
    bars.clear();
    void load();
    const now = view();
    const opened = openModal({
        title: "Quests",
        size: "lg",
        body: bodyOf(now),
        footer: footerOf(now),
        onAction,
        // Opening the list again closes the last one, and that must not take the new one with it.
        onClose() {
            if (opening === opens) closed();
        },
    });
    if (!opened.native) {
        closed();
        const lines = buildRows(quests ?? [], filter()).map(row => `${titleOf(row.quest)}: ${detailOf(row)}`);
        showAlert("Quests", lines.join("\n") || "No quests loaded yet.");
        return;
    }
    modal = opened;
    animate();
}

function menu(): Equicord.UiMenuItem[] {
    const { store } = settings;
    return [
        { id: "claimed", label: "Show Claimed", checked: store.showClaimed, action: () => onAction("claimed") },
        {
            id: "expired", label: "Show Expired", checked: store.showExpired,
            action() {
                store.showExpired = !store.showExpired;
                refreshView();
            },
        },
        { id: "refresh", label: "Refresh", action: () => void load() },
        { id: "home", label: "Open Quests Page", action: () => openQuestsPage() },
    ];
}

definePlugin({
    name: "QuestList",
    description: "Every quest in one searchable list, with its reward, deadline and progress, and a counter in the server list.",
    authors: [{ name: "tvnclr", id: "0" }],
    tags: ["Utility", "Organisation"],
    enabledByDefault: true,
    settings,

    gateway: {
        READY() {
            quests = undefined;
            void load();
        },
        QUESTS_USER_STATUS_UPDATE(data: { user_status?: UserStatus; }) {
            const status = data?.user_status;
            if (status?.quest_id) setStatus(status.quest_id, status);
        },
    },

    start() {
        shownCount = 0;
        removeButton = addServerListElement(BUTTON, {
            // Drawn by questlist.rs, with this as its counter.
            questList: "",
            label: "Quest List",
            tooltip: "Quest List",
            showPill: false,
            onClick: openList,
            onContextMenu: () => void openServerListElementMenu(BUTTON, menu),
        });
        SettingsStore.addPrefixChangeListener("plugins.Questify", questifyChanged);
        disconnect = connect(askQuestify, refreshView, ended);
        void load();
        timers = [
            setInterval(() => void load(), POLL),
            // Quests expire and the times in the list move on without an event.
            setInterval(refreshView, 60_000),
            // The time left of what Questify is completing.
            setInterval(() => {
                if (!modal || !isRunning()) return;
                draw();
                animate();
            }, 1000),
        ];
    },

    stop() {
        SettingsStore.removePrefixChangeListener("plugins.Questify", questifyChanged);
        disconnect?.();
        timers.forEach(clearInterval);
        clearTimeout(retry);
        retry = undefined;
        clearTimeout(reopening);
        closeList();
        removeButton?.();
        removeButton = undefined;
        quests = undefined;
        error = undefined;
    },
});
