import {
    SlashCommandBuilder,
    TextDisplayBuilder,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ComponentType,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
} from 'discord.js';
import { QuestClient } from '../quest/questClient.js';
import { TokenStore } from '../quest/tokenStore.js';
import { enableAutoquest, disableAutoquest, isAutoquestEnabled } from '../quest/autoquestStore.js';
import { PREFIX } from '../utils/config.js';

// ── Active Quest Run Tracker (per userId) ──────────────────────────────────
const activeRuns = new Map();

function startUserRun(userId, mode) {
    const prev = activeRuns.get(userId);
    if (prev) prev.controller.abort();
    const controller = new AbortController();
    activeRuns.set(userId, { controller, mode, startedAt: Date.now() });
    return controller;
}

function clearUserRun(userId, controller) {
    const current = activeRuns.get(userId);
    if (!controller || current?.controller === controller) {
        activeRuns.delete(userId);
    }
}

export function stopUserRun(userId) {
    const current = activeRuns.get(userId);
    if (!current) return false;
    current.controller.abort();
    activeRuns.delete(userId);
    return true;
}

export function getActiveRun(userId) {
    return activeRuns.get(userId) ?? null;
}

// ── TokenStore (shared instance via BOT_TOKEN as secret) ───────────────────
export function makeTokenStore(secret) {
    return new TokenStore(secret);
}

// ── Helpers ────────────────────────────────────────────────────────────────

function sanitizeToken(raw) {
    return raw.trim()
        .replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '')
        .replace(/^`+|`+$/g, '')
        .replace(/^Bot\s+/i, '')
        .trim();
}

function isValidUserToken(token) {
    return token.length >= 50 && /^[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$/.test(token);
}

function text(content) {
    return new TextDisplayBuilder().setContent(content);
}

function shorten(v, max = 100) {
    return String(v ?? '').slice(0, max);
}

function progressBar(p) {
    const pct = Math.max(0, Math.min(100, Number(p) || 0));
    const f = Math.round(pct / 10);
    return '█'.repeat(f) + '░'.repeat(10 - f);
}

function formatDateTag(v) {
    if (!v) return 'N/A';
    const d = new Date(v);
    if (isNaN(d.getTime())) return 'N/A';
    return `<t:${Math.floor(d.getTime() / 1000)}:d>`;
}

function formatRelativeTag(v) {
    if (!v) return 'N/A';
    const d = new Date(v);
    if (isNaN(d.getTime())) return 'N/A';
    return `<t:${Math.floor(d.getTime() / 1000)}:R>`;
}

// 🎯 OFFICIAL QUESTS CDN BANNER RESOLVER
function getQuestBannerUrl(quest) {
    const data = quest?.toJSON?.() ?? {};
    const config = quest?.config ?? data.config ?? {};
    const assets = config.assets ?? {};
    const questId = quest?.id || data.id;

    const keys = ['hero', 'quest_bar_hero', 'game_tile', 'logotype', 'banner'];
    for (const key of keys) {
        const raw = assets[key] || config[key];
        if (!raw || typeof raw !== 'string') continue;
        const asset = raw.trim();
        if (!asset) continue;

        if (asset.startsWith('http')) return asset;
        if (asset.startsWith('quests/')) return `https://cdn.discordapp.com/${asset}`;
        if (questId) return `https://cdn.discordapp.com/quests/${questId}/${asset}`;
    }

    const appId = quest?.application?.id || config.application?.id || data.application?.id || config.application_id;
    const gameTile = assets.game_tile || config.game_tile;
    if (appId && gameTile) {
        return `https://cdn.discordapp.com/app-assets/${appId}/quest-assets/${gameTile}.png`;
    }

    return null;
}

function buildBannerComponent(quest) {
    const bannerUrl = getQuestBannerUrl(quest);
    if (bannerUrl && bannerUrl.startsWith('https://')) {
        try {
            return new MediaGalleryBuilder().addItems(
                new MediaGalleryItemBuilder().setURL(bannerUrl),
            );
        } catch {}
    }
    return null;
}

// ── UI Builders (Plain Components V2 — No Container Accent Line) ──────────

function buildLinkModal() {
    const modal = new ModalBuilder()
        .setCustomId('link_token_modal')
        .setTitle('Link Your Discord Token');
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('link_token_input')
                .setLabel('Your Discord user token')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('Paste your token here...')
                .setRequired(true),
        ),
    );
    return modal;
}

