import { BRAND_GUILD_ID, readBranding, saveBranding } from '../../utils/branding.js';
import {
    SlashCommandBuilder, PermissionFlagsBits, MessageFlags,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType,
} from 'discord.js';

const running = new Set();
const MAX_CHANGES = 2000;
const SCAN_MS = 5 * 60_000;
const TOTAL_MS = 13 * 60_000;
const PROGRESS_MS = 12_000;

function parseImage(value) {
    if (value == null) return undefined;
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 2048) {
        throw new Error('Image URLs must be direct HTTPS links (maximum 2048 characters).');
    }
    return url.href;
}

function parseColour(value) {
    if (value == null) return undefined;
    const hex = value.trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) throw new Error('Use a six-digit hex colour, e.g. #A855F7.');
    return Number.parseInt(hex, 16);
}

// Only fields accepted by Discord when sending a rich embed. Preserve all
// editable content, but not Discord-generated proxy URLs, dimensions, etc.
function cleanEmbed(embed) {
    const e = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
    const out = {};
    for (const key of ['title', 'description', 'url', 'timestamp', 'color']) {
        if (e[key] != null) out[key] = e[key];
    }
    if (e.author) {
        out.author = { name: e.author.name };
        for (const key of ['url', 'icon_url']) if (e.author[key]) out.author[key] = e.author[key];
    }
    if (e.footer) {
        out.footer = { text: e.footer.text };
        if (e.footer.icon_url) out.footer.icon_url = e.footer.icon_url;
    }
    if (e.fields?.length) out.fields = e.fields.map(f => ({ name: f.name, value: f.value, inline: !!f.inline }));
    if (e.thumbnail?.url) out.thumbnail = { url: e.thumbnail.url };
    if (e.image?.url) out.image = { url: e.image.url };
    return out;
}

function makeTextRule(find, replacement, remove, caseSensitive) {
    if (find == null) {
        if (replacement != null || remove || caseSensitive) throw new Error('Provide find_text first.');
        return undefined;
    }
    if (!find.trim()) throw new Error('find_text cannot be empty or whitespace.');
    if (remove && replacement != null) throw new Error('Choose replace_text or remove_text, not both.');
    if (!remove && replacement == null) throw new Error('Provide replace_text, or set remove_text to True.');
    const literal = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { pattern: new RegExp(literal, caseSensitive ? 'g' : 'gi'), replacement: remove ? '' : replacement };
}

function replaceEmbedText(e, rule) {
    const changes = [];
    if (!rule) return changes;
    function update(obj, key, path, optional = false) {
        if (typeof obj?.[key] !== 'string') return;
        const before = obj[key];
        let matches = 0;
        const after = before.replace(rule.pattern, (match) => {
            if (match !== rule.replacement) matches++;
            return rule.replacement;
        });
        if (before === after) return;
        if (optional && !after.trim()) delete obj[key];
        else obj[key] = after;
        changes.push({ path, before, after: obj[key] ?? null, matches });
    }
    update(e, 'title', 'title', true);
    update(e, 'description', 'description', true);
    update(e.author, 'name', 'author.name');
    update(e.footer, 'text', 'footer.text');
    for (let i = 0; i < (e.fields?.length ?? 0); i++) {
        update(e.fields[i], 'name', `fields[${i}].name`);
        update(e.fields[i], 'value', `fields[${i}].value`);
    }
    return changes;
}

// Reject a whole message if the replacement would make any embed invalid.
// Never truncate or silently delete required text.
function validEmbeds(embeds) {
    let total = 0;
    function check(value, limit, required = false) {
        if (value == null) return !required;
        if (typeof value !== 'string' || value.length > limit || !value.trim()) return false;
        total += value.length;
        return true;
    }
    for (const e of embeds) {
        if (!check(e.title, 256) || !check(e.description, 4096)) return false;
        if (e.author && !check(e.author.name, 256, true)) return false;
        if (e.footer && !check(e.footer.text, 2048, true)) return false;
        if ((e.fields?.length ?? 0) > 25) return false;
        for (const f of e.fields ?? []) {
            if (!check(f.name, 256, true) || !check(f.value, 1024, true)) return false;
        }
        if (!(e.title || e.description || e.author || e.footer || e.fields?.length ||
              e.image || e.thumbnail)) return false;
    }
    return total <= 6000;
}

