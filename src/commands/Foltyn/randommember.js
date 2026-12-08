import { randomInt } from 'node:crypto';
import { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { readBranding } from '../../utils/branding.js';

export default {
  data: new SlashCommandBuilder()
    .setName('randommember')
    .setDescription('Draw a random member from an opted-in event role')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addRoleOption(o => o.setName('role').setDescription('Role for members who opted into this draw').setRequired(true)),
  category: 'Foltyn',
  slashOnly: true,
  async execute(i) {
    if (!i.guild || !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      const content = 'Manage Server permission is required.';
      return i.deferred || i.replied ? i.editReply({content}) : i.reply({content, flags: MessageFlags.Ephemeral});
    }
    if (!i.deferred && !i.replied) await i.deferReply({flags: MessageFlags.Ephemeral});
    try {
      const role = i.options.getRole('role', true);
      if (role.id === i.guild.id || role.managed) return i.editReply({content:'Choose a dedicated opt-in event role, not @everyone or an integration role.'});
      const members = await i.guild.members.fetch();
      const candidates = [...members.values()].filter(m => !m.user.bot && m.roles.cache.has(role.id));
      if (!candidates.length) return i.editReply({content:'No eligible human members have that role.'});
      const picked = candidates[randomInt(candidates.length)];
      const brand = await readBranding();
      await i.editReply({embeds:[{title:'Blox Global | Random Member', color:brand.color,
        thumbnail:{url:picked.user.displayAvatarURL({size:256})},
        fields:[{name:'Member',value:`<@${picked.id}>`},{name:'Username',value:picked.user.username},{name:'User ID',value:`\`${picked.id}\``},{name:'Draw pool',value:`${candidates.length} eligible members`}],
        footer:{text:'Opt-in event draw'}}],allowedMentions:{parse:[]}});
    } catch (e) {
      console.error('[randommember]', e.message);
      await i.editReply({content:'Unable to draw a member. Check the Server Members Intent and bot logs.'});
    }
  }
};
