import { createHash } from 'node:crypto';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { GUILD, MM_ROLE, query, transaction, get, settings, isReviewer, independent, downloadProof, vouchPayload, destination, escapeFeedback } from './tradeVouches.js';
import { readBranding } from '../utils/branding.js';

const none = {parse:[]};
const fail = (ok, message) => { if (!ok) throw new Error(message); };
const snow = value => /^\d{17,20}$/.test(value);
const idFrom = value => String(value ?? '').trim().replace(/^<[@#]!?([0-9]+)>$/, '$1');
const prefix = 'bgv_ui';
const mid = 'bgv_form';
const sid = 'bgv_pick';
const PAGE = 15;
const owner = i => i.guildId === GUILD && !i.user.bot && i.guild?.ownerId === i.user.id;
const participant = (r,u) => r.seller_id===u || r.buyer_id===u;
const safe = s => escapeFeedback(String(s ?? ''));
const status = r => r.status==='draft' ? (!r.proof_hash?'Needs screenshot':`Consent ${Number(!!r.seller_feedback)+Number(!!r.buyer_feedback)}/2`) : ({ready:'Ready to post',approved:'Ready to post',queued:'Scheduled',publishing:'Publishing',needs_review:'Delivery needs attention',published:'Published',rejected:'Rejected',withdrawn:'Withdrawn'})[r.status] ?? r.status;
const button = (action,label,style=2,disabled=false) => ({type:2,custom_id:`${prefix}:${action}`,label,style,disabled});
const row = (...components) => ({type:1,components});
const field = (id,label,style=1,required=true,value='',max=100) => ({type:1,components:[{type:4,custom_id:id,label,style,required,max_length:max,...(value?{value:String(value)}:{})}]});
const fileField = (required=true) => ({type:18,label:'Redacted screenshot (PNG/JPEG/WebP, max 4 MB)',component:{type:19,custom_id:'proof',min_values:required?1:0,max_values:1,required}});
const modal = (action,title,components) => ({custom_id:`${mid}:${action}`,title,components});
const txt = (i,key) => i.fields.getTextInputValue(key).trim();
let migrated;
async function ensure(){
  if (!migrated) migrated = (async()=>{
    await query('ALTER TABLE bg_trade_vouches ALTER COLUMN ticket_id DROP NOT NULL');
    await query('ALTER TABLE bg_trade_vouch_settings ADD COLUMN IF NOT EXISTS default_interval integer NOT NULL DEFAULT 10');
    await query("ALTER TABLE bg_trade_vouches ADD COLUMN IF NOT EXISTS private_feedback_notes jsonb NOT NULL DEFAULT '{}'::jsonb");
  })().catch(e=>{migrated=null;throw e;});
  await migrated;
}
async function cfgOrNull(){await ensure();return (await query('SELECT * FROM bg_trade_vouch_settings WHERE guild_id=$1',[GUILD])).rows[0]??null;}
async function base(title,description,components=[],extra={}){
  const b=await readBranding();
  return {content:'',embeds:[{title:`Blox Global | ${title}`,description,color:b.color,...(b.thumbnail?{thumbnail:{url:b.thumbnail}}:{}),footer:{text:'Vouch dashboard • Genuine trade feedback'}}],components,attachments:[],allowedMentions:none,...extra};
}
const homeButton=()=>button('home','Dashboard');
async function home(){
  const cfg=await cfgOrNull();
  const {rows}=await query('SELECT status,count(*)::int AS n FROM bg_trade_vouches WHERE guild_id=$1 GROUP BY status',[GUILD]);
  const n=s=>rows.find(r=>r.status===s)?.n??0;
  return base('Vouch Dashboard',`Manage genuine completed-trade feedback in one place.\n\n**Drafts:** ${n('draft')}\n**Ready to post:** ${n('approved')+n('ready')}\n**Scheduled:** ${n('queued')}\n**Delivered:** ${n('published')}\n**Delivery issues:** ${n('needs_review')}\n\n**Public vouches:** ${cfg?`<#${cfg.channel_id}>`:'Not configured'}\n**Default interval:** ${cfg?.default_interval??10} min`,[
    row(button('create','Create Vouch',1,!cfg),button('list:drafts:0','Manage Drafts'),button('list:now:0','Post Now',3)),
    row(button('list:schedule:0','Schedule Posts',1),button('list:queue:0','Manage Queue'),button('settings','Settings')),
    row(button('home','Refresh'))]);
}
const filters={drafts:['draft','ready','approved'],now:['ready','approved','draft'],schedule:['ready','approved','draft'],queue:['queued','publishing','needs_review']};
async function list(kind,page=0){
  fail(Object.hasOwn(filters,kind),'Unknown view.');
  page=Math.max(0,Number(page)||0);
  const {rows}=await query('SELECT id,status,staff_label,seller_id,buyer_id,proof_hash,seller_feedback IS NOT NULL AS seller_feedback,buyer_feedback IS NOT NULL AS buyer_feedback,publish_at FROM bg_trade_vouches WHERE guild_id=$1 AND status=ANY($2::text[]) ORDER BY CASE WHEN status IN (\'needs_review\',\'approved\') THEN 0 WHEN status=\'ready\' THEN 1 ELSE 2 END,publish_at NULLS LAST,created_at DESC,id LIMIT $3 OFFSET $4',[GUILD,filters[kind],PAGE+1,page*PAGE]);
  const more=rows.length>PAGE;const items=rows.slice(0,PAGE);
  const title={drafts:'Manage Drafts',now:'Post Now',schedule:'Schedule Posts',queue:'Manage Queue'}[kind];
  const posting=['now','schedule'].includes(kind);
  const eligible=posting?items.filter(r=>['ready','approved'].includes(r.status)&&r.proof_hash&&r.seller_feedback&&r.buyer_feedback):items;
  const blocked=posting?items.filter(r=>!eligible.includes(r)):[];
  let components=[];
  const menu=(records,view,placeholder,multi)=>row({type:3,custom_id:`${sid}:${view}`,placeholder,min_values:1,max_values:multi?records.length:1,options:records.map(r=>({label:(r.staff_label||`Trade ${r.id}`).slice(0,100),value:r.id,description:`${status(r)} • ${r.id}`.slice(0,100)}))});
  if(eligible.length)components.push(menu(eligible,kind,posting?'Select ready records':'Select a trade',posting));
  if(blocked.length)components.push(menu(blocked,'drafts','Open pending draft / request consent',false));
  components.push(row(homeButton(),button(`list:${kind}:${page-1}`,'Previous',2,page===0),button(`list:${kind}:${page+1}`,'Next',2,!more),button(`list:${kind}:${page}`,'Refresh')));
  const lines=items.map(r=>`• **${safe(r.staff_label||'Trade')}** • ${status(r)}${r.publish_at?` • <t:${Math.floor(new Date(r.publish_at).getTime()/1000)}:R>`:''}\n  \`${r.id}\``);
  return base(title,`${['now','schedule'].includes(kind)?'Ready records publish only to the configured public vouch channel. Pending drafts are listed below; open one to request consent. No ratings or extra reviewer required.':'Select a record to see its details.'}\n\n${lines.join('\n')||'Nothing here yet.'}\n\nPage ${page+1}`,components);
}
async function detail(id,kind='drafts'){
  await ensure();
  const r=await get(id);
  const notes=(await query('SELECT private_feedback_notes FROM bg_trade_vouches WHERE guild_id=$1 AND id=$2',[GUILD,id])).rows[0]?.private_feedback_notes??{};
  const noteText=Object.entries(notes).filter(([k])=>['seller','buyer'].includes(k)).map(([k,n])=>`\n${k==='seller'?'Seller':'Buyer'}: ${n.rating}/5 • ${safe(n.text).slice(0,800)}`).join('');
  const editable=r.status==='draft'&&!r.seller_feedback&&!r.buyer_feedback;
  const actions=[];
  if(r.status==='draft')actions.push(button(`edit:${id}`,'Edit Details',2,!editable),button(`proof:${id}`,'Attach Proof',2,!editable||!!r.proof_hash),button(`request:${id}`,'Request Consent',2,!r.proof_hash),button(`record:${id}`,'Record Feedback',1,!!(r.seller_feedback&&r.buyer_feedback)),button(`format:${id}`,'Feedback Format',2,!r.proof_hash));
  const publishActions=['ready','approved'].includes(r.status)?[row(button(`nowone:${id}`,'Post Now',3),button(`scheduleone:${id}`,'Schedule',1))]:[];
  if(r.status==='queued')actions.push(button(`cancel:${id}`,'Unschedule',4));
  const second=[button(`preview:${id}:${kind}`,'Preview Proof',2,!r.proof_hash),button(`list:${kind}:0`,'Back'),homeButton()];
  if(editable)second.unshift(button(`deleteask:${id}`,'Delete Draft',4));
  return base('Trade Details',`**${safe(r.staff_label||'Untitled trade')}**\nID: \`${r.id}\`\nStatus: **${status(r)}**\n\nSeller: <@${r.seller_id}>\nBuyer: <@${r.buyer_id}>\nMiddleman: <@${r.mm_id}>\nProof: ${r.proof_hash?'Attached':'Missing'}\nSeller consent: ${r.seller_feedback?'Confirmed':'Pending'}\nBuyer consent: ${r.buyer_feedback?'Confirmed':'Pending'}${r.publish_at?`\nPublication: <t:${Math.floor(new Date(r.publish_at).getTime()/1000)}:F>`:''}${r.last_error?`\nDelivery note: ${safe(r.last_error).slice(0,300)}`:''}${noteText?`\n\n**Private staff-reported notes (unverified, not published)**${noteText}`:''}`, [...(actions.length?[row(...actions)]:[]),...publishActions,row(...second)]);
}
async function settingsView(){const cfg=await cfgOrNull();return base('Settings',`Publication: ${cfg?`<#${cfg.channel_id}>`:'Not configured'}\nPrivate staff log / review channel: ${cfg?`<#${cfg.review_channel_id}>`:'Not configured'}\nDefault spacing: ${cfg?.default_interval??10} minutes\n\nChanging channels does not move already scheduled posts.`,[row(button('settingsform','Edit Settings',1),homeButton())]);}
async function members(guild,seller,buyer,mm){
  fail([seller,buyer,mm].every(snow)&&new Set([seller,buyer,mm]).size===3,'Enter three distinct Discord user IDs or mentions.');
  const [a,b,m,role]=await Promise.all([guild.members.fetch({user:seller,force:true}),guild.members.fetch({user:buyer,force:true}),guild.members.fetch({user:mm,force:true}),guild.roles.fetch(MM_ROLE)]);
  fail(!a.user.bot&&!b.user.bot&&!m.user.bot&&role&&m.roles.highest.comparePositionTo(role)>=0,'Use actual server members and a valid middleman.');
}
async function updateOne(sql,args){const result=await query(sql,args);fail(result.rowCount===1,'This record changed. Refresh and try again.');}
async function notifyReview(guild,r){
  fail(r.status==='ready','Both traders must confirm first.');const cfg=await settings();const ch=await destination(guild,cfg.review_channel_id);
  fail(!ch.permissionsFor(guild.roles.everyone)?.has('ViewChannel'),'Review channel must be private.');
  const sources=[['Seller',r.seller_feedback],['Buyer',r.buyer_feedback]].filter(([,f])=>f?.source?.type==='customer_message').map(([label,f])=>`${label} original message: https://discord.com/channels/${GUILD}/${f.source.channelId}/${f.source.messageId}`);
  await ch.send({content:`Trade \`${r.id}\` is ready for independent verification. Review authenticity and privacy, regardless of rating.${sources.length?'\n'+sources.join('\n'):''}`,components:[row(button(`inspect:${r.id}`,'Inspect Trade',1))],allowedMentions:none});
}
// Fetch the actual customer's own message. Staff cannot substitute their own words or rating.
async function readCustomerMessage(i,r,link,rating,comment){
  const m=/^https:\/\/(?:discord\.com|(?:canary|ptb)\.discord\.com)\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})$/.exec(link);
  fail(m&&m[1]===GUILD,'Use Copy Message Link on the original customer message in this server.');
  const channel=await i.guild.channels.fetch(m[2]);
  const [actor,bot]=await Promise.all([i.guild.members.fetch({user:i.user.id,force:true}),i.guild.members.fetchMe()]);
  const needed=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory];
  fail(channel?.messages?.fetch&&channel.permissionsFor(actor)?.has(needed)&&channel.permissionsFor(bot)?.has(needed),'The original message must still be readable by you and the bot. Record it before deleting the ticket.');
  const msg=await channel.messages.fetch({message:m[3],force:true,cache:false});
  fail(msg&&msg.author&&!msg.author.bot&&!msg.webhookId&&participant(r,msg.author.id),'The original message must be written by one of the registered customers.');
  fail(msg.createdTimestamp>=new Date(r.created_at).getTime(),'The feedback message must be sent after this draft was created.');
  const expected=`Trade: ${r.id}\nRating: ${rating}/5\nComment: ${comment}\nI consent to publishing my Discord mention, rating, comment and the trade screenshot shown to me.`;
  fail(msg.content.replace(/\r\n/g,'\n').trim()===expected,'The original message must match the trade ID, rating, exact comment and publication consent. See the installation instructions for the plain-chat format.');
  return {authorId:msg.author.id,createdAt:new Date(msg.createdTimestamp).toISOString(),messageId:msg.id,channelId:channel.id};
}
function consentToken(r){return createHash('sha256').update(JSON.stringify([r.id,r.proof_hash,r.staff_label,r.seller_id,r.buyer_id,r.mm_id])).digest('base64url');}
function consentButton(r){return button(`consent:${r.id}:${consentToken(r)}`,'Confirm Trade & Consent',3);}
async function requestFeedback(i,r){
  fail(r.status==='draft'&&r.proof_hash,'Attach proof to a draft first.');
  const full=await get(r.id,true);
  const ids=[!full.seller_feedback?full.seller_id:null,!full.buyer_feedback?full.buyer_id:null].filter(Boolean);let sent=0;
  for(const id of ids){try{const user=await i.client.users.fetch(id);const p=await vouchPayload({...full,seller_feedback:null,buyer_feedback:null},true);await user.send({...p,content:`Blox Global: please check this completed trade. Only confirm if it actually happened and you agree to publish the shown screenshot, trade label and participant mentions. No rating or comment required.`,components:[row(consentButton(full))]});sent++;}catch{}}
  return `Consent requests delivered: ${sent}/${ids.length}. Traders with closed DMs can use /vouch feedback with ID ${r.id} in the server.`;
}
async function enqueue(i,ids,interval,delay,immediate=false){
  fail(owner(i),'Only the server owner can confirm delivery.');checkedIds(ids);
  const cfg=await settings();await destination(i.guild,cfg.channel_id,true);
  return transaction(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`bg-vouch-schedule:${GUILD}`]);
    const last=immediate?null:(await c.query("SELECT max(publish_at) AS last FROM bg_trade_vouches WHERE guild_id=$1 AND status IN ('queued','publishing')",[GUILD])).rows[0].last;
    const start=immediate?Date.now():Math.max(Date.now()+delay*60000,last?new Date(last).getTime()+interval*60000:0);
    for(let n=0;n<ids.length;n++){
      const q=await c.query(`UPDATE bg_trade_vouches SET status='queued',publish_at=$3,channel_id=$4,attempts=0,last_error=NULL,review_kind=CASE WHEN status='ready' THEN 'owner' ELSE review_kind END,approved_by=CASE WHEN status='ready' THEN $5 ELSE approved_by END,approved_at=CASE WHEN status='ready' THEN now() ELSE approved_at END WHERE guild_id=$1 AND id=$2 AND (status='ready' OR (status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND (review_kind='owner' OR (review_kind='independent' AND approved_by NOT IN (seller_id,buyer_id,mm_id) AND (submitted_by IS NULL OR approved_by<>submitted_by))))) AND seller_feedback IS NOT NULL AND buyer_feedback IS NOT NULL AND proof IS NOT NULL`,[GUILD,ids[n],new Date(start+n*interval*60000),cfg.channel_id,i.user.id]);
      fail(q.rowCount===1,'A record is missing a screenshot or customer consent. Nothing queued.');
    }
    return {count:ids.length,start:new Date(start).toISOString(),end:new Date(start+(ids.length-1)*interval*60000).toISOString()};
  });
}
async function schedule(i,ids,interval,delay){return enqueue(i,ids,interval,delay);}
async function postNow(i,ids){
  const result=await enqueue(i,ids,0,0,true);
  return `Queued ${result.count} public trade record(s). The worker checks every 30 seconds.`;
}
function checkedIds(ids){fail(ids.length>=1&&ids.length<=PAGE&&ids.every(snow)&&new Set(ids).size===ids.length,'Invalid selection.');return ids;}
// Long selections are carried in the select interaction's message component values only when submitting;
// store pending schedules in PostgreSQL, not a browser session or access key.
async function pending(i,ids){
  checkedIds(ids);await query('CREATE TABLE IF NOT EXISTS bg_vouch_ui_pending (guild_id text NOT NULL, id text NOT NULL, actor text NOT NULL, ids text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(guild_id,id))');
  await query('DELETE FROM bg_vouch_ui_pending WHERE guild_id=$1 AND created_at<now()-interval \'1 day\'',[GUILD]);
  await query('INSERT INTO bg_vouch_ui_pending(guild_id,id,actor,ids) VALUES($1,$2,$3,$4)',[GUILD,i.id,i.user.id,ids]);return i.id;
}
async function selection(i,key){const {rows}=await query('SELECT ids FROM bg_vouch_ui_pending WHERE guild_id=$1 AND id=$2 AND actor=$3 AND created_at>now()-interval \'1 day\'',[GUILD,key,i.user.id]);fail(rows[0],'Selection is no longer available; select the trades again.');return checkedIds(rows[0].ids);}
async function scheduleForm(i,key){const cfg=await settings();return i.showModal(modal(`schedule:${key}`,'Schedule selected records',[field('interval','Minutes between posts',1,true,cfg.default_interval??10,4),field('delay','Minutes before first post',1,true,'0',5)]));}
async function confirmSelection(i,kind,ids){const key=await pending(i,ids);return base(kind==='now'?'Confirm Immediate Post':'Schedule Selection',`**${ids.length} trade(s) selected.**\nThese records will go to the public vouch channel with their screenshots. Check that the trade details and proof are accurate and contain no private information.\n${kind==='now'?'Confirm to send them to the immediate publication queue.':'Choose the spacing and delay for this batch. Existing scheduled posts are preserved.'}`,[row(button(`${kind==='now'?'confirmnow':'scheduleform'}:${key}`,kind==='now'?'Post Now':'Set Timing',kind==='now'?3:1),button(`list:${kind}:0`,'Back'),homeButton())]);}
async function traderScreen(i,id){
  const r=await get(id,true);fail(participant(r,i.user.id),'Only the actual registered trader can view this feedback request.');fail(r.status!=='withdrawn'&&r.proof_hash,'Proof is unavailable.');
  const own=r.seller_id===i.user.id?'seller':'buyer';const active=r.status==='draft'&&!r[`${own}_feedback`];
  const p=await vouchPayload({...r,seller_feedback:null,buyer_feedback:null},true);
  // A recorded view is tied to the exact proof hash; changes invalidate it.
  await i.editReply({...p,content:'Check that this is your completed trade. Confirm to allow publication of the shown screenshot, trade label and participant mentions. Giving a rating or comment is optional.',components:[row({...consentButton(r),disabled:!active},button(`feedback:${id}`,'Give My Feedback',1,!active),button(`withdrawask:${id}`,'Withdraw Consent',4,!['draft','ready','approved','queued','rejected'].includes(r.status)))],allowedMentions:none});
  if(active)await query(`UPDATE bg_trade_vouches SET ${own}_viewed=true WHERE guild_id=$1 AND id=$2 AND status='draft' AND proof_hash=$3 AND ${own}_id=$4 AND staff_label IS NOT DISTINCT FROM $5`,[GUILD,id,r.proof_hash,i.user.id,r.staff_label]);
}
export async function openDashboard(i){fail(owner(i),'Only the server owner can manage this dashboard.');await i.editReply(await home());}
export async function openFeedback(i,id){fail(i.guildId===GUILD&&!i.user.bot,'Blox Global only.');fail(snow(id),'Enter a valid trade ID.');await traderScreen(i,id);}
async function errorReply(i,e){console.error('[vouch dashboard]',e.message);const content=e.code==='23505'?'That screenshot or trade has already been submitted.':e.code?'Operation failed. Check the bot logs.':String(e.message).slice(0,400);if(i.deferred||i.replied)await i.followUp({content,flags:MessageFlags.Ephemeral,allowedMentions:none}).catch(()=>{});else await i.reply({content,flags:MessageFlags.Ephemeral,allowedMentions:none}).catch(()=>{});}
export async function handleButton(i,_client,args){
  try{
    const [action,id,kind]=args;
    if(action==='consent'){
      fail(!i.user.bot&&(!i.guildId||i.guildId===GUILD),'Invalid consent request.');
      const r=await get(id);fail(participant(r,i.user.id)&&r.status==='draft'&&r.proof_hash&&kind===consentToken(r),'This request changed or is no longer available.');
      const own=r.seller_id===i.user.id?'seller':'buyer',other=own==='seller'?'buyer':'seller';
      await i.deferUpdate();
      const f={at:new Date().toISOString(),source:{type:'consent_only'}};
      await updateOne(`UPDATE bg_trade_vouches SET ${own}_feedback=$4::jsonb,status=CASE WHEN ${other}_feedback IS NOT NULL THEN 'ready' ELSE 'draft' END WHERE guild_id=$1 AND id=$2 AND ${own}_id=$3 AND status='draft' AND ${own}_feedback IS NULL AND proof_hash=$5 AND staff_label IS NOT DISTINCT FROM $6 AND seller_id=$7 AND buyer_id=$8 AND mm_id=$9`,[GUILD,id,i.user.id,JSON.stringify(f),r.proof_hash,r.staff_label,r.seller_id,r.buyer_id,r.mm_id]);
      return await i.editReply({content:'Trade and publication consent confirmed. No rating or endorsement has been recorded.',components:[],embeds:[],attachments:[],allowedMentions:none});
    }
    fail(i.guildId===GUILD&&!i.user.bot,'Blox Global only.');
    // Participant controls are available only to the actual trader, not the owner on their behalf.
    if(action==='feedback'||action==='withdrawask'||action==='withdraw'){
      const r=await get(id);fail(participant(r,i.user.id),'Only the registered trader may do this.');
      if(action==='feedback'){
        fail(r.status==='draft'&&r.proof_hash,'Feedback is no longer open.');
        return await i.showModal(modal(`feedback:${id}`,'Your own trade feedback',[field('rating','Rating from 1 to 5',1,true,'',1),field('comment','Your experience (no personal information)',2,true,'',400),field('consent','Type YES to consent to public feedback',1,true,'',3)]));
      }
      if(action==='withdrawask')return await i.reply({content:'Withdraw your consent? This prevents unpublished feedback from being posted and removes the stored proof and feedback.',components:[row(button(`withdraw:${id}`,'Confirm Withdrawal',4))],flags:MessageFlags.Ephemeral,allowedMentions:none});
      await i.deferUpdate();await ensure();await updateOne(`UPDATE bg_trade_vouches SET status='withdrawn',proof=NULL,seller_feedback=NULL,buyer_feedback=NULL,private_feedback_notes='{}'::jsonb,publish_at=NULL WHERE guild_id=$1 AND id=$2 AND $3 IN (seller_id,buyer_id) AND status IN ('draft','ready','approved','queued','rejected')`,[GUILD,id,i.user.id]);return await i.editReply({content:'Consent withdrawn. Unpublished proof and feedback removed.',components:[],embeds:[],attachments:[],allowedMentions:none});
    }
    if(['inspect','approve','rejectform'].includes(action)){
      const r=await get(id,true);fail(await isReviewer(i)&&independent(r,i.user.id),'An independent staff reviewer is required.');fail(r.status==='ready'&&r.proof&&r.seller_feedback&&r.buyer_feedback,'Trade is no longer awaiting approval.');
      if(action==='rejectform')return await i.showModal(modal(`reject:${id}`,'Reject unverifiable evidence',[field('reason','Evidence or privacy issue (not rating)',2,true,'',300)]));
      if(action==='inspect'){const p=await vouchPayload(r,true);return await i.reply({...p,content:'Check authentic evidence, consent and privacy. Never reject because of a low rating.',components:[row(button(`approve:${id}`,'Approve Evidence',3),button(`rejectform:${id}`,'Reject Evidence',4))],flags:MessageFlags.Ephemeral});}
      await i.deferUpdate();await updateOne(`UPDATE bg_trade_vouches SET status='approved',approved_by=$3,approved_at=now() WHERE guild_id=$1 AND id=$2 AND status='ready' AND seller_feedback IS NOT NULL AND buyer_feedback IS NOT NULL AND proof IS NOT NULL AND $3 NOT IN (seller_id,buyer_id,mm_id) AND (submitted_by IS NULL OR $3<>submitted_by)`,[GUILD,id,i.user.id]);return await i.editReply({content:'Evidence approved. The owner can now post or schedule this trade.',embeds:[],components:[],attachments:[],allowedMentions:none});
    }
    fail(owner(i),'Only the server owner can manage vouches.');
    if(action==='create')return await i.showModal(modal('create','Create trade draft',[field('label','Trade title',1,true,'',100),field('seller','Seller Discord user ID or mention',1,true,'',25),field('buyer','Buyer Discord user ID or mention',1,true,'',25),field('mm','Middleman Discord user ID or mention',1,true,'',25),fileField(false)]));
    if(action==='edit'){
      const r=await get(id);fail(r.status==='draft'&&!r.seller_feedback&&!r.buyer_feedback,'Draft already has feedback or is locked.');
      const fields=[field('label','Trade title',1,true,r.staff_label||'',100)];
      if(!r.proof_hash)fields.push(field('seller','Seller Discord user ID or mention',1,true,r.seller_id,25),field('buyer','Buyer Discord user ID or mention',1,true,r.buyer_id,25),field('mm','Middleman Discord user ID or mention',1,true,r.mm_id,25));
      return await i.showModal(modal(`edit:${id}:${r.proof_hash?'label':'all'}`,'Edit trade draft',fields));
    }
    if(action==='format'){
      const r=await get(id);fail(r.status==='draft'&&r.proof_hash,'Attach the trade proof first.');
      return await i.reply({content:`Show the customer the trade proof and ask them to send a normal chat message using this format, with their own rating and comment:\n\nTrade: ${r.id}\nRating: [1–5]/5\nComment: [their own words]\nI consent to publishing my Discord mention, rating, comment and the trade screenshot shown to me.\n\nThen copy their original message link and use Record Feedback before deleting the ticket.`,flags:MessageFlags.Ephemeral,allowedMentions:none});
    }
    if(action==='record'){
      const r=await get(id);fail(r.status==='draft','Only drafts can receive recorded feedback.');
      return await i.showModal(modal(`record:${id}`,'Record customer feedback',[field('source','Message link (optional; verifies feedback)',1,false,'',200),field('rating','Customer rating (1–5)',1,true,'',1),field('comment','Actual customer comment',2,true,'',400),field('side','Seller or buyer (for private notes)',1,false,'',6)]));
    }
    if(action==='proof')return await i.showModal(modal(`proof:${id}`,'Attach trade screenshot',[fileField()]));
    if(action==='settingsform'){
      const c=await cfgOrNull();return await i.showModal(modal('settings','Vouch dashboard settings',[field('channel','Publication channel ID',1,true,c?.channel_id||'',25),field('review','Private staff log / review channel ID',1,true,c?.review_channel_id||'',25),field('interval','Default interval in minutes',1,true,c?.default_interval??10,4)]));
    }
    if(action==='scheduleform')return await scheduleForm(i,id);
    await i.deferUpdate();
    let p;
    switch(action){
      case 'home':p=await home();break;
      case 'list':p=await list(id,kind);break;
      case 'detail':p=await detail(id,kind);break;
      case 'settings':p=await settingsView();break;
      case 'preview':{
        const r=await get(id,true);p={...await vouchPayload(r,true),content:'Private proof preview',attachments:[],components:[row(button(`detail:${id}:${kind||'drafts'}`,'Back'),homeButton())]};break;
      }
      case 'request':{
        const message=await requestFeedback(i,await get(id));p=await detail(id);p.content=message;break;
      }
      case 'review':await notifyReview(i.guild,await get(id));p=await detail(id);p.content='Independent review request sent to the private staff channel.';break;
      case 'nowone':p=await confirmSelection(i,'now',[id]);break;
      case 'scheduleone':p=await confirmSelection(i,'schedule',[id]);break;
      case 'confirmnow':{
        const ids=await selection(i,id);const message=await postNow(i,ids);await query('DELETE FROM bg_vouch_ui_pending WHERE guild_id=$1 AND id=$2',[GUILD,id]);p=await home();p.content=message;break;
      }
      case 'cancel':await updateOne(`UPDATE bg_trade_vouches SET status=CASE WHEN review_kind='staff_report' THEN 'draft' ELSE 'approved' END,review_kind=CASE WHEN review_kind='staff_report' THEN 'independent' ELSE review_kind END,publish_at=NULL,channel_id=NULL WHERE guild_id=$1 AND id=$2 AND status='queued'`,[GUILD,id]);p=await list('queue');p.content='Unscheduled. Approval and feedback retained.';break;
      case 'deleteask':p=await base('Delete Draft','Delete this unfinished draft? This cannot be undone. Drafts with feedback cannot be deleted here.',[row(button(`delete:${id}`,'Delete Draft',4),button(`detail:${id}:drafts`,'Back'))]);break;
      case 'delete':await updateOne(`DELETE FROM bg_trade_vouches WHERE guild_id=$1 AND id=$2 AND status='draft' AND seller_feedback IS NULL AND buyer_feedback IS NULL`,[GUILD,id]);p=await list('drafts');p.content='Unfinished draft deleted.';break;
      default:throw Error('Unknown dashboard action.');
    }
    await i.editReply(p);
  }catch(e){await errorReply(i,e);}
}
export async function handleSelect(i,_client,args){
  try{fail(owner(i),'Only the server owner can manage vouches.');const kind=args[0];fail(Object.hasOwn(filters,kind),'Unknown view.');const ids=checkedIds(i.values);await i.deferUpdate();const p=['now','schedule'].includes(kind)?await confirmSelection(i,kind,ids):await detail(ids[0],kind);await i.editReply(p);}catch(e){await errorReply(i,e);}
}
export async function handleModal(i,_client,args){
  try{
    fail(i.guildId===GUILD&&!i.user.bot,'Blox Global only.');const [action,id,mode]=args;
    if(action==='feedback'){
      await i.deferReply({flags:MessageFlags.Ephemeral});const r=await get(id);fail(participant(r,i.user.id),'Only the actual trader may submit feedback.');
      const rating=Number(txt(i,'rating')),comment=txt(i,'comment');fail(Number.isInteger(rating)&&rating>=1&&rating<=5&&comment.length>=1&&comment.length<=400&&txt(i,'consent').toUpperCase()==='YES','Enter a rating 1–5, your own comment and YES to consent.');
      const own=r.seller_id===i.user.id?'seller':'buyer';const other=own==='seller'?'buyer':'seller';const feedback={rating,text:comment,at:new Date().toISOString()};
      const result=await query(`UPDATE bg_trade_vouches SET ${own}_feedback=$4::jsonb,status=CASE WHEN ${other}_feedback IS NOT NULL THEN 'ready' ELSE 'draft' END WHERE guild_id=$1 AND id=$2 AND ${own}_id=$3 AND status='draft' AND ${own}_feedback IS NULL AND ${own}_viewed=true AND proof IS NOT NULL RETURNING status`,[GUILD,id,i.user.id,JSON.stringify(feedback)]);
      fail(result.rowCount===1,'Feedback already submitted or proof changed. Open /vouch feedback again.');
      // No separate reviewer notification is required; the owner reviews at publication.
      return await i.editReply({content:'Your own feedback and consent have been recorded. The owner will review the evidence before publication.',allowedMentions:none});
    }
    if(action==='reject'){
      await i.deferReply({flags:MessageFlags.Ephemeral});const r=await get(id);fail(await isReviewer(i)&&independent(r,i.user.id),'Independent reviewer required.');const reason=txt(i,'reason');fail(reason.length>0&&reason.length<=300,'Enter an evidence/privacy reason.');await updateOne(`UPDATE bg_trade_vouches SET status='rejected',last_error=$3,proof=NULL WHERE guild_id=$1 AND id=$2 AND status='ready'`,[GUILD,id,reason]);return await i.editReply({content:'Rejected: evidence/privacy reason recorded.',allowedMentions:none});
    }
    fail(owner(i),'Only the server owner can manage vouches.');
    // Modal submissions open a fresh private dashboard response, so no stale browser session exists.
    await i.deferReply({flags:MessageFlags.Ephemeral});await ensure();let p;
    if(action==='create'){
      await settings();const seller=idFrom(txt(i,'seller')),buyer=idFrom(txt(i,'buyer')),mm=idFrom(txt(i,'mm')),label=txt(i,'label');fail(label.length>0&&label.length<=100,'Enter a trade title.');await members(i.guild,seller,buyer,mm);
      const uploads=i.fields.getUploadedFiles('proof',false);const attachment=uploads?.first();const proof=attachment?await downloadProof(attachment):null;
      await query(`INSERT INTO bg_trade_vouches(guild_id,id,ticket_id,seller_id,buyer_id,mm_id,proof,proof_ext,proof_hash,staff_label,submitted_by) VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10)`,[GUILD,i.id,seller,buyer,mm,proof?.bytes??null,proof?.ext??null,proof?.hash??null,label,i.user.id]);p=await detail(i.id);p.content='Draft saved. Use Request Consent to send both traders a one-click confirmation with the screenshot.';
    }else if(action==='edit'){
      const label=txt(i,'label');fail(label.length>0&&label.length<=100,'Enter a trade title.');
      if(mode==='label')await updateOne(`UPDATE bg_trade_vouches SET staff_label=$3,seller_viewed=false,buyer_viewed=false WHERE guild_id=$1 AND id=$2 AND status='draft' AND seller_feedback IS NULL AND buyer_feedback IS NULL`,[GUILD,id,label]);
      else {const seller=idFrom(txt(i,'seller')),buyer=idFrom(txt(i,'buyer')),mm=idFrom(txt(i,'mm'));await members(i.guild,seller,buyer,mm);await updateOne(`UPDATE bg_trade_vouches SET staff_label=$3,seller_id=$4,buyer_id=$5,mm_id=$6,seller_viewed=false,buyer_viewed=false WHERE guild_id=$1 AND id=$2 AND status='draft' AND seller_feedback IS NULL AND buyer_feedback IS NULL AND proof IS NULL`,[GUILD,id,label,seller,buyer,mm]);}
      p=await detail(id);p.content='Draft updated.';
    }else if(action==='record'){
      const r=await get(id);fail(r.status==='draft','Only drafts can receive recorded feedback.');
      const rating=Number(txt(i,'rating')),comment=txt(i,'comment');
      fail(Number.isInteger(rating)&&rating>=1&&rating<=5&&comment.length>0&&comment.length<=400,'Enter a rating of 1–5 and the customer’s exact comment.');
      const link=txt(i,'source');
      if(!link){
        const side=txt(i,'side').toLowerCase();fail(['seller','buyer'].includes(side),'Without a message link, enter seller or buyer to save a private note.');
        const note={rating,text:comment,recordedBy:i.user.id,recordedAt:new Date().toISOString()};
        await updateOne(`UPDATE bg_trade_vouches SET private_feedback_notes=jsonb_set(private_feedback_notes,ARRAY[$3::text],$4::jsonb,true) WHERE guild_id=$1 AND id=$2 AND status='draft' AND proof_hash IS NOT DISTINCT FROM $5 AND seller_id=$6 AND buyer_id=$7`,[GUILD,id,side,JSON.stringify(note),r.proof_hash,r.seller_id,r.buyer_id]);
        p=await detail(id);p.content='Private note saved. It will not be posted or counted as customer feedback.';
        return await i.editReply(p);
      }
      fail(r.proof_hash,'Attach proof before recording customer-confirmed feedback.');
      const source=await readCustomerMessage(i,r,link,rating,comment);
      const own=r.seller_id===source.authorId?'seller':'buyer',other=own==='seller'?'buyer':'seller';
      const f={rating,text:comment,at:source.createdAt,source:{type:'customer_message',messageId:source.messageId,channelId:source.channelId,recordedBy:i.user.id,recordedAt:new Date().toISOString()}};
      const result=await query(`UPDATE bg_trade_vouches SET ${own}_feedback=$4::jsonb,status=CASE WHEN ${other}_feedback IS NOT NULL THEN 'ready' ELSE 'draft' END WHERE guild_id=$1 AND id=$2 AND ${own}_id=$3 AND status='draft' AND ${own}_feedback IS NULL AND proof_hash=$5 AND staff_label IS NOT DISTINCT FROM $6 RETURNING status`,[GUILD,id,source.authorId,JSON.stringify(f),r.proof_hash,r.staff_label]);
      fail(result.rowCount===1,'Feedback was already recorded, or the draft changed. Refresh and try again.');
      // No separate reviewer notification is required; the owner reviews at publication.
      p=await detail(id);p.content='Customer message verified and feedback recorded. '+(result.rows[0].status==='ready'?'Ready for owner review in Post Now or Schedule Posts.':'Record the other trader’s feedback next.');
    }else if(action==='proof'){
      const attachment=i.fields.getUploadedFiles('proof',true).first();const proof=await downloadProof(attachment);await updateOne(`UPDATE bg_trade_vouches SET proof=$3,proof_ext=$4,proof_hash=$5,seller_viewed=false,buyer_viewed=false WHERE guild_id=$1 AND id=$2 AND status='draft' AND proof IS NULL AND seller_feedback IS NULL AND buyer_feedback IS NULL`,[GUILD,id,proof.bytes,proof.ext,proof.hash]);p=await detail(id);p.content='Proof attached.';
    }else if(action==='settings'){
      const channel=idFrom(txt(i,'channel')),review=idFrom(txt(i,'review')),interval=Number(txt(i,'interval'));fail(snow(channel)&&snow(review)&&channel!==review,'Enter two different valid channel IDs.');fail(Number.isInteger(interval)&&interval>=10&&interval<=1440,'Interval must be 10–1440 minutes.');await destination(i.guild,channel,true);const ch=await destination(i.guild,review);fail(!ch.permissionsFor(i.guild.roles.everyone)?.has('ViewChannel'),'Staff review channel must be private.');await query(`INSERT INTO bg_trade_vouch_settings(guild_id,channel_id,review_channel_id,default_interval) VALUES($1,$2,$3,$4) ON CONFLICT(guild_id) DO UPDATE SET channel_id=EXCLUDED.channel_id,review_channel_id=EXCLUDED.review_channel_id,default_interval=EXCLUDED.default_interval`,[GUILD,channel,review,interval]);p=await settingsView();p.content='Settings saved.';
    }else if(action==='schedule'){
      const ids=await selection(i,id),interval=Number(txt(i,'interval')),delay=Number(txt(i,'delay'));fail(Number.isInteger(interval)&&interval>=10&&interval<=1440&&Number.isInteger(delay)&&delay>=0&&delay<=10080,'Use spacing 10–1440 minutes and delay 0–10080 minutes.');const result=await schedule(i,ids,interval,delay);await query('DELETE FROM bg_vouch_ui_pending WHERE guild_id=$1 AND id=$2',[GUILD,id]);p=await home();p.content=`Scheduled ${result.count} public trade record(s). First: <t:${Math.floor(new Date(result.start).getTime()/1000)}:f> • Last: <t:${Math.floor(new Date(result.end).getTime()/1000)}:f>`;
    }else throw Error('Unknown form.');
    await i.editReply(p);
  }catch(e){console.error('[vouch modal]',e.message);const content=e.code==='23505'?'That screenshot has already been submitted.':e.code?'Operation failed. Check bot logs.':String(e.message).slice(0,400);if(i.deferred||i.replied)await i.editReply({content,embeds:[],components:[],attachments:[],allowedMentions:none}).catch(()=>{});else await errorReply(i,e);}
}