function planEmbeds(embeds, desired, addMissing = false, textRule) {
    const before = embeds.map(cleanEmbed);
    const after = structuredClone(before);
    const counts = { thumbnail: 0, image: 0, color: 0, text: 0 };
    const changes = [];
    for (let i = 0; i < after.length; i++) {
        const e = after[i];
        const old = {}, next = {};
        for (const key of ['thumbnail', 'image', 'color']) {
            if (desired[key] === undefined) continue;
            const previous = key === 'color' ? e.color : e[key]?.url;
            if (previous === undefined && !addMissing) continue;
            if (previous === desired[key]) continue;
            old[key] = previous ?? null;
            next[key] = desired[key];
            e[key] = key === 'color' ? desired[key] : { url: desired[key] };
            counts[key]++;
        }
        const textChanges = replaceEmbedText(e, textRule);
        counts.text += textChanges.reduce((sum, c) => sum + c.matches, 0);
        if (Object.keys(old).length || textChanges.length) {
            changes.push({ embedIndex: i, before: old, after: next, textChanges });
        }
    }
    return { before, after, counts, changes, invalid: changes.length > 0 && !validEmbeds(after) };
}

function isEligible(message, botId) {
    return message.author?.id === botId && !message.webhookId && !message.system &&
        message.editable && !message.flags?.has(MessageFlags.IsComponentsV2) &&
        !message.flags?.has(MessageFlags.Ephemeral) &&
        message.embeds.length > 0 && message.embeds.every(e => !e.data.type || e.data.type === 'rich');
}

function canRead(channel, me) {
    return !!channel?.messages?.fetch && !channel.archived &&
        !!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
}

