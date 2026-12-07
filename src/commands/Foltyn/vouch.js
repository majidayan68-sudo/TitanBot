import { SlashCommandBuilder, ChannelType, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } from 'discord.js';
import { GUILD, query, transaction, get, settings, isMM, isReviewer, independent, parseIds, downloadProof, vouchPayload, destination, stats, meta, createDraft } from '../../services/tradeVouches.js';

import { issueDashboardCode, dashboardUrl } from '../../services/vouchDashboard.js';

const idOption=o=>o.setName('id').setDescription('Trade vouch ID').setRequired(true).setMaxLength(20);
const idList=o=>o.setName('ids').setDescription('Trade vouch IDs separated by commas or spaces').setRequired(true).setMaxLength(550);
const member=o=>o.setName('user').setDescription('Middleman to view');
const data=new SlashCommandBuilder().setName('vouch').setDescription('Collect, review and publish genuine completed-trade feedback')
.addSubcommand(s=>s.setName('setup').setDescription('Configure publication and private review channels').addChannelOption(o=>o.setName('channel').setDescription('Public vouch channel').addChannelTypes(ChannelType.GuildText).setRequired(true)).addChannelOption(o=>o.setName('review').setDescription('Private staff review channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
.addSubcommand(s=>s.setName('submit').setDescription('Create a feedback request from a completed in-game trade ticket').addUserOption(o=>o.setName('seller').setDescription('Registered seller').setRequired(true)).addUserOption(o=>o.setName('buyer').setDescription('Registered buyer').setRequired(true)).addUserOption(o=>o.setName('middleman').setDescription('Actual assigned middleman').setRequired(true)).addAttachmentOption(o=>o.setName('proof').setDescription('Redacted trade screenshot (optional until feedback)')))
.addSubcommand(s=>s.setName('dashboard').setDescription('Open the private browser vouch dashboard'))
.addSubcommand(s=>s.setName('bulk').setDescription('Attach proof to up to three existing trade drafts').addStringOption(o=>o.setName('id1').setDescription('First trade ID').setRequired(true)).addAttachmentOption(o=>o.setName('proof1').setDescription('First trade screenshot').setRequired(true)).addStringOption(o=>o.setName('id2').setDescription('Second trade ID')).addAttachmentOption(o=>o.setName('proof2').setDescription('Second trade screenshot')).addStringOption(o=>o.setName('id3').setDescription('Third trade ID')).addAttachmentOption(o=>o.setName('proof3').setDescription('Third trade screenshot')))
.addSubcommand(s=>s.setName('request').setDescription('Remind registered traders in their ticket to submit feedback').addStringOption(idOption))
.addSubcommand(s=>s.setName('feedback').setDescription('Submit your own rating and consent to public trade feedback').addStringOption(idOption).addIntegerOption(o=>o.setName('rating').setDescription('Your genuine rating').setMinValue(1).setMaxValue(5).setRequired(true)).addStringOption(o=>o.setName('feedback').setDescription('Your own experience (no personal information)').setMinLength(1).setMaxLength(400).setRequired(true)).addBooleanOption(o=>o.setName('consent').setDescription('Confirm trade completed; agree to publish your rating, words, Discord mention and screenshot').setRequired(true)))
.addSubcommand(s=>s.setName('proof').setDescription('View the screenshot and participants before consenting').addStringOption(idOption))
.addSubcommand(s=>s.setName('review').setDescription('Preview a submission with approve/reject buttons').addStringOption(idOption))
.addSubcommand(s=>s.setName('approve').setDescription('Approve a reviewed trade, regardless of rating').addStringOption(idOption))
.addSubcommand(s=>s.setName('reject').setDescription('Reject unverifiable or privacy-violating proof, not low ratings').addStringOption(idOption).addStringOption(o=>o.setName('reason').setDescription('Evidence/privacy reason').setRequired(true).setMaxLength(300)))
.addSubcommand(s=>s.setName('schedule').setDescription('Schedule approved submissions evenly across a time window').addStringOption(idList).addIntegerOption(o=>o.setName('hours').setDescription('Publication window in hours').setMinValue(1).setMaxValue(168).setRequired(true)).addIntegerOption(o=>o.setName('start_in').setDescription('Minutes before first post (default 0)').setMinValue(0).setMaxValue(10080)))
.addSubcommand(s=>s.setName('queue').setDescription('View unpublished submissions, scheduled times and errors'))
.addSubcommand(s=>s.setName('cancel').setDescription('Unschedule a queued vouch; keep genuine feedback').addStringOption(idOption))
.addSubcommand(s=>s.setName('withdraw').setDescription('Withdraw your publication consent before posting').addStringOption(idOption))
.addSubcommand(s=>s.setName('stats').setDescription('View published participant-confirmed trade totals').addUserOption(member));

const none={parse:[],repliedUser:false};
const reply=(i,content)=>i.editReply({content,allowedMentions:none});
const need=(ok,msg)=>{if(!ok)throw Error(msg);};
async function update(sql,args){const r=await query(sql,args);need(r.rowCount===1,'The submission changed or is not in the required state. Check /vouch queue.');}
function participant(r,id){return [r.seller_id,r.buyer_id].includes(id);}
function userScope(r,id){return participant(r,id)||r.mm_id===id;}
function canReview(r,id){need(independent(r,id),'A reviewer cannot be a participant, the middleman or the submitter.');}
async function reviewNotice(i,id){
  // Notification is best effort; the persistent record is authoritative.
  try{const cfg=await settings();const ch=await destination(i.guild,cfg.review_channel_id);await ch.send({content:`Trade ${id}: both traders submitted feedback. Use /vouch review with this ID. Review proof and privacy, not the rating.`,allowedMentions:none});}catch(e){console.warn('[trade-vouch notice]',e.message);}
}
async function askTraders(i,r){
  need(i.channelId===r.ticket_id,'Use this in the original trade ticket.');
  need(r.proof_hash,'Attach proof before requesting feedback.');
  need(['draft','ready'].includes(r.status),'This submission is no longer collecting feedback.');
  const missing=[!r.seller_feedback?r.seller_id:null,!r.buyer_feedback?r.buyer_id:null].filter(Boolean);
  if(!missing.length)return;
  await i.channel.send({content:`${missing.map(x=>`<@${x}>`).join(' ')}\nTrade feedback request: \`${r.id}\`\nFirst use /vouch proof with this ID. If the trade actually completed, submit your own honest rating and feedback using /vouch feedback. Only consent if you agree to your Discord mention, feedback and the shown screenshot being published. Do not include personal/payment information.`,allowedMentions:{parse:[],users:missing}});
}
async function approve(id,user){const r=await get(id);canReview(r,user);need(r.status==='ready'&&r.seller_feedback&&r.buyer_feedback&&r.proof_hash,'Both traders must provide feedback and consent before approval.');await update(`UPDATE bg_trade_vouches SET status='approved',approved_by=$3,approved_at=now() WHERE guild_id=$1 AND id=$2 AND status='ready' AND seller_feedback IS NOT NULL AND buyer_feedback IS NOT NULL AND proof IS NOT NULL`,[GUILD,id,user]);}
async function reject(id,user,reason){const r=await get(id);canReview(r,user);await update(`UPDATE bg_trade_vouches SET status='rejected',last_error=$3,proof=NULL WHERE guild_id=$1 AND id=$2 AND status IN ('draft','ready','approved','queued')`,[GUILD,id,reason]);}

export default {data,category:'Foltyn',slashOnly:true,async execute(i){
 if(!i.guild||i.guildId!==GUILD||i.user.bot)return i.reply({content:'This system is only available in BloxGlobal.',flags:MessageFlags.Ephemeral});
 if(!i.deferred&&!i.replied)await i.deferReply({flags:MessageFlags.Ephemeral});
 try{
  const sub=i.options.getSubcommand();const u=i.user.id;const id=i.options.getString('id');
  if(['setup','review','approve','reject','schedule','queue','cancel','dashboard'].includes(sub))need(await isReviewer(i),'Manage Server permission is required.');
  if(['submit','bulk','request'].includes(sub))need(await isMM(i)||await isReviewer(i),'Middleman or reviewer is required.');
  if(sub==='dashboard'){const url=dashboardUrl();const code=issueDashboardCode(u);return reply(i,`Open ${url} in your browser and enter this one-time access code:\n\` ${code} \`\nExpires in 5 minutes. Keep it private. Browser sessions last 30 minutes.`);}
  if(sub==='setup'){
   const ch=i.options.getChannel('channel'),rv=i.options.getChannel('review');need(ch.id!==rv.id,'Choose different channels.');
   await destination(i.guild,ch.id,true);const review=await destination(i.guild,rv.id);need(!review.permissionsFor(i.guild.roles.everyone)?.has('ViewChannel'),'The review channel must not be visible to everyone. Restrict it to trusted reviewers.');
   await query(`INSERT INTO bg_trade_vouch_settings(guild_id,channel_id,review_channel_id) VALUES($1,$2,$3) ON CONFLICT(guild_id) DO UPDATE SET channel_id=EXCLUDED.channel_id,review_channel_id=EXCLUDED.review_channel_id`,[GUILD,ch.id,rv.id]);return reply(i,`Configured publication: <#${ch.id}>. Review: <#${rv.id}>. Existing scheduled destinations are unchanged.`);
  }
  if(sub==='submit'){
   const seller=i.options.getUser('seller'),buyer=i.options.getUser('buyer'),middleman=i.options.getUser('middleman');
   const a=i.options.getAttachment('proof');const p=a?await downloadProof(a):null;const trade=i.id;
   await createDraft(i.guild,u,{id:trade,ticket:i.channelId,seller:seller.id,buyer:buyer.id,middleman:middleman.id,proof:p});
   if(p)try{await askTraders(i,await get(trade));}catch(e){console.warn('[trade-vouch request]',e.message);return reply(i,`Draft ${trade} saved. Reminder failed: use /vouch request in this ticket.`);}
   return reply(i,`Trade draft created: \`${trade}\`. ${p?'Both traders have been asked for their own feedback.':'Use /vouch bulk to attach the screenshot, then /vouch request.'}`);
  }
  if(sub==='bulk'){
   const entries=[];for(let n=1;n<=3;n++){const k=i.options.getString(`id${n}`),a=i.options.getAttachment(`proof${n}`);if(!k&&!a)continue;need(k&&a,'Each ID needs its corresponding proof image.');parseIds(k,1);entries.push({id:k,p:await downloadProof(a)});}
   need(new Set(entries.map(e=>e.id)).size===entries.length,'Each trade ID must be different.');
   await transaction(async c=>{for(const e of entries){const result=await c.query(`UPDATE bg_trade_vouches SET proof=$4,proof_ext=$5,proof_hash=$6 WHERE guild_id=$1 AND id=$2 AND mm_id=$3 AND status='draft' AND seller_feedback IS NULL AND buyer_feedback IS NULL AND proof IS NULL`,[GUILD,e.id,u,e.p.bytes,e.p.ext,e.p.hash]);need(result.rowCount===1,`Trade ${e.id} must be your own draft without existing proof or feedback.`);}});
   return reply(i,`${entries.length} screenshots saved. Use /vouch request in each original ticket. Images do not create verified vouches or count towards totals.`);
  }
  if(sub==='request'){const r=await get(id);need(r.mm_id===u||r.submitted_by===u||await isReviewer(i),'Only the assigned middleman, submitter or reviewer can request feedback.');await askTraders(i,r);return reply(i,'Feedback request sent to any trader who has not submitted.');}
  if(sub==='proof'){const r=await get(id,true);need(userScope(r,u)||await isReviewer(i),'Only trade participants and reviewers can view proof.');need(r.status!=='withdrawn','Consent was withdrawn.');await i.editReply(await vouchPayload({...r,seller_feedback:null,buyer_feedback:null},true));if(participant(r,u)){const col=r.seller_id===u?'seller_viewed':'buyer_viewed';await query(`UPDATE bg_trade_vouches SET ${col}=true WHERE guild_id=$1 AND id=$2 AND status='draft' AND proof_hash=$3`,[GUILD,id,r.proof_hash]);}return;}
  if(sub==='feedback'){
   const r=await get(id);need(participant(r,u),'Only the actual registered traders may submit their own feedback.');need(i.options.getBoolean('consent')===true,'No feedback recorded without publication consent.');need(r.status==='draft'&&r.proof_hash,'Proof must be attached and the draft must still be collecting feedback.');
   const f={rating:i.options.getInteger('rating'),text:i.options.getString('feedback').trim(),at:new Date().toISOString()};need(f.text.length>0,'Feedback cannot be blank.');
   const col=r.seller_id===u?'seller_feedback':'buyer_feedback';
   const after=await query(`UPDATE bg_trade_vouches SET ${col}=$3::jsonb,status=CASE WHEN ${col==='seller_feedback'?'buyer_feedback':'seller_feedback'} IS NOT NULL THEN 'ready' ELSE 'draft' END WHERE guild_id=$1 AND id=$2 AND status='draft' AND ${col} IS NULL AND ${col==='seller_feedback'?'seller_viewed':'buyer_viewed'}=true AND proof IS NOT NULL RETURNING status`,[GUILD,id,JSON.stringify(f)]);need(after.rowCount===1,'Use /vouch proof first, or check whether feedback was already submitted.');
   if(after.rows[0].status==='ready')await reviewNotice(i,id);return reply(i,'Your own feedback and consent have been recorded. No public post until both traders consent and a separate reviewer approves the proof.');
  }
  if(sub==='review'||sub==='approve'){
   const r=await get(id,true);canReview(r,u);need(r.status==='ready','Both traders must submit feedback first.');
   const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`bgv_approve_${i.id}`).setLabel('Approve evidence').setStyle(ButtonStyle.Success),new ButtonBuilder().setCustomId(`bgv_close_${i.id}`).setLabel('Close review').setStyle(ButtonStyle.Secondary));
   await i.editReply({...await vouchPayload(r,true),content:'Review proof for authenticity and privacy. Do not reject based on rating. Use /vouch reject to record an evidence/privacy reason.',components:[row]});
   const msg=await i.fetchReply();const b=await msg.awaitMessageComponent({componentType:ComponentType.Button,filter:x=>x.user.id===u&&[`bgv_approve_${i.id}`,`bgv_close_${i.id}`].includes(x.customId),time:60_000}).catch(()=>null);
   if(!b)return i.editReply({components:[]});await b.deferUpdate();
   if(b.customId===`bgv_approve_${i.id}`){need(await isReviewer(i),'Reviewer permissions changed.');await approve(id,u);return i.editReply({content:`Trade ${id} approved. Use /vouch schedule to publish.`,components:[],embeds:[],attachments:[]});}
   return i.editReply({components:[]});
  }
  if(sub==='reject'){await reject(id,u,i.options.getString('reason'));return reply(i,`Rejected ${id}. Reason recorded. Proof removed from storage.`);}
  if(sub==='schedule'){
   const cfg=await settings();await destination(i.guild,cfg.channel_id,true);
   const ids=parseIds(i.options.getString('ids'));const hours=i.options.getInteger('hours');const start=Date.now()+60000*(i.options.getInteger('start_in')??0);const step=ids.length===1?0:hours*3600000/(ids.length-1);
   await transaction(async c=>{await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`bg-vouch-schedule:${GUILD}`]);for(let n=0;n<ids.length;n++){const r=await c.query(`UPDATE bg_trade_vouches SET status='queued',publish_at=$3,channel_id=$4,attempts=0,last_error=NULL WHERE guild_id=$1 AND id=$2 AND status='approved' AND approved_by IS NOT NULL AND seller_feedback IS NOT NULL AND buyer_feedback IS NOT NULL AND proof IS NOT NULL`,[GUILD,ids[n],new Date(start+n*step),cfg.channel_id]);need(r.rowCount===1,`Trade ${ids[n]} is not an approved unpublished submission. Nothing scheduled.`);}});
   return reply(i,`${ids.length} approved submissions scheduled for <#${cfg.channel_id}>.\nFirst: <t:${Math.floor(start/1000)}:f>\nLast: <t:${Math.floor((start+(ids.length-1)*step)/1000)}:f>\nOriginal submission and feedback dates remain visible.`);
  }
  if(sub==='queue'){
   const {rows}=await query(`SELECT id,status,publish_at,last_error FROM bg_trade_vouches WHERE guild_id=$1 AND status IN ('draft','ready','approved','queued','publishing','needs_review') ORDER BY CASE WHEN status='needs_review' THEN 0 WHEN status='queued' THEN 1 ELSE 2 END,publish_at NULLS LAST,created_at LIMIT 20`,[GUILD]);
   const lines=rows.map(r=>`\`${r.id}\` • ${r.status}${r.publish_at?` • <t:${Math.floor(new Date(r.publish_at).getTime()/1000)}:R>`:''}`);
   return reply(i,`**Trade vouch queue (up to 20)**\n${lines.join('\n')||'Empty.'}\nNeeds_review = delivery uncertain or retry limit reached; check the publication channel and Railway logs. No automatic duplicate sends.`);
  }
  if(sub==='cancel'){await update(`UPDATE bg_trade_vouches SET status='approved',publish_at=NULL,channel_id=NULL WHERE guild_id=$1 AND id=$2 AND status='queued'`,[GUILD,id]);return reply(i,'Publication cancelled; feedback and approval retained.');}
  if(sub==='withdraw'){
   const r=await get(id);need(participant(r,u),'Only a trader may withdraw their own consent.');
   await update(`UPDATE bg_trade_vouches SET status='withdrawn',proof=NULL,seller_feedback=NULL,buyer_feedback=NULL,publish_at=NULL WHERE guild_id=$1 AND id=$2 AND status IN ('draft','ready','approved','queued','rejected')`,[GUILD,id]);return reply(i,'Consent withdrawn. Proof and feedback removed; this record cannot be published. For an already published trade, contact a moderator for removal.');
  }
  if(sub==='stats'){const target=i.options.getUser('user')??i.user;const r=await stats(target.id);return reply(i,`<@${target.id}>\nPublished participant-confirmed trades: **${r.count}**\nAverage trader rating: **${r.rating??'Not rated'}${r.rating?'/5':''}**`);}
 }catch(e){console.error('[vouch]',e.message);const message=e.code==='23505'?'This ticket or exact proof image has already been submitted.':e.code?'Database or Discord operation failed. Check Railway logs.':String(e.message).slice(0,450);await i.editReply({content:message,components:[],embeds:[],attachments:[],allowedMentions:none}).catch(()=>{});}
}};