function buildLinkPrompt() {
    return {
        components: [
            text(
                `# 🔗 Token Required\n` +
                `You need to link your Discord token before using quest commands.\n\n` +
                `Click **Link Token** below — a popup will appear where you can paste your token.\n\n` +
                `**How to get your token:**\n` +
                `\`1.\` Open Discord in your **browser** (not the app)\n` +
                `\`2.\` Press \`Ctrl+Shift+I\` → **Network** tab → filter \`XHR\`\n` +
                `\`3.\` Send any message, click the request, find \`Authorization\` in headers\n` +
                `\`4.\` Copy that value and paste it into the popup\n\n` +
                `> ⚠️ This is your **user token**, NOT your bot token.`,
            ),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('link_prompt')
                    .setLabel('🔗 Link Token')
                    .setStyle(ButtonStyle.Primary),
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    };
}

function buildNoQuestsCard() {
    return {
        components: [
            text(
                `# 🔍 No Quests Available\n\n` +
                `📑 There are no active, uncompleted quests on your account right now.\n\n` +
                `⚙️ New quests drop periodically — check back later!\n\n` +
                `-# 🔔 Use \`${PREFIX}autoquest\` to auto-complete quests when they drop`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    };
}

function buildExpiredTokenCard() {
    return {
        components: [
            text(
                `# ❌ Token Expired\n` +
                `Your saved token was rejected by Discord — it has likely expired.\n\n` +
                `**Your token has been removed.** Re-link with \`/link\` or \`${PREFIX}link\`.`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    };
}

function buildErrorCard(err) {
    const msg = err?.message ?? String(err);
    const is401 = msg.includes('401');
    return {
        components: [
            text(
                is401
                    ? `# ❌ Invalid or Expired Token\nRe-link your token with \`${PREFIX}link\`.`
                    : `# ❌ Error\n${msg.slice(0, 800)}`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    };
}

function buildQuestSelectCard(quests) {
    const ICONS = {
        PLAY_ON_DESKTOP: '🖥️',
        WATCH_VIDEO: '🎬',
        STREAM_ON_DESKTOP: '📺',
        PLAY_ACTIVITY: '🎮',
        WATCH_VIDEO_ON_MOBILE: '📱',
    };

    const lines = quests.map((q, i) => {
        const tasks = (q.config.task_config ?? q.config.task_config_v2)?.tasks ?? {};
        const taskKey = Object.keys(tasks)[0] ?? '';
        const icon = ICONS[taskKey] ?? '⚙️';
        return `**${i + 1}.** ${icon} **${q.config.messages.quest_name}**\n> *${q.config.messages.game_title}*  •  Expires ${formatRelativeTag(q.config.expires_at)}`;
    }).join('\n\n');

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`quest_select_${Date.now()}`)
        .setPlaceholder('Pick a quest...')
        .addOptions(
            quests.map((q) => {
                const tasks = (q.config.task_config ?? q.config.task_config_v2)?.tasks ?? {};
                const taskKey = Object.keys(tasks)[0] ?? '';
                return {
                    label: shorten(`${q.config.messages.game_title}: ${q.config.messages.quest_name}`, 95),
                    description: shorten(q.config.messages.game_title, 100),
                    value: String(q.id),
                    emoji: ICONS[taskKey] ?? '⚙️',
                };
            }),
        );

    const previewBanner = buildBannerComponent(quests[0]);
    const components = [
        text(`# 🎮 ${quests.length} Quest${quests.length !== 1 ? 's' : ''} Available\n${lines}\n\n*Use the dropdown below to pick one.*`),
    ];
    if (previewBanner) components.push(previewBanner);
    components.push(new ActionRowBuilder().addComponents(menu));

    return { components, flags: MessageFlags.IsComponentsV2 };
}

function buildQuestPanelCard(quest, phase, claimed = 0, failReason = '') {
    const cfg = quest.config ?? {};
    const msgs = cfg.messages ?? {};
    const gameTitle = msgs.game_title || cfg.application?.name || 'Unknown Game';
    const publisher = msgs.game_publisher || 'Unknown Publisher';
    const questName = msgs.quest_name || 'Discord Quest';

    const rewardsList = cfg.rewards_config?.rewards ?? [];
    const rewardTexts = rewardsList.map((r) => {
        const rName = r.messages?.name || 'Reward';
        if (r.orb_quantity) return `${r.orb_quantity} Orbs`;
        if (r.quantity) return `${r.quantity}d Nitro`;
        return rName;
    });
    const rewardSummary = rewardTexts.length ? rewardTexts.join(', ') : 'Exclusive Reward';

    const pct = phase === 'done' ? 100 : 0;
    const statusLabel = phase === 'done'
        ? '✅ Quest Complete!'
        : phase === 'stopped'
        ? '🛑 Quest Stopped'
        : phase === 'failed'
        ? '❌ Quest Failed'
        : '⚙️ Solving Quest...';

    let info = `# 🛠️ ${gameTitle}\n`;
    info += `### ✨ Quest Overview\n`;
    info += `🎁 **Reward:** ${rewardSummary} ✨\n`;
    info += `🟢 **Game:** ${gameTitle}\n`;
    info += `📋 **Publisher:** ${publisher}\n`;
    info += `📅 **Enrolled At:** ${formatDateTag(quest.userStatus?.enrolled_at)}\n`;
    info += `➡️ **Expires At:** ${formatDateTag(cfg.expires_at)} (${formatRelativeTag(cfg.expires_at)})\n\n`;
    info += `### 📊 Live Progress\n`;
    info += `**Status:** ${statusLabel}\n`;
    info += `**Progress:** \`${pct}%\` \`${progressBar(pct)}\`\n`;

    if (phase === 'failed' && failReason) {
        info += `\`\`\`prolog\n${failReason.slice(0, 300)}\n\`\`\`\n`;
    }

    const TASK_META = {
        PLAY_ON_DESKTOP:       { icon: '🖥️', label: 'Play on Desktop' },
        WATCH_VIDEO:           { icon: '🎬', label: 'Watch Video' },
        STREAM_ON_DESKTOP:     { icon: '📺', label: 'Stream on Desktop' },
        PLAY_ACTIVITY:         { icon: '🎮', label: 'Play Activity' },
        WATCH_VIDEO_ON_MOBILE: { icon: '📱', label: 'Watch Video on Mobile' },
    };

    const taskLines = Object.entries((cfg.task_config ?? cfg.task_config_v2)?.tasks ?? {}).map(([type, task]) => {
        const meta = TASK_META[type] ?? { icon: '⚙️', label: type.replace(/_/g, ' ') };
        let dur = '';
        if (type === 'PLAY_ON_DESKTOP' || type === 'STREAM_ON_DESKTOP') {
            dur = ` for **${Math.ceil((task.target || 900) / 60)} min**`;
        } else if (type === 'WATCH_VIDEO' || type === 'WATCH_VIDEO_ON_MOBILE') {
            const s = task.target || 0;
            dur = s >= 60 ? ` for **${Math.ceil(s / 60)} min**` : ` for **${s}s**`;
        }
        return `${meta.icon} ${meta.label}${dur}${phase === 'done' ? '  ✅' : ''}`;
    });

    info += `\n### 📋 Tasks Required:\n${taskLines.join('\n') || '*Unknown task*'}`;

    if (phase === 'done' && claimed > 0) {
        info += `\n\n-# 🎁 ${claimed} reward(s) claimed`;
    } else if (phase === 'starting') {
        info += `\n\n-# Use \`${PREFIX}stop\` to cancel`;
    } else if (phase === 'stopped') {
        info += `\n\n-# Cancelled via \`${PREFIX}stop\``;
    }

    const components = [text(info)];
    const banner = buildBannerComponent(quest);
    if (banner) components.push(banner);

    components.push(
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setLabel(`View ${gameTitle} Quest on Discord`)
                .setStyle(ButtonStyle.Link)
                .setURL(`https://discord.com/quests/${quest.id}`),
        ),
    );

    return { components, flags: MessageFlags.IsComponentsV2 };
}

// ── Quest Runners ──────────────────────────────────────────────────────────

async function runQuestOne(userId, tokenStore, send) {
    const token = tokenStore.get(userId);
    if (!token) { await send(buildLinkPrompt()); return false; }

    const controller = startUserRun(userId, 'one');
    const { signal } = controller;

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        if (signal.aborted) return false;

        const valid = manager.filterQuestsValid();
        if (valid.length === 0) { await send(buildNoQuestsCard()); return false; }

        const selMsg = await send(buildQuestSelectCard(valid));

        let selectedId;
        try {
            const interaction = await selMsg.awaitMessageComponent({
                filter: (i) => i.user.id === userId,
                time: 60_000,
                componentType: ComponentType.StringSelect,
            });
            await interaction.deferUpdate();
            selectedId = interaction.values[0];
        } catch {
            await selMsg.edit({
                components: [text(`# ⏱️ Timed Out\nNo quest was selected within 60 seconds. Run \`${PREFIX}quest\` again.`)],
                flags: MessageFlags.IsComponentsV2,
            });
            return false;
        }

        const quest = valid.find((q) => String(q.id) === String(selectedId)) ?? valid[0];

        if (signal.aborted) {
            await selMsg.edit(buildQuestPanelCard(quest, 'stopped')).catch(() => {});
            return false;
        }

        await selMsg.edit(buildQuestPanelCard(quest, 'starting')).catch(() => {});

        const logs = [];
        const log = (m) => { console.log(m); logs.push(m); };
        const questDone = await manager.doingQuest(quest, log, signal);

        if (signal.aborted) {
            await selMsg.edit(buildQuestPanelCard(quest, 'stopped')).catch(() => {});
            return false;
        }

        if (!questDone) {
            const failReason = logs.filter((l) => l.startsWith('[FAIL]')).slice(-2).join('\n') || logs.slice(-3).join('\n') || 'Could not be completed automatically.';
            await selMsg.edit(buildQuestPanelCard(quest, 'failed', 0, failReason)).catch(() => {});
            return false;
        }

        const claimed = await manager.claimRewards(log).catch(() => 0);
        await selMsg.edit(buildQuestPanelCard(quest, 'done', claimed)).catch(() => {});
        return true;
    } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') return false;
        const msg = err?.message ?? String(err);
        if (msg.includes('401') && tokenStore.has(userId)) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            await send(buildExpiredTokenCard()).catch(() => {});
        } else {
            await send(buildErrorCard(err)).catch(() => {});
        }
        return false;
    } finally {
        clearUserRun(userId, controller);
    }
}

async function runQuestAll(userId, tokenStore, send) {
    const token = tokenStore.get(userId);
    if (!token) { await send(buildLinkPrompt()); return false; }

    const controller = startUserRun(userId, 'all');
    const { signal } = controller;

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        if (signal.aborted) return false;

        const valid = manager.filterQuestsValid();
        if (valid.length === 0) { await send(buildNoQuestsCard()); return false; }

        const progressMsgs = await Promise.all(valid.map((q) => send(buildQuestPanelCard(q, 'starting'))));

        const questLogs = valid.map(() => []);
        const questResults = await Promise.allSettled(
            valid.map((quest, i) => {
                const log = (m) => { console.log(m); questLogs[i].push(m); };
                return manager.doingQuest(quest, log, signal);
            }),
        );

        if (signal.aborted) {
            await Promise.allSettled(
                valid.map((q, idx) => progressMsgs[idx].edit(buildQuestPanelCard(q, 'stopped'))),
            );
            return false;
        }

        const completed = valid.filter((_, i) => questResults[i].status === 'fulfilled' && questResults[i].value === true);
        const skipped = valid.filter((_, i) => questResults[i].status === 'rejected' || (questResults[i].status === 'fulfilled' && questResults[i].value === false));

        await Promise.allSettled(skipped.map((q) => {
            const idx = valid.indexOf(q);
            const failLogs = questLogs[idx].filter((l) => l.startsWith('[FAIL]'));
            const reason = questResults[idx].status === 'rejected'
                ? questResults[idx].reason?.message ?? 'Unknown error'
                : failLogs.slice(-2).join('\n') || questLogs[idx].slice(-3).join('\n') || 'Could not be completed automatically.';
            return progressMsgs[idx].edit(buildQuestPanelCard(q, 'failed', 0, reason));
        }));

        if (completed.length === 0) {
            await send({
                components: [text(`# ⚠️ No Quests Auto-Completed\nAll quests require manual completion via the Discord desktop or mobile app.`)],
                flags: MessageFlags.IsComponentsV2,
            });
            return false;
        }

        const claimed = await manager.claimRewards(console.log).catch(() => 0);
        const claimedPer = completed.length > 0 ? Math.floor(claimed / completed.length) : 0;

        await Promise.allSettled(completed.map((q, i) => {
            const idx = valid.indexOf(q);
            return progressMsgs[idx].edit(buildQuestPanelCard(q, 'done', i === 0 ? claimed : claimedPer));
        }));
        return true;
    } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') return false;
        const msg = err?.message ?? String(err);
        if (msg.includes('401') && tokenStore.has(userId)) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            await send(buildExpiredTokenCard()).catch(() => {});
        } else {
            await send(buildErrorCard(err)).catch(() => {});
        }
        return false;
    } finally {
        clearUserRun(userId, controller);
    }
}

