import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { BRAND_GUILD_ID, readBranding } from '../../utils/branding.js';

const VERIFIED_MEMBER_ROLE_ID = '1559962688170500126';
const MIDDLEMAN_ROLE_ID = '1559962361522032802';

async function result(description, fields = [], title = 'Role Fill Results') {
  const brand = await readBranding();
  return { embeds: [createEmbed({ title, description, fields, color: `#${brand.color.toString(16).padStart(6,'0')}`, thumbnail: brand.thumbnail, image: brand.image })], allowedMentions: { parse: [] } };
}
function roleList(roles) {
  if (!roles.length) return 'None';
  const lines = [];
  for (const role of roles) {
    const line = `• <@&${role.id}>`;
    if ([...lines, line].join('\n').length > 900) break;
    lines.push(line);
  }
  if (lines.length < roles.length) lines.push(`… and ${roles.length - lines.length} more`);
  return lines.join('\n');
}

export default {
  data: new SlashCommandBuilder().setName('fill')
    .setDescription('Fill eligible missing roles below a member’s highest role.')
    .addUserOption(o => o.setName('user').setDescription('Member to fill roles for').setRequired(true))
    .setDefaultMemberPermissions(null),
  category: 'Foltyn',
  async execute(interaction) {
    const guild = interaction.guild;
    if (!guild || guild.id !== BRAND_GUILD_ID || !interaction.user?.id) {
      return interaction.reply({ content: 'Use this command in Blox Global.', flags: MessageFlags.Ephemeral });
    }
    if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = async (...args) => interaction.editReply(await result(...args));
    try {
      const [executor, verified, middleman] = await Promise.all([
        guild.members.fetch({user:interaction.user.id,force:true}),
        guild.roles.fetch(VERIFIED_MEMBER_ROLE_ID),
        guild.roles.fetch(MIDDLEMAN_ROLE_ID),
      ]);
      if (!verified || !middleman || executor.roles.highest.comparePositionTo(verified) < 0) return reply('Only Verified Member or higher can use this command.');
      const requested = interaction.options.getUser('user');
      if (!requested) return reply('Choose a valid server member.');
      const [member, bot] = await Promise.all([guild.members.fetch({user:requested.id,force:true}),guild.members.fetchMe()]);
      await guild.roles.fetch();
      const channels = await guild.channels.fetch();
      if (member.user.bot || !member.manageable || !bot.permissions.has(PermissionFlagsBits.ManageRoles)) return reply('The bot cannot manage this member.');
      if (member.id !== executor.id && guild.ownerId !== executor.id && executor.roles.highest.comparePositionTo(member.roles.highest) <= 0) return reply('You can fill your own roles or those of a member below you.');
      const highest = member.roles.highest;
      if (highest.id === guild.id) return reply('The member has no rank to fill below.');
      const eligible = guild.roles.cache.filter(role => {
        if (role.id === guild.id || member.roles.cache.has(role.id) || role.managed || role.id === verified.id || role.comparePositionTo(middleman) >= 0 || role.comparePositionTo(highest) >= 0 || role.comparePositionTo(bot.roles.highest) >= 0 || role.comparePositionTo(executor.roles.highest) >= 0 || role.permissions.has(PermissionFlagsBits.Administrator) || !member.permissions.has(role.permissions) || !executor.permissions.has(role.permissions)) return false;
        // Do not turn rank filling into an access-grant or verification bypass.
        for (const channel of channels.values()) {
          const overwrite = channel?.permissionOverwrites?.cache.get(role.id);
          if (overwrite && overwrite.allow.bitfield !== 0n && (!channel.permissionsFor(member)?.has(overwrite.allow) || !channel.permissionsFor(executor)?.has(overwrite.allow))) return false;
        }
        return true;
      }).sort((a,b)=>b.comparePositionTo(a));
      const added = [], failed = [];
      for (const role of eligible.values()) {
        try { await member.roles.add(role, `Role fill requested by ${executor.id}`); added.push(role); }
        catch (error) { failed.push(role); console.error('Role fill error:',role.id,error); }
      }
      const fields = [{name:'Added',value:String(added.length),inline:true},{name:'Roles added',value:roleList(added)}];
      if (failed.length) fields.push({name:'Failed roles',value:roleList(failed)});
      return reply(`**Member:** <@${member.id}>\n**Highest role:** <@&${highest.id}>\n\n${added.length ? 'Eligible missing roles filled.' : 'No eligible missing roles found.'}`, fields);
    } catch (error) {
      console.error('Fill command error:',error);
      return reply('Unable to fill roles. Check the member and bot permissions.',[],'Role Fill Error');
    }
  }
};
