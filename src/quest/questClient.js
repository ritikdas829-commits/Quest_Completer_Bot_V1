import { Constants } from './constants.js';
import { QuestManager } from './questManager.js';

const BASE_URL = 'https://discord.com/api/v10';
const BASE_URL_V9 = 'https://discord.com/api/v9';
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_AUTH = new Set([401, 403]);
const MAX_RETRIES = 4;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

export function isAuthStatusError(err) {
    const msg = String(err?.message ?? err ?? '');
    return /\b(401|403)\b/.test(msg);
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

    #buildHeaders() {
        const superProps = Buffer.from(JSON.stringify(Constants.Properties)).toString('base64');
        const locale = Constants.Properties.system_locale || 'en-US';
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        const platform = Constants.Properties.os || 'Windows';

        return {
            'Authorization':      this.#token,
            'User-Agent':         Constants.USER_AGENT,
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

    async #parseResponseBody(res) {
        const rawText = await res.text();
        if (!rawText) return null;
        try {
            return JSON.parse(rawText);
        } catch {
            return { raw: rawText };
        }
    }

    async #request(method, path, body, query) {
        if (!this.#token) {
            throw new Error(`401: Missing token for ${method} ${path}`);
        }

        const url = `${BASE_URL}${path}${query ? `?${query}` : ''}`;

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            let res;
            try {
                res = await fetch(url, {
                    method,
                    headers: this.#buildHeaders(),
                    body: body !== undefined ? JSON.stringify(body) : undefined,
                });
            } catch (err) {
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

            if (!res.ok) {
                const text = await res.text().catch(() => '');
                if (NON_RETRYABLE_AUTH.has(res.status)) {
                    throw new Error(`${res.status}: ${res.statusText} — ${text}`);
                }
                if (RETRYABLE.has(res.status) && attempt < MAX_RETRIES) {
                    await sleep((2 ** attempt) * 1500);
                    continue;
                }
                throw new Error(`${res.status}: ${res.statusText} — ${text}`);
            }

            return this.#parseResponseBody(res);
        }

        throw new Error(`Max retries exceeded for ${method} ${path}`);
    }

    async get(path, query) {
        return this.#request('GET', path, undefined, query);
    }

    async post(path, body) {
        return this.#request('POST', path, body);
    }

    async rawCall(method, path, body, base = 'v10') {
        const baseUrl = base === 'v9' ? BASE_URL_V9 : BASE_URL;
        try {
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: this.#buildHeaders(),
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            return { status: res.status, text: await res.text() };
        } catch (err) {
            return { status: 0, text: err?.message ?? 'network error' };
        }
    }

    async fetchQuests() {
        const response = await this.get('/quests/@me');
        this.questManager = QuestManager.fromResponse(this, response ?? { quests: [] });
        return this.questManager;
    }

    async fetchQuestsRaw() { return this.get('/quests/@me'); }
    async fetchUserRaw()   { return this.get('/users/@me'); }
}
```[span_3](start_span)[span_3](end_span)[span_4](start_span)[span_4](end_span)[span_5](start_span)[span_5](end_span)[span_6](start_span)[span_6](end_span)

### Is Update Mein Kya Badla Hai

* **Token Validation:** Khali ya whitespace-only token par turant `401: Missing token` error aata hai, aur `hasToken()` helper add kiya gaya hai.
* **Auth Errors Par Stop:** `401` aur `403` par retry nahi hota, aur `isAuthStatusError(err)` export kiya gaya hai.
* **Headers Consistency:** Hardcoded `'vi'` aur `'Asia/Saigon'` ke bajay `Constants.Properties` aur system timezone fallback use kiya gaya hai.
* **Safe Response Parsing:** Empty ya non-JSON response par `#parseResponseBody` crash hone se bachata hai[span_7](start_span)[span_7](end_span)[span_8](start_span)[span_8](end_span).

Kya aap agla step (`questManager.js` ya `tokenStore.js`) update karwana chahte hain?