async function runQuestList(userId, tokenStore, send) {
    const token = tokenStore.get(userId);
    if (!token) { await send(buildLinkPrompt()); return; }

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        const all = manager.list();
        if (all.length === 0) { await send(buildNoQuestsCard()); return; }

        const TASK_META = {
            PLAY_ON_DESKTOP:       { icon: '🖥️', label: 'Play on Desktop' },
            WATCH_VIDEO:           { icon: '🎬', label: 'Watch Video' },
            STREAM_ON_DESKTOP:     { icon: '📺', label: 'Stream on Desktop' },
            PLAY_ACTIVITY:         { icon: '🎮', label: 'Play Activity' },
            WATCH_VIDEO_ON_MOBILE: { icon: '📱', label: 'Watch Video on Mobile' },
        };

        for (const q of all.slice(0, 10)) {
            const cfg = q.config ?? {};
            const msgs = cfg.messages ?? {};
            const stLabel = q.isCompleted() ? '✅ Completed'
                : q.isExpired()        ? '🔴 Expired'
                : q.isEnrolledQuest()  ? '⏳ In Progress'
                :                        '🔵 Available';

            const taskLines = Object.entries((cfg.task_config ?? cfg.task_config_v2)?.tasks ?? {}).map(([type, task]) => {
                const meta = TASK_META[type] ?? { icon: '⚙️', label: type.replace(/_/g, ' ') };
                let dur = '';
                if (type === 'PLAY_ON_DESKTOP' || type === 'STREAM_ON_DESKTOP') dur = `  •  **${Math.ceil((task.target || 0) / 60)} min**`;
                else if (type === 'WATCH_VIDEO' || type === 'WATCH_VIDEO_ON_MOBILE') {
                    const s = task.target || 0;
                    dur = s >= 60 ? `  •  **${Math.ceil(s / 60)} min**` : `  •  **${s}s**`;
                }
                return `${meta.icon} ${meta.label}${dur}`;
            });

            const rewardLines = (cfg.rewards_config?.rewards ?? []).map((r) => {
                let line = `**${r.messages?.name || 'Reward'}**`;
                if (r.orb_quantity) line += `  ✦ *(${r.orb_quantity} Orbs)*`;
                else if (r.quantity) line += `  *(${r.quantity}d Nitro)*`;
                return line;
            });

            const components = [
                text(
                    `# ${stLabel} — ${msgs.quest_name || 'Discord Quest'}\n` +
                    `*${msgs.game_title || 'Unknown Game'}*  •  ${msgs.game_publisher || 'Unknown Publisher'}\n\n` +
                    `📅 **Expires:** ${formatRelativeTag(cfg.expires_at)} (${formatDateTag(cfg.expires_at)})\n\n` +
                    `📋 **Task**\n${taskLines.join('\n') || '*Unknown*'}\n\n` +
                    `🎁 **Reward**\n${rewardLines.join('\n') || '*No rewards listed*'}`,
                ),
            ];
            const banner = buildBannerComponent(q);
            if (banner) components.push(banner);

            await send({ components, flags: MessageFlags.IsComponentsV2 });
        }

        if (all.length > 10) {
            await send({
                components: [text(`-# …and **${all.length - 10}** more quest(s) not shown.`)],
                flags: MessageFlags.IsComponentsV2,
            });
        }
    } catch (err) {
        await send(buildErrorCard(err)).catch(() => {});
    }
}

