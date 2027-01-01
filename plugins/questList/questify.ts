import { Able, listen, post, Running, State } from "./channel";

// Runs inside Questify, which hands over its own functions. It completes the quests, by its own settings.
interface Questify {
    activeAutoCompletes: Map<string, { kind: "watch" | "play"; taskType: string; target: number; progress: number; }>;
    questQueue: string[];
    questCache: Map<string, any>;
    settings: { store: { disableQuestsEverything: boolean; autoCompleteQuestsSimultaneously: boolean; completeVideoQuestsQuicker: boolean; }; };
    VIDEO_TASKS: Set<string>;
    PLAY_TASKS: Set<string>;
    VIDEO_QUEST_LEEWAY: number;
    getIgnoredSet(): Set<string>;
    getQuestTasks(quest: any): { type: string; target: number; }[];
    canAutoComplete(quest: any, ignored: Set<string>): boolean;
    startAutoComplete(quest: any): Promise<string>;
    startNextQueuedQuest(): void;
    stopAutoComplete(id: string, sendTerminal?: boolean): boolean;
}

/** How often Questify reports progress, in seconds. */
const STEPS = { watch: 7, play: 20 };

export function connectQuestList(questify: Questify): () => void {
    const { activeAutoCompletes: active, questQueue: queue, settings: { store } } = questify;
    const seen = new Map<string, { entry: object; from: number; progress: number; at: number; }>();
    let sent = "";

    const running = (id: string): boolean => active.has(id) || queue.includes(id);

    function stateOf(): State {
        for (const id of seen.keys()) if (!active.has(id)) seen.delete(id);
        const entries = [...active].map(([id, entry]): [string, Running] => {
            const { kind, taskType, target, progress } = entry;
            let last = seen.get(id);
            if (last?.entry !== entry) last = undefined;
            if (last?.progress !== progress) {
                last = { entry, from: last?.from ?? progress, progress, at: Date.now() };
                seen.set(id, last);
            }
            // A video report covers the seconds up to the next one, so its progress is that far ahead of the clock.
            const shown = kind === "watch" ? Math.max(last.from, progress - STEPS.watch) : progress;
            return [id, { type: taskType, target, progress, shown, step: STEPS[kind], at: last.at }];
        });
        return { active: Object.fromEntries(entries), queue: [...queue] };
    }

    function publish(always = false) {
        const state = stateOf();
        const text = JSON.stringify(state);
        if (!always && text === sent) return;
        sent = text;
        post("list", { type: "state", state });
    }

    function check(quests: any[]) {
        const ignored = questify.getIgnoredSet();
        const able: Able = {};
        for (const quest of store.disableQuestsEverything ? [] : quests) {
            if (!active.has(quest.id) && !questify.canAutoComplete(quest, ignored)) continue;
            const task = questify.getQuestTasks(quest).find(({ type }) => questify.VIDEO_TASKS.has(type) || questify.PLAY_TASKS.has(type));
            if (!task) continue;
            const leeway = store.completeVideoQuestsQuicker && questify.VIDEO_TASKS.has(task.type) ? questify.VIDEO_QUEST_LEEWAY : 0;
            able[quest.id] = {
                type: task.type,
                target: Math.max(1, (task.target || 60) - leeway),
                progress: Number(quest.user_status?.progress?.[task.type]?.value ?? 0),
            };
        }
        post("list", { type: "able", able });
    }

    async function start(quest: any) {
        const { id } = quest;
        if (running(id)) return publish(true);
        if (store.disableQuestsEverything || !questify.canAutoComplete(quest, questify.getIgnoredSet())) {
            return post("list", { type: "failed", id, message: "Questify cannot complete this quest." });
        }
        questify.questCache.set(id, quest);
        if (!store.autoCompleteQuestsSimultaneously && (active.size || queue.length)) {
            queue.push(id);
            return publish(true);
        }
        const answer = await questify.startAutoComplete(quest);
        if (!active.has(id)) post("list", { type: "failed", id, message: answer });
        publish(true);
    }

    function stop(id: string) {
        const place = queue.indexOf(id);
        if (place >= 0) queue.splice(place, 1);
        else if (questify.stopAutoComplete(id, true) && !active.size) questify.startNextQueuedQuest();
        publish(true);
    }

    const unlisten = listen("questify", message => {
        if (message.type === "hello") publish(true);
        else if (message.type === "check") check(message.quests);
        else if (message.type === "start") void start(message.quest);
        else stop(message.id);
    });
    // Questify tells nobody when it gets further, finishes or starts the next one.
    const timer = setInterval(publish, 1000);
    publish(true);

    return () => {
        clearInterval(timer);
        unlisten();
        post("list", { type: "off" });
    };
}
