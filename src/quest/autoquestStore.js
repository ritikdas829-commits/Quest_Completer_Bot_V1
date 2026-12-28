import * as fs from 'node:fs';
import * as path from 'node:path';

const AUTOQUEST_FILE = path.join(process.cwd(), 'autoquest.json');

function normalizeUserId(userId) {
    return String(userId ?? '').trim();
}

function load() {
    try {
        if (!fs.existsSync(AUTOQUEST_FILE)) return [];
        const raw = JSON.parse(fs.readFileSync(AUTOQUEST_FILE, 'utf-8'));
        if (!Array.isArray(raw)) return [];
        const seen = new Set();
        const cleaned = [];
        for (const item of raw) {
            const id = normalizeUserId(item);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            cleaned.push(id);
        }
        return cleaned;
    } catch {
        return [];
    }
}

function save(data) {
    fs.mkdirSync(path.dirname(AUTOQUEST_FILE), { recursive: true });
    fs.writeFileSync(AUTOQUEST_FILE, JSON.stringify(data, null, 2));
}

export function enableAutoquest(userId) {
    const id = normalizeUserId(userId);
    if (!id) return false;
    const data = load();
    if (data.includes(id)) return false;
    data.push(id);
    save(data);
    return true;
}

export function disableAutoquest(userId) {
    const id = normalizeUserId(userId);
    if (!id) return false;
    const data = load();
    const idx = data.indexOf(id);
    if (idx === -1) return false;
    data.splice(idx, 1);
    save(data);
    return true;
}

export function isAutoquestEnabled(userId) {
    const id = normalizeUserId(userId);
    if (!id) return false;
    return load().includes(id);
}

export function getAutoquestUsers() {
    return load();
}

export function getAutoquestUserCount() {
    return load().length;
}
