import { Quest } from './quest.js';
import { isAuthStatusError } from './questClient.js';

const QuestTaskConfigType = {
    WATCH_VIDEO:           'WATCH_VIDEO',
    PLAY_ON_DESKTOP:       'PLAY_ON_DESKTOP',
    STREAM_ON_DESKTOP:     'STREAM_ON_DESKTOP',
    PLAY_ACTIVITY:         'PLAY_ACTIVITY',
    WATCH_VIDEO_ON_MOBILE: 'WATCH_VIDEO_ON_MOBILE',
};

const PATCH_OR_ENDPOINT_STATUSES = new Set([400, 404, 405]);

function classifyQuestError(err, stage) {
    const status = err?.status ?? null;
    const msg = String(err?.message ?? err ?? 'Unknown error');
    const codeMatch = msg.match(/\b(400|401|403|404|405|429|500|502|503|504)\b/);
    const httpCode = status ?? (codeMatch ? Number(codeMatch[1]) : null);

    return {
        stage,
        httpCode,
        isAuth: httpCode === 401 || isAuthStatusError(err),
        isForbidden: httpCode === 403,
        isEndpointRejected: PATCH_OR_ENDPOINT_STATUSES.has(httpCode),
        isRateLimit: httpCode === 429,
        message: msg,
    };
}

function isFatalEndpointError(err) {
    const info = classifyQuestError(err, 'CHECK');
    return info.isAuth || info.isForbidden || info.isEndpointRejected;
}

function formatStageError(info, questName) {
    const codeLabel = info.httpCode ? `HTTP ${info.httpCode}` : 'NO_HTTP_CODE';
    return `[FAIL][${info.stage}][${codeLabel}] "${questName}": ${info.message}`;
}

export class QuestManager {
    #quests = new Map();
    client;

