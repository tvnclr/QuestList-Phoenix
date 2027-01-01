import { Settings } from "@api/Settings";

import { Able, listen, post, State } from "./channel";
import { Quest } from "./quests";

export interface Completion {
    text: string;
    action: "start" | "stop";
    look: "start" | "running" | "queued";
}

interface Waiting {
    resolve(): void;
    reject(error: Error): void;
}

const ANSWER = 5000;
const NOTHING: State = { active: {}, queue: [] };

let connected = false;
let state = NOTHING;
let able: Able = {};
const waiting = new Map<string, Waiting>();

function available(): boolean {
    return connected && !!Settings.plugins?.Questify?.enabled;
}

function clock(seconds: number): string {
    const left = Math.max(0, Math.floor(seconds));
    return [Math.floor(left / 60), left % 60].map(part => String(part).padStart(2, "0")).join(":");
}

/** The progress of a quest Questify is completing, in seconds, as it is by now. */
function progressOf(id: string): number | undefined {
    const running = available() ? state.active[id] : undefined;
    if (!running) return;
    const passed = Math.max(0, (Date.now() - running.at) / 1000);
    return Math.min(running.target, running.shown + Math.min(running.step, passed));
}

export function percentRunning(id: string): number | undefined {
    const progress = progressOf(id);
    return progress === undefined ? undefined : Math.min(100, progress / state.active[id].target * 100);
}

export function isRunning(): boolean {
    return available() && Object.keys(state.active).length > 0;
}

/** The button of a quest Questify can complete, with the words it has in Questify for the older Discord. */
export function completionOf({ id, user_status }: Quest): Completion | undefined {
    if (!available()) return;
    const progress = progressOf(id);
    if (progress !== undefined) {
        const left = state.active[id].target - progress;
        return { text: left <= 1 ? "Completing…" : `Completing (${clock(left)})`, action: "stop", look: "running" };
    }
    const place = state.queue.indexOf(id);
    if (place >= 0) return { text: `Queued (${place + 1})`, action: "stop", look: "queued" };
    const task = able[id];
    if (!task) return;
    const done = user_status?.enrolled_at ? task.progress : 0;
    const left = task.target - done;
    return {
        text: left <= 1 ? "Complete Now" : `${done >= 1 ? "Resume" : "Complete"} (${clock(left)})`,
        action: "start",
        look: "start",
    };
}

/** Asks Questify which of these it can complete. */
export function check(quests: Quest[]) {
    if (connected) post("questify", { type: "check", quests });
}

/** Resolves once the quest runs or waits in the queue. */
export function start(quest: Quest): Promise<void> {
    return new Promise((resolve, reject) => {
        const { id } = quest;
        const timer = setTimeout(() => settle(id, "Questify did not answer."), ANSWER);
        waiting.set(id, {
            resolve: () => (clearTimeout(timer), resolve()),
            reject: error => (clearTimeout(timer), reject(error)),
        });
        post("questify", { type: "start", quest });
    });
}

export function stop(id: string) {
    post("questify", { type: "stop", id });
}

function settle(id: string, error?: string) {
    const found = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) found?.resolve();
    else found?.reject(new Error(error));
}

/** `onEnd` gets each quest that no longer runs, with the task and how far it was reported. */
export function connect(onConnect: () => void, onChange: () => void, onEnd: (id: string, type: string, progress: number) => void): () => void {
    const unlisten = listen("list", message => {
        if (message.type === "state") {
            const before = state.active;
            const first = !connected;
            connected = true;
            state = message.state;
            for (const id of [...waiting.keys()]) if (state.active[id] || state.queue.includes(id)) settle(id);
            for (const [id, { type, progress }] of Object.entries(before)) if (!state.active[id]) onEnd(id, type, progress);
            if (first) onConnect();
        } else if (message.type === "able") able = message.able;
        else if (message.type === "failed") settle(message.id, message.message);
        else reset();
        onChange();
    });
    post("questify", { type: "hello" });
    return () => {
        unlisten();
        reset();
    };
}

function reset() {
    connected = false;
    state = NOTHING;
    able = {};
    for (const id of [...waiting.keys()]) settle(id, "Questify was turned off.");
}
