import { Settings } from "@api/Settings";
import { UserStore } from "@api/Stores";

export interface UserStatus {
    quest_id?: string;
    enrolled_at?: string | null;
    completed_at?: string | null;
    claimed_at?: string | null;
    progress?: Record<string, {
        value?: number;
        event_name?: string;
        updated_at?: string;
        heartbeat?: { last_beat_at?: string; } | null;
    }>;
}

export interface Quest {
    id: string;
    preview?: boolean;
    config: {
        expires_at?: string;
        application?: { name?: string; };
        assets?: Record<string, string | null>;
        messages?: { quest_name?: string; game_title?: string; game_publisher?: string; };
        task_config_v2?: { tasks?: Record<string, { type?: string; target?: number; }>; };
        rewards_config?: {
            rewards_expire_at?: string;
            assignment_method?: number;
            platforms?: number[];
            rewards?: { type?: number; messages?: { name?: string; }; orb_quantity?: number; premium_orb_quantity?: number | null; }[];
        };
    };
    user_status?: UserStatus | null;
}

export type Status = "UNCLAIMED" | "CLAIMED" | "IGNORED" | "EXPIRED";
export type Stage = "claimable" | "progress" | "new" | "claimed" | "ignored" | "expired";

export interface Row {
    quest: Quest;
    status: Status;
    stage: Stage;
}

export interface Filter {
    search: string;
    claimed: boolean;
    expired: boolean;
    questify: boolean;
}

interface Task {
    type: string;
    target: number;
}

const COLORS: Record<Status, { key: string; color: number; }> = {
    UNCLAIMED: { key: "questTileUnclaimedColor", color: 0x2b5e7f },
    CLAIMED: { key: "questTileClaimedColor", color: 0x5d2b7f },
    IGNORED: { key: "questTileIgnoredColor", color: 0x7f2b2c },
    EXPIRED: { key: "questTileExpiredColor", color: 0x242429 },
};
const ORDER: Status[] = ["UNCLAIMED", "CLAIMED", "IGNORED", "EXPIRED"];
const STAGES: Stage[] = ["claimable", "progress", "new", "claimed", "ignored", "expired"];

/** Collectibles, Orbs and days of Nitro go straight to the account. A code or a gift inside a game does not. */
const DIRECT_REWARDS = [3, 4, 5];
const TIERED = 2;
/** The platform of a reward that is the same everywhere, so there is none to choose. */
export const EVERY_PLATFORM = 0;

const VIDEO_TASKS = ["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE"];
const TASK_LABELS: Record<string, string> = {
    WATCH_VIDEO: "Video",
    WATCH_VIDEO_ON_MOBILE: "Video (mobile)",
    PLAY_ON_DESKTOP: "Play",
    PLAY_ON_DESKTOP_V2: "Play",
    STREAM_ON_DESKTOP: "Stream",
    PLAY_ACTIVITY: "Activity",
    PLAY_ON_XBOX: "Xbox",
    PLAY_ON_PLAYSTATION: "PlayStation",
    ACHIEVEMENT_IN_GAME: "Achievement",
    ACHIEVEMENT_IN_ACTIVITY: "Achievement",
};

export function parseQuests(body: any): Quest[] {
    if (!Array.isArray(body?.quests)) throw new Error("Discord sent no quest list.");
    return body.quests.filter((quest: any) => typeof quest?.id === "string" && quest.config && !quest.preview);
}

function time(date?: string | null): number {
    const parsed = Date.parse(date ?? "");
    return Number.isFinite(parsed) ? parsed : 0;
}

function questify(active: boolean): any {
    const settings = Settings.plugins?.Questify;
    return active && settings?.enabled ? settings : null;
}

/** There is one list of ignored quests, Questify's. It counts and changes here even while Questify is off. */
function ignoredIds(): Set<string> {
    const saved = Settings.plugins?.Questify?.ignoredQuestIDs;
    const ids = Array.isArray(saved) ? saved : saved?.questIDs;
    return new Set(Array.isArray(ids) ? ids.map(String) : []);
}