    constructor(client, quests = []) {
        this.client = client;
        quests.forEach((quest) => this.#quests.set(quest.id, quest));
    }

    static fromResponse(client, response) {
        const list = Array.isArray(response?.quests) ? response.quests : [];
        return new QuestManager(
            client,
            list.map((quest) => Quest.create(quest)),
        );
    }

    [Symbol.iterator]() { return this.#quests.values(); }
    get size() { return this.#quests.size; }
    list() { return Array.from(this.#quests.values()); }
    get(id) { return this.#quests.get(id); }
    upsert(quest) { this.#quests.set(quest.id, quest); }
    remove(id) { return this.#quests.delete(id); }
    clear() { this.#quests.clear(); }
    hasQuest(id) { return this.#quests.has(id); }

    getExpired(date = new Date()) {
        return this.list().filter((q) => q.isExpired(date));
    }
    getCompleted() {
        return this.list().filter((q) => q.isCompleted());
    }
    getClaimable() {
        return this.list().filter((q) => q.isCompleted() && !q.hasClaimedRewards());
    }
    filterQuestsValid() {
        return this.list().filter(
            (q) => q.id !== '1412491570820812933' && !q.isCompleted() && !q.isExpired(),
        );
    }

    async claimRewards(log = console.log) {
        try {
            const fresh = await this.client.get('/quests/@me');
            if (Array.isArray(fresh?.quests)) {
                for (const q of fresh.quests) {
                    const existing = this.#quests.get(q.id);
                    if (existing && q.user_status) existing.updateUserStatus(q.user_status);
                }
            }
        } catch (err) {
            const info = classifyQuestError(err, 'CLAIM_REFRESH');
            log(`[WARN][${info.stage}] Could not refresh quests before claim: ${info.message}`);
        }

        const claimable = this.getClaimable();
        let claimed = 0;
        for (const quest of claimable) {
            const questName = quest.config?.messages?.quest_name ?? quest.id;
            try {
                await this.client.post(`/quests/${quest.id}/claim-reward`);
                claimed++;
                log(`[OK][CLAIM_REWARD] Claimed reward for "${questName}"`);
            } catch (err) {
                const info = classifyQuestError(err, 'CLAIM_REWARD');
                log(formatStageError(info, questName));
            }
        }
        return claimed;
    }

    async acceptQuest(questId) {
        const r = await this.client.post(`/quests/${questId}/enroll`, {
            location: 11,
            is_targeted: false,
            metadata_raw: null,
        });
        const quest = this.get(questId);
        quest?.updateUserStatus(extractStatus(r));
        return quest;
    }

    #timeout(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async #refreshQuestStatus(quest, log = console.log) {
        const questName = quest.config?.messages?.quest_name ?? quest.id;
        try {
            const fresh = await this.client.get('/quests/@me');
            const updated = Array.isArray(fresh?.quests)
                ? fresh.quests.find((q) => q.id === quest.id)
                : null;
            if (updated?.user_status) quest.updateUserStatus(updated.user_status);
        } catch (err) {
            const info = classifyQuestError(err, 'STATUS_REFRESH');
            log(`[WARN][${info.stage}] "${questName}": ${info.message}`);
        }
    }

    async doingQuest(quest, log = console.log) {
        const questName = quest.config?.messages?.quest_name ?? quest.id;

        if (!quest.isEnrolledQuest()) {
            log(`[INFO][ENROLL] Enrolling in quest "${questName}"...`);
            try {
                await this.acceptQuest(quest.id);
            } catch (err) {
                const info = classifyQuestError(err, 'ENROLL');
                log(formatStageError(info, questName));
                return false;
            }
        }

        const taskConfig = quest.config?.task_config ?? quest.config?.task_config_v2;
        if (!taskConfig) {
            log(`[FAIL][TASK_CONFIG] "${questName}": task_config is missing from Discord's response.`);
            return false;
        }

        const tasks = taskConfig.tasks ?? {};
        const allKeys = Object.keys(tasks);
        log(`[INFO][TASK_CONFIG] "${questName}": task keys = [${allKeys.join(', ')}]`);

        const TASK_TYPES = Object.values(QuestTaskConfigType);
        const taskName = TASK_TYPES.find((x) => tasks[x] != null);

        if (!taskName) {
            log(`[FAIL][TASK_TYPE] "${questName}": unsupported task type(s) [${allKeys.join(', ')}].`);
            return false;
        }

        log(`[INFO][TASK_TYPE] "${questName}": using task type "${taskName}"`);

        const task = tasks[taskName];
        const secondsNeeded = Number(task.target) || 0;
        const eventName = task.event_name ?? task.type ?? taskName;
        const applicationName = quest.config?.application?.name ?? 'Application';

        if (taskName === 'WATCH_VIDEO' || taskName === 'WATCH_VIDEO_ON_MOBILE') {
            const maxFuture = 10, speed = 7, interval = 1;
            const enrolledAt = quest.userStatus?.enrolled_at
                ? new Date(quest.userStatus.enrolled_at).getTime()
                : Date.now();

            let secondsDone = readProgress(quest, eventName, taskName);
            let completedFlag = quest.isCompleted();
            let consecutiveErrors = 0;

            while (!completedFlag && secondsDone < secondsNeeded) {
                const elapsed = Math.floor((Date.now() - enrolledAt) / 1000);
                const maxAllowed = elapsed + maxFuture;
                const diff = maxAllowed - secondsDone;
                const timestamp = secondsDone + speed;

                if (diff >= speed) {
                    try {
                        const res = await this.client.post(`/quests/${quest.id}/video-progress`, {
                            timestamp: Math.min(secondsNeeded, timestamp + Math.random()),
                        });
                        consecutiveErrors = 0;
                        const status = extractStatus(res);
                        if (status && typeof status === 'object') {
                            quest.updateUserStatus(status);
                        }
                        const serverProgress = readProgress(quest, eventName, taskName);
                        secondsDone = Math.max(serverProgress, Math.min(secondsNeeded, timestamp));
                        log(`[CHECK][VIDEO_PROGRESS] "${questName}" progress=${secondsDone}/${secondsNeeded}`);
                        if (res?.completed_at || res?.user_status?.completed_at || quest.isCompleted()) {
                            completedFlag = true;
                            break;
                        }
                    } catch (err) {
                        const info = classifyQuestError(err, 'VIDEO_PROGRESS');
                        if (isFatalEndpointError(err)) {
                            log(formatStageError(info, questName));
                            return false;
                        }
                        consecutiveErrors++;
                        log(`[WARN][VIDEO_PROGRESS] attempt ${consecutiveErrors} failed for "${questName}": ${info.message}`);
                        if (consecutiveErrors >= 5) {
                            log(`[FAIL][VIDEO_PROGRESS] Too many failures for "${questName}". Stopping.`);
                            return false;
                        }
                    }
                }

                if (secondsDone >= secondsNeeded) break;
                await this.#timeout(interval * 1000);
            }

            try {
                const finalRes = await this.client.post(`/quests/${quest.id}/video-progress`, { timestamp: secondsNeeded });
                const status = extractStatus(finalRes);
                if (status && typeof status === 'object') {
                    quest.updateUserStatus(status);
                }
            } catch (err) {
                const info = classifyQuestError(err, 'VIDEO_FINALIZE');
                if (isFatalEndpointError(err)) {
                    log(formatStageError(info, questName));
                    return false;
                }
                log(`[WARN][VIDEO_FINALIZE] "${questName}": ${info.message}`);
            }

            await this.#refreshQuestStatus(quest, log);
            const finalDone = readProgress(quest, eventName, taskName);
            if (!quest.isCompleted() && finalDone < secondsNeeded) {
                log(`[FAIL][COMPLETE_CHECK] Quest "${questName}" incomplete (${finalDone}/${secondsNeeded}).`);
                return false;
            }

            log(`[OK][COMPLETED] Quest "${questName}" completed!`);
            return true;

        } else if (taskName === 'PLAY_ON_DESKTOP') {
            const interval = 30;
            const maxDurationMs = (secondsNeeded + 600) * 1000;
            const startTime = Date.now();
            let beats = 0, consecutiveErrors = 0;

            while (!quest.isCompleted()) {
                if (Date.now() - startTime > maxDurationMs) {
                    log(`[FAIL][TIMEOUT] Quest "${questName}" timed out before completion.`);
                    try {
                        const res = await this.client.post(`/quests/${quest.id}/heartbeat`, { stream_key: null, terminal: true });
                        quest.updateUserStatus(extractStatus(res));
                    } catch (err) {
                        const info = classifyQuestError(err, 'HEARTBEAT_TIMEOUT_END');
                        log(`[WARN][${info.stage}] "${questName}": ${info.message}`);
                    }
                    return quest.isCompleted();
                }

                try {
                    const res = await this.client.post(`/quests/${quest.id}/heartbeat`, { stream_key: null, terminal: false });
                    quest.updateUserStatus(extractStatus(res));
                    consecutiveErrors = 0;
                } catch (err) {
                    const info = classifyQuestError(err, 'HEARTBEAT');
                    if (isFatalEndpointError(err)) {
                        log(formatStageError(info, questName));
                        return false;
                    }
                    consecutiveErrors++;
                    log(`[WARN][HEARTBEAT] attempt ${consecutiveErrors} failed for "${questName}": ${info.message}`);
                    if (consecutiveErrors >= 5) {
                        log(`[FAIL][HEARTBEAT] Too many failures for "${questName}". Stopping.`);
                        return false;
                    }
                    await this.#timeout(5_000);
                    continue;
                }

                beats++;
                if (beats % 5 === 0) await this.#refreshQuestStatus(quest, log);

                const done = readProgress(quest, eventName, taskName);
                const remaining = Math.max(0, secondsNeeded - done);
                log(`[CHECK][HEARTBEAT] ${applicationName}: ${done}/${secondsNeeded}s (~${Math.ceil(remaining / 60)} min left).`);

                if (done >= secondsNeeded || quest.isCompleted()) break;
                await this.#timeout(interval * 1000);
            }

            try {
                const res = await this.client.post(`/quests/${quest.id}/heartbeat`, { stream_key: null, terminal: true });
                quest.updateUserStatus(extractStatus(res));
            } catch (err) {
                const info = classifyQuestError(err, 'HEARTBEAT_FINAL');
                log(`[WARN][${info.stage}] "${questName}": ${info.message}`);
            }

            await this.#refreshQuestStatus(quest, log);
            const finalDone = readProgress(quest, eventName, taskName);
            if (!quest.isCompleted() && finalDone < secondsNeeded) {
                log(`[FAIL][COMPLETE_CHECK] Quest "${questName}" ended incomplete (${finalDone}/${secondsNeeded}).`);
                return false;
            }

            log(`[OK][COMPLETED] Quest "${questName}" completed!`);
            return true;

        } else if (taskName === 'STREAM_ON_DESKTOP') {
            log(`[FAIL][UNSUPPORTED_TASK] Stream quests cannot be completed automatically. Use Discord desktop app for "${questName}".`);
            return false;
        } else if (taskName === 'PLAY_ACTIVITY') {
            log(`[FAIL][UNSUPPORTED_TASK] Activity quests are not supported. Use Discord desktop app for "${questName}".`);
            return false;
        }

        return false;
    }
}

function extractStatus(res) {
    if (res && typeof res === 'object' && 'user_status' in res && res.user_status) {
        return res.user_status;
    }
    return res;
}

function readProgress(quest, eventName, taskName) {
    const progress = quest.userStatus?.progress;
    if (!progress) return 0;
    const byEvent = eventName ? progress[eventName]?.value : undefined;
    const byTask  = progress[taskName]?.value;
    return Number(byEvent ?? byTask ?? 0) || 0;
}
