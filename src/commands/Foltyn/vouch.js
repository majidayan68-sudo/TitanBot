import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { openDashboard, openFeedback } from '../../services/vouchDiscord.js';
export default {
  data:new SlashCommandBuilder().setName('vouch').setDescription('Manage and confirm genuine trade feedback')
    .addSubcommand(s=>s.setName('dashboard').setDescription('Open the private owner dashboard'))
    .addSubcommand(s=>s.setName('feedback').setDescription('Inspect your trade proof and give or withdraw your own feedback').addStringOption(o=>o.setName('id').setDescription('Your trade ID').setRequired(true).setMaxLength(20))),
  category:'Foltyn',slashOnly:true,
  async execute(i){
    if(!i.deferred&&!i.replied)await i.deferReply({flags:MessageFlags.Ephemeral});
    try{if(i.options.getSubcommand()==='dashboard')await openDashboard(i);else await openFeedback(i,i.options.getString('id'));}
    catch(e){console.error('[vouch]',e.message);await i.editReply({content:e.code?'Unable to open vouch system. Check the bot logs.':String(e.message).slice(0,400),components:[],embeds:[],attachments:[],allowedMentions:{parse:[]}});}
  }
};