async function runStop(userId, replyFn) {
    const stopped = stopUserRun(userId);
    await replyFn({
        components: [
            text(
                stopped
                    ? `# 🛑 Quest Run Stopped\nYour active quest task has been stopped.\n\nUse \`${PREFIX}quest\` or \`${PREFIX}q\` whenever you want to start again.`
                    : `# ℹ️ Nothing Running\nYou don't have an active quest run right now.`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    });
}

async function runStatus(userId, tokenStore, replyFn) {
    const token = tokenStore.get(userId);
    const autoOn = isAutoquestEnabled(userId);
    const activeRun = getActiveRun(userId);

    let tokenStatus = '🔴 Not Linked';
    if (token) {
        try {
            const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: token } });
            if (res.ok) {
                const data = await res.json();
                const name = data.global_name || data.username || 'Linked Account';
                tokenStatus = `🟢 Valid (**${name}**)`;
            } else if (res.status === 401) {
                tokenStore.remove(userId);
                disableAutoquest(userId);
                tokenStatus = '🔴 Expired (Removed)';
            } else {
                tokenStatus = `🟡 Check Failed (HTTP ${res.status})`;
            }
        } catch {
            tokenStatus = '🟡 Network Check Failed';
        }
    }

    const runStatusText = activeRun
        ? `⚙️ Running (\`${activeRun.mode === 'all' ? 'questall' : 'quest'}\`) • Started ${formatRelativeTag(activeRun.startedAt)}`
        : '⚪ Idle';

    await replyFn({
        components: [
            text(
                `# 📊 Bot & Quest Status\n` +
                `🔑 **Token:** ${tokenStatus}\n` +
                `🤖 **Auto-Quest:** ${autoOn ? '🟢 Enabled' : '⚪ Disabled'}\n` +
                `▶️ **Active Task:** ${runStatusText}\n\n` +
                `-# Shortcuts: \`${PREFIX}s\` = status • \`${PREFIX}q\` = questall • \`${PREFIX}stop\` = stop`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    });
}

async function runTokenCheck(userId, tokenStore, replyFn) {
    const token = tokenStore.get(userId);

    if (!token) {
        await replyFn({
            components: [text(`# No Token Saved\nYou don't have a saved token. Use \`${PREFIX}link\` to save one.`)],
            flags: MessageFlags.IsComponentsV2,
        });
        return;
    }

    let valid = false, accountName = '';
    try {
        const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: token } });
        valid = res.ok;
        if (res.ok) {
            const data = await res.json();
            accountName = data.global_name || data.username || '';
        }
    } catch { valid = false; }

    await replyFn({
        components: [
            text(
                valid
                    ? `# ✅ Token is Valid\nLinked as **"${accountName}"**.\n\nYour saved token is working correctly.`
                    : `# ❌ Token Invalid or Expired\nYour saved token was rejected by Discord.\nUse \`${PREFIX}unlink\` then \`${PREFIX}link\` to save a fresh token.`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    });
    if (!valid) tokenStore.remove(userId);
}

async function runAutoquestToggle(userId, tokenStore, replyFn) {
    if (isAutoquestEnabled(userId)) {
        disableAutoquest(userId);
        await replyFn({
            components: [text(`# 🤖 Auto-Quest Disabled\nI'll no longer auto-run new quests for you.\nUse \`${PREFIX}autoquest\` again to turn it back on.`)],
            flags: MessageFlags.IsComponentsV2,
        });
        return;
    }
    if (!tokenStore.has(userId)) {
        await replyFn({
            components: [text(`# ❌ No Saved Token\nAuto-Quest needs your Discord user token.\n\n**Use \`${PREFIX}link\` first**, then run \`${PREFIX}autoquest\` again.`)],
            flags: MessageFlags.IsComponentsV2,
        });
        return;
    }
    enableAutoquest(userId);
    await replyFn({
        components: [
            text(
                `# 🤖 Auto-Quest Enabled!\nEvery new Discord quest that drops will be **auto-completed for you** in the background.\n\nI'll DM you a summary once each quest finishes.\n\nUse \`${PREFIX}autoquest\` again to turn this off.\n\n-# Keep your saved token fresh with \`${PREFIX}tokencheck\`.`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    });
}

// ── Slash + Prefix exports ─────────────────────────────────────────────────

export const questCmd = {
    data: new SlashCommandBuilder().setName('quest').setDescription('Pick and complete one Discord quest'),
    prefix: 'quest',
    async execute(interaction, client) {
        await interaction.deferReply();
        await runQuestOne(interaction.user.id, client.tokenStore, (opts) => interaction.followUp(opts));
    },
    async prefixExecute(message, _args, client) {
        await runQuestOne(message.author.id, client.tokenStore, (opts) => message.channel.send(opts));
    },
};

export const questAllCmd = {
    data: new SlashCommandBuilder().setName('questall').setDescription('Complete all quests at once'),
    prefix: 'questall',
    aliases: ['q'],
    async execute(interaction, client) {
        await interaction.deferReply();
        await runQuestAll(interaction.user.id, client.tokenStore, (opts) => interaction.followUp(opts));
    },
    async prefixExecute(message, _args, client) {
        await runQuestAll(message.author.id, client.tokenStore, (opts) => message.channel.send(opts));
    },
};

export const qCmd = {
    data: questAllCmd.data,
    prefix: 'q',
    aliases: ['questall'],
    execute: questAllCmd.execute,
    prefixExecute: questAllCmd.prefixExecute,
};

export const stopCmd = {
    data: new SlashCommandBuilder().setName('stop').setDescription('Stop your currently running quest task'),
    prefix: 'stop',
    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await runStop(interaction.user.id, (opts) => interaction.editReply(opts));
    },
    async prefixExecute(message) {
        await runStop(message.author.id, (opts) => message.reply(opts));
    },
};

export const statusCmd = {
    data: new SlashCommandBuilder().setName('status').setDescription('Check your token, auto-quest, and active run status'),
    prefix: 'status',
    aliases: ['s'],
    async execute(interaction, client) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await runStatus(interaction.user.id, client.tokenStore, (opts) => interaction.editReply(opts));
    },
    async prefixExecute(message, _args, client) {
        await runStatus(message.author.id, client.tokenStore, (opts) => message.reply(opts));
    },
};

export const sCmd = {
    data: statusCmd.data,
    prefix: 's',
    aliases: ['status'],
    execute: statusCmd.execute,
    prefixExecute: statusCmd.prefixExecute,
};

export const questListCmd = {
    data: new SlashCommandBuilder().setName('questlist').setDescription('List all Discord quests and their status'),
    prefix: 'questlist',
    async execute(interaction, client) {
        await interaction.deferReply();
        await runQuestList(interaction.user.id, client.tokenStore, (opts) => interaction.followUp(opts));
    },
    async prefixExecute(message, _args, client) {
        await runQuestList(message.author.id, client.tokenStore, (opts) => message.channel.send(opts));
    },
};

export const tokenCheckCmd = {
    data: new SlashCommandBuilder().setName('tokencheck').setDescription('Check whether your saved Discord token is still valid'),
    prefix: 'tokencheck',
    async execute(interaction, client) {
        await interaction.deferReply({ flags: 64 });
        await runTokenCheck(interaction.user.id, client.tokenStore, (opts) => interaction.editReply(opts));
    },
    async prefixExecute(message, _args, client) {
        await runTokenCheck(message.author.id, client.tokenStore, (opts) => message.reply(opts));
    },
};

export const autoquestCmd = {
    data: new SlashCommandBuilder().setName('autoquest').setDescription('Auto-complete every new quest the moment it drops'),
    prefix: 'autoquest',
    async execute(interaction, client) {
        await interaction.deferReply({ flags: 64 });
        await runAutoquestToggle(interaction.user.id, client.tokenStore, (opts) => interaction.editReply(opts));
    },
    async prefixExecute(message, _args, client) {
        await runAutoquestToggle(message.author.id, client.tokenStore, (opts) => message.reply(opts));
    },
};

// ── Link / Unlink ──────────────────────────────────────────────────────────

export const linkCmd = {
    data: new SlashCommandBuilder().setName('link').setDescription('Save your Discord token so you never have to enter it again'),
    prefix: 'link',

    async execute(interaction) {
        await interaction.showModal(buildLinkModal());
    },

    async prefixExecute(message, args, client) {
        const ts = client.tokenStore;
        const inlineToken = args.join('').trim();

        if (inlineToken) {
            try { await message.delete(); } catch {}
            const token = sanitizeToken(inlineToken);

            const sendDM = async (payload) => {
                const user = await client.users.fetch(message.author.id).catch(() => null);
                const dm = await user?.createDM().catch(() => null);
                await dm?.send(payload).catch(() => {});
            };

            if (!isValidUserToken(token)) {
                await sendDM({
                    components: [text(`# ❌ Invalid Token Format\nThat doesn't look like a valid Discord token. Copy the **Authorization** header value exactly.`)],
                    flags: MessageFlags.IsComponentsV2,
                });
                return;
            }

            let accountName = '', verifyOk = false;
            try {
                const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: token } });
                verifyOk = res.ok;
                if (res.ok) {
                    const data = await res.json();
                    accountName = data.global_name || data.username || '';
                }
            } catch {}

            if (!verifyOk) {
                await sendDM({
                    components: [text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`)],
                    flags: MessageFlags.IsComponentsV2,
                });
                return;
            }

            ts.save(message.author.id, token);
            await sendDM({
                components: [
                    text(
                        `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`${PREFIX}quest\`, \`${PREFIX}questall\` (\`${PREFIX}q\`), and \`${PREFIX}questlist\`.\nTo remove it, use \`${PREFIX}unlink\`.`,
                    ),
                ],
                flags: MessageFlags.IsComponentsV2,
            });
            return;
        }

        await message.reply(buildLinkPrompt());
    },
};

