import {
    SlashCommandBuilder,
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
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

const BATCH_CONCURRENCY = 2;
const BATCH_STEP_DELAY_MS = 450;

// ── Active Quest Run Tracker (per userId) ──────────────────────────────────
const activeRuns = new Map();

function startUserRun(userId, mode, questId = null) {
    const prev = activeRuns.get(userId);
    if (prev) prev.controller.abort();
    const controller = new AbortController();
    activeRuns.set(userId, { controller, mode, questId, startedAt: Date.now() });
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

// ── Patch & Auth Classification System ─────────────────────────────────────
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function extractHttpStatus(err) {
    if (typeof err?.status === 'number') return err.status;
    const msg = String(err?.message ?? err ?? '');
    const m = msg.match(/\b(400|401|403|404|405|429|500|502|503|504)\b/);
    return m ? Number(m[1]) : null;
}

function isAuthError(err) {
    const status = extractHttpStatus(err);
    return status === 401;
}

function isPatchSuspectError(err) {
    const status = extractHttpStatus(err);
    return status === 400 || status === 403 || status === 404 || status === 405;
}

function classifyFailure(err, fallback = 'Unknown error') {
    const msg = err?.message ?? String(err ?? fallback);
    if (isAuthError(err)) {
        return { kind: 'AUTH_401', label: '🔑 Token Unauthorized (401)', detail: msg };
    }
    if (isPatchSuspectError(err)) {
        const st = extractHttpStatus(err);
        return {
            kind: 'PATCH_SUSPECT',
            label: `🧩 Possible API/Endpoint Patch (HTTP ${st})`,
            detail: `[PATCH DETECTED] ${msg}`,
        };
    }
    return { kind: 'OTHER', label: '❌ Quest Failed', detail: msg };
}

async function runWithConcurrency(items, concurrency, worker, signal) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function nextWorker() {
        while (!signal?.aborted) {
            const idx = nextIndex++;
            if (idx >= items.length) break;
            try {
                results[idx] = { status: 'fulfilled', value: await worker(items[idx], idx) };
            } catch (reason) {
                results[idx] = { status: 'rejected', reason };
            }
            if (!signal?.aborted && BATCH_STEP_DELAY_MS > 0) {
                await sleep(BATCH_STEP_DELAY_MS);
            }
        }
    }

    const workers = Array.from(
        { length: Math.min(concurrency, items.length) },
        () => nextWorker(),
    );
    await Promise.all(workers);

    for (let i = 0; i < results.length; i++) {
        if (!results[i]) {
            results[i] = { status: 'rejected', reason: new Error('Aborted before execution') };
        }
    }
    return results;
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

function formatClock(d = new Date()) {
    return [
        String(d.getHours()).padStart(2, '0'),
        String(d.getMinutes()).padStart(2, '0'),
        String(d.getSeconds()).padStart(2, '0'),
    ].join(':');
}

function getTasks(c) {
    return c?.task_config?.tasks ?? c?.task_config_v2?.tasks ?? {};
}

function getTaskProgress(type, cfg, status) {
    if (!status) return 0;
    const target = Number(cfg?.target ?? 1);
    if (!Number.isFinite(target) || target <= 0) return 0;
    const p = status.progress ?? {}, d = status.details ?? {};
    const en = cfg?.event_name ?? cfg?.type ?? type;
    const cand = [d[type]?.progress, d[type]?.value, d[en]?.progress, p[type]?.value, p[type]?.progress, p[en]?.value];
    let cur = 0;
    for (const item of cand) {
        if (item == null) continue;
        const v = typeof item === 'object' ? (item.value ?? item.progress) : item;
        const n = Number(v);
        if (Number.isFinite(n)) { cur = Math.max(0, n); break; }
    }
    if (status.stream_progress_seconds != null) cur = Math.max(cur, Number(status.stream_progress_seconds) || 0);
    if (status.video_progress_seconds != null) cur = Math.max(cur, Number(status.video_progress_seconds) || 0);
    return Math.min(100, Math.floor((cur / target) * 100));
}

function extractPercentFromLog(msg) {
    const str = String(msg ?? '');
    const pctMatch = str.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    if (pctMatch) {
        return Math.min(100, Math.max(0, Math.floor(Number(pctMatch[1]))));
    }
    const fracMatch = str.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
    if (fracMatch) {
        const cur = Number(fracMatch[1]);
        const tot = Number(fracMatch[2]);
        if (Number.isFinite(cur) && Number.isFinite(tot) && tot > 0) {
            return Math.min(100, Math.max(0, Math.floor((cur / tot) * 100)));
        }
    }
    return null;
}

function resolveAssetUrl(raw, questId, appId) {
    if (!raw || typeof raw !== 'string') return null;
    const val = raw.trim();
    if (!val) return null;

    if (/^https?:\/\//i.test(val)) return val;
    if (val.startsWith('//')) return `https:${val}`;
    if (val.startsWith('quests/')) return `https://cdn.discordapp.com/${val}`;

    const hasExt = /\.(png|jpe?g|webp|gif)(\?.*)?$/i.test(val);
    if (questId) {
        return hasExt
            ? `https://cdn.discordapp.com/quests/${questId}/${val}`
            : `https://cdn.discordapp.com/quests/${questId}/${val}`;
    }
    if (appId) {
        return hasExt
            ? `https://cdn.discordapp.com/app-assets/${appId}/quest-assets/${val}`
            : `https://cdn.discordapp.com/app-assets/${appId}/quest-assets/${val}.png`;
    }
    return null;
}

// 🎯 OFFICIAL QUESTS CDN BANNER RESOLVER (NO THUMBNAIL / NO LOGO)
function getQuestBanner(quest) {
    const data = typeof quest?.toJSON === 'function' ? quest.toJSON() : {};
    const config = quest?.config ?? data.config ?? {};
    const assets = config.assets ?? {};
    const questId = String(quest?.id ?? data.id ?? '').trim() || null;

    const app = quest?.application ?? config.application ?? data.application ?? {};
    const appId = String(
        app?.id ??
        config?.application_id ??
        data?.application_id ??
        quest?.application_id ??
        '',
    ).trim() || null;

    const keys = ['hero', 'quest_bar_hero', 'game_tile', 'logotype', 'banner'];
    for (const key of keys) {
        const candidate = resolveAssetUrl(assets[key] ?? config[key], questId, appId);
        if (candidate && candidate.startsWith('https://')) {
            return candidate;
        }
    }

    return null;
}

function addBannerToContainer(container, quest) {
    const banner = getQuestBanner(quest);
    if (banner && banner.startsWith('https://')) {
        try {
            container.addMediaGalleryComponents(
                new MediaGalleryBuilder().addItems(
                    new MediaGalleryItemBuilder().setURL(banner),
                ),
            );
        } catch {}
    }
}

function getQuestMeta(quest, livePercent = null) {
    const cfg = quest.config ?? {};
    const msgs = cfg.messages ?? {};
    const tasks = getTasks(cfg);
    const status = quest.userStatus ?? {};

    const gameTitle = msgs.game_title || cfg.application?.name || 'Unknown Game';
    const publisher = msgs.game_publisher || 'Unknown Publisher';
    const questName = msgs.quest_name || 'Discord Quest';

    const platformProgress = {};
    for (const t of Object.keys(tasks)) {
        platformProgress[t] = getTaskProgress(t, tasks[t], status);
    }
    const desktopKeys = Object.keys(platformProgress).filter((k) => !k.includes('MOBILE'));
    const mobileKeys = Object.keys(platformProgress).filter((k) => k.includes('MOBILE'));
    const desktopTotal = desktopKeys.length ? Math.max(...desktopKeys.map((k) => platformProgress[k])) : 0;
    const mobileTotal = mobileKeys.length ? Math.max(...mobileKeys.map((k) => platformProgress[k])) : 0;
    const basePct = Math.max(desktopTotal, mobileTotal);
    const totalPct = livePercent != null
        ? Math.min(100, Math.max(0, Math.floor(Number(livePercent) || 0)))
        : basePct;

    const rewardsList = cfg.rewards_config?.rewards ?? [];
    const rewardTexts = rewardsList.map((r) => {
        const rName = r.messages?.name || 'Reward';
        if (r.orb_quantity) return `${r.orb_quantity} Orbs`;
        if (r.quantity) return `${r.quantity}d Nitro`;
        return rName;
    });
    const rewardSummary = rewardTexts.length ? rewardTexts.join(', ') : 'Exclusive Reward';

    const seenT = new Set();
    const taskLines = [];
    for (const type of Object.keys(tasks)) {
        const base = type.replace(/_\d+$/, '');
        if (seenT.has(base)) continue;
        seenT.add(base);
        const t = tasks[type];

        let taskIcon = '⚙️';
        let taskLabel = type.replace(/_/g, ' ');
        if (type.includes('PLAY_ON_DESKTOP')) {
            taskIcon = '🖥️';
            taskLabel = `Play On Desktop for ${Math.ceil((t.target || 900) / 60)} minutes`;
        } else if (type.includes('WATCH_VIDEO_ON_MOBILE')) {
            taskIcon = '📱';
            taskLabel = `Watch Video On Mobile for ${Math.ceil((t.target || 0) / 60)} minutes`;
        } else if (type.includes('WATCH_VIDEO')) {
            taskIcon = '🎬';
            taskLabel = `Watch Video On Desktop for ${Math.ceil((t.target || 0) / 60)} minutes`;
        } else if (type.includes('PLAY_ON_XBOX')) {
            taskIcon = '🎮';
            taskLabel = 'Play on Xbox';
        } else if (type.includes('PLAY_ON_PLAYSTATION')) {
            taskIcon = '🎮';
            taskLabel = 'Play on PlayStation';
        }
        taskLines.push(`${taskIcon} ${taskLabel}`);
    }

    return {
        cfg,
        status,
        gameTitle,
        publisher,
        questName,
        desktopTotal,
        mobileTotal,
        totalPct,
        rewardSummary,
        taskLines,
    };
}

// ── UI Builders ────────────────────────────────────────────────────────────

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
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# 🔗 Token Required\nYou need to link your Discord token before using quest commands.\n\nClick **Link Token** below — a popup will appear where you can paste your token.\n\n**How to get your token:**\n\`1.\` Open Discord in your **browser** (not the app)\n\`2.\` Press \`Ctrl+Shift+I\` → **Network** tab → filter \`XHR\`\n\`3.\` Send any message, click the request, find \`Authorization\` in headers\n\`4.\` Copy that value and paste it into the popup\n\n> ⚠️ This is your **user token**, NOT your bot token.`,
        ),
    );
    c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
    c.addActionRowComponents(
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('link_prompt')
                .setLabel('🔗 Link Token')
                .setStyle(ButtonStyle.Primary),
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

function buildNoQuestsCard() {
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# 🔍 No Quests Available\n\n` +
            `📑 There are no active, uncompleted quests on your account right now.\n\n` +
            `⚙️ New quests drop periodically — check back later!\n\n` +
            `-# 🔔 Use \`${PREFIX}autoquest\` to auto-complete quests when they drop`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

function buildExpiredTokenCard() {
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# ❌ Token Expired / Unauthorized (401)\nYour saved token was rejected by Discord.\n\n**Your token has been removed & Auto-Quest paused.** Re-link with \`/link\` or \`${PREFIX}link\`.`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

function buildErrorCard(err) {
    const msg = err?.message ?? String(err);
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            isAuthError(err)
                ? `# ❌ Invalid or Expired Token (401)\nRe-link your token with \`${PREFIX}link\`.`
                : isPatchSuspectError(err)
                    ? `# 🧩 Possible Discord API / Endpoint Patch\n${msg.slice(0, 800)}`
                    : `# ❌ Error\n${msg.slice(0, 800)}`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

// ── UI 1: /quest Interactive Panel UI ──────────────────────────────────────
function buildQuestSinglePanelPayload(quests, selectedQuest, opts = {}) {
    const {
        statusText = 'Idle — Ready to start',
        customLogs = '',
        isTaskActive = false,
        claimed = 0,
        livePercent = null,
    } = opts;

    const {
        cfg,
        status,
        gameTitle,
        publisher,
        questName,
        desktopTotal,
        mobileTotal,
        totalPct,
        rewardSummary,
        taskLines,
    } = getQuestMeta(selectedQuest, livePercent);

    const mainContainer = new ContainerBuilder();
    mainContainer.addTextDisplayComponents(text(`# 🛠️ ${gameTitle}\n### ✨ Quest Overview`));

    let overview = '';
    overview += `🎁 **Reward:** ${rewardSummary} ✨\n`;
    overview += `🟢 **Game:** ${gameTitle}\n`;
    overview += `📋 **Publisher:** ${publisher}\n`;
    overview += `📌 **Quest:** ${questName}\n`;
    overview += `📅 **Enrolled At:** ${formatDateTag(status.enrolled_at)}\n`;
    overview += `➡️ **Expires At:** ${formatDateTag(cfg.expires_at)} (${formatRelativeTag(cfg.expires_at)})\n\n`;
    overview += `### 📊 Live Progress\n`;
    overview += `**Status:** ${statusText}\n`;
    overview += `**Progress:** \`${totalPct}%\` \`${progressBar(totalPct)}\`\n`;
    overview += `-# 🖥️ **Web/Desktop**: ${desktopTotal}%  •  📱 **Mobile**: ${mobileTotal}%`;
    if (claimed > 0) {
        overview += `\n-# 🎁 **Claimed Rewards:** ${claimed}`;
    }
    mainContainer.addTextDisplayComponents(text(overview));

    mainContainer.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
    mainContainer.addTextDisplayComponents(
        text(`### 📋 Tasks Required:\n${taskLines.join('\n') || '*Unknown task*'}`),
    );

    addBannerToContainer(mainContainer, selectedQuest);

    const menuOptions = quests.slice(0, 25).map((q) => {
        const qTasks = getTasks(q.config);
        const hasMobile = Object.keys(qTasks).some((t) => t.includes('MOBILE'));
        const qName = q.config?.messages?.quest_name || 'Discord Quest';
        const qGame = q.config?.messages?.game_title || q.config?.application?.name || 'Unknown Game';
        const opt = new StringSelectMenuOptionBuilder()
            .setLabel(shorten(`${hasMobile ? '[Mobile] ' : '[Desktop] '}${qGame}: ${qName}`, 95))
            .setValue(String(q.id))
            .setDescription(shorten(`${qGame} • Expires ${formatDateTag(q.config?.expires_at)}`, 100))
            .setEmoji(hasMobile ? '📱' : '🖥️');
        if (String(q.id) === String(selectedQuest.id)) {
            opt.setDefault(true);
        }
        return opt;
    });

    mainContainer.addActionRowComponents(
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('quest_select_menu')
                .setPlaceholder(shorten(`${gameTitle}: ${questName}`, 100))
                .addOptions(menuOptions),
        ),
    );

    mainContainer.addActionRowComponents(
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('quest_btn_start')
                .setLabel(isTaskActive ? 'Task Running...' : 'Start Task')
                .setEmoji('▶️')
                .setStyle(isTaskActive ? ButtonStyle.Secondary : ButtonStyle.Success)
                .setDisabled(Boolean(isTaskActive)),
            new ButtonBuilder()
                .setCustomId('quest_btn_stop')
                .setLabel('Stop Task')
                .setEmoji('⏹️')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('quest_btn_refresh')
                .setLabel('Refresh UI')
                .setEmoji('🔄')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setLabel(`View ${gameTitle} Quest`)
                .setEmoji('🔗')
                .setStyle(ButtonStyle.Link)
                .setURL(`https://discord.com/quests/${selectedQuest.id}`),
        ),
    );

    const logsContainer = new ContainerBuilder();
    const nowStr = formatClock();
    const defaultLog =
        `[${nowStr}] Selected Quest -> ${questName} (${gameTitle})\n` +
        `[${nowStr}] Status -> ${statusText}\n` +
        `[${nowStr}] Progress -> ${totalPct}% [${progressBar(totalPct)}]`;

    const logBody = (customLogs || defaultLog).slice(0, 900);
    logsContainer.addTextDisplayComponents(
        text(`### 📋 ${gameTitle} Solver Status Logs\n\`\`\`prolog\n${logBody}\n\`\`\``),
    );

    return {
        components: [mainContainer, logsContainer],
        flags: MessageFlags.IsComponentsV2,
    };
}

// ── UI 2: /questall & q Batch Runner UI ───────────────────────────────────
function buildQuestAllItemPayload(quest, opts = {}) {
    const {
        index = 0,
        totalCount = 1,
        statusText = '⏳ Queued in Batch...',
        customLogs = '',
        claimed = 0,
        livePercent = 0,
    } = opts;

    const {
        cfg,
        gameTitle,
        publisher,
        questName,
        totalPct,
        rewardSummary,
        taskLines,
    } = getQuestMeta(quest, livePercent);

    const batchContainer = new ContainerBuilder();
    batchContainer.addTextDisplayComponents(
        text(
            `# 📦 Batch Quest Solver (${index + 1}/${totalCount})\n` +
            `### 🎮 ${gameTitle} — ${questName}`,
        ),
    );

    let body = '';
    body += `🎁 **Reward:** ${rewardSummary}\n`;
    body += `🏢 **Publisher:** ${publisher}\n`;
    body += `⏳ **Expires:** ${formatRelativeTag(cfg.expires_at)} (${formatDateTag(cfg.expires_at)})\n\n`;
    body += `**Batch Status:** ${statusText}\n`;
    body += `**Batch Progress:** \`${totalPct}%\` \`${progressBar(totalPct)}\``;
    if (claimed > 0) {
        body += `\n🎁 **Claimed Rewards:** ${claimed}`;
    }
    batchContainer.addTextDisplayComponents(text(body));

    batchContainer.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
    batchContainer.addTextDisplayComponents(
        text(`**Tasks:** ${taskLines.join('  •  ') || '*Unknown task*'}`),
    );

    addBannerToContainer(batchContainer, quest);

    batchContainer.addActionRowComponents(
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setLabel('Open Quest on Discord')
                .setEmoji('🔗')
                .setStyle(ButtonStyle.Link)
                .setURL(`https://discord.com/quests/${quest.id}`),
        ),
    );

    const logBox = new ContainerBuilder();
    const nowStr = formatClock();
    const fallbackLog = `[${nowStr}] Batch #${index + 1}/${totalCount} -> ${statusText} (${totalPct}%)`;
    logBox.addTextDisplayComponents(
        text(`### 🧾 Batch Log — ${gameTitle}\n\`\`\`\n${(customLogs || fallbackLog).slice(0, 800)}\n\`\`\``),
    );

    return {
        components: [batchContainer, logBox],
        flags: MessageFlags.IsComponentsV2,
    };
}

// ── Quest Command Runners ──────────────────────────────────────────────────

async function runQuestOne(userId, tokenStore, send) {
    const token = tokenStore.get(userId);
    if (!token) {
        await send(buildLinkPrompt());
        return false;
    }

    const qc = new QuestClient(token);
    let manager;
    let valid;

    try {
        manager = await qc.fetchQuests();
        valid = manager.filterQuestsValid();
    } catch (err) {
        if (isAuthError(err) && tokenStore.has(userId)) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            await send(buildExpiredTokenCard()).catch(() => {});
        } else {
            await send(buildErrorCard(err)).catch(() => {});
        }
        return false;
    }

    if (!valid || valid.length === 0) {
        await send(buildNoQuestsCard());
        return false;
    }

    let currentQuest = valid[0];
    let currentLogs = '';
    let currentStatus = 'Ready — Click Start Task or pick a quest';
    let currentClaimed = 0;
    let currentPercent = 0;
    let currentRunController = null;

    const refreshLiveQuests = async () => {
        try {
            const freshManager = await qc.fetchQuests();
            const freshValid = freshManager.filterQuestsValid();
            if (freshValid.length > 0) {
                manager = freshManager;
                valid = freshValid;
                const matched = valid.find((q) => String(q.id) === String(currentQuest.id));
                if (matched) currentQuest = matched;
            }
        } catch {}
    };

    const panelMsg = await send(
        buildQuestSinglePanelPayload(valid, currentQuest, {
            statusText: currentStatus,
            customLogs: currentLogs,
            isTaskActive: Boolean(getActiveRun(userId)),
            claimed: currentClaimed,
            livePercent: null,
        }),
    );

    const collector = panelMsg.createMessageComponentCollector({
        time: 10 * 60_000,
    });

    collector.on('collect', async (interaction) => {
        if (interaction.user.id !== userId) {
            await interaction.reply({
                content: 'Only the command user can interact with this quest panel.',
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
            return;
        }

        if (interaction.componentType === ComponentType.StringSelect && interaction.customId === 'quest_select_menu') {
            await interaction.deferUpdate().catch(() => {});
            const pickedId = interaction.values[0];
            currentQuest = valid.find((q) => String(q.id) === String(pickedId)) ?? valid[0];
            currentClaimed = 0;
            currentPercent = 0;
            currentStatus = 'Selected — Click Start Task to begin';
            currentLogs = '';
            await panelMsg.edit(
                buildQuestSinglePanelPayload(valid, currentQuest, {
                    statusText: currentStatus,
                    customLogs: currentLogs,
                    isTaskActive: Boolean(getActiveRun(userId)),
                    claimed: currentClaimed,
                    livePercent: null,
                }),
            ).catch(() => {});
            return;
        }

        if (interaction.componentType === ComponentType.Button) {
            if (interaction.customId === 'quest_btn_start') {
                await interaction.deferUpdate().catch(() => {});
                if (getActiveRun(userId)) return;

                const controller = startUserRun(userId, 'one', currentQuest.id);
                currentRunController = controller;
                const { signal } = controller;

                currentClaimed = 0;
                currentPercent = 0;
                currentStatus = '⚙️ Solving Quest...';
                const logs = [];
                let lastUiPct = -1;
                let lastEditTs = 0;

                const pushProgressUi = async (force = false) => {
                    const nowTs = Date.now();
                    if (!force && currentPercent === lastUiPct && nowTs - lastEditTs < 2500) return;
                    if (!force && nowTs - lastEditTs < 1500 && currentPercent < 100) return;
                    lastUiPct = currentPercent;
                    lastEditTs = nowTs;
                    await panelMsg.edit(
                        buildQuestSinglePanelPayload(valid, currentQuest, {
                            statusText: currentStatus,
                            customLogs: currentLogs || '[START] Quest solver initialized...',
                            isTaskActive: true,
                            claimed: currentClaimed,
                            livePercent: currentPercent,
                        }),
                    ).catch(() => {});
                };

                const log = (m) => {
                    const line = String(m);
                    console.log(line);
                    logs.push(line);
                    currentLogs = logs.slice(-12).join('\n');

                    const parsedPct = extractPercentFromLog(line);
                    if (parsedPct != null) {
                        currentPercent = Math.max(currentPercent, parsedPct);
                        void pushProgressUi(false);
                    }
                };

                await pushProgressUi(true);

                try {
                    const done = await manager.doingQuest(currentQuest, log, signal);
                    if (signal.aborted) {
                        currentStatus = '🛑 Quest Stopped';
                        currentLogs = (currentLogs ? `${currentLogs}\n` : '') + '[STOP] Cancelled by user.';
                    } else if (!done) {
                        const patchLine = logs.find((l) => l.includes('404') || l.includes('405') || l.includes('400') || l.includes('[PATCH'));
                        if (patchLine) {
                            currentStatus = '🧩 Possible API Patch';
                            currentLogs = `${currentLogs}\n[PATCH DETECTED] ${patchLine}`.trim();
                        } else {
                            currentStatus = '❌ Quest Failed';
                            const failLine = logs.filter((l) => l.startsWith('[FAIL]') || l.startsWith('[WARN]') || l.startsWith('[STOP/PATCH]')).slice(-2).join('\n');
                            if (failLine) currentLogs = `${currentLogs}\n${failLine}`;
                        }
                    } else {
                        currentPercent = 100;
                        const claimed = await manager.claimRewards(log).catch(() => 0);
                        currentClaimed = Number(claimed) || 0;
                        currentStatus = '✅ Quest Complete!';
                    }
                } catch (err) {
                    if (signal.aborted || err?.name === 'AbortError') {
                        currentStatus = '🛑 Quest Stopped';
                    } else if (isAuthError(err)) {
                        tokenStore.remove(userId);
                        disableAutoquest(userId);
                        currentStatus = '🔑 Token Unauthorized (401)';
                        currentLogs = `${currentLogs}\n[AUTH 401] Token invalid/expired. Removed & Auto-Quest disabled.`.trim();
                    } else {
                        const info = classifyFailure(err);
                        currentStatus = info.label;
                        currentLogs = `${currentLogs}\n${info.detail}`.trim();
                    }
                } finally {
                    clearUserRun(userId, controller);
                    currentRunController = null;
                    await refreshLiveQuests();
                    await panelMsg.edit(
                        buildQuestSinglePanelPayload(valid, currentQuest, {
                            statusText: currentStatus,
                            customLogs: currentLogs,
                            isTaskActive: false,
                            claimed: currentClaimed,
                            livePercent: currentPercent > 0 ? currentPercent : null,
                        }),
                    ).catch(() => {});
                }
                return;
            }

            if (interaction.customId === 'quest_btn_stop') {
                await interaction.deferUpdate().catch(() => {});
                const stopped = stopUserRun(userId);
                currentStatus = stopped ? '🛑 Quest Stopped' : '⚪ Idle';
                currentLogs = stopped
                    ? `${currentLogs ? `${currentLogs}\n` : ''}[STOP] Task stopped via Stop Task button.`
                    : `${currentLogs ? `${currentLogs}\n` : ''}[INFO] No active task running.`;
                await panelMsg.edit(
                    buildQuestSinglePanelPayload(valid, currentQuest, {
                        statusText: currentStatus,
                        customLogs: currentLogs,
                        isTaskActive: false,
                        claimed: currentClaimed,
                        livePercent: currentPercent > 0 ? currentPercent : null,
                    }),
                ).catch(() => {});
                return;
            }

            if (interaction.customId === 'quest_btn_refresh') {
                await interaction.deferUpdate().catch(() => {});
                await refreshLiveQuests();
                await panelMsg.edit(
                    buildQuestSinglePanelPayload(valid, currentQuest, {
                        statusText: currentStatus,
                        customLogs: currentLogs,
                        isTaskActive: Boolean(getActiveRun(userId)),
                        claimed: currentClaimed,
                        livePercent: getActiveRun(userId) && currentPercent > 0 ? currentPercent : null,
                    }),
                ).catch(() => {});
            }
        }
    });

    collector.on('end', () => {
        if (currentRunController) {
            clearUserRun(userId, currentRunController);
        }
    });

    return true;
}

async function runQuestAll(userId, tokenStore, send) {
    const token = tokenStore.get(userId);
    if (!token) {
        await send(buildLinkPrompt());
        return false;
    }

    const controller = startUserRun(userId, 'all');
    const { signal } = controller;

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        if (signal.aborted) return false;

        const valid = manager.filterQuestsValid();
        if (valid.length === 0) {
            await send(buildNoQuestsCard());
            return false;
        }

        const percents = valid.map(() => 0);
        const progressMsgs = await Promise.all(
            valid.map((q, idx) =>
                send(
                    buildQuestAllItemPayload(q, {
                        index: idx,
                        totalCount: valid.length,
                        statusText: '⏳ Queued in Batch...',
                        livePercent: 0,
                    }),
                ),
            ),
        );

        const questLogs = valid.map(() => []);
        const lastUiPct = valid.map(() => -1);
        const lastEditTs = valid.map(() => 0);
        let authAbortTriggered = false;

        const questResults = await runWithConcurrency(
            valid,
            BATCH_CONCURRENCY,
            async (quest, i) => {
                if (signal.aborted) throw new Error('Batch stopped');

                await progressMsgs[i].edit(
                    buildQuestAllItemPayload(quest, {
                        index: i,
                        totalCount: valid.length,
                        statusText: '⚙️ Solving in Batch...',
                        customLogs: questLogs[i].slice(-10).join('\n') || `[START] Running ${quest.config?.messages?.quest_name ?? quest.id}`,
                        livePercent: percents[i],
                    }),
                ).catch(() => {});

                const log = (m) => {
                    const line = String(m);
                    console.log(line);
                    questLogs[i].push(line);

                    if (line.includes('401') && !authAbortTriggered) {
                        authAbortTriggered = true;
                        controller.abort();
                    }

                    const parsedPct = extractPercentFromLog(line);
                    if (parsedPct != null && parsedPct > percents[i]) {
                        percents[i] = parsedPct;
                        const nowTs = Date.now();
                        if (parsedPct === 100 || (parsedPct >= lastUiPct[i] + 2 && nowTs - lastEditTs[i] >= 1500)) {
                            lastUiPct[i] = parsedPct;
                            lastEditTs[i] = nowTs;
                            void progressMsgs[i]
                                .edit(
                                    buildQuestAllItemPayload(quest, {
                                        index: i,
                                        totalCount: valid.length,
                                        statusText: '⚙️ Solving in Batch...',
                                        customLogs: questLogs[i].slice(-10).join('\n'),
                                        livePercent: percents[i],
                                    }),
                                )
                                .catch(() => {});
                        }
                    }
                };

                try {
                    return await manager.doingQuest(quest, log, signal);
                } catch (err) {
                    if (isAuthError(err) && !authAbortTriggered) {
                        authAbortTriggered = true;
                        controller.abort();
                    }
                    throw err;
                }
            },
            signal,
        );

        if (authAbortTriggered) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            await Promise.allSettled(
                valid.map((q, idx) =>
                    progressMsgs[idx].edit(
                        buildQuestAllItemPayload(q, {
                            index: idx,
                            totalCount: valid.length,
                            statusText: '🔑 Unauthorized (401) — Aborted',
                            customLogs: questLogs[idx].slice(-6).join('\n') || '[AUTH 401] Token rejected by Discord. Batch stopped.',
                            livePercent: percents[idx],
                        }),
                    ),
                ),
            );
            await send(buildExpiredTokenCard()).catch(() => {});
            return false;
        }

        if (signal.aborted) {
            await Promise.allSettled(
                valid.map((q, idx) =>
                    progressMsgs[idx].edit(
                        buildQuestAllItemPayload(q, {
                            index: idx,
                            totalCount: valid.length,
                            statusText: '🛑 Batch Stopped',
                            customLogs: questLogs[idx].slice(-10).join('\n') || '[STOP] Cancelled by user.',
                            livePercent: percents[idx] > 0 ? percents[idx] : 0,
                        }),
                    ),
                ),
            );
            return false;
        }

        const completed = valid.filter((_, i) => questResults[i].status === 'fulfilled' && questResults[i].value === true);
        const skipped = valid.filter((_, i) => questResults[i].status === 'rejected' || (questResults[i].status === 'fulfilled' && questResults[i].value === false));

        await Promise.allSettled(
            skipped.map((q) => {
                const idx = valid.indexOf(q);
                const errObj = questResults[idx].status === 'rejected' ? questResults[idx].reason : null;
                const failLogs = questLogs[idx].filter((l) => l.startsWith('[FAIL]') || l.startsWith('[WARN]') || l.startsWith('[STOP/PATCH]') || l.includes('404') || l.includes('405') || l.includes('400'));
                const info = errObj ? classifyFailure(errObj) : null;
                const isPatch = info?.kind === 'PATCH_SUSPECT' || failLogs.some((l) => l.includes('404') || l.includes('405') || l.includes('400'));
                const reason = info?.detail
                    || failLogs.slice(-2).join('\n')
                    || questLogs[idx].slice(-3).join('\n')
                    || 'Could not be completed automatically.';
                return progressMsgs[idx].edit(
                    buildQuestAllItemPayload(q, {
                        index: idx,
                        totalCount: valid.length,
                        statusText: isPatch ? '🧩 Possible API Patch' : '❌ Batch Failed',
                        customLogs: reason,
                        livePercent: percents[idx] > 0 ? percents[idx] : 0,
                    }),
                );
            }),
        );

        if (completed.length === 0) {
            const c = new ContainerBuilder();
            c.addTextDisplayComponents(
                text(`# ⚠️ No Quests Auto-Completed\nCheck batch cards above for 401 auth or 400/404/405 patch details.`),
            );
            await send({ components: [c], flags: MessageFlags.IsComponentsV2 });
            return false;
        }

        const claimed = await manager.claimRewards(console.log).catch(() => 0);
        const claimedPer = completed.length > 0 ? Math.floor(claimed / completed.length) : 0;

        await Promise.allSettled(
            completed.map((q, i) => {
                const idx = valid.indexOf(q);
                return progressMsgs[idx].edit(
                    buildQuestAllItemPayload(q, {
                        index: idx,
                        totalCount: valid.length,
                        statusText: '✅ Batch Complete!',
                        customLogs: questLogs[idx].slice(-10).join('\n'),
                        claimed: i === 0 ? claimed : claimedPer,
                        livePercent: 100,
                    }),
                );
            }),
        );
        return true;
    } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') return false;
        if (isAuthError(err) && tokenStore.has(userId)) {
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
    if (!token) {
        await send(buildLinkPrompt());
        return;
    }

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        const all = manager.list();
        if (all.length === 0) {
            await send(buildNoQuestsCard());
            return;
        }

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
            const expiresEpoch = Math.floor(new Date(cfg.expires_at).getTime() / 1000);
            const daysLeft = Math.max(0, Math.ceil((new Date(cfg.expires_at).getTime() - Date.now()) / 86400000));

            const st = q.isCompleted() ? { icon: '✅', label: 'Completed' }
                : q.isExpired()        ? { icon: '🔴', label: 'Expired' }
                : q.isEnrolledQuest()  ? { icon: '⏳', label: 'In Progress' }
                :                        { icon: '🔵', label: 'Available' };

            const taskLines = Object.entries((cfg.task_config ?? cfg.task_config_v2)?.tasks ?? {}).map(([type, task]) => {
                const meta = TASK_META[type] ?? { icon: '⚙️', label: type };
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

            const c = new ContainerBuilder();
            c.addTextDisplayComponents(
                text(`# ${st.icon}  ${msgs.quest_name || 'Discord Quest'}\n*${msgs.game_title || 'Unknown Game'}*  •  ${msgs.game_publisher || 'Unknown Publisher'}`),
            );
            c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
            c.addTextDisplayComponents(
                text(
                    `📊 **Status:** ${st.label}   📅 **Expires:** <t:${expiresEpoch}:R> *(${daysLeft}d)*\n\n` +
                    `📋 **Task**\n${taskLines.join('\n') || '*Unknown*'}\n\n` +
                    `🎁 **Reward**\n${rewardLines.join('\n') || '*No rewards listed*'}`,
                ),
            );
            addBannerToContainer(c, q);
            await send({ components: [c], flags: MessageFlags.IsComponentsV2 });
        }

        if (all.length > 10) {
            const c = new ContainerBuilder();
            c.addTextDisplayComponents(text(`-# …and **${all.length - 10}** more quest(s) not shown.`));
            await send({ components: [c], flags: MessageFlags.IsComponentsV2 });
        }
    } catch (err) {
        await send(buildErrorCard(err)).catch(() => {});
    }
}

async function runStop(userId, replyFn) {
    const stopped = stopUserRun(userId);
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            stopped
                ? `# 🛑 Quest Run Stopped\nYour active quest task has been stopped.\n\nUse \`${PREFIX}quest\` or \`${PREFIX}q\` whenever you want to start again.`
                : `# ℹ️ Nothing Running\nYou don't have an active quest run right now.`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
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

    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# 📊 Bot & Quest Status\n` +
            `🔑 **Token:** ${tokenStatus}\n` +
            `🤖 **Auto-Quest:** ${autoOn ? '🟢 Enabled' : '⚪ Disabled'}\n` +
            `▶️ **Active Task:** ${runStatusText}\n\n` +
            `-# Shortcuts: \`${PREFIX}s\` = status • \`${PREFIX}q\` = questall • \`${PREFIX}stop\` = stop`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
}

async function runTokenCheck(userId, tokenStore, replyFn) {
    const token = tokenStore.get(userId);

    if (!token) {
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(text(`# No Token Saved\nYou don't have a saved token. Use \`${PREFIX}link\` to save one.`));
        await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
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

    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            valid
                ? `# ✅ Token is Valid\nLinked as **"${accountName}"**.\n\nYour saved token is working correctly.`
                : `# ❌ Token Invalid or Expired\nYour saved token was rejected by Discord.\nUse \`${PREFIX}unlink\` then \`${PREFIX}link\` to save a fresh token.`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
    if (!valid) tokenStore.remove(userId);
}

async function runAutoquestToggle(userId, tokenStore, replyFn) {
    if (isAutoquestEnabled(userId)) {
        disableAutoquest(userId);
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(text(`# 🤖 Auto-Quest Disabled\nI'll no longer auto-run new quests for you.\nUse \`${PREFIX}autoquest\` again to turn it back on.`));
        await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }
    if (!tokenStore.has(userId)) {
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(text(`# ❌ No Saved Token\nAuto-Quest needs your Discord user token.\n\n**Use \`${PREFIX}link\` first**, then run \`${PREFIX}autoquest\` again.`));
        await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }
    enableAutoquest(userId);
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# 🤖 Auto-Quest Enabled!\nEvery new Discord quest that drops will be **auto-completed for you** in the background.\n\nI'll DM you a summary once each quest finishes.\n\nUse \`${PREFIX}autoquest\` again to turn this off.\n\n-# Keep your saved token fresh with \`${PREFIX}tokencheck\`.`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
}

// ── Slash + Prefix exports ─────────────────────────────────────────────────

export const questCmd = {
    data: new SlashCommandBuilder().setName('quest').setDescription('Open the quest panel and complete a Discord quest'),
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
                const c = new ContainerBuilder();
                c.addTextDisplayComponents(text(`# ❌ Invalid Token Format\nThat doesn't look like a valid Discord token. Copy the **Authorization** header value exactly.`));
                await sendDM({ components: [c], flags: MessageFlags.IsComponentsV2 });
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
                const c = new ContainerBuilder();
                c.addTextDisplayComponents(text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`));
                await sendDM({ components: [c], flags: MessageFlags.IsComponentsV2 });
                return;
            }

            ts.save(message.author.id, token);
            const c = new ContainerBuilder();
            c.addTextDisplayComponents(
                text(
                    `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`${PREFIX}quest\`, \`${PREFIX}questall\` (\`${PREFIX}q\`), and \`${PREFIX}questlist\`.\nTo remove it, use \`${PREFIX}unlink\`.`,
                ),
            );
            await sendDM({ components: [c], flags: MessageFlags.IsComponentsV2 });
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
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(
            text(
                removed
                    ? `# 🔓 Token Unlinked\nYour saved token has been removed.`
                    : `# No Token Saved\nYou don't have a saved token.`,
            ),
        );
        await interaction.reply({ components: [c], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    },

    async prefixExecute(message, _args, client) {
        stopUserRun(message.author.id);
        const removed = client.tokenStore.remove(message.author.id);
        disableAutoquest(message.author.id);
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(
            text(
                removed
                    ? `# 🔓 Token Unlinked\nYour saved token has been removed.`
                    : `# No Token Saved\nYou don't have a saved token.`,
            ),
        );
        await message.reply({ components: [c], flags: MessageFlags.IsComponentsV2 });
    },
};

// ── Modal Submit Handler (called from interactionCreate) ───────────────────
export async function handleLinkModal(interaction, client) {
    const ts = client.tokenStore;
    const raw = interaction.fields.getTextInputValue('link_token_input');
    const token = sanitizeToken(raw);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (!isValidUserToken(token)) {
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(text(`# ❌ Invalid Token Format\nThat doesn't look like a valid Discord token. Copy the **Authorization** header value exactly.`));
        await interaction.editReply({ components: [c], flags: MessageFlags.IsComponentsV2 });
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
        const c = new ContainerBuilder();
        c.addTextDisplayComponents(text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`));
        await interaction.editReply({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }

    ts.save(interaction.user.id, token);
    const c = new ContainerBuilder();
    c.addTextDisplayComponents(
        text(
            `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`/quest\`, \`/questall\`, and \`/questlist\`.\nTo remove it, use \`/unlink\`.`,
        ),
    );
    await interaction.editReply({ components: [c], flags: MessageFlags.IsComponentsV2 });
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
            const c = new ContainerBuilder();
            c.addTextDisplayComponents(
                text(
                    `# 🤖 Auto-Quest Complete!\n**${live.config.messages.quest_name}** has been completed automatically.\n${claimed > 0 ? `🎁 **${claimed}** reward(s) claimed.\n` : ''}\nUse \`${PREFIX}autoquest\` to disable.`,
                ),
            );
            await dm.send({ components: [c], flags: MessageFlags.IsComponentsV2 });
        } catch {}
    } catch (err) {
        const msg = err?.message ?? String(err);
        console.error(`[AutoQuest:${userId}] Error:`, msg);
        if (isAuthError(err) || msg.includes('401')) {
            tokenStore.remove(userId);
            disableAutoquest(userId);
            try {
                const user = await discordClient.users.fetch(userId);
                const dm = await user.createDM();
                const c = new ContainerBuilder();
                c.addTextDisplayComponents(text(`# 🤖 Auto-Quest Paused\nYour saved token expired (401). Run \`${PREFIX}link\` to re-link, then \`${PREFIX}autoquest\` to re-enable.`));
                await dm.send({ components: [c], flags: MessageFlags.IsComponentsV2 });
            } catch {}
        }
    }
}
