import { addGatewayListener } from "@api/Gateway";

// Every plugin runs in a context of its own, so QuestList and Questify talk through questlist.rs, which hands a
// message on as this event. Settings would do too, but each change of those is written to disk.
const EVENT = "equicord:questlist";

export interface Running {
    type: string;
    target: number;
    progress: number;
    /** The progress to show at the time `at`. It grows by a second each second, for `step` seconds at most. */
    shown: number;
    step: number;
    at: number;
}

export interface State {
    active: Record<string, Running>;
    queue: string[];
}

/** What Questify would do with a quest it can complete, by quest id. */
export type Able = Record<string, { type: string; target: number; progress: number; }>;

export interface Messages {
    questify:
        | { type: "hello"; }
        | { type: "check"; quests: any[]; }
        | { type: "start"; quest: any; }
        | { type: "stop"; id: string; };
    list:
        | { type: "state"; state: State; }
        | { type: "able"; able: Able; }
        | { type: "failed"; id: string; message: string; }
        | { type: "off"; };
}

export function post<To extends keyof Messages>(to: To, message: Messages[To]) {
    (equicord.native as any).questList?.({ to, message });
}

export function listen<To extends keyof Messages>(to: To, handler: (message: Messages[To]) => void): () => void {
    return addGatewayListener(EVENT, data => {
        if (data?.to === to) handler(data.message);
    });
}
