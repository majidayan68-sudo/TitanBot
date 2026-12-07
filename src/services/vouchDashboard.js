import express from 'express';
import { PermissionFlagsBits } from 'discord.js';
import { getTicketData } from '../utils/database/tickets.js';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GUILD, isReviewer, settings, query, get, createDraft, requestDraftFeedback, validateProofBytes, scheduleApproved, independent } from './tradeVouches.js';

const codes=new Map(), sessions=new Map();
const token=()=>randomBytes(32).toString('hex');
const clean=()=>{for(const map of [codes,sessions])for(const [key,v] of map)if(v.expires<=Date.now())map.delete(key);};
export function dashboardUrl(){
  const raw=process.env.VOUCH_DASHBOARD_URL||(process.env.RAILWAY_PUBLIC_DOMAIN?`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`:'');
  let url;try{url=new URL(raw);}catch{throw Error('Enable Railway public networking and set VOUCH_DASHBOARD_URL to the HTTPS service origin.');}
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!['','/','/vouch-dashboard','/vouch-dashboard/'].includes(url.pathname))throw Error('VOUCH_DASHBOARD_URL must be the HTTPS service origin.');
  return `${url.origin}/vouch-dashboard/`;
}
export function issueDashboardCode(user){
  clean();for(const [k,v] of codes)if(v.user===user)codes.delete(k);
  if(codes.size>=1000)throw Error('Too many active dashboard access codes.');
  const code=token();codes.set(code,{user,expires:Date.now()+5*60_000});return code;
}
function fail(res,status,message){return res.status(status).json({error:message});}
function safeError(e){if(e.code==='23505')return 'This ticket or exact proof has already been submitted.';if(e.code)return 'Database or Discord operation failed. Check Railway logs.';return String(e.message||'Operation failed').slice(0,350);}
const wrap=fn=>async(req,res,next)=>{try{await fn(req,res,next);}catch(e){console.warn('[vouch dashboard]',e.code||e.name);if(!res.headersSent)fail(res,400,safeError(e));}};
const files=['dashboard.html','dashboard.js','dashboard.css'];
function pageFile(name){return fileURLToPath(new URL(`../web/${name}`,import.meta.url));}
function proofId(){return (1000000000000000000n+randomBytes(8).readBigUInt64BE()%9000000000000000000n).toString();}
function parseProof(s){if(typeof s!=='string'||s.length>5_600_000||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))throw Error('Upload one valid screenshot per draft.');return validateProofBytes(Buffer.from(s,'base64'));}
export function mountVouchDashboard(app,client){
  const router=express.Router();
  let loginWindow=0,loginCount=0;
  router.use((req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});
    // This router is mounted before the bot's permissive health-endpoint CORS middleware.
    // No credential-bearing cross-origin requests or embedding are allowed.
    if(req.headers['sec-fetch-site']==='cross-site')return fail(res,403,'Cross-site requests are not allowed.');
    if(req.method!=='GET'&&req.method!=='HEAD'){
      let origin;try{origin=new URL(dashboardUrl()).origin;}catch{return fail(res,503,'Dashboard URL is not configured.');}
      if(req.headers.origin!==origin)return fail(res,403,'Open the dashboard at its configured HTTPS address.');
    }
    next();
  });
  router.get('/',(req,res)=>res.sendFile(pageFile(files[0])));
  router.get('/dashboard.js',(req,res)=>res.sendFile(pageFile(files[1])));
  router.get('/dashboard.css',(req,res)=>res.sendFile(pageFile(files[2])));
  async function check(user){
    if(!client.isReady())throw Error('Bot is not ready.');
    const guild=client.guilds.cache.get(GUILD);if(!guild||!await isReviewer({guild,user:{id:user}}))throw Error('Manage Server permission is required.');return guild;
  }
  router.post('/api/login',express.json({limit:'2kb'}),wrap(async(req,res)=>{
    clean();const now=Date.now();if(now-loginWindow>=60_000){loginWindow=now;loginCount=0;}
    if(++loginCount>40)return fail(res,429,'Too many sign-in attempts. Try later.');
    const code=String(req.body?.code??'').trim();const entry=codes.get(code);if(!entry)return fail(res,401,'Access code expired or invalid. Run /vouch dashboard.');
    codes.delete(code);await check(entry.user);
    for(const [k,v] of sessions)if(v.user===entry.user)sessions.delete(k);
    const secret=token();sessions.set(secret,{user:entry.user,expires:now+30*60_000,viewed:new Map(),requests:[]});res.json({token:secret});
  }));
  router.use('/api',wrap(async(req,res,next)=>{
    clean();const match=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??'');const session=match&&sessions.get(match[1]);
    if(!session)return fail(res,401,'Session expired. Run /vouch dashboard again.');
    const now=Date.now();session.requests=session.requests.filter(t=>t>now-60000);if(session.requests.length>=120)return fail(res,429,'Too many requests.');session.requests.push(now);
    try{req.guild=await check(session.user);}catch{return fail(res,403,'Reviewer permission no longer available.');}req.staff=session;req.sessionKey=match[1];next();
  }));
  router.post('/api/logout',(req,res)=>{sessions.delete(req.sessionKey);res.json({ok:true});});
  router.get('/api/records',wrap(async(req,res)=>{
    const cursor=String(req.query.before??'');if(cursor&&!/^\d{17,20}$/.test(cursor))return fail(res,400,'Invalid cursor.');
    const cfg=await settings();
    // ID keyset pagination also covers randomly generated dashboard IDs.
    const {rows}=await query(`SELECT id,ticket_id,seller_id,buyer_id,mm_id,created_at,status,staff_label,staff_note,seller_feedback,buyer_feedback,proof_hash,approved_by,publish_at,published_at,last_error,submitted_by FROM bg_trade_vouches WHERE guild_id=$1 AND ($2='' OR id<$2) AND status IN ('draft','ready','approved','queued','publishing','needs_review','published') ORDER BY id DESC LIMIT 101`,[GUILD,cursor]);
    const more=rows.length>100;const items=rows.slice(0,100);res.json({items,next:more?items.at(-1).id:null,channel:cfg.channel_id,user:req.staff.user});
  }));
  router.get('/api/ticket/:id',wrap(async(req,res)=>{
    const id=req.params.id;if(!/^\d{17,20}$/.test(id))throw Error('Enter the original ticket channel ID.');
    const t=await getTicketData(GUILD,id);const ch=await req.guild.channels.fetch(id);const member=await req.guild.members.fetch({user:req.staff.user,force:true});
    if(!t||t.status!=='open'||!ch?.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel))throw Error('The open ticket is unavailable to you.');
    const traders=[...new Set(t.traderIds??[t.userId])],middleman=t.assignedMiddlemanId??t.claimedBy;
    if(traders.length!==2||!middleman||traders.includes(middleman))throw Error('Ticket must have two registered traders and an assigned middleman.');
    res.json({traders,middleman});
  }));
  router.post('/api/draft',express.json({limit:'6mb'}),wrap(async(req,res)=>{
    const d=req.body??{};const id=proofId();const p=d.proof?parseProof(d.proof):null;
    if(!p)throw Error('Attach a redacted proof image.');
    const result=await createDraft(req.guild,req.staff.user,{id,ticket:d.ticket,seller:d.seller,buyer:d.buyer,middleman:d.middleman,label:d.label,note:d.note,proof:p});
    let warning=null;try{await requestDraftFeedback(req.guild,await get(result.id));}catch{warning='Draft saved; use Request feedback after confirming the ticket is available.';}
    res.json({id,warning});
  }));
  router.post('/api/request',express.json({limit:'2kb'}),wrap(async(req,res)=>{await requestDraftFeedback(req.guild,await get(String(req.body?.id??'')));res.json({ok:true});}));
  router.get('/api/proof/:id',wrap(async(req,res)=>{
    if(!/^\d{17,20}$/.test(req.params.id))return fail(res,400,'Invalid trade ID.');
    const r=await get(req.params.id,true);if(!r.proof||!['png','jpg','webp'].includes(r.proof_ext)||['withdrawn','rejected'].includes(r.status))return fail(res,404,'Proof unavailable.');
    req.staff.viewed.set(r.id,r.proof_hash);res.type(r.proof_ext==='jpg'?'image/jpeg':`image/${r.proof_ext}`).send(r.proof);
  }));
  router.post('/api/approve',express.json({limit:'2kb'}),wrap(async(req,res)=>{
    const id=String(req.body?.id??'');const r=await get(id);if(!independent(r,req.staff.user)||r.submitted_by===req.staff.user)throw Error('A separate reviewer who did not submit or participate must approve.');
    if(req.body?.confirmed!==true||r.status!=='ready'||!r.seller_feedback||!r.buyer_feedback||!r.proof_hash||req.staff.viewed.get(id)!==r.proof_hash)throw Error('Review the actual proof and both traders’ feedback first.');
    const result=await query(`UPDATE bg_trade_vouches SET status='approved',approved_by=$3,approved_at=now() WHERE guild_id=$1 AND id=$2 AND status='ready' AND seller_feedback IS NOT NULL AND buyer_feedback IS NOT NULL AND proof_hash=$4 AND proof IS NOT NULL`,[GUILD,id,req.staff.user,r.proof_hash]);if(result.rowCount!==1)throw Error('Record changed. Refresh and review again.');res.json({ok:true});
  }));
  router.post('/api/schedule',express.json({limit:'16kb'}),wrap(async(req,res)=>{
    const {ids,interval,delay,confirmed}=req.body??{};if(confirmed!==true)throw Error('Confirm the selected approved publications.');
    res.json(await scheduleApproved(req.guild,ids,interval,delay));
  }));
  router.post('/api/cancel',express.json({limit:'2kb'}),wrap(async(req,res)=>{
    const result=await query(`UPDATE bg_trade_vouches SET status='approved',publish_at=NULL,channel_id=NULL WHERE guild_id=$1 AND id=$2 AND status='queued'`,[GUILD,String(req.body?.id??'')]);if(result.rowCount!==1)throw Error('Only a queued trade can be cancelled.');res.json({ok:true});
  }));
  router.use((req,res)=>fail(res,404,'Not found.'));
  router.use((err,req,res,next)=>{if(res.headersSent)return next(err);fail(res,err.status===413?413:400,'Invalid request or upload too large.');});
  app.use('/vouch-dashboard',router);
}
