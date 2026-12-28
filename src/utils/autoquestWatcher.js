import { getAutoquestUsers } from '../quest/autoquestStore.js';
import { runAutoquestForUser } from '../commands/questCommands.js';
import { QuestClient } from '../quest/questClient.js';

const POLL_INTERVAL_MS = 5 * 60 * 1000; // check every 5 minutes
const completedQuestIds = new Set(); // track completed user:quest pairs
let isPolling = false;

function isUnauthorizedError(err) {
    if (err?.status === 401) return true;
    const msg = String(err?.message ?? err ?? '');
    return /\b401\b/.test(msg) || /unauthorized/i.test(msg);
}

export function startAutoquestWatcher(client) {
    console.log('  \x1b[92m●\x1b[0m \x1b[97mAutoquest watcher started\x1b[0m');

    setInterval(async () => {
        if (isPolling) return;
        isPolling = true;

        try {
            const users = getAutoquestUsers();
            if (!Array.isArray(users) || users.length === 0) return;

            for (const userId of users) {
                try {
                    const token = client.tokenStore?.get?.(userId);
                    if (!token) continue;

                    const qc = new QuestClient(token);
                    const manager = await qc.fetchQuests();
                    const valid = manager.filterQuestsValid();

                    for (const quest of valid) {
                        const key = `${userId}:${quest.id}`;
                        if (completedQuestIds.has(key)) continue;

                        try {
                            const done = await runAutoquestForUser(userId, quest, client.tokenStore, client);
                            if (done === true) {
                                completedQuestIds.add(key);
                            }
                        } catch (questErr) {
                            if (isUnauthorizedError(questErr)) {
                                break;
                            }
                        }
                    }
                } catch (userErr) {
                    if (!isUnauthorizedError(userErr)) {
                        console.error(`[AutoquestWatcher:${userId}]`, userErr?.message ?? userErr);
                    }
                }
            }
        } finally {
            isPolling = false;
        }
    }, POLL_INTERVAL_MS);
}