export const unlinkCmd = {
    data: new SlashCommandBuilder().setName('unlink').setDescription('Remove your saved Discord token'),
    prefix: 'unlink',

    async execute(interaction, client) {
        stopUserRun(interaction.user.id);
        const removed = client.tokenStore.remove(interaction.user.id);
        disableAutoquest(interaction.user.id);
        await interaction.reply({
            components: [
                text(
                    removed
                        ? `# 🔓 Token Unlinked\nYour saved token has been removed.`
                        : `# No Token Saved\nYou don't have a saved token.`,
                ),
            ],
            flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        });
    },

    async prefixExecute(message, _args, client) {
        stopUserRun(message.author.id);
        const removed = client.tokenStore.remove(message.author.id);
        disableAutoquest(message.author.id);
        await message.reply({
            components: [
                text(
                    removed
                        ? `# 🔓 Token Unlinked\nYour saved token has been removed.`
                        : `# No Token Saved\nYou don't have a saved token.`,
                ),
            ],
            flags: MessageFlags.IsComponentsV2,
        });
    },
};

// ── Modal Submit Handler (called from interactionCreate) ───────────────────
export async function handleLinkModal(interaction, client) {
    const ts = client.tokenStore;
    const raw = interaction.fields.getTextInputValue('link_token_input');
    const token = sanitizeToken(raw);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (!isValidUserToken(token)) {
        await interaction.editReply({
            components: [text(`# ❌ Invalid Token Format\nThat doesn't look like a valid Discord token. Copy the **Authorization** header value exactly.`)],
            flags: MessageFlags.IsComponentsV2,
        });
        return;
    }

    let accountName = '', verifyOk = false;
    try {
        const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: token } });
        verifyOk = res.ok;
        if (res.ok) {
            const data = await res.json();
            accountName = data.global_name || data.username || '';
        }
    } catch {}

    if (!verifyOk) {
        await interaction.editReply({
            components: [text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`)],
            flags: MessageFlags.IsComponentsV2,
        });
        return;
    }

    ts.save(interaction.user.id, token);
    await interaction.editReply({
        components: [
            text(
                `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`/quest\`, \`/questall\`, and \`/questlist\`.\nTo remove it, use \`/unlink\`.`,
            ),
        ],
        flags: MessageFlags.IsComponentsV2,
    });
}

