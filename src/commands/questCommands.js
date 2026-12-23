import {
    SlashCommandBuilder,
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    SectionBuilder,
    ThumbnailBuilder,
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
import { Quest, getQuestData } from '../quest/quest.js';
import { enableAutoquest, disableAutoquest, isAutoquestEnabled } from '../quest/autoquestStore.js';
import { PREFIX } from '../utils/config.js';
import { getEmojis } from '../quest/emoji.js';

const FEEDBACK_CHANNEL_MENTION = '<#1569620320896421907>';
const EXCLUDED_QUEST_ID = '1412491570820812933';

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

// ── Helpers ────────────────────────────────────────────────────────────────

function cleanEmoji(rawEmoji, fallback) {
    if (!rawEmoji || typeof rawEmoji !== 'string') return fallback;
    const trimmed = rawEmoji.trim();
    if (!trimmed) return fallback;
    const customMatch = trimmed.match(/^<a?:[A-Za-z0-9_]+:\d+>$/);
    if (customMatch) return trimmed;
    if (trimmed.includes('<') || trimmed.includes('>')) return fallback;
    return trimmed;
}

function parseEmoji(s, fallback = '💎') {
    const raw = s || fallback;
    const m = String(raw).match(/<a?:(\w+):(\d+)>/);
    if (m) return { name: m[1], id: m[2], animated: String(raw).startsWith('<a:') };
    return { name: String(raw) };
}

function getErrorStatus(err) {
    return Number(
        err?.status ??
            err?.statusCode ??
            err?.response?.status ??
            err?.cause?.status ??
            err?.code ??
            0,
    );
}

/**
 * Classifies token failure into three strictly separate states:
 * 'INVALID' | 'EXPIRED' | 'UNAUTHORIZED' | null
 */
function classifyTokenIssue(err, tokenValue = '') {
    const cleaned = String(tokenValue || '').trim();
    if (!err && !cleaned) return null;

    const status = getErrorStatus(err);
    const msg = String(err?.message ?? err ?? '');

    if (
        (cleaned && (cleaned.length < 20 || !/^[A-Za-z0-9_\-.]+$/.test(cleaned))) ||
        /\b(malformed|invalid\s*(user\s*)?token|bad\s*token|invalid_token)\b/i.test(msg)
    ) {
        return 'INVALID';
    }

    if (/\b(expired|token\s*has\s*expired|session\s*expired)\b/i.test(msg)) {
        return 'EXPIRED';
    }

    if (
        status === 401 ||
        status === 403 ||
        /\b401\b|\b403\b/.test(msg) ||
        msg.includes('UNAUTHORIZED_OR_OFFLINE') ||
        /\b(unauthorized|forbidden)\b/i.test(msg)
    ) {
        return 'UNAUTHORIZED';
    }

    return null;
}

async function safeGetEmojis(guildId = 'global') {
    try {
        return (await getEmojis(guildId)) || {};
    } catch {
        return {};
    }
}

function resolveIcons(EMOJI = {}) {
    return {
        robot: cleanEmoji(EMOJI.quest_robot, '🤖'),
        success: cleanEmoji(EMOJI.quest_success, '✅'),
        error: cleanEmoji(EMOJI.quest_error, '❌'),
        warn: cleanEmoji(EMOJI.quest_warn, '⚠️'),
        loading: cleanEmoji(EMOJI.quest_loading, '⏳'),
        gift: cleanEmoji(EMOJI.quest_gift || EMOJI.quest_reward, '🎁'),
        orb: cleanEmoji(EMOJI.quest_orbs || EMOJI.quest_gift_sparkle, '✨'),
        clock: cleanEmoji(EMOJI.quest_expires, '⏱️'),
        stats: cleanEmoji(EMOJI.quest_stats, '📊'),
        progress: cleanEmoji(EMOJI.quest_live_progress || EMOJI.quest_progress, '📈'),
        link: cleanEmoji(EMOJI.quest_link || EMOJI.link_icon, '🔗'),
        search: cleanEmoji(EMOJI.quest_search, '🔍'),
        list: cleanEmoji(EMOJI.quest_list || EMOJI.quest_tasks_header, '📋'),
        gear: cleanEmoji(EMOJI.quest_gear, '⚙️'),
        star: cleanEmoji(EMOJI.quest_overview_star, '⭐'),
    };
}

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

async function getActiveToken(guildId, userId, tokenStore) {
    if (!tokenStore) return null;
    if (typeof tokenStore.getActiveSlot === 'function') {
        const active = await tokenStore.getActiveSlot(guildId, userId);
        if (active) {
            const raw = active.token || (typeof tokenStore.get === 'function' ? await tokenStore.get(guildId, userId, active.slot) : null);
            const cleaned = typeof raw === 'string'
                ? raw.trim().replace(/^['"]+|['"]+$/g, '').replace(/\s+/g, '') || null
                : null;
            if (cleaned) return cleaned;
        }
    }
    if (typeof tokenStore.get === 'function') {
        const fallbackRaw = await tokenStore.get(userId);
        return typeof fallbackRaw === 'string'
            ? fallbackRaw.trim().replace(/^['"]+|['"]+$/g, '').replace(/\s+/g, '') || null
            : null;
    }
    return null;
}

async function clearTokenForUser(guildId, userId, tokenStore) {
    if (!tokenStore) return;
    if (typeof tokenStore.getActiveSlot === 'function' && typeof tokenStore.removeSlot === 'function') {
        const active = await tokenStore.getActiveSlot(guildId, userId).catch(() => null);
        if (active) {
            await tokenStore.removeSlot(guildId, userId, active.slot).catch(() => {});
            return;
        }
    }
    if (typeof tokenStore.remove === 'function') {
        await tokenStore.remove(userId).catch(() => {});
    }
}

function text(content) {
    return new TextDisplayBuilder().setContent(content);
}

function shorten(v, max = 100) {
    return String(v ?? '').slice(0, max);
}

function buildProgressBar(percent) {
    const pct = Math.min(100, Math.max(0, Math.floor(Number(percent) || 0)));
    const totalSlots = 10;
    const filled =
        pct === 0
            ? 0
            : pct >= 100
              ? totalSlots
              : Math.min(totalSlots - 1, Math.max(1, Math.round((pct / 100) * totalSlots)));
    const empty = totalSlots - filled;
    return `\`${'▰'.repeat(filled)}${'▱'.repeat(empty)}\` **${pct}%**`;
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

function extractPercentFromLogOrArgs(args) {
    if (!args || args.length === 0) return null;

    if (typeof args[0] === 'number' && Number.isFinite(args[0])) {
        const denom = typeof args[1] === 'number' && Number.isFinite(args[1]) && args[1] > 0 ? args[1] : 100;
        return Math.min(100, Math.max(0, Math.floor((args[0] / denom) * 100)));
    }

    if (args[0] && typeof args[0] === 'object') {
        const cur = Number(args[0].current ?? args[0].progress ?? args[0].done ?? args[0].percent);
        const total = Number(args[0].target ?? args[0].total ?? 100);
        if (Number.isFinite(cur)) {
            if (args[0].percent != null && Number.isFinite(Number(args[0].percent))) {
                return Math.min(100, Math.max(0, Math.floor(Number(args[0].percent))));
            }
            if (Number.isFinite(total) && total > 0) {
                return Math.min(100, Math.max(0, Math.floor((cur / total) * 100)));
            }
        }
    }

    const joined = args.map((x) => (typeof x === 'string' ? x : '')).join(' ');
    const pctMatch = joined.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    if (pctMatch) {
        return Math.min(100, Math.max(0, Math.floor(Number(pctMatch[1]))));
    }

    const fracMatch = joined.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
    if (fracMatch) {
        const cur = Number(fracMatch[1]);
        const tot = Number(fracMatch[2]);
        if (Number.isFinite(cur) && Number.isFinite(tot) && tot > 0) {
            return Math.min(100, Math.max(0, Math.floor((cur / tot) * 100)));
        }
    }

    return null;
}

// 🎯 OFFICIAL QUESTS CDN BANNER & THUMBNAIL RESOLVER
function getQuestMedia(quest) {
    const data = quest?.toJSON?.() ?? {};
    const config = quest?.config ?? data.config ?? {};
    const assets = config.assets ?? {};
    const questId = quest?.id || data.id;

    let banner = null;
    const keys = ['hero', 'quest_bar_hero', 'game_tile', 'logotype', 'banner'];
    for (const key of keys) {
        const raw = assets[key] || config[key];
        if (!raw || typeof raw !== 'string') continue;
        const asset = raw.trim();
        if (!asset) continue;

        if (asset.startsWith('http')) {
            banner = asset;
            break;
        }
        if (asset.startsWith('quests/')) {
            banner = `https://cdn.discordapp.com/${asset}`;
            break;
        }
        if (questId) {
            banner = `https://cdn.discordapp.com/quests/${questId}/${asset}`;
            break;
        }
    }

    const app = quest?.application || config.application || data.application || {};
    const appId = app.id || config.application_id;
    const gameTile = typeof assets.game_tile === 'string'
        ? assets.game_tile.trim()
        : typeof config.game_tile === 'string'
        ? config.game_tile.trim()
        : '';
    const rawIcon = typeof (app.icon || config.icon) === 'string'
        ? (app.icon || config.icon).trim()
        : '';

    let thumb = null;
    if (appId && gameTile) {
        thumb = gameTile.startsWith('http')
            ? gameTile
            : gameTile.startsWith('quests/')
            ? `https://cdn.discordapp.com/${gameTile}`
            : `https://cdn.discordapp.com/app-assets/${appId}/quest-assets/${gameTile}.png`;
    } else if (appId && rawIcon) {
        thumb = rawIcon.startsWith('http')
            ? rawIcon
            : `https://cdn.discordapp.com/app-icons/${appId}/${rawIcon}.png?size=512`;
    }

    return { banner, thumb };
}

function addBannerToContainer(container, quest) {
    const { banner } = getQuestMedia(quest);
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

function formatTaskLines(cfg, markDone = false) {
    const TASK_META = {
        PLAY_ON_DESKTOP:       { icon: '🖥️', label: 'Play on Desktop' },
        WATCH_VIDEO:           { icon: '🎬', label: 'Watch Video' },
        STREAM_ON_DESKTOP:     { icon: '📺', label: 'Stream on Desktop' },
        PLAY_ACTIVITY:         { icon: '🎮', label: 'Play Activity' },
        WATCH_VIDEO_ON_MOBILE: { icon: '📱', label: 'Watch Video on Mobile' },
        PLAY_ON_XBOX:          { icon: '🎮', label: 'Play on Xbox' },
        PLAY_ON_PLAYSTATION:   { icon: '🎮', label: 'Play on PlayStation' },
    };

    return Object.entries(getTasks(cfg)).map(([type, task]) => {
        const meta = TASK_META[type] ?? { icon: '⚙️', label: type.replace(/_/g, ' ') };
        let dur = '';
        if (type === 'PLAY_ON_DESKTOP' || type === 'STREAM_ON_DESKTOP') {
            dur = `  •  **${Math.ceil((task.target || 0) / 60)} min**`;
        } else if (type === 'WATCH_VIDEO' || type === 'WATCH_VIDEO_ON_MOBILE') {
            const s = task.target || 0;
            dur = s >= 60 ? `  •  **${Math.ceil(s / 60)} min**` : `  •  **${s}s**`;
        }
        return `${meta.icon} ${meta.label}${dur}${markDone ? '  ✅' : ''}`;
    });
}

function formatRewardLines(cfg, icons = {}) {
    return (cfg.rewards_config?.rewards ?? []).map((r) => {
        const rName = r.messages?.name || 'Reward';
        let line = `**${rName}**`;
        if (r.orb_quantity) line += `  ✦ *(${r.orb_quantity} Orbs ${icons.orb || '✨'})*`;
        else if (r.quantity) line += `  *(${r.quantity}d Nitro)*`;
        return line;
    });
}

// ── Separate Token Status Cards (1. Invalid, 2. Expired, 3. Unauthorized) ──

async function buildInvalidTokenCard(prefix, guildId = 'global', userId = null) {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const userLine = userId ? `**User:** <@${userId}>\n` : '';
    const c = new ContainerBuilder().setAccentColor(0xED4245);
    c.addTextDisplayComponents(
        text(
            `# ${icons.error} Token Invalid\n` +
            `${userLine}` +
            `${icons.warn} The saved token on your active slot is invalid or formatted incorrectly.\n` +
            `Link a valid token via \`${prefix}link\` and verify with \`${prefix}tokencheck\`.`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

async function buildExpiredTokenCard(prefix, guildId = 'global', userId = null) {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const userLine = userId ? `**User:** <@${userId}>\n` : '';
    const c = new ContainerBuilder().setAccentColor(0xED4245);
    c.addTextDisplayComponents(
        text(
            `# ${icons.error} Token Expired\n` +
            `${userLine}` +
            `${icons.warn} Your active slot token session has expired.\n` +
            `Link a fresh token via \`${prefix}link\` and verify with \`${prefix}tokencheck\`.`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

async function buildUnauthorizedTokenCard(prefix, guildId = 'global', userId = null) {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const userLine = userId ? `**User:** <@${userId}>\n` : '';
    const c = new ContainerBuilder().setAccentColor(0xED4245);
    c.addTextDisplayComponents(
        text(
            `# ${icons.error} Token Unauthorized\n` +
            `${userLine}` +
            `${icons.warn} Discord rejected this active slot token as unauthorized.\n` +
            `Re-link your token via \`${prefix}link\` and verify with \`${prefix}tokencheck\`.`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

async function buildClassifiedTokenCard(err, tokenValue, prefix, guildId = 'global', userId = null) {
    const issue = classifyTokenIssue(err, tokenValue);
    if (issue === 'INVALID') return buildInvalidTokenCard(prefix, guildId, userId);
    if (issue === 'EXPIRED') return buildExpiredTokenCard(prefix, guildId, userId);
    return buildUnauthorizedTokenCard(prefix, guildId, userId);
}

// ── Common Token / Error / Empty Cards ────────────────────────────────────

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

async function buildLinkPrompt(prefix, guildId = 'global') {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const c = new ContainerBuilder().setAccentColor(0xFEE75C);
    c.addTextDisplayComponents(
        text(
            `# ${icons.link} Token Required\n` +
            `You need to link your Discord token in a slot before using quest commands.\n\n` +
            `Click **Link Token** below — a popup will appear where you can paste your token.\n\n` +
            `**How to get your token:**\n` +
            `\`1.\` Open Discord in your **browser** (not the app)\n` +
            `\`2.\` Press \`Ctrl+Shift+I\` → **Network** tab → filter \`XHR\`\n` +
            `\`3.\` Send any message, click the request, find \`Authorization\` in headers\n` +
            `\`4.\` Copy that value and paste it into the popup\n\n` +
            `> ⚠️ This is your **user token**, NOT your bot token.`,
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

async function buildNoQuestsCard(guildId = 'global') {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const c = new ContainerBuilder().setAccentColor(0x4F545C);
    c.addTextDisplayComponents(
        text(
            `# ${icons.search} No Quests Available\n\n` +
            `${icons.list} There are no active, uncompleted quests on your active slot account right now.\n\n` +
            `${icons.gear} New quests drop periodically — check back later!\n\n` +
            `-# 🔔 Use \`${PREFIX}autoquest\` to auto-complete quests when they drop`,
        ),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

async function buildErrorCard(err, tokenValue, prefix, guildId = 'global', userId = null) {
    const issue = classifyTokenIssue(err, tokenValue);
    if (issue) {
        return buildClassifiedTokenCard(err, tokenValue, prefix, guildId, userId);
    }

    const icons = resolveIcons(await safeGetEmojis(guildId));
    const msg = err?.message ?? String(err);
    const c = new ContainerBuilder().setAccentColor(0xED4245);
    c.addTextDisplayComponents(
        text(`# ${icons.error} Error\n${msg.slice(0, 800)}`),
    );
    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

// ── 1. QUEST PANEL UI (Banner + Quest Link + 4 Action Buttons + Live %) ──

async function buildQuestSolverPanelPayload(quests, selectedQuest, opts = {}) {
    const {
        guildId = 'global',
        statusText = 'Idle — Ready to start',
        customLogs = '',
        isTaskActive = false,
        claimed = 0,
        livePercent = null,
    } = opts;

    const EMOJI = await safeGetEmojis(guildId);
    const icons = resolveIcons(EMOJI);
    const qMeta = getQuestData(selectedQuest);

    const cfg = selectedQuest.config ?? {};
    const msgs = cfg.messages ?? {};
    const tasks = getTasks(cfg);
    const status = selectedQuest.userStatus ?? {};
    const { thumb } = getQuestMedia(selectedQuest);

    const gameTitle = msgs.game_title || cfg.application?.name || 'Unknown Game';
    const publisher = msgs.game_publisher || 'Unknown Publisher';
    const questName = msgs.quest_name || qMeta.name || 'Discord Quest';
    const questUrl = `https://discord.com/quests/${selectedQuest.id}`;

    const platformProgress = {};
    for (const t of Object.keys(tasks)) {
        platformProgress[t] = getTaskProgress(t, tasks[t], status);
    }
    const desktopKeys = Object.keys(platformProgress).filter((k) => !k.includes('MOBILE'));
    const mobileKeys = Object.keys(platformProgress).filter((k) => k.includes('MOBILE'));
    const desktopTotal = desktopKeys.length ? Math.max(...desktopKeys.map((k) => platformProgress[k])) : 0;
    const mobileTotal = mobileKeys.length ? Math.max(...mobileKeys.map((k) => platformProgress[k])) : 0;

    const basePct = Math.max(desktopTotal, mobileTotal, typeof selectedQuest.getProgress === 'function' ? selectedQuest.getProgress() : 0);
    const totalPct = livePercent != null
        ? Math.min(100, Math.max(0, Math.floor(Number(livePercent) || 0)))
        : basePct;

    const rewardSummary = formatRewardLines(cfg, icons).length
        ? (cfg.rewards_config?.rewards ?? []).map((r) => {
            const rName = r.messages?.name || 'Reward';
            if (r.orb_quantity) return `${r.orb_quantity} Orbs`;
            if (r.quantity) return `${r.quantity}d Nitro`;
            return rName;
        }).join(', ')
        : qMeta.reward || 'Exclusive Reward';

    const taskLines = formatTaskLines(cfg, totalPct >= 100);

    const mainContainer = new ContainerBuilder().setAccentColor(0x5865F2);
    const header = text(`# ${icons.gear} ${gameTitle}\n### ${icons.star} Quest Overview`);
    if (thumb && thumb.startsWith('https://')) {
        mainContainer.addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(header)
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb)),
        );
    } else {
        mainContainer.addTextDisplayComponents(header);
    }

    let overview = '';
    overview += `${icons.gift} **Reward:** ${rewardSummary} ${icons.orb}\n`;
    overview += `🟢 **Game:** ${gameTitle}\n`;
    overview += `📋 **Publisher:** ${publisher}\n`;
    overview += `📌 **Quest:** ${questName}\n`;
    overview += `${icons.link} **Quest Link:** [Open on Discord](${questUrl})\n`;
    overview += `📅 **Enrolled At:** ${formatDateTag(status.enrolled_at)}\n`;
    overview += `${icons.clock} **Expires At:** ${formatDateTag(cfg.expires_at)} (${formatRelativeTag(cfg.expires_at)})\n\n`;
    overview += `### ${icons.progress} Live Progress\n`;
    overview += `**Status:** ${statusText}\n`;
    overview += `**Progress:** ${buildProgressBar(totalPct)}\n`;
    overview += `-# 🖥️ **Web/Desktop**: ${desktopTotal}%  •  📱 **Mobile**: ${mobileTotal}%`;
    if (claimed > 0) {
        overview += `\n-# ${icons.gift} **Claimed Rewards:** ${claimed}`;
    }
    mainContainer.addTextDisplayComponents(text(overview));

    mainContainer.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
    mainContainer.addTextDisplayComponents(
        text(`### ${icons.list} Tasks Required:\n${taskLines.join('\n') || '*Unknown task*'}`),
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
                .setEmoji(parseEmoji(EMOJI.quest_btn_start, '▶️'))
                .setStyle(isTaskActive ? ButtonStyle.Secondary : ButtonStyle.Success)
                .setDisabled(Boolean(isTaskActive)),
            new ButtonBuilder()
                .setCustomId('quest_btn_stop')
                .setLabel('Stop Task')
                .setEmoji(parseEmoji(EMOJI.quest_btn_stop, '⏹️'))
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('quest_btn_refresh')
                .setLabel('Refresh UI')
                .setEmoji(parseEmoji(EMOJI.quest_btn_refresh, '🔄'))
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setLabel(`View ${gameTitle} Quest`)
                .setEmoji(parseEmoji(EMOJI.quest_btn_link, '🔗'))
                .setStyle(ButtonStyle.Link)
                .setURL(questUrl),
        ),
    );

    const logsContainer = new ContainerBuilder().setAccentColor(0x5865F2);
    const now = new Date();
    const tStr = (d) => [
        String(d.getHours()).padStart(2, '0'),
        String(d.getMinutes()).padStart(2, '0'),
        String(d.getSeconds()).padStart(2, '0'),
    ].join(':');

    const defaultLog =
        `[${tStr(now)}] Selected Quest -> ${questName} (${gameTitle})\n` +
        `[${tStr(now)}] Status -> ${statusText}\n` +
        `[${tStr(now)}] Progress -> ${totalPct}%`;

    const cleanedLogs = String(customLogs || defaultLog)
        .split('\n')
        .filter((line) => !line.includes('[INFO]') && !line.includes('task keys =') && !line.includes('using task type'))
        .join('\n')
        .slice(0, 900);

    logsContainer.addTextDisplayComponents(
        text(`### 📋 ${gameTitle} Solver Status Logs\n\`\`\`prolog\n${cleanedLogs}\n\`\`\``),
    );

    return {
        components: [mainContainer, logsContainer],
        flags: MessageFlags.IsComponentsV2,
    };
}

// ── 2. QUESTALL DASHBOARD CARD (Banner + Link + Live Progress %) ─────────

async function buildSingleDashboardContainer(
    questsState,
    headerTitle = 'Quest Completer',
    guildId = 'global',
    isCompleted = false,
) {
    const icons = resolveIcons(await safeGetEmojis(guildId));
    const c = new ContainerBuilder().setAccentColor(isCompleted ? 0x57F287 : 0x5865F2);

    c.addTextDisplayComponents(
        text(
            `# ${icons.robot} ${headerTitle}\n` +
            `> **Status:** Running quests in a single unified panel`,
        ),
    );

    const limitedQuests = questsState.slice(0, 6);

    for (let i = 0; i < limitedQuests.length; i++) {
        const { quest, phase, percent } = limitedQuests[i];
        const cfg = quest.config || {};
        const msgs = cfg.messages || {};
        const { thumb } = getQuestMedia(quest);
        const questUrl = `https://discord.com/quests/${quest.id}`;

        let durationText = 'N/A';
        const tasks = getTasks(cfg);
        for (const [type, task] of Object.entries(tasks)) {
            if (type === 'PLAY_ON_DESKTOP' || type === 'STREAM_ON_DESKTOP') {
                durationText = `${Math.ceil((task.target || 0) / 60)} min`;
            } else if (type === 'WATCH_VIDEO' || type === 'WATCH_VIDEO_ON_MOBILE') {
                const s = task.target || 0;
                durationText = s >= 60 ? `${Math.ceil(s / 60)} min` : `${s}s`;
            }
        }

        const rewardLines =
            (cfg.rewards_config?.rewards ?? [])
                .map((r) => {
                    if (r.orb_quantity) return `${r.orb_quantity} Orbs ${icons.orb}`;
                    if (r.quantity) return `${r.quantity}d Nitro ${icons.gift}`;
                    return r.messages?.name || 'Exclusive Reward';
                })
                .join(', ') || 'Exclusive Reward';

        const statusIcon =
            phase === 'done'
                ? icons.success
                : phase === 'failed'
                  ? icons.error
                  : phase === 'stopped'
                    ? '🛑'
                    : icons.loading;

        const statusText =
            phase === 'done'
                ? 'COMPLETED'
                : phase === 'failed'
                  ? 'FAILED'
                  : phase === 'stopped'
                    ? 'STOPPED'
                    : 'IN PROGRESS';

        const content =
            `### ${statusIcon} ${msgs.quest_name || 'Discord Quest'}\n` +
            `${icons.gift} **Reward:** ${rewardLines}\n` +
            `${icons.clock} **Duration:** ${durationText}\n` +
            `${icons.link} **Quest Link:** [Open Quest](${questUrl})\n` +
            `${icons.stats} **Status:** ${statusText}\n` +
            `${icons.progress} **Progress:** ${buildProgressBar(percent)}`;

        if (thumb && thumb.startsWith('https://')) {
            const section = new SectionBuilder().addTextDisplayComponents(text(content));
            section.setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb));
            c.addSectionComponents(section);
        } else {
            c.addTextDisplayComponents(text(content));
        }

        addBannerToContainer(c, quest);

        if (i < limitedQuests.length - 1) {
            c.addSeparatorComponents(
                new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
            );
        }
    }

    if (isCompleted) {
        c.addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
        );
        c.addTextDisplayComponents(
            text(
                `### ${icons.success} All quests have been successfully completed\n` +
                `> ${icons.star} Consider leaving feedback in ${FEEDBACK_CHANNEL_MENTION}`,
            ),
        );
    }

    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

// ── 3. QUESTLIST CARD (Banner + Quest Link + Status) ──────────────────────

async function buildQuestListItemCard(quest, guildId = 'global') {
    const EMOJI = await safeGetEmojis(guildId);
    const icons = resolveIcons(EMOJI);
    const cfg = quest.config || {};
    const msgs = cfg.messages || {};
    const { thumb } = getQuestMedia(quest);
    const questUrl = `https://discord.com/quests/${quest.id}`;
    const expiresEpoch = Math.floor(new Date(cfg.expires_at).getTime() / 1000);
    const daysLeft = Math.max(0, Math.ceil((new Date(cfg.expires_at).getTime() - Date.now()) / 86400000));

    const st = quest.isCompleted?.()
        ? { color: 0x57F287, icon: icons.success, label: 'Completed' }
        : quest.isExpired?.()
          ? { color: 0xED4245, icon: icons.error, label: 'Expired' }
          : quest.isEnrolledQuest?.()
            ? { color: 0xFEE75C, icon: icons.loading, label: 'In Progress' }
            : { color: 0x5865F2, icon: icons.star, label: 'Available' };

    const TASK_META = {
        PLAY_ON_DESKTOP: { icon: cleanEmoji(EMOJI.quest_desktop, '🖥️'), label: 'Play on Desktop' },
        WATCH_VIDEO: { icon: cleanEmoji(EMOJI.quest_video, '🎬'), label: 'Watch Video' },
        STREAM_ON_DESKTOP: { icon: cleanEmoji(EMOJI.quest_stream, '📺'), label: 'Stream on Desktop' },
        PLAY_ACTIVITY: { icon: cleanEmoji(EMOJI.quest_activity, '🎮'), label: 'Play Activity' },
        WATCH_VIDEO_ON_MOBILE: {
            icon: cleanEmoji(EMOJI.quest_task_mobile || EMOJI.quest_mobile, '📱'),
            label: 'Watch Video on Mobile',
        },
        PLAY_ON_XBOX: { icon: cleanEmoji(EMOJI.quest_task_generic, '🎮'), label: 'Play on Xbox' },
        PLAY_ON_PLAYSTATION: { icon: cleanEmoji(EMOJI.quest_task_generic, '🎮'), label: 'Play on PlayStation' },
    };

    const taskLines = Object.entries(getTasks(cfg)).map(([type, task]) => {
        const meta = TASK_META[type] ?? { icon: icons.gear, label: type.replace(/_/g, ' ') };
        let dur = '';
        if (type === 'PLAY_ON_DESKTOP' || type === 'STREAM_ON_DESKTOP') {
            dur = `  •  **${Math.ceil((task.target || 0) / 60)} min**`;
        } else if (type === 'WATCH_VIDEO' || type === 'WATCH_VIDEO_ON_MOBILE') {
            const s = task.target || 0;
            dur = s >= 60 ? `  •  **${Math.ceil(s / 60)} min**` : `  •  **${s}s**`;
        }
        return `${meta.icon} ${meta.label}${dur}`;
    });

    const rewardLines = formatRewardLines(cfg, icons);

    const c = new ContainerBuilder().setAccentColor(st.color);
    const head = text(
        `# ${st.icon}  ${msgs.quest_name || 'Discord Quest'}\n*${msgs.game_title || 'Discord Quest'}*  •  ${msgs.game_publisher || 'Discord'}`,
    );

    if (thumb && thumb.startsWith('https://')) {
        c.addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(head)
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb)),
        );
    } else {
        c.addTextDisplayComponents(head);
    }

    c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
    c.addTextDisplayComponents(
        text(
            `${icons.stats} **Status:** ${st.label}   ${icons.clock} **Expires:** <t:${expiresEpoch}:R> *(${daysLeft}d)*\n` +
            `${icons.link} **Quest Link:** [Open Quest](${questUrl})\n\n` +
            `${icons.list} **Task**\n${taskLines.join('\n') || '*Unknown*'}\n\n` +
            `${icons.gift} **Reward**\n${rewardLines.join('\n') || '*No rewards listed*'}`,
        ),
    );
    addBannerToContainer(c, quest);

    return { components: [c], flags: MessageFlags.IsComponentsV2 };
}

// ── Command Runners ────────────────────────────────────────────────────────

async function runQuestOne(guildId, userId, tokenStore, send, prefix = PREFIX) {
    const token = await getActiveToken(guildId, userId, tokenStore);
    if (!token) {
        await send(await buildLinkPrompt(prefix, guildId));
        return false;
    }

    const qc = new QuestClient(token);
    let manager;
    let valid;

    try {
        manager = await qc.fetchQuests();
        const filtered = typeof manager.filterQuestsValid === 'function'
            ? manager.filterQuestsValid()
            : (manager.list() ?? []);
        valid = filtered.filter((q) => {
            try { return q.id !== EXCLUDED_QUEST_ID && !q.isExpired?.() && !q.isCompleted?.(); } catch { return true; }
        });
    } catch (err) {
        const issue = classifyTokenIssue(err, token);
        if (issue) {
            await clearTokenForUser(guildId, userId, tokenStore);
            disableAutoquest(userId);
            await send(await buildClassifiedTokenCard(err, token, prefix, guildId, userId)).catch(() => {});
        } else {
            await send(await buildErrorCard(err, token, prefix, guildId, userId)).catch(() => {});
        }
        return false;
    }

    if (!valid || valid.length === 0) {
        await send(await buildNoQuestsCard(guildId));
        return false;
    }

    let currentQuest = valid[0];
    let currentLogs = '';
    let currentStatus = 'Ready — Click Start Task or pick a quest';
    let currentClaimed = 0;
    let currentPercent = typeof currentQuest.getProgress === 'function' ? currentQuest.getProgress() : 0;
    let currentRunController = null;

    const refreshLiveQuests = async () => {
        try {
            const freshManager = await qc.fetchQuests();
            const rawList = typeof freshManager.filterQuestsValid === 'function'
                ? freshManager.filterQuestsValid()
                : (freshManager.list() ?? []);
            const freshValid = rawList.filter((q) => {
                try { return q.id !== EXCLUDED_QUEST_ID && !q.isExpired?.() && !q.isCompleted?.(); } catch { return true; }
            });
            if (freshValid.length > 0) {
                manager = freshManager;
                valid = freshValid;
                const matched = valid.find((q) => String(q.id) === String(currentQuest.id));
                if (matched) currentQuest = matched;
            }
        } catch {}
    };

    const panelMsg = await send(
        await buildQuestSolverPanelPayload(valid, currentQuest, {
            guildId,
            statusText: currentStatus,
            customLogs: currentLogs,
            isTaskActive: Boolean(getActiveRun(userId)),
            claimed: currentClaimed,
            livePercent: currentPercent,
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
            currentPercent = typeof currentQuest.getProgress === 'function' ? currentQuest.getProgress() : 0;
            currentStatus = 'Selected — Click Start Task to begin';
            currentLogs = '';
            await panelMsg.edit(
                await buildQuestSolverPanelPayload(valid, currentQuest, {
                    guildId,
                    statusText: currentStatus,
                    customLogs: currentLogs,
                    isTaskActive: Boolean(getActiveRun(userId)),
                    claimed: currentClaimed,
                    livePercent: currentPercent,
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
                currentPercent = typeof currentQuest.getProgress === 'function' ? currentQuest.getProgress() : 0;
                currentStatus = '⚙️ Solving Quest...';
                const logs = [];
                let lastUiPct = -1;
                let lastEditTime = 0;

                const pushLiveUpdate = async (force = false) => {
                    const nowTs = Date.now();
                    if (!force && currentPercent === lastUiPct && nowTs - lastEditTime < 2500) return;
                    if (!force && nowTs - lastEditTime < 1500 && currentPercent < 100) return;
                    lastUiPct = currentPercent;
                    lastEditTime = nowTs;
                    await panelMsg.edit(
                        await buildQuestSolverPanelPayload(valid, currentQuest, {
                            guildId,
                            statusText: currentStatus,
                            customLogs: currentLogs || '[START] Quest solver initialized...',
                            isTaskActive: true,
                            claimed: currentClaimed,
                            livePercent: currentPercent,
                        }),
                    ).catch(() => {});
                };

                const log = (...args) => {
                    const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
                    console.log(msg);
                    logs.push(msg);
                    currentLogs = logs.slice(-12).join('\n');

                    const parsedPct = extractPercentFromLogOrArgs(args);
                    if (parsedPct != null) {
                        currentPercent = Math.max(currentPercent, parsedPct);
                        void pushLiveUpdate(false);
                    }
                };

                await pushLiveUpdate(true);

                try {
                    const done = await manager.doingQuest(currentQuest, log, signal);
                    if (signal.aborted) {
                        currentStatus = '🛑 Quest Stopped';
                        currentLogs = (currentLogs ? `${currentLogs}\n` : '') + '[STOP] Cancelled by user.';
                    } else if (!done) {
                        currentStatus = '❌ Quest Failed';
                        const failLine = logs.filter((l) => l.startsWith('[FAIL]')).slice(-2).join('\n');
                        if (failLine) currentLogs = `${currentLogs}\n${failLine}`;
                    } else {
                        currentPercent = 100;
                        const claimed = await manager.claimRewards(log, currentQuest.id).catch(() => 0);
                        currentClaimed = Number(claimed) || 0;
                        currentStatus = '✅ Quest Complete!';
                    }
                } catch (err) {
                    if (signal.aborted || err?.name === 'AbortError') {
                        currentStatus = '🛑 Quest Stopped';
                    } else {
                        currentStatus = '❌ Quest Error';
                        currentLogs = `${currentLogs}\n[ERROR] ${err?.message ?? String(err)}`.trim();
                    }
                } finally {
                    clearUserRun(userId, controller);
                    currentRunController = null;
                    await refreshLiveQuests();
                    await panelMsg.edit(
                        await buildQuestSolverPanelPayload(valid, currentQuest, {
                            guildId,
                            statusText: currentStatus,
                            customLogs: currentLogs,
                            isTaskActive: false,
                            claimed: currentClaimed,
                            livePercent: currentPercent,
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
                    await buildQuestSolverPanelPayload(valid, currentQuest, {
                        guildId,
                        statusText: currentStatus,
                        customLogs: currentLogs,
                        isTaskActive: false,
                        claimed: currentClaimed,
                        livePercent: currentPercent,
                    }),
                ).catch(() => {});
                return;
            }

            if (interaction.customId === 'quest_btn_refresh') {
                await interaction.deferUpdate().catch(() => {});
                await refreshLiveQuests();
                if (!getActiveRun(userId) && typeof currentQuest.getProgress === 'function') {
                    currentPercent = currentQuest.getProgress();
                }
                await panelMsg.edit(
                    await buildQuestSolverPanelPayload(valid, currentQuest, {
                        guildId,
                        statusText: currentStatus,
                        customLogs: currentLogs,
                        isTaskActive: Boolean(getActiveRun(userId)),
                        claimed: currentClaimed,
                        livePercent: currentPercent,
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

async function runQuestAll(guildId, userId, tokenStore, send, prefix, client) {
    const token = await getActiveToken(guildId, userId, tokenStore);
    if (!token) {
        await send(await buildLinkPrompt(prefix, guildId));
        return false;
    }

    const controller = startUserRun(userId, 'all');
    const { signal } = controller;

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        if (signal.aborted) return false;

        const filtered = typeof manager.filterQuestsValid === 'function'
            ? manager.filterQuestsValid()
            : (manager.list() ?? []);
        const valid = filtered.filter((q) => {
            try { return q.id !== EXCLUDED_QUEST_ID && !q.isExpired?.() && !q.isCompleted?.(); } catch { return true; }
        });

        if (valid.length === 0) {
            await send(await buildNoQuestsCard(guildId));
            return false;
        }

        const questsState = valid.map((quest) => ({
            quest,
            phase: 'starting',
            percent: typeof quest.getProgress === 'function' ? quest.getProgress() : 0,
        }));

        const initialCard = await buildSingleDashboardContainer(questsState, 'Quest Completer', guildId, false);
        const panelMessage = await send(initialCard);

        const questLogs = valid.map(() => []);
        let lastUiPct = valid.map(() => -1);
        let lastEditTime = 0;

        const scheduleDashboardEdit = async (force = false) => {
            const nowTs = Date.now();
            if (!force && nowTs - lastEditTime < 1500) return;
            lastEditTime = nowTs;
            const updatedCard = await buildSingleDashboardContainer(
                questsState,
                'AI Autonomous Quest Execution Dashboard',
                guildId,
                false,
            );
            await panelMessage.edit(updatedCard).catch(() => {});
        };

        const questResults = await Promise.allSettled(
            valid.map((quest, i) => {
                const log = (...args) => {
                    const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
                    console.log(msg);
                    questLogs[i].push(msg);

                    const pct = extractPercentFromLogOrArgs(args);
                    if (pct != null && pct > questsState[i].percent) {
                        questsState[i].percent = pct;
                        if (pct >= lastUiPct[i] + 2 || pct === 100) {
                            lastUiPct[i] = pct;
                            void scheduleDashboardEdit(pct === 100);
                        }
                    }
                };
                return manager.doingQuest(quest, log, signal);
            }),
        );

        if (signal.aborted) {
            questsState.forEach((st) => {
                if (st.phase === 'starting') st.phase = 'stopped';
            });
            const stoppedCard = await buildSingleDashboardContainer(
                questsState,
                'AI Autonomous Quest Execution Dashboard (Stopped)',
                guildId,
                false,
            );
            await panelMessage.edit(stoppedCard).catch(() => {});
            return false;
        }

        const completed = valid.filter(
            (_, i) => questResults[i].status === 'fulfilled' && questResults[i].value === true,
        );
        const skipped = valid.filter(
            (_, i) =>
                questResults[i].status === 'rejected' ||
                (questResults[i].status === 'fulfilled' && questResults[i].value === false),
        );

        skipped.forEach((q) => {
            const idx = valid.indexOf(q);
            questsState[idx].phase = 'failed';
        });

        if (completed.length === 0 && skipped.length === valid.length) {
            const finalCard = await buildSingleDashboardContainer(
                questsState,
                'AI Autonomous Quest Execution Dashboard (Finished)',
                guildId,
                false,
            );
            await panelMessage.edit(finalCard).catch(() => {});
            return false;
        }

        for (const q of completed) {
            await manager.claimRewards(console.log, q.id).catch(() => 0);
        }

        completed.forEach((q) => {
            const idx = valid.indexOf(q);
            questsState[idx].phase = 'done';
            questsState[idx].percent = 100;
        });

        const finalCard = await buildSingleDashboardContainer(
            questsState,
            'AI Autonomous Quest Execution Dashboard (Completed)',
            guildId,
            true,
        );
        await panelMessage.edit(finalCard).catch(() => {});

        if (client && completed.length > 0) {
            try {
                const targetUser = await client.users.fetch(userId);
                await targetUser.send(finalCard);
            } catch (dmErr) {
                console.log(`[QuestAll] Could not send DM to user ${userId}:`, dmErr.message);
            }
        }

        return true;
    } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') return false;
        const issue = classifyTokenIssue(err, token);
        if (issue) {
            await clearTokenForUser(guildId, userId, tokenStore);
            disableAutoquest(userId);
            await send(await buildClassifiedTokenCard(err, token, prefix, guildId, userId)).catch(() => {});
        } else {
            await send(await buildErrorCard(err, token, prefix, guildId, userId)).catch(() => {});
        }
        return false;
    } finally {
        clearUserRun(userId, controller);
    }
}

async function runQuestList(guildId, userId, tokenStore, send, prefix) {
    const token = await getActiveToken(guildId, userId, tokenStore);
    if (!token) {
        await send(await buildLinkPrompt(prefix, guildId));
        return;
    }

    const qc = new QuestClient(token);
    try {
        const manager = await qc.fetchQuests();
        const all = manager.list() ?? [];
        if (all.length === 0) {
            await send(await buildNoQuestsCard(guildId));
            return;
        }

        for (const q of all.slice(0, 10)) {
            await send(await buildQuestListItemCard(q, guildId));
        }

        if (all.length > 10) {
            const c = new ContainerBuilder().setAccentColor(0x4F545C);
            c.addTextDisplayComponents(
                text(`-# …and **${all.length - 10}** more quest(s) not shown.`),
            );
            await send({ components: [c], flags: MessageFlags.IsComponentsV2 });
        }
    } catch (err) {
        const issue = classifyTokenIssue(err, token);
        if (issue) {
            await clearTokenForUser(guildId, userId, tokenStore);
            disableAutoquest(userId);
        }
        await send(await buildErrorCard(err, token, prefix, guildId, userId)).catch(() => {});
    }
}

async function runStop(userId, replyFn, prefix = PREFIX) {
    const stopped = stopUserRun(userId);
    const c = new ContainerBuilder().setAccentColor(stopped ? 0x57F287 : 0x4F545C);
    c.addTextDisplayComponents(
        text(
            stopped
                ? `# 🛑 Quest Run Stopped\nYour active quest task has been stopped.\n\nUse \`${prefix}quest\` or \`${prefix}q\` whenever you want to start again.`
                : `# ℹ️ Nothing Running\nYou don't have an active quest run right now.`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
}

async function runStatus(guildId, userId, tokenStore, replyFn, prefix = PREFIX) {
    const token = await getActiveToken(guildId, userId, tokenStore);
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
                await clearTokenForUser(guildId, userId, tokenStore);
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

    const c = new ContainerBuilder().setAccentColor(0x5865F2);
    c.addTextDisplayComponents(
        text(
            `# 📊 Bot & Quest Status\n` +
            `🔑 **Token:** ${tokenStatus}\n` +
            `🤖 **Auto-Quest:** ${autoOn ? '🟢 Enabled' : '⚪ Disabled'}\n` +
            `▶️ **Active Task:** ${runStatusText}\n\n` +
            `-# Shortcuts: \`${prefix}s\` = status • \`${prefix}q\` = questall • \`${prefix}stop\` = stop`,
        ),
    );
    await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
}

async function runTokenCheck(guildId, userId, tokenStore, replyFn, prefix) {
    const token = await getActiveToken(guildId, userId, tokenStore);
    const icons = resolveIcons(await safeGetEmojis(guildId));

    if (!token) {
        await replyFn(await buildLinkPrompt(prefix, guildId));
        return;
    }

    let valid = false;
    let accountName = 'Active User';
    let lastErr = null;

    try {
        const qc = new QuestClient(token);
        const manager = await qc.fetchQuests();
        if (manager) valid = true;

        if (typeof qc.fetchUserProfile === 'function') {
            const userData = await qc.fetchUserProfile();
            if (userData && (userData.username || userData.global_name)) {
                accountName = userData.global_name || userData.username;
            }
        }
    } catch (err) {
        valid = false;
        lastErr = err;
    }

    if (valid) {
        const c = new ContainerBuilder().setAccentColor(0x57F287);
        c.addTextDisplayComponents(
            text(
                `# ${icons.success} Token is Valid\n` +
                `Active slot linked as **"${accountName}"**.\n\n` +
                `Your active token is working correctly.`,
            ),
        );
        await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }

    const issue = classifyTokenIssue(lastErr, token);
    if (issue) {
        await clearTokenForUser(guildId, userId, tokenStore);
        disableAutoquest(userId);
        await replyFn(await buildClassifiedTokenCard(lastErr, token, prefix, guildId, userId)).catch(() => {});
    } else {
        await replyFn(
            await buildErrorCard(lastErr || new Error('Could not verify token right now'), token, prefix, guildId, userId),
        ).catch(() => {});
    }
}

async function runAutoquestToggle(guildId, userId, tokenStore, replyFn, prefix = PREFIX) {
    if (isAutoquestEnabled(userId)) {
        disableAutoquest(userId);
        const c = new ContainerBuilder().setAccentColor(0xFEE75C);
        c.addTextDisplayComponents(text(`# 🤖 Auto-Quest Disabled\nI'll no longer auto-run new quests for you.\nUse \`${prefix}autoquest\` again to turn it back on.`));
        await replyFn({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }
    const token = await getActiveToken(guildId, userId, tokenStore);
    if (!token) {
        await replyFn(await buildLinkPrompt(prefix, guildId));
        return;
    }
    enableAutoquest(userId);
    const c = new ContainerBuilder().setAccentColor(0x57F287);
    c.addTextDisplayComponents(
        text(
            `# 🤖 Auto-Quest Enabled!\nEvery new Discord quest that drops will be **auto-completed for you** in the background.\n\nI'll DM you a summary once each quest finishes.\n\nUse \`${prefix}autoquest\` again to turn this off.\n\n-# Keep your saved token fresh with \`${prefix}tokencheck\`.`,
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
        await runQuestOne(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.followUp(opts),
            PREFIX,
        );
    },
    async prefixExecute(message, _args, client) {
        await runQuestOne(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.channel.send(opts),
            PREFIX,
        );
    },
};

export const questAllCmd = {
    data: new SlashCommandBuilder().setName('questall').setDescription('Complete all quests at once'),
    prefix: 'questall',
    aliases: ['q'],
    async execute(interaction, client) {
        await interaction.deferReply();
        await runQuestAll(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.followUp(opts),
            PREFIX,
            client,
        );
    },
    async prefixExecute(message, _args, client) {
        await runQuestAll(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.channel.send(opts),
            PREFIX,
            client,
        );
    },
};

export const qCmd = {
    data: new SlashCommandBuilder().setName('q').setDescription('Complete all quests at once (Shortcut)'),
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
        await runStop(interaction.user.id, (opts) => interaction.editReply(opts), PREFIX);
    },
    async prefixExecute(message) {
        await runStop(message.author.id, (opts) => message.reply(opts), PREFIX);
    },
};

export const statusCmd = {
    data: new SlashCommandBuilder().setName('status').setDescription('Check your token, auto-quest, and active run status'),
    prefix: 'status',
    aliases: ['s'],
    async execute(interaction, client) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await runStatus(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.editReply(opts),
            PREFIX,
        );
    },
    async prefixExecute(message, _args, client) {
        await runStatus(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.reply(opts),
            PREFIX,
        );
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
        await runQuestList(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.followUp(opts),
            PREFIX,
        );
    },
    async prefixExecute(message, _args, client) {
        await runQuestList(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.channel.send(opts),
            PREFIX,
        );
    },
};

export const tokenCheckCmd = {
    data: new SlashCommandBuilder()
        .setName('tokencheck')
        .setDescription('Check whether your saved Discord token is still valid'),
    prefix: 'tokencheck',
    async execute(interaction, client) {
        await interaction.deferReply({ flags: 64 });
        await runTokenCheck(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.editReply(opts),
            PREFIX,
        );
    },
    async prefixExecute(message, _args, client) {
        await runTokenCheck(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.reply(opts),
            PREFIX,
        );
    },
};

export const autoquestCmd = {
    data: new SlashCommandBuilder().setName('autoquest').setDescription('Auto-complete every new quest the moment it drops'),
    prefix: 'autoquest',
    async execute(interaction, client) {
        await interaction.deferReply({ flags: 64 });
        await runAutoquestToggle(
            interaction.guild?.id || 'global',
            interaction.user.id,
            client.tokenStore,
            (opts) => interaction.editReply(opts),
            PREFIX,
        );
    },
    async prefixExecute(message, _args, client) {
        await runAutoquestToggle(
            message.guild?.id || 'global',
            message.author.id,
            client.tokenStore,
            (opts) => message.reply(opts),
            PREFIX,
        );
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
                const c = new ContainerBuilder().setAccentColor(0xED4245);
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
                const c = new ContainerBuilder().setAccentColor(0xED4245);
                c.addTextDisplayComponents(text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`));
                await sendDM({ components: [c], flags: MessageFlags.IsComponentsV2 });
                return;
            }

            if (typeof ts.save === 'function') ts.save(message.author.id, token);
            const c = new ContainerBuilder().setAccentColor(0x57F287);
            c.addTextDisplayComponents(
                text(
                    `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`${PREFIX}quest\`, \`${PREFIX}questall\` (\`${PREFIX}q\`), and \`${PREFIX}questlist\`.\nTo remove it, use \`${PREFIX}unlink\`.`,
                ),
            );
            await sendDM({ components: [c], flags: MessageFlags.IsComponentsV2 });
            return;
        }

        await message.reply(await buildLinkPrompt(PREFIX, message.guild?.id || 'global'));
    },
};

export const unlinkCmd = {
    data: new SlashCommandBuilder().setName('unlink').setDescription('Remove your saved Discord token'),
    prefix: 'unlink',

    async execute(interaction, client) {
        stopUserRun(interaction.user.id);
        await clearTokenForUser(interaction.guild?.id || 'global', interaction.user.id, client.tokenStore);
        disableAutoquest(interaction.user.id);
        const c = new ContainerBuilder().setAccentColor(0x57F287);
        c.addTextDisplayComponents(text(`# 🔓 Token Unlinked\nYour saved token has been removed.`));
        await interaction.reply({ components: [c], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    },

    async prefixExecute(message, _args, client) {
        stopUserRun(message.author.id);
        await clearTokenForUser(message.guild?.id || 'global', message.author.id, client.tokenStore);
        disableAutoquest(message.author.id);
        const c = new ContainerBuilder().setAccentColor(0x57F287);
        c.addTextDisplayComponents(text(`# 🔓 Token Unlinked\nYour saved token has been removed.`));
        await message.reply({ components: [c], flags: MessageFlags.IsComponentsV2 });
    },
};

export async function handleLinkModal(interaction, client) {
    const ts = client.tokenStore;
    const raw = interaction.fields.getTextInputValue('link_token_input');
    const token = sanitizeToken(raw);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (!isValidUserToken(token)) {
        const c = new ContainerBuilder().setAccentColor(0xED4245);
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
        const c = new ContainerBuilder().setAccentColor(0xED4245);
        c.addTextDisplayComponents(text(`# ❌ Token Rejected by Discord\nMake sure you copied the \`Authorization\` header and try again.`));
        await interaction.editReply({ components: [c], flags: MessageFlags.IsComponentsV2 });
        return;
    }

    if (typeof ts.save === 'function') ts.save(interaction.user.id, token);
    const c = new ContainerBuilder().setAccentColor(0x57F287);
    c.addTextDisplayComponents(
        text(
            `# ✅ Token Linked!\nLinked as **"${accountName}"**.\n\nYou can now use \`/quest\`, \`/questall\`, and \`/questlist\`.\nTo remove it, use \`/unlink\`.`,
        ),
    );
    await interaction.editReply({ components: [c], flags: MessageFlags.IsComponentsV2 });
}

export async function handleLinkPromptButton(interaction) {
    await interaction.showModal(buildLinkModal());
}

export async function runAutoquestForUser(userId, quest, tokenStore, discordClient, guildId = 'global') {
    const token = await getActiveToken(guildId, userId, tokenStore);
    if (!token) {
        disableAutoquest(userId);
        return;
    }

    const qc = new QuestClient(token);
    const logs = [];
    const log = (m) => {
        console.log(`[AutoQuest:${userId}]`, m);
        logs.push(m);
    };

    try {
        const manager = await qc.fetchQuests();
        let live = manager.get(quest.id);
        if (!live) {
            live = Quest.create({
                id: quest.id,
                config: quest.config,
                user_status: null,
                targeted_content: quest.targetedContent,
                preview: quest.preview,
            });
        }
        if (live.isCompleted() || live.isExpired()) return;

        await manager.doingQuest(live, log);

        let claimManager = manager;
        try {
            claimManager = await qc.fetchQuests();
        } catch {
            if (!manager.hasQuest(live.id)) manager.upsert(live);
        }

        const claimed = await claimManager.claimRewards(log, live.id).catch(() => 0);
        const icons = resolveIcons(await safeGetEmojis(guildId));

        try {
            const user = await discordClient.users.fetch(userId);
            const dm = await user.createDM();
            const c = new ContainerBuilder().setAccentColor(0x57F287);
            c.addTextDisplayComponents(
                text(
                    `# ${icons.robot} Auto-Quest Complete!\n` +
                    `**${live.config.messages.quest_name}** has been completed automatically on your active slot.\n` +
                    `${claimed > 0 ? `${icons.gift} **${claimed}** reward(s) claimed.\n` : ''}\n` +
                    `### ${icons.success} All quests have been successfully completed\n` +
                    `> ${icons.star} Consider leaving feedback in ${FEEDBACK_CHANNEL_MENTION}\n\n` +
                    `Use \`${PREFIX}autoquest\` to disable.`,
                ),
            );
            await dm.send({ components: [c], flags: MessageFlags.IsComponentsV2 });
        } catch {}
    } catch (err) {
        const msg = err?.message ?? String(err);
        console.error(`[AutoQuest:${userId}] Error:`, msg);
        const issue = classifyTokenIssue(err, token);
        if (issue) {
            await clearTokenForUser(guildId, userId, tokenStore);
            disableAutoquest(userId);
            try {
                const user = await discordClient.users.fetch(userId);
                const dm = await user.createDM();
                const card = await buildClassifiedTokenCard(err, token, PREFIX, guildId, userId);
                await dm.send(card);
            } catch {}
        }
    }
}
