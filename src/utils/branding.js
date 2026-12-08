import { AsyncLocalStorage } from 'node:async_hooks';

// This bot's existing guild-command registration is scoped to this server.
export const BRAND_GUILD_ID = '1559960356263039026';
const legacy = Object.freeze({
    thumbnail: 'https://i.postimg.cc/CxSsGg0c/Server-Logo.png',
    image: 'https://i.postimg.cc/59YXQW59/Server-Banner-GIF.gif',
    color: 0xD71920,
});
const defaults = Object.freeze({
    thumbnail: 'https://i.postimg.cc/nc3PbpTR/Server-Logo-Global.png',
    image: 'https://i.postimg.cc/LXkxypnh/Final-banner-Blox-Global-GIF.gif',
    color: 0xA855F7,
});
const storage = new AsyncLocalStorage();
const key = `guild:${BRAND_GUILD_ID}:embed-branding`;
let cache = null, loadedAt = 0, pending = null, revision = 0;
function validUrl(value) {
    try { const u = new URL(value); return typeof value === 'string' && u.protocol === 'https:' && !u.username && !u.password && value.length <= 2048; }
    catch { return false; }
}
function normalize(value) {
    return {
        thumbnail: validUrl(value?.thumbnail) ? value.thumbnail : defaults.thumbnail,
        image: validUrl(value?.image) ? value.image : defaults.image,
        color: Number.isInteger(value?.color) && value.color >= 0 && value.color <= 0xffffff ? value.color : defaults.color,
        automatic: value?.automatic === true,
    };
}
export async function readBranding({ fresh = false } = {}) {
    if (!fresh && cache && Date.now() - loadedAt < 60_000) return { ...cache };
    if (!fresh && pending) return pending;
    const atRevision = revision;
    const task = (async () => {
        try {
            const { db } = await import('./database/wrapper.js');
            if (!db.isAvailable()) throw new Error('Persistent database unavailable');
            const next = normalize(await db.get(key, null));
            if (revision === atRevision) { cache = next; loadedAt = Date.now(); }
            return { ...(cache ?? next) };
        } catch (error) {
            if (fresh) throw error;
            console.warn('[branding] Using last known/default branding:', error.message);
            if (revision === atRevision) { cache ??= normalize(null); loadedAt = Date.now(); }
            return { ...(cache ?? normalize(null)) };
        }
    })();
    if (!fresh) pending = task;
    try { return await task; } finally { if (pending === task) pending = null; }
}
export async function saveBranding(guildId, desired, expected) {
    if (guildId !== BRAND_GUILD_ID) throw new Error('Future branding is not enabled for this server.');
    const { db } = await import('./database/wrapper.js');
    if (!db.isAvailable()) throw new Error('Persistent database unavailable; nothing saved.');
    const before = await readBranding({ fresh: true });
    if (JSON.stringify(before) !== JSON.stringify(expected)) throw new Error('Branding changed since preview; run /revamp again.');
    const next = normalize({ ...before, ...Object.fromEntries(Object.entries(desired).filter(([, v]) => v !== undefined)) });
    await db.set(key, next);
    const verified = normalize(await db.get(key, null));
    if (JSON.stringify(verified) !== JSON.stringify(next)) throw new Error('Branding write could not be verified.');
    revision++; cache = verified; loadedAt = Date.now();
    return { ...verified };
}
export async function withBranding(guildId, callback, excluded = false) {
    if (guildId !== BRAND_GUILD_ID || excluded) return storage.run(null, callback);
    await readBranding();
    return storage.run({ guildId }, callback);
}
// Replace only known brand values. Do not overwrite avatars, product images,
// ticket-specific artwork, status colours, or custom embed-builder settings.
export function applyBranding(embed) {
    if (storage.getStore()?.guildId !== BRAND_GUILD_ID) return embed;
    const brand = cache ?? defaults;
    const out = { ...embed };
    if (out.thumbnail?.url === legacy.thumbnail || out.thumbnail?.url === defaults.thumbnail) out.thumbnail = { url: brand.thumbnail };
    if (out.image?.url === legacy.image || out.image?.url === defaults.image) out.image = { url: brand.image };
    if (out.color === legacy.color || out.color === defaults.color) out.color = brand.color;
    if (out.author?.icon_url === legacy.thumbnail || out.author?.icon_url === defaults.thumbnail) out.author = { ...out.author, icon_url: brand.thumbnail };
    if (out.footer?.icon_url === legacy.thumbnail || out.footer?.icon_url === defaults.thumbnail) out.footer = { ...out.footer, icon_url: brand.thumbnail };
    // Defaults only fill missing media; never replace explicit screenshots, avatars,
    // status colours, or custom art. Do not turn non-rich previews into rich embeds.
    if (brand.automatic && (!out.type || out.type === 'rich')) {
        if (!out.thumbnail?.url) out.thumbnail = { url: brand.thumbnail };
        if (!out.image?.url) out.image = { url: brand.image };
        if (out.color == null || [0x336699, 0xF21D2F].includes(out.color)) out.color = brand.color;
    }
    return out;
}
