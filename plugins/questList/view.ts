import { Completion } from "./completion";
import { buildRows, colorOf, detailOf, Filter, Quest, rewardOf, Row, Stage, titleOf } from "./quests";

const TEXT = "#f5f5f5";
const MUTED = "#a5a7b0";
const ACCENTS: Record<Stage, string> = {
    claimable: "#3ba55d",
    progress: "#5b8def",
    new: "#7fb2d1",
    claimed: "#a678d1",
    ignored: "#c96a6b",
    expired: "#8a8b93",
};
const LABELS: Partial<Record<Stage, string>> = { claimed: "Claimed", ignored: "Ignored", expired: "Expired" };
const SKELETON_ROWS = 6;
/** What Phoenix leaves around a modal, and what the modal holds besides the rows. A taller list hides the footer. */
const AROUND_ROWS = 366;
const STAGGER = 35;
const FADE = 240;
/** When the last row that fades in on its own is fully shown. */
export const REVEAL = STAGGER * 9 + FADE;

export interface View {
    quests: Quest[] | undefined;
    error: string | undefined;
    filter: Filter;
    refreshing: boolean;
    /** Quests Discord was asked to accept or to give the reward of, until it answers. */
    asking: ReadonlySet<string>;
    /** Milliseconds since the rows were first shown. */
    age: number;
    /** The filled part of each bar as it is drawn now, in percent. */
    bars: ReadonlyMap<string, number>;
    /** Missing for a quest Questify does not complete. */
    completionOf(quest: Quest): Completion | undefined;
    percentOf(row: Row): number;
    /** Of the window. */
    height: number;
    tileOf(quest: Quest): string | undefined;
}

type Node = Equicord.UiNode;

function fade(color: string, alpha: number): string {
    return color + Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, "0");
}

function bar(percent: number, color: string, shown: number): Node {
    return {
        type: "row", gap: 0, height: 4, radius: 2, overflowHidden: true, background: fade("#ffffff", 0.1 * shown),
        children: [
            { type: "stack", height: 4, radius: 2, flexGrow: percent, background: fade(color, shown), children: [] },
            { type: "stack", height: 4, flexGrow: 100 - percent, children: [] },
        ],
    };
}

/** Phoenix has no yellow button. The outer row lights up under the mouse, around the yellow one. */
function runningButton(id: string, text: string): Node {
    return {
        type: "row", padding: 2, radius: 10, flexShrink: 0, action: `stop:${id}`,
        children: [{
            type: "row", height: 32, paddingX: 12, radius: 8, justify: "center", background: "#f0b232",
            children: [{ type: "text", text, size: 14, weight: 600, color: "#1e1f22" }],
        }],
    };
}

function completionButton(id: string, { text, action, look }: Completion, starting: boolean): Node {
    if (look === "running") return runningButton(id, text);
    return {
        type: "button", id: `action-${id}`, label: starting ? "Starting…" : text, size: "small",
        variant: look === "queued" ? "secondary" : "primary", disabled: starting, action: `${action}:${id}`,
    };
}

function actionOf({ quest, stage }: Row, view: View): Node {
    const { id } = quest;
    const label = LABELS[stage];
    if (label) return { type: "badge", text: label, color: ACCENTS[stage], bg: fade(ACCENTS[stage], 0.16) };
    const asked = view.asking.has(id);
    if (stage === "claimable") {
        return {
            type: "button", id: `action-${id}`, label: asked ? "Claiming…" : "Claim", icon: "icons/Gift.svg",
            variant: "positive", size: "small", disabled: asked, action: `claim:${id}`,
        };
    }
    const completion = view.completionOf(quest);
    if (completion) return completionButton(id, completion, asked);
    if (stage === "progress") {
        return { type: "button", id: `action-${id}`, label: "Continue", variant: "secondary", size: "small", action: `open:${id}` };
    }
    return {
        type: "button", id: `action-${id}`, label: asked ? "Accepting…" : "Accept",
        variant: "primary", size: "small", disabled: asked, action: `accept:${id}`,
    };
}

/** Ignores a quest or brings it back. A claimed or expired one keeps the room, so the buttons stay in line. */
function ignoreOf({ quest: { id }, stage }: Row, shown: number): Node {
    if (stage === "claimed" || stage === "expired") return { type: "stack", width: 28, flexShrink: 0, children: [] };
    const ignored = stage === "ignored";
    return {
        type: "row", padding: 6, radius: 6, flexShrink: 0, action: `${ignored ? "unignore" : "ignore"}:${id}`,
        children: [{ type: "icon", icon: ignored ? "icons/Eye.svg" : "icons/EyeSlash.svg", size: 16, color: fade(MUTED, shown) }],
    };
}

