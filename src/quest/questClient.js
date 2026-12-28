import { Constants } from './constants.js';
import { QuestManager } from './questManager.js';

const BASE_URL = 'https://discord.com/api/v10';
const BASE_URL_V9 = 'https://discord.com/api/v9';
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405]);
const MAX_RETRIES = 4;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

export function isAuthStatusError(err) {
    if (err?.status === 401) return true;
    const msg = String(err?.message ?? err ?? '');
    return /\b401\b/.test(msg);
}

export function isForbiddenStatusError(err) {
    if (err?.status === 403) return true;
    const msg = String(err?.message ?? err ?? '');
    return /\b403\b/.test(msg);
}

export class QuestClient {
    #token;
    questManager = null;

    constructor(userToken) {
        this.#token = typeof userToken === 'string' ? userToken.trim() : '';
    }

    hasToken() {
        return Boolean(this.#token);
    }

    #getSafeProperties() {
        const props = Constants?.Properties;
        if (props && typeof props === 'object') return props;
        return {
            os: 'Windows',
            browser: 'Discord Client',
            system_locale: 'en-US',
        };
    }

    #buildHeaders() {
        const props = this.#getSafeProperties();
        const superProps = Buffer.from(JSON.stringify(props)).toString('base64');
        const locale = props.system_locale || 'en-US';
        let timezone = 'UTC';
        try {
            timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        } catch {
            timezone = 'UTC';
        }
        const platform = props.os || 'Windows';
        const userAgent =
            typeof Constants?.USER_AGENT === 'string' && Constants.USER_AGENT.trim()
                ? Constants.USER_AGENT.trim()
                : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

        return {
            'Authorization':      this.#token,
            'User-Agent':         userAgent,
            'Content-Type':       'application/json',
            'accept-language':    locale,
            'origin':             'https://discord.com',
            'pragma':             'no-cache',
            'priority':           'u=1, i',
            'referer':            'https://discord.com/channels/@me',
            'sec-ch-ua':          '"Not)A;Brand";v="8", "Chromium";v="138"',
            'sec-ch-ua-mobile':   '?0',
            'sec-ch-ua-platform': `"${platform}"`,
            'sec-fetch-dest':     'empty',
            'sec-fetch-mode':     'cors',
            'sec-fetch-site':     'same-origin',
            'x-debug-options':    'bugReporterEnabled',
            'x-discord-locale':   locale,
            'x-discord-timezone': timezone,
            'x-super-properties': superProps,
        };
    }

    #parseTextBody(rawText) {
        if (!rawText || !rawText.trim()) return null;
        try {
            return JSON.parse(rawText);
        } catch {
            return { raw: rawText };
        }
    }

    async #request(method, path, body, query, signal) {
        if (signal?.aborted) {
            const err = new Error(`Request aborted for ${method} ${path}`);
            err.name = 'AbortError';
            throw err;
        }

        if (!this.#token) {
            const err = new Error(`401: Missing token for ${method} ${path}`);
            err.status = 401;
            throw err;
        }

        const url = `${BASE_URL}${path}${query ? `?${query}` : ''}`;

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            if (signal?.aborted) {
                const err = new Error(`Request aborted for ${method} ${path}`);
                err.name = 'AbortError';
                throw err;
            }

            let res;
            try {
                res = await fetch(url, {
                    method,
                    headers: this.#buildHeaders(),
                    body: body !== undefined ? JSON.stringify(body) : undefined,
                    signal,
                });
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    const abortErr = new Error(`Request aborted for ${method} ${path}`);
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (attempt < MAX_RETRIES) {
                    await sleep((2 ** attempt) * 1000);
                    continue;
                }
                throw new Error(`Network error on ${method} ${path}: ${err.message}`);
            }

            if (res.status === 429) {
                const retryAfterSec = Number(res.headers.get('retry-after') ?? 1);
                const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
                    ? retryAfterSec * 1000
                    : 1000;
                if (attempt < MAX_RETRIES) {
                    await sleep(waitMs);
                    continue;
                }
            }

            const rawText = await res.text().catch(() => '');

            if (!res.ok) {
                if (!NON_RETRYABLE_STATUS.has(res.status) && RETRYABLE.has(res.status) && attempt < MAX_RETRIES) {
                    await sleep((2 ** attempt) * 1500);
                    continue;
                }
                const allowHdr = res.headers.get('allow') ?? 'none';
                const errMsg = `[HTTP ${res.status}] ${method} ${path} | Allow=${allowHdr} | Body=${rawText.slice(0, 300)}`;
                console.error(errMsg);
                const err = new Error(errMsg);
                err.status = res.status;
                throw err;
            }

            if (res.status === 204) return null;
            return this.#parseTextBody(rawText);
        }

        throw new Error(`Max retries exceeded for ${method} ${path}`);
    }

    async get(path, query, signal) {
        return this.#request('GET', path, undefined, query, signal);
    }

    async post(path, body, signal) {
        return this.#request('POST', path, body, undefined, signal);
    }

    async rawCall(method, path, body, base = 'v10', signal) {
        const baseUrl = base === 'v9' ? BASE_URL_V9 : BASE_URL;
        try {
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: this.#buildHeaders(),
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal,
            });
            return {
                status: res.status,
                allow: res.headers.get('allow') ?? 'none',
                text: await res.text(),
            };
        } catch (err) {
            return { status: 0, allow: 'none', text: err?.message ?? 'network error' };
        }
    }

    async fetchQuests(signal) {
        const response = await this.get('/quests/@me', undefined, signal);
        this.questManager = QuestManager.fromResponse(this, response ?? { quests: [] });
        return this.questManager;
    }

    async fetchQuestsRaw(signal) { return this.get('/quests/@me', undefined, signal); }
    async fetchUserRaw(signal)   { return this.get('/users/@me', undefined, signal); }
}