// ── Button: link_prompt handler (called from interactionCreate) ────────────
export async function handleLinkPromptButton(interaction) {
    await interaction.showModal(buildLinkModal());
}

// ── AutoQuest runner (called from questWatcher) ────────────────────────────
export async function runAutoquestForUser(userId, quest, tokenStore, discordClient) {
    const token = tokenStore.get(userId);
    if (!token) { disableAutoquest(userId); return; }

    const { QuestClient: QC } = await import('../quest/questClient.js');
    const { Quest: Q } = await import('../quest/quest.js');
    const qc = new QC(token);
    const logs = [];
    const log = (m) => { console.log(`[AutoQuest:${userId}]`, m); logs.push(m); };

    try {
        const manager = await qc.fetchQuests();
        let live = manager.get(quest.id);
        if (!live) {
            live = Q.create({ id: quest.id, config: quest.config, user_status: null, targeted_content: quest.targetedContent, preview: quest.preview });
        }
        if (live.isCompleted() || live.isExpired()) return;

        await manager.doingQuest(live, log);

        let claimManager = manager;
        try { claimManager = await qc.fetchQuests(); } catch { if (!manager.hasQuest(live.id)) manager.upsert(live); }

        const claimed = await claimManager.claimRewards(log).catch(() => 0);

        try {
            const user = await discordClient.users.fetch(userId);
            const dm = await user.createDM();
            await dm.send({
                components: [
                    text(
                        `# 🤖 Auto-Quest Complete!\n**${live.config.messages.quest_name}** has been completed automatically.\n${claimed > 0 ? `🎁 **${claimed}** reward(s) claimed.\n` : ''}\nUse \`${PREFIX}autoquest\` to disable.`,
                    ),
                ],
                flags: MessageFlags.IsComponentsV2,
            });
        } catch {}
    } catch (err) {
        const msg = err?.message ?? String(err);
        console.error(`[AutoQuest:${userId}] Error:`, msg);
        if (msg.includes('401')) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            try {
                const user = await discordClient.users.fetch(userId);
                const dm = await user.createDM();
                await dm.send({
                    components: [text(`# 🤖 Auto-Quest Paused\nYour saved token expired. Run \`${PREFIX}link\` to re-link, then \`${PREFIX}autoquest\` to re-enable.`)],
                    flags: MessageFlags.IsComponentsV2,
                });
            } catch {}
        }
    }
}
