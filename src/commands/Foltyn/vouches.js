import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { GUILD,stats } from '../../services/tradeVouches.js';
import { db } from '../../utils/database/wrapper.js';
import { readBranding } from '../../utils/branding.js';
export default {data:new SlashCommandBuilder().setName('vouches').setDescription('View participant-confirmed trade vouches').addUserOption(o=>o.setName('user').setDescription('Middleman to check')),category:'Foltyn',slashOnly:true,
 async execute(i){if(i.guildId!==GUILD)return i.reply({content:'BloxGlobal only.',flags:MessageFlags.Ephemeral});if(!i.deferred&&!i.replied)await i.deferReply({flags:MessageFlags.Ephemeral});try{const u=i.options.getUser('user')??i.user;const r=await stats(u.id);const legacy=await db.get(`guild:${GUILD}:foltyn:vouches:${u.id}`,null);const brand=await readBranding();await i.editReply({embeds:[{title:'Trade vouches',color:brand.color,thumbnail:{url:brand.thumbnail},description:`<@${u.id}>\n\n**Published participant-confirmed trades:** ${r.count}\n**Average rating:** ${r.rating??'Not rated'}${r.rating?'/5':''}\n\nLegacy manually editable totals (not verified): ${Number.isInteger(legacy?.count)?legacy.count:0}`}],allowedMentions:{parse:[]}});}catch(e){console.error('[vouches]',e.message);await i.editReply({content:'Unable to read verified totals. Check PostgreSQL.'});}}
};