function rowOf(row: Row, index: number, view: View): Node {
    const { quest, stage, status } = row;
    const eased = 1 - (1 - Math.max(0, Math.min(1, (view.age - Math.min(index, 9) * STAGGER) / FADE))) ** 3;
    const shown = eased * (stage === "expired" || stage === "ignored" ? 0.7 : 1);
    const color = colorOf(status, view.filter.questify);
    const tint = color === null ? "#ffffff" : `#${color.toString(16).padStart(6, "0")}`;
    const reward = rewardOf(quest);
    const tile = view.tileOf(quest);

    const line: Node = {
        type: "row", gap: 12, align: "center",
        children: [
            tile
                ? { type: "image", src: tile, size: 44, radius: 8 }
                : {
                    type: "row", width: 44, height: 44, radius: 8, justify: "center", flexShrink: 0, background: fade("#ffffff", 0.08 * shown),
                    children: [{ type: "icon", icon: "icons/Quests.svg", size: 22, color: fade(MUTED, shown) }],
                },
            {
                type: "stack", gap: 2, flexGrow: 1,
                children: [
                    { type: "text", text: titleOf(quest), size: 15, weight: 600, color: fade(TEXT, shown) },
                    { type: "text", text: detailOf(row, view.percentOf(row)), size: 12, color: fade(MUTED, shown) },
                ],
            },
            {
                type: "row", gap: 5, flexShrink: 0,
                children: [
                    ...reward.orbs ? [{ type: "icon", icon: "icons/Orbs.svg", size: 14, color: fade("#b48cff", shown) } as const] : [],
                    { type: "text", text: reward.text, size: 13, weight: 600, color: fade(TEXT, shown) },
                ],
            },
            { type: "row", minWidth: 84, justify: "end", flexShrink: 0, children: [actionOf(row, view)] },
            {
                type: "row", gap: 0, flexShrink: 0,
                children: [
                    ignoreOf(row, shown),
                    {
                        type: "row", padding: 6, radius: 6, flexShrink: 0, action: `open:${quest.id}`,
                        children: [{ type: "icon", icon: "icons/LinkExternalSmall.svg", size: 16, color: fade(MUTED, shown) }],
                    },
                ],
            },
        ],
    };
    return {
        type: "stack", gap: 10, paddingX: 12, paddingY: 10, radius: 10, flexShrink: 0,
        background: fade(tint, (color === null ? 0.05 : 0.34) * shown),
        children: stage === "progress" ? [line, bar(view.bars.get(quest.id) ?? view.percentOf(row), ACCENTS.progress, shown)] : [line],
    };
}

function skeletonOf(index: number, age: number): Node {
    const pulse = 0.05 + 0.035 * (1 + Math.sin(age / 260 - index * 0.6));
    const block = (width: number, height: number): Node =>
        ({ type: "stack", width, height, radius: 4, flexShrink: 0, background: fade("#ffffff", pulse), children: [] });
    return {
        type: "row", gap: 12, paddingX: 12, paddingY: 10, radius: 10, background: fade("#ffffff", pulse / 2),
        children: [
            { type: "stack", width: 44, height: 44, radius: 8, flexShrink: 0, background: fade("#ffffff", pulse), children: [] },
            { type: "stack", gap: 8, flexGrow: 1, children: [block(190 - index * 12, 13), block(130 + index * 8, 10)] },
            block(84, 26),
        ],
    };
}

function messageOf(view: View, icon: string, title: string, detail: string, button?: Node): Node {
    return {
        type: "stack", gap: 10, align: "center", justify: "center", height: Math.max(180, Math.min(300, view.height - AROUND_ROWS)),
        children: [
            { type: "icon", icon, size: 40, color: "muted" },
            { type: "text", text: title, size: 16, weight: 600 },
            { type: "text", text: detail, size: 13, color: "muted" },
            ...button ? [button] : [],
        ],
    };
}

function contentOf(view: View): Node[] {
    if (!view.quests) {
        if (!view.error) return Array.from({ length: SKELETON_ROWS }, (_, index) => skeletonOf(index, view.age));
        return [messageOf(view, "icons/CircleError.svg", "Could not load your quests", view.error, {
            type: "button", id: "retry", label: "Try Again", variant: "primary", size: "small", action: "refresh",
        })];
    }
    const rows = buildRows(view.quests, view.filter);
    if (rows.length) return rows.map((row, index) => rowOf(row, index, view));
    return [view.filter.search.trim()
        ? messageOf(view, "icons/MagnifyingGlass.svg", "No quest found", `Nothing matches “${view.filter.search.trim()}”.`)
        : messageOf(view, "icons/Quests.svg", "No quests right now", "New quests show up here as soon as Discord releases them.")];
}

function counterOf(count: number | string, label: string, color: string): Node {
    return {
        type: "row", gap: 6,
        children: [
            { type: "dot", size: 8, color },
            { type: "text", text: String(count), size: 13, weight: 700 },
            { type: "text", text: label, size: 13, color: "muted" },
        ],
    };
}

export function bodyOf(view: View): Node {
    const all = buildRows(view.quests ?? [], { ...view.filter, search: "", claimed: true, expired: true });
    const count = (stage: Stage) => view.quests ? all.filter(row => row.stage === stage).length : "–";
    return {
        type: "stack", gap: 12,
        children: [
            {
                type: "row", gap: 18,
                children: [
                    counterOf(count("claimable"), "to claim", ACCENTS.claimable),
                    counterOf(count("progress"), "in progress", ACCENTS.progress),
                    counterOf(count("new"), "not started", ACCENTS.new),
                    counterOf(count("claimed"), "claimed", ACCENTS.claimed),
                ],
            },
            {
                type: "row", gap: 8,
                children: [
                    { type: "input", id: "search", value: view.filter.search, placeholder: "Search game or publisher", action: "search" },
                    {
                        type: "button", id: "claimed", label: view.filter.claimed ? "Hide Claimed" : "Show Claimed",
                        icon: view.filter.claimed ? "icons/EyeSlash.svg" : "icons/Eye.svg", variant: "secondary", action: "claimed",
                    },
                ],
            },
            { type: "scroll", id: "quests", height: Math.max(180, Math.min(620, view.height - AROUND_ROWS)), gap: 6, children: contentOf(view) },
        ],
    };
}

export function footerOf(view: View): Equicord.CustomModalFooterButton[] {
    return [
        { id: "refresh", label: view.refreshing ? "Refreshing…" : "Refresh", icon: "icons/Refresh.svg", disabled: view.refreshing, variant: "secondary", action: "refresh" },
        { id: "home", label: "Open Quests Page", variant: "secondary", action: "home" },
        { id: "close", label: "Close", variant: "primary", action: "__eq_close__" },
    ];
}
