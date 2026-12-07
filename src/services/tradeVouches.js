import { createHash } from 'node:crypto';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { db } from '../utils/database/wrapper.js';
import { readBranding, BRAND_GUILD_ID } from '../utils/branding.js';

export const GUILD = BRAND_GUILD_ID;
export const MM_ROLE = '1559962361522032802';
const MAX_PROOF = 4 * 1024 * 1024;
const noMentions = { parse: [], repliedUser: false };
let schemaPromise;
export async function pool() {
  if (!db.initialized) await db.initialize();
  if (!db.isAvailable() || !db.db?.pool) throw Error('PostgreSQL is unavailable. No changes were made.');
  const p = db.db.pool;
  if (!schemaPromise) schemaPromise = (async () => {
    await p.query(`CREATE TABLE IF NOT EXISTS bg_trade_vouch_settings (
      guild_id text PRIMARY KEY, channel_id text NOT NULL, review_channel_id text NOT NULL
    )`);
    await p.query(`CREATE TABLE IF NOT EXISTS bg_trade_vouches (
      guild_id text NOT NULL, id text NOT NULL, ticket_id text NOT NULL,
      seller_id text NOT NULL, buyer_id text NOT NULL, mm_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), status text NOT NULL DEFAULT 'draft',
      proof bytea, proof_ext text, proof_hash text, seller_feedback jsonb, buyer_feedback jsonb,
      approved_by text, approved_at timestamptz, publish_at timestamptz, channel_id text,
      claimed_at timestamptz, seller_viewed boolean NOT NULL DEFAULT false, buyer_viewed boolean NOT NULL DEFAULT false,
      published_at timestamptz, message_id text, last_error text, attempts integer NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id,id), UNIQUE(guild_id,ticket_id), UNIQUE(guild_id,proof_hash)
    )`);
    await p.query('CREATE INDEX IF NOT EXISTS bg_trade_vouches_due ON bg_trade_vouches(guild_id,status,publish_at)');
  })().catch(e => { schemaPromise = null; throw e; });
  await schemaPromise;
  return p;
}
export async function query(sql, params = []) { return (await pool()).query(sql, params); }
export async function transaction(fn) {
  const c = await (await pool()).connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch(e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { c.release(); }
}
export const meta = 'id,ticket_id,seller_id,buyer_id,mm_id,created_at,status,proof_hash,proof_ext,seller_feedback,buyer_feedback,approved_by,approved_at,publish_at,channel_id,published_at,message_id,last_error,attempts';
export async function get(id, proof = false) {
  const {rows} = await query(`SELECT ${meta}${proof?',proof':''} FROM bg_trade_vouches WHERE guild_id=$1 AND id=$2`,[GUILD,id]);
  if (!rows[0]) throw Error('Trade vouch not found. Check its ID.');
  return rows[0];
}
export async function settings() {
  const {rows} = await query('SELECT * FROM bg_trade_vouch_settings WHERE guild_id=$1',[GUILD]);
  if (!rows[0]) throw Error('Run /vouch setup first.');
  return rows[0];
}
export async function isMM(i) {
  const [role,member] = await Promise.all([i.guild.roles.fetch(MM_ROLE),i.guild.members.fetch({user:i.user.id,force:true})]);
  return !!role && !member.user.bot && member.roles.highest.comparePositionTo(role)>=0;
}
export async function isReviewer(i) {
  const m = await i.guild.members.fetch({user:i.user.id,force:true});
  return !m.user.bot && (i.guild.ownerId===m.id || m.permissions.has(PermissionFlagsBits.ManageGuild));
}
export function independent(row,user) { return ![row.seller_id,row.buyer_id,row.mm_id].includes(user); }
export function parseIds(input, max=25) {
  const ids = input.trim().split(/[\s,]+/).filter(Boolean);
  if (!ids.length || ids.length>max || new Set(ids).size!==ids.length || ids.some(x=>!/^\d{17,20}$/.test(x))) throw Error(`Enter 1–${max} different trade IDs, separated by spaces or commas.`);
  return ids;
}
export async function downloadProof(a) {
  if (!a || !Number.isInteger(a.size) || a.size<=0 || a.size>MAX_PROOF) throw Error('Upload a PNG, JPEG or WebP image no larger than 4 MB.');
  const u = new URL(a.url);
  if (u.protocol!=='https:' || u.username || u.password || u.port || !['cdn.discordapp.com','media.discordapp.net'].includes(u.hostname) || !u.pathname.startsWith('/attachments/')) throw Error('Only direct Discord attachments are supported.');
  const response = await fetch(u, {redirect:'error',signal:AbortSignal.timeout(20_000)});
  if (!response.ok || !response.body) throw Error('Could not retrieve the proof. Re-upload it.');
  const chunks=[]; let size=0;
  for await (const chunk of response.body) {size+=chunk.length;if(size>MAX_PROOF) throw Error('Proof exceeds 4 MB.');chunks.push(Buffer.from(chunk));}
  const bytes=Buffer.concat(chunks);
  let ext;
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ext='png';
  else if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255) ext='jpg';
  else if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP') ext='webp';
  else throw Error('Unsupported image. Use PNG, JPEG or WebP.');
  return {bytes,ext,hash:createHash('sha256').update(bytes).digest('hex')};
}
export function escapeFeedback(s) { return s.replace(/([\\`*_~|>])/g,'\\$1').replace(/@/g,'@\u200b').replace(/</g,'‹'); }
export function feedbackBlock(f) { return f ? `${'⭐'.repeat(f.rating)} ${f.rating}/5\n${escapeFeedback(f.text)}\n<t:${Math.floor(new Date(f.at).getTime()/1000)}:f>` : 'Not submitted'; }
export async function vouchPayload(row, preview=false) {
  if(!row.proof || !row.proof_ext) throw Error('No proof attached.');
  const brand=await readBranding();
  const name=`trade-${row.id}.${row.proof_ext}`;
  return {embeds:[{
    title: preview?'Trade vouch • review':'Participant-confirmed trade feedback',
    color:brand.color,thumbnail:{url:brand.thumbnail},
    description:`**Trade Type**\n\`Ingame ↔ Ingame\`\n\n**Users**\nSeller: <@${row.seller_id}>\nBuyer: <@${row.buyer_id}>\nMiddleman: <@${row.mm_id}>`,
    fields:[{name:'Seller feedback',value:feedbackBlock(row.seller_feedback)},{name:'Buyer feedback',value:feedbackBlock(row.buyer_feedback)}],
    image:{url:`attachment://${name}`},
    footer:{text:`Trade ${row.id} • Submitted ${new Date(row.created_at).toISOString().slice(0,10)} UTC • ${preview?'Not published':'Scheduled publication; participant reports, not a guarantee'}`},
  }],files:[{attachment:row.proof,name}],allowedMentions:noMentions};
}
export async function destination(guild,id,history=false) {
  const channel=await guild.channels.fetch(id);
  if(!channel||channel.type!==ChannelType.GuildText) throw Error('Choose a normal server text channel.');
  const me=guild.members.me??await guild.members.fetchMe();
  const perms=channel.permissionsFor(me);
  const required=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks,PermissionFlagsBits.AttachFiles];
  if(history)required.push(PermissionFlagsBits.ReadMessageHistory);
  if(!perms?.has(required))throw Error('Bot needs View Channel, Send Messages, Embed Links, Attach Files and (for publication) Read Message History.');
  return channel;
}
let active=false, timer;
export function startVouchWorker(client) {
  if(timer)return;
  async function tick(){
    if(active||!client.isReady())return;active=true;
    try{
      const guild=client.guilds.cache.get(GUILD);if(!guild)return;
      // An interrupted Discord send has an uncertain outcome. Never automatically resend it.
      await query(`UPDATE bg_trade_vouches SET status='needs_review',last_error='Interrupted publication; inspect channel before resolving' WHERE guild_id=$1 AND status='publishing' AND claimed_at<now()-interval '15 minutes'`,[GUILD]);
      const {rows}=await query(`SELECT id FROM bg_trade_vouches WHERE guild_id=$1 AND status='queued' AND publish_at<=now() ORDER BY publish_at LIMIT 5`,[GUILD]);
      for(const {id} of rows){
        const claim=await query(`UPDATE bg_trade_vouches SET status='publishing',attempts=attempts+1,claimed_at=now() WHERE guild_id=$1 AND id=$2 AND status='queued' AND publish_at<=now() RETURNING ${meta},proof`,[GUILD,id]);
        const r=claim.rows[0];if(!r)continue;
        let sending=false;
        try{
          if(!r.approved_at||!r.approved_by||!r.seller_feedback||!r.buyer_feedback||!r.proof)throw Error('Missing approval, consent or proof');
          const ch=await destination(guild,r.channel_id,true);
          const payload=await vouchPayload(r);
          sending=true;
          const msg=await ch.send({...payload,nonce:r.id,enforceNonce:true});
          await query(`UPDATE bg_trade_vouches SET status='published',published_at=now(),message_id=$3,last_error=NULL WHERE guild_id=$1 AND id=$2 AND status='publishing'`,[GUILD,id,msg.id]);
        }catch(e){
          const retry=!sending&&r.attempts<3;
          await query(`UPDATE bg_trade_vouches SET status=$3,last_error=$4,publish_at=CASE WHEN $3='queued' THEN now()+interval '5 minutes' ELSE publish_at END WHERE guild_id=$1 AND id=$2 AND status='publishing'`,[GUILD,id,retry?'queued':'needs_review',String(e.message).slice(0,500)]).catch(console.error);
        }
      }
    }catch(e){console.error('[trade-vouch worker]',e.message);}finally{active=false;}
  }
  timer=setInterval(()=>void tick(),30_000);timer.unref?.();void tick();
}
export async function stats(user) {
  const {rows}=await query(`SELECT count(*)::int AS count,avg(((seller_feedback->>'rating')::numeric+(buyer_feedback->>'rating')::numeric)/2)::numeric(3,2) AS rating FROM bg_trade_vouches WHERE guild_id=$1 AND mm_id=$2 AND status='published'`,[GUILD,user]);
  return rows[0];
}