export function setIgnored(id: string, ignored: boolean) {
    const ids = ignoredIds();
    if (ignored) ids.add(id);
    else ids.delete(id);
    Settings.plugins.Questify.ignoredQuestIDs = { questIDs: [...ids] };
}

export function colorOf(status: Status, active: boolean): number | null {
    const { key, color } = COLORS[status];
    const chosen = questify(active)?.[key];
    if (typeof chosen?.color !== "number") return color;
    return chosen.enabled ? chosen.color : null;
}

function statusOf({ id, config, user_status }: Quest, ignored: Set<string>): Status {
    if (user_status?.claimed_at) return "CLAIMED";
    const open = !!user_status?.completed_at || time(config.expires_at) > Date.now();
    if (!open) return "EXPIRED";
    return ignored.has(id) ? "IGNORED" : "UNCLAIMED";
}

function stageOf({ user_status }: Quest, status: Status): Stage {
    if (status === "CLAIMED") return "claimed";
    if (status === "IGNORED") return "ignored";
    if (status === "EXPIRED") return "expired";
    if (user_status?.completed_at) return "claimable";
    return user_status?.enrolled_at ? "progress" : "new";
}

function normalize(text: string): string {
    return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function matches({ config }: Quest, words: string[]): boolean {
    const { game_title, quest_name, game_publisher } = config.messages ?? {};
    const text = normalize([game_title, quest_name, game_publisher, config.application?.name].filter(Boolean).join(" "));
    return words.every(word => text.includes(word));
}

export function buildRows(quests: Quest[], filter: Filter): Row[] {
    const ignored = ignoredIds();
    const chosen = questify(filter.questify)?.questOrder;
    const order = [...new Set<Status>([...(Array.isArray(chosen) ? chosen : []), ...ORDER])];
    const words = normalize(filter.search).split(/\s+/).filter(Boolean);
    const rows = quests
        .filter(quest => matches(quest, words))
        .map(quest => {
            const status = statusOf(quest, ignored);
            return { quest, status, stage: stageOf(quest, status) };
        })
        .filter(({ status }) => words.length
            || (filter.claimed || status !== "CLAIMED") && (filter.expired || status !== "EXPIRED"));

    return rows.sort((a, b) =>
        order.indexOf(a.status) - order.indexOf(b.status)
        || STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage)
        || (a.stage === "claimed"
            ? time(b.quest.user_status?.claimed_at) - time(a.quest.user_status?.claimed_at)
            : (time(a.quest.config.expires_at) - time(b.quest.config.expires_at)) * (a.stage === "expired" ? -1 : 1)),
    );
}

/** Whether the reward needs nothing but a click, no code to show and no platform to choose. */
export function claimsDirectly({ config: { rewards_config } }: Quest): boolean {
    const { rewards = [], platforms = [], assignment_method } = rewards_config ?? {};
    return rewards.length > 0 && assignment_method !== TIERED
        && rewards.every(({ type }) => DIRECT_REWARDS.includes(type!))
        && platforms.every(platform => platform === EVERY_PLATFORM);
}

/** Quests that are neither completed nor expired. */
export function openQuests(quests: Quest[]): Quest[] {
    return quests.filter(({ config, user_status }) => !user_status?.completed_at && !user_status?.claimed_at && time(config.expires_at) > Date.now());
}

/** Quests that can still be done or claimed. */
export function countAvailable(quests: Quest[]): number {
    const ignored = ignoredIds();
    return quests.filter(quest => {
        if (statusOf(quest, ignored) !== "UNCLAIMED") return false;
        const claimBy = time(quest.config.rewards_config?.rewards_expire_at);
        return !(quest.user_status?.completed_at && claimBy && claimBy < Date.now());
    }).length;
}

function taskOf({ config, user_status }: Quest): Task | null {
    const tasks = config.task_config_v2?.tasks ?? {};
    const beat = (entry: any) => time(entry?.heartbeat?.last_beat_at ?? entry?.updated_at);
    const started = Object.entries(user_status?.progress ?? {})
        .sort(([, a], [, b]) => beat(b) - beat(a))
        .map(([key, entry]) => entry?.event_name ?? key);
    const type = [...started, ...Object.keys(TASK_LABELS), ...Object.keys(tasks)].find(type => tasks[type]?.target);
    return type ? { type, target: tasks[type].target! } : null;
}