function buttons(id) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`revamp_yes_${id}`).setLabel('Apply revamp').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`revamp_no_${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    )];
}

async function run(interaction) {
    const guild = interaction.guild;
    const started = Date.now();
    const deadline = Math.min(started + TOTAL_MS, interaction.createdTimestamp + TOTAL_MS);
    const scanDeadline = Math.min(started + SCAN_MS, deadline - 120_000);
    const desired = {};
    let textRule;
    try {
        desired.thumbnail = parseImage(interaction.options.getString('thumbnail'));
        desired.image = parseImage(interaction.options.getString('image'));
        desired.color = parseColour(interaction.options.getString('colour'));
        textRule = makeTextRule(
            interaction.options.getString('find_text'),
            interaction.options.getString('replace_text'),
            interaction.options.getBoolean('remove_text') ?? false,
            interaction.options.getBoolean('case_sensitive') ?? false,
        );
    } catch (error) {
        await interaction.editReply({ content: `Invalid input: ${error.message}` });
        return;
    }
    const automatic = interaction.options.getBoolean('default');
    if (automatic !== null) desired.automatic = automatic;
    if (!textRule && Object.values(desired).every(v => v === undefined)) {
        await interaction.editReply({ content: 'Provide thumbnail, image, colour or find_text with a replacement/removal.' });
        return;
    }
    const addMissing = interaction.options.getBoolean('add_missing') ?? false;
    const selectedOption = interaction.options.getChannel('channel');
    const hasBranding = Object.values(desired).some(v => v !== undefined);
    const futureOnly = automatic !== null || (interaction.options.getBoolean('future_only') ?? false);
    const futureOption = interaction.options.getBoolean('update_future');
    const updateFuture = futureOnly || (futureOption ?? (!selectedOption && hasBranding && guild.id === BRAND_GUILD_ID));
    if ((updateFuture && (!hasBranding || guild.id !== BRAND_GUILD_ID || selectedOption)) ||
        (futureOnly && (textRule || futureOption === false))) {
        await interaction.editReply({ content: 'Future branding requires thumbnail, image, colour or default, no channel selection, and the configured server. default/future_only cannot be combined with text replacement or update_future:False.' });
        return;
    }
    let futureBefore, futureAfter;
    if (updateFuture) {
        futureBefore = await readBranding({ fresh: true });
        futureAfter = { ...futureBefore, ...Object.fromEntries(Object.entries(desired).filter(([, v]) => v !== undefined)) };
    }
    const futureChanged = updateFuture && JSON.stringify(futureBefore) !== JSON.stringify(futureAfter);
    const selected = selectedOption ? await guild.channels.fetch(selectedOption.id) : null;
    if (selectedOption && !selected) {
        await interaction.editReply({ content: 'The selected channel is no longer accessible.' });
        return;
    }
    const me = guild.members.me ?? await guild.members.fetchMe();
    const botId = interaction.client.user.id;
    const candidates = new Map();
    const unreadable = new Set();
    let threadWarning = false;
    if (futureOnly) {
        // No history scan requested.
    } else if (selected) {
        if (!selected.messages?.fetch || selected.archived) {
            await interaction.editReply({ content: 'Choose a text channel or active thread. Archived threads are not changed.' });
            return;
        }
        candidates.set(selected.id, selected);
    } else {
        const channels = await guild.channels.fetch();
        for (const c of channels.values()) if (c?.messages?.fetch) candidates.set(c.id, c);
        try {
            const active = await guild.channels.fetchActiveThreads();
            for (const c of active.threads.values()) candidates.set(c.id, c);
        } catch (error) {
            threadWarning = true;
            console.warn('[revamp] Could not list active threads:', error.message);
        }
    }
    const plan = [];
    const totals = { thumbnail: 0, image: 0, color: 0, text: 0 };
    let scanned = 0, scannedChannels = 0, skippedEmbeds = 0, lastProgress = 0;
    let incomplete = false, invalidTextMessages = 0;
    scan: for (const channel of candidates.values()) {
        if (!canRead(channel, me)) { unreadable.add(channel.id); continue; }
        let before;
        try {
            while (true) {
                if (Date.now() >= scanDeadline) { incomplete = true; break scan; }
                const page = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false });
                if (page.size === 0) break;
                for (const message of page.values()) {
                    scanned++;
                    if (!isEligible(message, botId)) {
                        if (message.author?.id === botId && message.embeds.length) skippedEmbeds++;
                        continue;
                    }
                    const p = planEmbeds(message.embeds, desired, addMissing, textRule);
                    if (p.invalid) { invalidTextMessages++; continue; }
                    if (!p.changes.length) continue;
                    if (plan.length >= MAX_CHANGES) { incomplete = true; break scan; }
                    plan.push({ channel, id: message.id, ...p });
                    for (const key of Object.keys(totals)) totals[key] += p.counts[key];
                }
                if (Date.now() - lastProgress >= PROGRESS_MS) {
                    lastProgress = Date.now();
                    await interaction.editReply({ content: `Scanning history: ${scanned.toLocaleString()} messages checked, ${plan.length.toLocaleString()} matches. No changes made.` });
                }
                if (page.size < 100) break;
                const oldest = [...page.keys()].reduce((a, b) => BigInt(a) < BigInt(b) ? a : b);
                if (oldest === before) { incomplete = true; break scan; }
                before = oldest;
            }
            scannedChannels++;
        } catch (error) {
            unreadable.add(channel.id);
            console.warn(`[revamp] Scan failed in channel ${channel.id}:`, error.message);
        }
    }
    if (incomplete || Date.now() >= scanDeadline) {
        await interaction.editReply({ content: `Scan stopped at the safety limit (${MAX_CHANGES} matching messages or five minutes). Nothing was edited. Run /revamp with a channel selected to process smaller batches.`, components: [] });
        return;
    }
    const exclusions = `Channels with missing permissions or scan errors: ${unreadable.size}. Unsupported bot embed messages skipped: ${skippedEmbeds}. Invalid resulting embed messages skipped: ${invalidTextMessages}.${threadWarning ? ' Active thread discovery failed.' : ''} Archived threads and other bots/webhooks are excluded.`;
    if (!plan.length && !futureChanged) {
        await interaction.editReply({ content: `No matching embeds found in ${scannedChannels} fully scanned channels. ${exclusions}` });
        return;
    }
    const backup = Buffer.from(JSON.stringify({
        guildId: guild.id, createdAt: new Date().toISOString(),
        note: 'Original and replacement branding values and changed text fields, by message and zero-based embed index. Keep this backup private. Null means absent. This is a reference backup, not an automatic restore command.',
        ...(futureChanged ? { futureBranding: { before: futureBefore, after: futureAfter } } : {}),
        messages: plan.map(p => ({ channelId: p.channel.id, messageId: p.id, changes: p.changes })),
    }, null, 2));
    if (backup.length > 7_500_000) {
        await interaction.editReply({ content: 'The backup is too large to attach safely. Nothing was edited. Use smaller channel batches.' });
        return;
    }
    const preview = [
        '**Revamp preview**',
        `Messages to edit: **${plan.length}** in ${new Set(plan.map(p => p.channel.id)).size} channels`,
        `Thumbnails: **${totals.thumbnail}** | Large images: **${totals.image}** | Colours: **${totals.color}**`,
        `Future command branding: **${futureChanged ? "Will update" : updateFuture ? "Already matches" : "Unchanged"}**`,
        ...(updateFuture ? [`Automatic defaults: **${futureAfter.automatic ? 'Enabled' : 'Disabled'}**`] : []),
        `Text occurrences replaced: **${totals.text}**`,
        ...(textRule ? [`Text matching: ${textRule.pattern.ignoreCase ? 'case-insensitive' : 'case-sensitive'} literal search. Backup contains the exact before/after text.`] : []),
        `Mode: ${addMissing ? 'Replace and add missing properties' : 'Replace existing properties only'}`,
        `Scanned ${scanned.toLocaleString()} messages in ${scannedChannels} fully scanned channels.`,
        exclusions,
        'Download the attached backup before confirming. Nothing has changed yet. Confirmation expires in 60 seconds.',
    ].join('\n');
    await interaction.editReply({ content: preview, components: buttons(interaction.id), files: [{ attachment: backup, name: `revamp-backup-${interaction.id}.json` }] });
    const reply = await interaction.fetchReply();
    const clicked = await reply.awaitMessageComponent({
        componentType: ComponentType.Button,
        filter: i => i.user.id === interaction.user.id && [`revamp_yes_${interaction.id}`, `revamp_no_${interaction.id}`].includes(i.customId),
        time: 60_000,
    }).catch(() => null);
    if (!clicked) {
        await interaction.editReply({ content: 'Revamp expired. Nothing was edited.', components: [] });
        return;
    }
    await clicked.deferUpdate();
    if (clicked.customId !== `revamp_yes_${interaction.id}` || guild.ownerId !== clicked.user.id) {
        await interaction.editReply({ content: 'Revamp cancelled. Nothing was edited.', components: [] });
        return;
    }
    await interaction.editReply({ content: `Applying revamp to ${plan.length} messages...`, components: [] });
    if (futureChanged) {
        try { await saveBranding(guild.id, desired, futureBefore); }
        catch (error) {
            console.error('[revamp] Future branding save failed:', error);
            await interaction.editReply({ content: 'Could not verify the future branding save. No historical messages were edited. Check the database and Railway logs before retrying.', components: [] });
            return;
        }
    }
    let updated = 0, failed = 0, stale = 0, attempted = 0;
    const errors = [];
    lastProgress = Date.now();
    for (const p of plan) {
        if (Date.now() >= deadline || guild.ownerId !== interaction.user.id) break;
        attempted++;
        try {
            const fresh = await p.channel.messages.fetch({ message: p.id, force: true, cache: false });
            if (!isEligible(fresh, botId) || JSON.stringify(fresh.embeds.map(cleanEmbed)) !== JSON.stringify(p.before)) {
                stale++;
                continue;
            }
            // Only edit embeds: message content, components and attachments remain untouched.
            await fresh.edit({ embeds: p.after });
            updated++;
        } catch (error) {
            failed++;
            errors.push({ channelId: p.channel.id, messageId: p.id, code: error.code ?? null, error: String(error.message).slice(0, 300) });
            console.warn(`[revamp] Edit failed ${p.channel.id}/${p.id}:`, error.message);
        } finally {
            if (Date.now() - lastProgress >= PROGRESS_MS) {
                lastProgress = Date.now();
                await interaction.editReply({ content: `Revamping: ${attempted}/${plan.length} processed. Updated: ${updated}, failed: ${failed}, changed since preview: ${stale}.` }).catch(() => {});
            }
        }
    }
    const remaining = plan.length - attempted;
    const report = [
        remaining || failed || stale || unreadable.size || threadWarning || invalidTextMessages ? '**Revamp finished with exclusions**' : '**Revamp complete**',
        `Updated: **${updated}** / ${plan.length} messages`,
        `Failed: ${failed} | Changed since preview: ${stale} | Not attempted: ${remaining}`,
        exclusions,
        futureChanged ? 'Future branded command embeds now use the saved settings.' : 'Future command branding was unchanged.',
        'Saved templates and future hardcoded text were not modified.', 
    ].join('\n');
    const payload = { content: report, components: [] };
    if (errors.length) payload.files = [{ attachment: Buffer.from(JSON.stringify(errors, null, 2)), name: `revamp-errors-${interaction.id}.json` }];
    await interaction.editReply(payload);
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('revamp')
        .setDescription('Preview and update branding and text on existing bot embeds')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(o => o.setName('thumbnail').setDescription('New direct HTTPS thumbnail URL').setMaxLength(2048))
        .addStringOption(o => o.setName('image').setDescription('New direct HTTPS large image or GIF URL').setMaxLength(2048))
        .addStringOption(o => o.setName('colour').setDescription('New six-digit hex colour, e.g. #A855F7').setMaxLength(7))
        .addBooleanOption(o => o.setName('add_missing').setDescription('Also add selected properties to embeds that do not already have them'))
        .addChannelOption(o => o.setName('channel').setDescription('Optional: limit changes to one text channel or active thread'))
        .addStringOption(o => o.setName('find_text').setDescription('Literal text to find in embed titles, descriptions, fields, authors and footers').setMaxLength(1000))
        .addStringOption(o => o.setName('replace_text').setDescription('New text to substitute for find_text').setMaxLength(4000))
        .addBooleanOption(o => o.setName('remove_text').setDescription('Delete matching text instead of replacing it'))
        .addBooleanOption(o => o.setName('case_sensitive').setDescription('Match exact capitalization (default: False)'))
        .addBooleanOption(o => o.setName('update_future').setDescription('Save future command branding too (default: True for server-wide branding changes)'))
        .addBooleanOption(o => o.setName('future_only').setDescription('Save future command branding without scanning or editing existing messages'))
        .addBooleanOption(o => o.setName('default').setDescription('Enable or disable automatic defaults for new embeds (future only)')),
    async execute(interaction) {
        if (!interaction.guild || interaction.guild.ownerId !== interaction.user.id) {
            const payload = { content: 'Only the server owner can use /revamp.', flags: MessageFlags.Ephemeral };
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: payload.content });
            else await interaction.reply(payload);
            return;
        }
        const key = interaction.guild.id;
        if (running.has(key)) {
            const payload = { content: 'A revamp is already running in this server.', flags: MessageFlags.Ephemeral };
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: payload.content });
            else await interaction.reply(payload);
            return;
        }
        running.add(key);
        try {
            if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            await interaction.editReply({ content: 'Preparing revamp scan. Nothing will change without confirmation.' });
            await run(interaction);
        } catch (error) {
            console.error('[revamp] Operation interrupted:', error);
            await interaction.editReply({ content: 'Revamp interrupted. If you already confirmed, some edits may have been applied. Check the backup and Railway logs before retrying.', components: [] }).catch(() => {});
        } finally {
            running.delete(key);
        }
    },
};
