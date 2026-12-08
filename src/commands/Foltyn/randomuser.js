import { randomInt } from 'node:crypto';
import { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { readBranding } from '../../utils/branding.js';

const noMentions = { parse: [], repliedUser: false };
const validColour = n => Number.isInteger(n) && n >= 0 && n <= 0xffffff ? n : 0xA855F7;

function drawUnique(members, amount) {
  const pool = [...members];
  for (let n = 0; n < amount; n++) {
    const j = n + randomInt(pool.length - n);
    [pool[n], pool[j]] = [pool[j], pool[n]];
  }
  return pool.slice(0, amount);
}

export default {
  data: new SlashCommandBuilder()
    .setName('randomuser')
    .setDescription('Select random human members of this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addIntegerOption(o => o.setName('amount').setDescription('Number of members to select (default: 1)').setMinValue(1).setMaxValue(20)),
  category: 'Foltyn',
  slashOnly: true,
  async execute(i) {
    if (!i.guild || !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      const content = 'Manage Server permission is required.';
      return i.deferred || i.replied ? i.editReply({content}) : i.reply({content, flags: MessageFlags.Ephemeral});
    }
    if (!i.deferred && !i.replied) await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const amount = i.options.getInteger('amount') ?? 1;
      const members = await i.guild.members.fetch({time: 60_000});
      const pool = [...members.values()].filter(m => !m.user.bot);
      if (pool.length < amount) return await i.editReply({content:`Only ${pool.length} eligible human members are available; requested ${amount}.`,embeds:[],components:[],allowedMentions:noMentions});
      const picked = drawUnique(pool, amount);
      const brand = await readBranding();
      const lines = picked.map((m,n) => `${n+1}. **${m.user.username.replace(/[^a-zA-Z0-9_.-]/g, "_")}** ${m.toString()}`);
      await i.editReply({content:'',embeds:[{title:'Blox Global | Random Users',color:validColour(brand?.color),description:`**Selected:** ${picked.length}\n**Draw pool:** ${pool.length}\n\n${lines.join('\n')}`}],components:[],allowedMentions:noMentions});
    } catch(e) {
      console.error('[randomuser]', e);
      await i.editReply({content:'Unable to select members. Check Server Members Intent and the bot logs.',embeds:[],components:[],allowedMentions:noMentions});
    }
  }
};