export function percentOf({ quest, stage }: Row): number {
    if (stage === "claimable" || stage === "claimed") return 100;
    const task = taskOf(quest);
    if (!task) return 0;
    const types = VIDEO_TASKS.includes(task.type) ? VIDEO_TASKS : [task.type];
    const value = Math.max(...types.map(type => Number(quest.user_status?.progress?.[type]?.value ?? 0)));
    return Math.min(100, Math.floor(value / task.target * 100));
}

function relative(date?: string): string {
    const distance = time(date) - Date.now();
    const minutes = Math.round(Math.abs(distance) / 60_000);
    const [count, unit] = minutes < 60 ? [minutes, "minute"]
        : minutes < 24 * 60 ? [Math.round(minutes / 60), "hour"]
            : [Math.round(minutes / 60 / 24), "day"];
    const span = `${count} ${unit}${count === 1 ? "" : "s"}`;
    return distance < 0 ? `${span} ago` : `in ${span}`;
}

function shortDate(date?: string | null): string {
    const day = new Date(time(date));
    return [day.getDate(), day.getMonth() + 1].map(part => String(part).padStart(2, "0")).join("/");
}

export function titleOf({ config }: Quest): string {
    const title = config.messages?.game_title || config.messages?.quest_name || config.application?.name || "Unknown quest";
    return title.length > 48 ? `${title.slice(0, 47).trimEnd()}…` : title;
}

export function detailOf(row: Row, percent = percentOf(row)): string {
    const { quest: { config, user_status }, stage } = row;
    const task = taskOf(row.quest);
    const parts: string[] = [];
    if (task) {
        parts.push(TASK_LABELS[task.type] ?? task.type);
        if (!task.type.startsWith("ACHIEVEMENT")) {
            parts.push(task.target >= 60 ? `${Math.round(task.target / 60)} min` : `${task.target} s`);
        }
    }
    if (stage === "claimed") parts.push(`claimed ${shortDate(user_status?.claimed_at)}`);
    else if (stage === "expired") parts.push(`ended ${relative(config.expires_at)}`);
    else if (stage === "claimable") {
        const claimBy = config.rewards_config?.rewards_expire_at;
        parts.push(`completed ${shortDate(user_status?.completed_at)}`);
        if (claimBy) parts.push(`reward ${time(claimBy) < Date.now() ? "expired" : "expires"} ${relative(claimBy)}`);
    } else {
        if (stage === "progress") parts.push(`${Math.floor(percent)}%`);
        parts.push(`ends ${relative(config.expires_at)}`);
    }
    return parts.join(" · ");
}

export function rewardOf({ config }: Quest): { text: string; orbs: boolean; } {
    const reward = config.rewards_config?.rewards?.[0];
    if (typeof reward?.orb_quantity === "number") {
        const nitro = UserStore.getCurrentUser()?.premium_type === 2;
        const orbs = nitro && reward.premium_orb_quantity || reward.orb_quantity;
        return { text: `${String(orbs).replace(/\B(?=(\d{3})+$)/g, ",")} Orbs`, orbs: true };
    }
    const name = reward?.messages?.name ?? "";
    return { text: name.length > 36 ? `${name.slice(0, 35).trimEnd()}…` : name, orbs: false };
}

export function tileUrls({ id, config }: Quest): string[] {
    const asset = config.assets?.game_tile_dark || config.assets?.game_tile;
    if (!asset) return [];
    if (/^https:\/\//.test(asset)) return [asset];
    const path = asset.replace(/^\/+/, "");
    const cdn = "https://cdn.discordapp.com";
    return path.includes("/")
        ? [`${cdn}/${path}`, `${cdn}/assets/${path}`]
        : [`${cdn}/assets/quests/${id}/${path}`, `${cdn}/quests/${id}/${path}`];
}
