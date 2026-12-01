import { verifyAccessAssertion, createApplicationSession, requireApplicationUser, revokeApplicationSession } from "./auth.js";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
async function sha(value) { return b64url(await crypto.subtle.digest("SHA-256", enc.encode(value))); }
function safeName(s) { return String(s || "meeting-audio").replace(/[^a-zA-Z0-9._ -]/g,"_").replace(/\s+/g," ").slice(0,140) || "meeting-audio"; }
function cleanTitle(s) { return String(s || "Untitled Meeting").replace(/[\\/:*?"<>|#%{}~&]/g,"_").trim().slice(0,120) || "Untitled Meeting"; }
function randomToken() { const a = new Uint8Array(32); crypto.getRandomValues(a); return b64url(a); }
const LIMITS={d1Bytes:4.8*1024**3,r2Bytes:9*1024**3,r2A:700000,r2B:7000000,workerDaily:90000,snapshotMaxAge:6*60*60*1000};
function monthKey(){return new Date().toISOString().slice(0,7);}
function dayKey(){return new Date().toISOString().slice(0,10);}
async function reserveCounter(env,meter,limit,period=monthKey(),amount=1){
 const row=await env.DB.prepare("INSERT INTO quota_counters(period_key,meter,used,updated_at) VALUES(?,?,?,?) ON CONFLICT(period_key,meter) DO UPDATE SET used=used+excluded.used,updated_at=excluded.updated_at WHERE quota_counters.used+excluded.used<=? RETURNING used")
 .bind(period,meter,amount,Date.now(),limit).first();
 return row?Number(row.used):null;
}
async function freeTierGate(env,{classA=0,classB=0,storageBytes=0,d1Bytes=0,d1Reason="application write",workerRequest=false}={}){
 const now=Date.now();
 const snapshots=await env.DB.prepare("SELECT resource,observed_bytes,observed_at,healthy FROM quota_snapshots WHERE resource IN ('d1_account','r2_bucket')").all();
 const by=Object.fromEntries((snapshots.results||[]).map(x=>[x.resource,x]));
 for(const key of ['d1_account','r2_bucket']){
  const s=by[key]; if(!s||!s.healthy||now-Number(s.observed_at)>LIMITS.snapshotMaxAge)
   return {ok:false,status:503,code:'FREE_TIER_MONITOR_UNAVAILABLE',message:'Monthly free usage monitor is unavailable or stale. New uploads and processing are paused to prevent paid usage. Existing meeting records remain available where service limits permit.'};
 }
 const pending=await env.DB.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM quota_object_reservations WHERE state='reserved'").first();
 const pendingBytes=Number(pending?.n||0);
 const d1Pending=await env.DB.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM quota_d1_reservations WHERE state='reserved'").first();
 const d1PendingBytes=Number(d1Pending?.n||0);
 if(Number(by.d1_account.observed_bytes)+d1PendingBytes+d1Bytes>=LIMITS.d1Bytes)
  return {ok:false,status:429,code:'D1_FREE_STORAGE_LIMIT',message:'D1 storage safety limit reached. New registrations, uploads and processing submissions are paused. Existing records remain available in read-only mode.'};
 if(Number(by.r2_bucket.observed_bytes)+pendingBytes+storageBytes>=LIMITS.r2Bytes)
  return {ok:false,status:429,code:'R2_FREE_STORAGE_LIMIT',message:'R2 free storage safety limit reached. New uploads and processing submissions are paused to prevent paid usage.'};
 if(await reserveCounter(env,'d1_rows_read',4500000,dayKey(),3)===null)
  return {ok:false,status:429,code:'D1_DAILY_READ_LIMIT',message:'D1 daily free read limit reached. New uploads and processing submissions are paused until the daily reset.'};
 if(await reserveCounter(env,'d1_rows_written',90000,dayKey(),5)===null)
  return {ok:false,status:429,code:'D1_DAILY_WRITE_LIMIT',message:'D1 daily free write limit reached. New uploads and processing submissions are paused until the daily reset.'};
 if(workerRequest && await reserveCounter(env,'worker_requests',LIMITS.workerDaily,dayKey())===null)
  return {ok:false,status:429,code:'WORKERS_FREE_DAILY_LIMIT',message:'Monthly free usage limit reached. New uploads and processing submissions have been paused to prevent paid usage. Existing meeting records remain available where service limits permit.'};
 if(classA && await reserveCounter(env,'r2_class_a',LIMITS.r2A,monthKey(),classA)===null)
  return {ok:false,status:429,code:'R2_CLASS_A_LIMIT',message:'Monthly free usage limit reached. New uploads and processing submissions have been paused to prevent paid usage. Existing meeting records remain available where service limits permit.'};
 if(classB && await reserveCounter(env,'r2_class_b',LIMITS.r2B,monthKey(),classB)===null)
  return {ok:false,status:429,code:'R2_CLASS_B_LIMIT',message:'Monthly free usage limit reached. New uploads and processing submissions have been paused to prevent paid usage. Existing meeting records remain available where service limits permit.'};
 if(d1Bytes>0) await env.DB.prepare("INSERT INTO quota_d1_reservations(reservation_id,reserved_bytes,created_at,reason,state) VALUES(?,?,?,?, 'reserved')").bind(crypto.randomUUID(),d1Bytes,Date.now(),d1Reason).run();
 return {ok:true};
}
async function refreshAccountUsage(env){
 const stamp=Date.now();
 try{
  if(!env.CF_ACCOUNT_API_TOKEN||!env.CF_ACCOUNT_ID) throw new Error('Account usage API token is not configured.');
  const r=await fetch('https://api.cloudflare.com/client/v4/accounts/'+env.CF_ACCOUNT_ID+'/d1/database?per_page=100',{headers:{authorization:'Bearer '+env.CF_ACCOUNT_API_TOKEN}});
  if(!r.ok) throw new Error('Account-wide D1 usage API returned HTTP '+r.status);
  const d=await r.json(); if(!d.success) throw new Error('Account-wide D1 usage API returned an error.');
  const dbs=d.result||[]; if(!dbs.length) throw new Error('D1 database inventory is empty.');
  const total=dbs.reduce((n,x)=>n+Number(x.file_size||0),0);
  await env.DB.prepare("INSERT INTO quota_snapshots(resource,observed_bytes,observed_at,healthy,detail) VALUES('d1_account',?,?,1,?) ON CONFLICT(resource) DO UPDATE SET observed_bytes=excluded.observed_bytes,observed_at=excluded.observed_at,healthy=1,detail=excluded.detail")
   .bind(total,stamp,JSON.stringify({databases:dbs.length})).run();
 }catch(e){
  await env.DB.prepare("INSERT INTO quota_snapshots(resource,observed_bytes,observed_at,healthy,detail) VALUES('d1_account',0,?,0,?) ON CONFLICT(resource) DO UPDATE SET observed_at=excluded.observed_at,healthy=0,detail=excluded.detail").bind(stamp,String(e.message||e).slice(0,300)).run();
 }
 try{
  let cursor,bytes=0;
  do{
   const gate=await reserveCounter(env,'r2_class_a',LIMITS.r2A,monthKey());
   if(gate===null) throw new Error('R2 Class A safety ceiling reached during storage measurement.');
   const page=await env.BUCKET.list({limit:1000,cursor});
   for(const o of page.objects||[]) bytes+=Number(o.size||0);
   cursor=page.truncated?page.cursor:undefined;
  }while(cursor);
  await env.DB.prepare("INSERT INTO quota_snapshots(resource,observed_bytes,observed_at,healthy,detail) VALUES('r2_bucket',?,?,1,'bucket inventory') ON CONFLICT(resource) DO UPDATE SET observed_bytes=excluded.observed_bytes,observed_at=excluded.observed_at,healthy=1,detail=excluded.detail")
   .bind(bytes,stamp).run();
  await env.DB.prepare("UPDATE quota_object_reservations SET state='accounted' WHERE state='reserved'").run();
 }catch(e){
  await env.DB.prepare("INSERT INTO quota_snapshots(resource,observed_bytes,observed_at,healthy,detail) VALUES('r2_bucket',0,?,0,?) ON CONFLICT(resource) DO UPDATE SET observed_at=excluded.observed_at,healthy=0,detail=excluded.detail").bind(stamp,String(e.message||e).slice(0,300)).run();
 }
}
function sameOrigin(request) { const origin=request.headers.get("origin"); return !origin || origin===new URL(request.url).origin; }
function originDenied(request) { return !sameOrigin(request) ? json({error:"Cross-origin request blocked."},403) : null; }
function appPage() {
 const content = `<h1>Meeting MoM</h1><p id="who">Checking your secure session…</p><section><h2>Your meetings</h2><button id="refresh">Refresh meetings</button><div id="meetings"></div></section><section><h2>Share a recording for processing</h2><form id="share"><label>Meeting title</label><input name="title" maxlength="120" required><label>Link validity (hours)</label><input name="ttl" type="number" min="1" max="168" value="24"><label>Maximum file size (MB)</label><input name="size" type="number" min="1" max="90" value="90"><button>Create guest upload link</button></form><p id="shareout"></p></section><section><h2>Link an earlier meeting</h2><p>A link is a reference only. It does not authorize Meeting MoM to read a private drive file.</p><form id="external"><label>Meeting title</label><input name="title" required maxlength="120"><label>External share URL</label><input name="url" type="url" required><label>Provider</label><input name="provider" placeholder="Google Drive / OneDrive / Dropbox"><label>Meeting date</label><input name="date" type="date"><label>Compact action history (JSON, optional)</label><textarea name="snapshot" rows="4" placeholder='[{"action_id":"A1","action":"Confirm supplier quote","owner":"Name","status":"open","evidence_note":""}]'></textarea><button>Save external reference</button></form><p id="extout"></p></section><section><h2>Export all my data</h2><button id="export">Download export manifest and available files</button><small>Files download separately; external Drive or other links remain in their original storage.</small><p id="exportout"></p></section><button id="logout">Sign out</button>`;
 const script = `async function api(path,opts={}){const r=await fetch(path,{credentials:'same-origin',...opts});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Request failed');return d;}async function load(){let m;try{m=await api('/api/session/me');}catch(e){m=await api('/api/session/login',{method:'POST'});}document.getElementById('who').textContent='Signed in as '+m.user.email;const d=await api('/api/meetings');const root=document.getElementById('meetings');root.replaceChildren();if(!d.meetings.length){root.textContent='No meetings yet. Create a guest upload link below to add your first recording.';return;}for(const x of d.meetings){const el=document.createElement('article');const h=document.createElement('h3');h.textContent=x.title+' — '+(x.meeting_date||'date not set');const p=document.createElement('p');const s=x.processing_status;p.textContent=s?(String(s.stage||s.status||'PROCESSING').replaceAll('_',' ')+' · '+String(s.progress_percent??0)+'% · '+String(s.message||'')):('Storage: '+x.storage_kind+' · '+(x.storage_kind==='external_reference'?'External link only':'Status will appear when processing starts'));const b=document.createElement('button');b.textContent='Download meeting manifest';b.onclick=()=>location.href='/api/export/'+encodeURIComponent(x.meeting_id)+'/manifest';el.append(h,p,b);root.append(el);}}document.getElementById('refresh').onclick=()=>load().catch(e=>alert(e.message));load().catch(e=>{document.getElementById('who').textContent='Authentication required. Open this app through your organisation’s Cloudflare Access sign-in, then reload.';});document.getElementById('share').onsubmit=async e=>{e.preventDefault();const f=e.target,o=document.getElementById('shareout');try{const d=await api('/api/share-links',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,ttl_hours:+f.elements.ttl.value,max_upload_bytes:+f.elements.size.value*1048576})});const a=document.createElement('a');a.href=d.url;a.textContent=location.origin+d.url;o.replaceChildren(a);}catch(x){o.textContent=x.message;}};document.getElementById('external').onsubmit=async e=>{e.preventDefault();const f=e.target,o=document.getElementById('extout');try{const snapshot=f.elements.snapshot.value.trim()?JSON.parse(f.elements.snapshot.value):{};const d=await api('/api/external-references',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,url:f.elements.url.value,provider:f.elements.provider.value,meeting_date:f.elements.date.value,continuity_snapshot:snapshot})});o.textContent='External reference saved: '+d.meeting_id;f.reset();await load();}catch(x){o.textContent=x.message;}};document.getElementById('export').onclick=async()=>{const o=document.getElementById('exportout');try{const d=await api('/api/export-all/manifest');const blob=new Blob([JSON.stringify(d,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='meeting-mom-export-manifest.json';a.click();let n=0;for(const x of d.artifacts){if(!x.download_url)continue;const r=await fetch(x.download_url,{credentials:'same-origin'});if(!r.ok)continue;const b=await r.blob();const u=URL.createObjectURL(b),link=document.createElement('a');link.href=u;link.download=x.display_name||('artifact-'+x.artifact_id);link.click();URL.revokeObjectURL(u);n++;}o.textContent='Export manifest downloaded. Started '+n+' separate file download(s). External references are not copied; open them from their original provider.';}catch(e){o.textContent=e.message;}};document.getElementById('logout').onclick=async()=>{await api('/api/session/logout',{method:'POST'});location.reload();};`;
 return html(page("Meeting MoM",content,script));
}
function page(title, content, script = "") { return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{color-scheme:dark;font:16px/1.5 Inter,ui-sans-serif,system-ui}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#1e3a5f 0,#0b1220 55%);color:#eef2ff;min-height:100vh;padding:32px 16px}.card{width:min(100%,900px);margin:0 auto;background:#111d30;border:1px solid #30445f;border-radius:22px;padding:clamp(20px,4vw,36px);box-shadow:0 24px 80px #0007}h1{font-size:clamp(1.6rem,4vw,2.2rem);margin:0 0 8px;letter-spacing:-.03em}h2{font-size:1.1rem;margin:28px 0 12px}h3{font-size:1rem;margin:0 0 8px}p{color:#bdcbe0;line-height:1.55}section{margin-top:22px;padding:18px;background:#17263b;border:1px solid #2b405d;border-radius:16px}#meetings article{padding:16px;margin:12px 0;background:#0f1a2b;border:1px solid #30445f;border-radius:12px}label{display:block;margin:16px 0 6px;color:#d9e2f1}input,textarea,button{font:inherit;width:100%;border-radius:10px;padding:12px;border:1px solid #53637d;background:#0b1525;color:#eef2ff}button{margin-top:16px;background:#2563eb;border:0;font-weight:650;cursor:pointer;transition:filter .15s}button:hover{filter:brightness(1.15)}button:disabled{opacity:.5}small{display:block;color:#aab8cc;margin-top:8px}.status{margin-top:16px;white-space:pre-wrap;color:#9ed5b0}.bar{height:8px;background:#34445e;border-radius:8px;overflow:hidden;margin-top:12px}.bar>i{display:block;height:100%;width:0;background:#60a5fa;transition:width .2s}a{color:#93c5fd;overflow-wrap:anywhere}textarea{resize:vertical}
</style><main class="card">${content}</main><script>${script}</script></html>`; }
async function validateShare(env, token) {
  if (!token || token.length < 30) return null;
  const row = await env.DB.prepare("SELECT token_hash, expires_at, max_upload_bytes, max_uses, used_count, disabled FROM share_links WHERE token_hash = ?").bind(await sha(token)).first();
  if (!row || row.disabled || Date.now() > row.expires_at || row.used_count >= row.max_uses) return null;
  return row;
}
async function dispatch(env, payload) {
  const response = await fetch("https://api.github.com/repos/" + (env.GITHUB_REPOSITORY || "RamakrishnaSemaladhari/meeting-mom-online") + "/dispatches", {
    method:"POST", headers:{ "authorization":"Bearer " + env.GITHUB_TOKEN, "accept":"application/vnd.github+json", "content-type":"application/json", "x-github-api-version":"2022-11-28", "user-agent":"meeting-mom-r2-gateway" },
    body:JSON.stringify({event_type:"meeting-ready",client_payload:payload})
  });
  if (response.status !== 204) throw new Error("GitHub dispatch failed with HTTP " + response.status + ": " + (await response.text()).slice(0,300));
}
function uploadPage(token) {
  const content = `<h1>Meeting MoM — Secure Upload</h1><p>This private upload link is intended for one meeting recording. The file is transferred directly to private object storage.</p>
<form id="f"><label>Meeting title</label><input name="title" maxlength="120" required placeholder="Meeting title"><label>Meeting date</label><input name="date" type="date"><label>Start time</label><input name="start_time" type="time"><label>End time</label><input name="end_time" type="time"><label>Venue / mode</label><input name="venue" maxlength="200"><label>Agenda / notes</label><textarea name="agenda" rows="3" maxlength="5000"></textarea><label>Audio recording</label><input name="audio" type="file" accept="audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac,.mp4,.webm" required><small>Keep this page open until the upload is confirmed.</small><button id="go">Upload recording securely</button></form><div class="bar"><i id="bar"></i></div><div class="status" id="status" role="status"></div>`;
  const script = `const token=${JSON.stringify(token)};const f=document.getElementById('f'),btn=document.getElementById('go'),st=document.getElementById('status'),bar=document.getElementById('bar');f.addEventListener('submit',async e=>{e.preventDefault();const file=f.elements.audio.files[0];if(!file)return;btn.disabled=true;st.textContent='Preparing secure upload…';try{const meta={title:f.elements.title.value,date:f.elements.date.value,start_time:f.elements.start_time.value,end_time:f.elements.end_time.value,venue:f.elements.venue.value,agenda:f.elements.agenda.value};const ir=await fetch('/api/upload-intent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token,file_name:file.name,mime_type:file.type||'application/octet-stream',size:file.size,metadata:meta})});const intent=await ir.json();if(!ir.ok)throw new Error(intent.error||'Could not prepare upload');st.textContent='Uploading '+file.name+'…';const xhr=new XMLHttpRequest();await new Promise((resolve,reject)=>{xhr.open('PUT',intent.upload_url);xhr.setRequestHeader('authorization','Bearer '+token);xhr.setRequestHeader('content-type',file.type||'application/octet-stream');xhr.upload.onprogress=e=>{if(e.lengthComputable){const p=Math.round(e.loaded/e.total*100);bar.style.width=p+'%';st.textContent='Uploading recording… '+p+'%';}};xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve():reject(new Error('Upload failed: HTTP '+xhr.status));xhr.onerror=()=>reject(new Error('Network error during upload'));xhr.send(file);});st.textContent='Upload complete. Registering meeting for processing…';const cr=await fetch('/api/complete/'+encodeURIComponent(intent.upload_id),{method:'POST',headers:{authorization:'Bearer '+token}});const done=await cr.json();if(!cr.ok)throw new Error(done.error||'Could not register meeting');bar.style.width='100%';st.textContent='Recording received. Meeting processing has been queued. You can close this page.';}catch(err){st.textContent=err.message;btn.disabled=false;}});`;
  return html(page("Secure Meeting Upload",content,script));
}
function adminPage() {
  const content = `<h1>Meeting MoM — Create Upload Link</h1><p>Administrator access is required. Create a time-limited link for a guest to upload one recording.</p><form id="f"><label>Admin token</label><input name="token" type="password" required autocomplete="off"><label>Meeting title (optional)</label><input name="title" maxlength="120" placeholder="Meeting title"><label>Link validity (hours)</label><input name="ttl" type="number" min="1" max="168" value="24"><label>Maximum audio size (MB)</label><input name="size" type="number" min="1" max="90" value="90"><button>Create secure upload link</button></form><div class="status" id="out"></div>`;
  const script = `document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const f=e.target,o=document.getElementById('out');o.textContent='Creating…';const r=await fetch('/api/share-links',{method:'POST',headers:{authorization:'Bearer '+f.elements.token.value,'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,ttl_hours:Number(f.elements.ttl.value),max_upload_bytes:Number(f.elements.size.value)*1024*1024})});const d=await r.json();if(!r.ok){o.textContent=d.error||'Failed';return;}const link=location.origin+d.url;o.innerHTML='Upload link created. Copy and share it:<br><a href="'+link+'">'+link+'</a><br>Expires: '+new Date(d.expires_at).toLocaleString();});`;
  return html(page("Meeting MoM Admin",content,script));
}
export default {
 async scheduled(controller,env,ctx) { ctx.waitUntil(refreshAccountUsage(env)); },
 async fetch(request, env) {
  const url = new URL(request.url), path = url.pathname;
  const guestRoute = path === "/health" || path.startsWith("/share/") || path === "/api/upload-intent" || path.startsWith("/api/upload/") || path.startsWith("/api/complete/") || path === "/internal/quota-reserve" || path === "/internal/index-artifacts";
  if (env.APP_MODE === "guest" && !guestRoute) return json({error:"Not found"},404);
  if (env.APP_MODE === "portal" && guestRoute) return json({error:"Not found"},404);
  try {
   if (request.method === "GET" && path === "/health") return json({ok:true,service:"meeting-mom-r2-gateway",storage:"r2"});
   if (request.method === "GET" && path === "/app") return appPage();
   if (request.method === "POST" && path === "/api/session/login") {
    const denied=originDenied(request); if(denied)return denied;
    let identity, session;
    try { identity = await verifyAccessAssertion(request, env); }
    catch (e) {
      if (String(e.message) === "REGISTRATION_CAPACITY") return json({error:"Registrations are temporarily closed. We have reached the current free-plan capacity. Please check again later.",code:"REGISTRATION_CAPACITY"}, 403);
      return json({error:String(e.message || e)}, 401);
    }
    const q=await freeTierGate(env,{workerRequest:true,d1Bytes:4096,d1Reason:"user registration or session"}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    try { session = await createApplicationSession(env, identity); }
    catch (e) { if (String(e.message) === "REGISTRATION_CAPACITY") return json({error:"Registrations are temporarily closed. We have reached the current free-plan capacity. Please check again later.",code:"REGISTRATION_CAPACITY"},403); return json({error:String(e.message||e)},401); }
    return new Response(JSON.stringify({ok:true,user:{user_id:session.user_id,email:identity.email,display_name:identity.name},expires_at:session.expires_at}), {
      status:200, headers:{...JSON_HEADERS,"set-cookie":"mom_session="+encodeURIComponent(session.session)+"; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000"}
    });
   }
   if (request.method === "GET" && path === "/api/session/me") {
    try { const user = await requireApplicationUser(request, env); return json({ok:true,user:{user_id:user.user_id,email:user.email,display_name:user.display_name}}); }
    catch (e) { return json({error:"Authentication required.",code:"AUTH_REQUIRED"},401); }
   }
   if (request.method === "POST" && path === "/api/session/logout") {
    const denied=originDenied(request); if(denied)return denied;
    await revokeApplicationSession(request, env);
    return new Response(JSON.stringify({ok:true}), {status:200,headers:{...JSON_HEADERS,"set-cookie":"mom_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"}});
   }
   if (request.method === "GET" && path === "/api/meetings") {
    let user; try { user=await requireApplicationUser(request,env); } catch { return json({error:"Authentication required."},401); }
    const rows=await env.DB.prepare("SELECT meeting_id,title,meeting_date,created_at,storage_kind,storage_prefix FROM meeting_records WHERE owner_user_id=? AND deleted_at IS NULL ORDER BY meeting_date DESC,created_at DESC").bind(user.user_id).all();
    const meetings=await Promise.all((rows.results||[]).map(async x=>{let processing_status=null;if(x.storage_kind==="managed_r2"&&x.storage_prefix){try{const o=await env.BUCKET.get(x.storage_prefix+"PROCESSING_STATUS.json");if(o)processing_status=await o.json();}catch{processing_status={status:"UNKNOWN",message:"Processing status is temporarily unavailable."};}}return {...x,processing_status};}));
    return json({ok:true,meetings});
   }
   if (request.method === "GET" && path === "/api/export-all/manifest") {
    let user; try { user = await requireApplicationUser(request, env); } catch { return json({error:"Authentication required.",code:"AUTH_REQUIRED"},401); }
    const meetings = await env.DB.prepare("SELECT meeting_id,title,meeting_date,created_at,storage_kind FROM meeting_records WHERE owner_user_id=? AND deleted_at IS NULL ORDER BY meeting_date DESC,created_at DESC").bind(user.user_id).all();
    const artifacts = await env.DB.prepare("SELECT artifact_id,meeting_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,external_url,external_file_id,created_at FROM meeting_artifacts WHERE owner_user_id=? ORDER BY created_at").bind(user.user_id).all();
    return json({ok:true,manifest_version:1,exported_at:new Date().toISOString(),meetings:meetings.results||[],artifacts:(artifacts.results||[]).map(a=>({...a,download_url:a.storage_kind==="managed_r2"?"/api/export-artifact/"+encodeURIComponent(a.artifact_id):null})),note:"External files are references only and remain in their original storage. Downloadable managed files are served individually; this manifest does not create a ZIP archive."});
   }
   if (request.method === "GET" && path.startsWith("/api/export/") && path.endsWith("/manifest")) {
    let user; try { user = await requireApplicationUser(request, env); } catch { return json({error:"Authentication required.",code:"AUTH_REQUIRED"},401); }
    const meetingId = path.slice("/api/export/".length, -"/manifest".length).replace(/\/$/,"");
    const meeting = await env.DB.prepare("SELECT meeting_id,title,meeting_date,created_at,storage_kind FROM meeting_records WHERE meeting_id=? AND owner_user_id=? AND deleted_at IS NULL").bind(meetingId,user.user_id).first();
    if (!meeting) return json({error:"Meeting not found."},404);
    const artifacts = await env.DB.prepare("SELECT artifact_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,external_url,external_file_id,created_at FROM meeting_artifacts WHERE meeting_id=? AND owner_user_id=? ORDER BY created_at").bind(meetingId,user.user_id).all();
    return json({ok:true,manifest_version:1,meeting,artifacts:(artifacts.results||[]).map(a=>({...a,download_url:a.storage_kind==="managed_r2"?"/api/export-artifact/"+encodeURIComponent(a.artifact_id):null})),note:"Only artifacts listed here are included. External references remain in their original storage."});
   }
   if (request.method === "GET" && path.startsWith("/api/export-artifact/")) {
    let user; try { user = await requireApplicationUser(request, env); } catch { return json({error:"Authentication required.",code:"AUTH_REQUIRED"},401); }
    const q=await freeTierGate(env,{workerRequest:true,classB:1}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const artifactId = path.slice("/api/export-artifact/".length);
    const artifact = await env.DB.prepare("SELECT artifact_id,display_name,mime_type,storage_kind,object_key FROM meeting_artifacts WHERE artifact_id=? AND owner_user_id=?").bind(artifactId,user.user_id).first();
    if (!artifact) return json({error:"Artifact not found."},404);
    if (artifact.storage_kind === "external_reference") return json({error:"This artifact is stored externally. Open its linked source instead.",external:true},409);
    if (artifact.storage_kind !== "managed_r2" || !artifact.object_key) return json({error:"This artifact is not available in managed R2 storage."},404);
    const object = await env.BUCKET.get(artifact.object_key);
    if (!object) return json({error:"Stored artifact is missing."},404);
    const safe = String(artifact.display_name||"download").replace(/[^a-zA-Z0-9._ -]/g,"_").slice(0,140);
    return new Response(object.body,{status:200,headers:{"content-type":artifact.mime_type||"application/octet-stream","content-length":String(object.size),"content-disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(safe),"cache-control":"no-store","x-content-type-options":"nosniff"}});
   }
   if (request.method === "POST" && path === "/api/external-references") {
    const denied=originDenied(request); if(denied)return denied;
    let user; try { user = await requireApplicationUser(request, env); } catch { return json({error:"Authentication required.",code:"AUTH_REQUIRED"},401); }
    const q=await freeTierGate(env,{workerRequest:true}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const body = await request.json();
    let parsed; try { parsed = new URL(String(body.url||"")); } catch { return json({error:"A valid external file URL is required."},400); }
    if (!["https:","http:"].includes(parsed.protocol) || parsed.username || parsed.password) return json({error:"Only ordinary HTTP(S) share links are accepted."},400);
    const snapshot = body.continuity_snapshot || {};
    const snapshotText = JSON.stringify(snapshot);
    if (enc.encode(snapshotText).length > 65536) return json({error:"Continuity snapshot exceeds the 64 KiB limit."},413);
    const title = cleanTitle(body.title);
    const meetingId = "external_"+crypto.randomUUID();
    const referenceId = crypto.randomUUID(), now = Date.now();
    await env.DB.prepare("INSERT INTO meeting_records (meeting_id,owner_user_id,title,meeting_date,created_at,storage_kind,external_reference_id,continuity_snapshot_json) VALUES (?,?,?,?,?,'external_reference',?,?)")
      .bind(meetingId,user.user_id,title,String(body.meeting_date||"").slice(0,10),now,referenceId,snapshotText).run();
    const provider = String(body.provider||"user_supplied").slice(0,40);
    const externalFileId = String(body.external_file_id||"").slice(0,512);
    const mimeType = String(body.mime_type||"").slice(0,120);
    const byteSize = Number(body.byte_size)||null;
    await env.DB.prepare("INSERT INTO external_meeting_references (reference_id,owner_user_id,provider,external_url,external_file_id,display_name,mime_type,byte_size,linked_meeting_id,continuity_snapshot_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(referenceId,user.user_id,provider,parsed.toString(),externalFileId,title,mimeType,byteSize,meetingId,snapshotText,now).run();
    await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,external_url,external_file_id,created_at) VALUES (?,?,?,?,?,?,?,'external_reference',?,?,?)")
      .bind(crypto.randomUUID(),meetingId,user.user_id,String(body.artifact_kind||"external_meeting_file").slice(0,60),title,mimeType,byteSize,parsed.toString(),externalFileId,now).run();
    return json({ok:true,meeting_id:meetingId,reference_id:referenceId,storage:"external_reference",copied_to_r2:false},201);
   }

   if (request.method === "POST" && path === "/internal/quota-reserve") {
    const auth=request.headers.get("authorization")||"";
    if(!env.PROCESSOR_TOKEN || auth !== "Bearer "+env.PROCESSOR_TOKEN) return json({error:"Unauthorized"},401);
    const body=await request.json(),a=Math.max(0,Math.min(100,Number(body.class_a)||0)),b=Math.max(0,Math.min(100,Number(body.class_b)||0));
    const q=await freeTierGate(env,{classA:a,classB:b,workerRequest:true});
    return q.ok?json({ok:true}):json({ok:false,error:q.message,code:q.code},q.status);
   }
   if (request.method === "POST" && path === "/internal/index-artifacts") {
    const auth=request.headers.get("authorization")||"";
    if(!env.PROCESSOR_TOKEN || auth !== "Bearer "+env.PROCESSOR_TOKEN) return json({error:"Unauthorized"},401);
    const body=await request.json(), meetingId=String(body.meeting_id||""), artifacts=Array.isArray(body.artifacts)?body.artifacts:[];
    const q=await freeTierGate(env,{workerRequest:true,d1Bytes:Math.min(10*1024*1024,artifacts.length*1024),d1Reason:"processor artifact index"}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    if(!meetingId || artifacts.length>10000) return json({error:"Invalid artifact index payload."},400);
    const meeting=await env.DB.prepare("SELECT owner_user_id,storage_prefix FROM meeting_records WHERE meeting_id=? AND storage_kind='managed_r2' AND deleted_at IS NULL").bind(meetingId).first();
    if(!meeting) return json({error:"Managed meeting not found."},404);
    let indexed=0;
    for(const a of artifacts){
      const key=String(a.object_key||"");
      if(!key.startsWith(meeting.storage_prefix||("meetings/"+meetingId+"/")) || key.includes("..") || key.startsWith("/")) return json({error:"Artifact key is outside the meeting prefix."},400);
      const name=String(a.display_name||key.split("/").pop()).slice(0,180), mime=String(a.mime_type||"application/octet-stream").slice(0,120);
      const kind=name.toLowerCase().includes("transcript")?"transcript":name.toLowerCase().includes("translation")?"translation":name.toLowerCase().includes("evidence")?"ai_evidence":name.toLowerCase().includes("summary")?"summary":name.toLowerCase().includes("mom")||name.toLowerCase().endsWith(".docx")?"meeting_minutes":name.toLowerCase().includes("status")?"processing_status":name.toLowerCase().includes("metadata")?"meeting_metadata":name.toLowerCase().includes("audio")||/\\.(mp3|m4a|wav|aac|ogg|flac|mp4|webm)$/i.test(name)?"original_audio":"processor_output";
      await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,object_key,created_at) VALUES (?,?,?,?,?,?,?,'managed_r2',?,?) ON CONFLICT(object_key) DO UPDATE SET artifact_kind=excluded.artifact_kind,display_name=excluded.display_name,mime_type=excluded.mime_type,byte_size=excluded.byte_size WHERE meeting_artifacts.meeting_id=excluded.meeting_id AND meeting_artifacts.owner_user_id=excluded.owner_user_id")
       .bind(crypto.randomUUID(),meetingId,meeting.owner_user_id,kind,name,mime,Number(a.byte_size)||0,key,Date.now()).run();
      indexed++;
    }
    return json({ok:true,indexed});
   }
   if (request.method === "GET" && path === "/admin") return html(adminPage());
   if (request.method === "POST" && path === "/api/share-links") {
    const auth = request.headers.get("authorization") || "";
    let ownerUserId=null;
    if (env.ADMIN_TOKEN && auth === "Bearer " + env.ADMIN_TOKEN) { ownerUserId=null; }
    else { try { const user=await requireApplicationUser(request,env); ownerUserId=user.user_id; } catch { return json({error:"Authentication required."},401); } }
    const denied=originDenied(request); if(denied)return denied;
    const guestBase=String(env.GUEST_UPLOAD_BASE_URL||"").replace(/\/$/,"");
    if(!guestBase) return json({error:"Guest upload service is not configured; no link was created."},503);
    const q=await freeTierGate(env,{workerRequest:true,d1Bytes:4096,d1Reason:"guest share link"}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const body = await request.json(), token = randomToken(), hash = await sha(token);
    const ttl = Math.min(168,Math.max(1,Number(body.ttl_hours)||24))*3600000, expires = Date.now()+ttl;
    const maxBytes = Math.min(90*1024*1024,Math.max(1,Number(body.max_upload_bytes)||90*1024*1024));
    await env.DB.prepare("INSERT INTO share_links (token_hash, created_at, expires_at, max_upload_bytes, max_uses, used_count, disabled, title, owner_user_id) VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?)").bind(hash,Date.now(),expires,maxBytes,cleanTitle(body.title),ownerUserId).run();
    return json({ok:true,url:guestBase+"/share/"+token,expires_at:expires,max_upload_bytes:maxBytes});
   }
   if (request.method === "GET" && path.startsWith("/share/")) {
    const token = path.slice(7), valid = await validateShare(env,token);
    return valid ? uploadPage(token) : html(page("Upload link unavailable","<h1>Upload link unavailable</h1><p>This link has expired, has already been used, or is invalid. Contact the meeting organiser for a new link.</p>"),410);
   }
   if (request.method === "POST" && path === "/api/upload-intent") {
    const body = await request.json(), token = String(body.token||""), valid = await validateShare(env,token);
    if (!valid) return json({error:"This upload link is invalid, expired or already used."},410);
    const size = Number(body.size)||0;
    if (size <= 0 || size > valid.max_upload_bytes) return json({error:"File size is empty or exceeds this link's upload limit."},413);
    const mime = String(body.mime_type||"").toLowerCase();
    const name = safeName(body.file_name);
    if (!(mime.startsWith("audio/") || /\.(mp3|m4a|wav|aac|ogg|flac|mp4|webm)$/i.test(name))) return json({error:"Please select an audio recording."},415);
    const q=await freeTierGate(env,{workerRequest:true,classA:1,storageBytes:size,d1Bytes:8192,d1Reason:"meeting upload intent"}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const id = crypto.randomUUID(), meetingId = new Date().toISOString().replace(/[-:]/g,"").replace(/\.\d{3}Z$/,"Z")+"_"+crypto.randomUUID().slice(0,8);
    const prefix = "meetings/"+meetingId+"/", key = prefix+"AUDIO/"+name;
    const metadata = {...(body.metadata||{}),meeting_id:meetingId,title:cleanTitle(body.metadata?.title),created_at:new Date().toISOString(),language_mode:"auto"};
    const shareOwner=await env.DB.prepare("SELECT owner_user_id FROM share_links WHERE token_hash=?").bind(await sha(token)).first();
    await env.DB.prepare("INSERT INTO upload_intents (id, token_hash, meeting_id, object_key, prefix, file_name, mime_type, size_bytes, metadata_json, created_at, state, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?)").bind(id,await sha(token),meetingId,key,prefix,name,mime,size,JSON.stringify(metadata),Date.now(),shareOwner?.owner_user_id||null).run();
    await env.DB.prepare("INSERT INTO quota_object_reservations(object_key,meeting_id,reserved_bytes,created_at,state) VALUES(?,?,?,?, 'reserved')").bind(key,meetingId,size,Date.now()).run();
    return json({ok:true,upload_id:id,upload_url:"/api/upload/"+id});
   }
   if (request.method === "PUT" && path.startsWith("/api/upload/")) {
    const id = path.slice(11), token = (request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""), hash = await sha(token);
    const row = await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    const valid = await validateShare(env,token);
    if (!row || row.state !== "created" || !valid) return json({error:"Upload authorization expired or invalid."},403);
    const q=await freeTierGate(env,{workerRequest:true,classA:1}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const type = request.headers.get("content-type") || row.mime_type;
    if (Number(request.headers.get("content-length")||row.size_bytes) !== row.size_bytes) return json({error:"Upload size does not match the declared size."},400);
    await env.BUCKET.put(row.object_key,request.body,{httpMetadata:{contentType:type},customMetadata:{meeting_id:row.meeting_id,upload_intent_id:id}});
    await env.DB.prepare("UPDATE upload_intents SET state='uploaded' WHERE id=?").bind(id).run();
    return json({ok:true,uploaded:true});
   }
   if (request.method === "POST" && path.startsWith("/api/complete/")) {
    const id=path.slice(14), token=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""), hash=await sha(token);
    const row=await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    const valid=await validateShare(env,token);
    if(!row || row.state!=="uploaded" || !valid) return json({error:"Upload is incomplete or the link is no longer valid."},403);
    const q=await freeTierGate(env,{workerRequest:true,classA:2,classB:1,d1Bytes:8192,d1Reason:"meeting completion"}); if(!q.ok)return json({error:q.message,code:q.code},q.status);
    const obj=await env.BUCKET.head(row.object_key);
    if(!obj || obj.size!==row.size_bytes) return json({error:"Stored audio verification failed."},409);
    const metadataKey=row.prefix+"meeting_metadata.json";
    await env.BUCKET.put(metadataKey,row.metadata_json,{httpMetadata:{contentType:"application/json; charset=utf-8"}});
    const statusKey=row.prefix+"PROCESSING_STATUS.json";
    await env.BUCKET.put(statusKey,JSON.stringify({meeting_id:row.meeting_id,status:"QUEUED",stage:"QUEUED",progress_percent:0,message:"Audio received; waiting for processor",created_at:new Date().toISOString()},null,2),{httpMetadata:{contentType:"application/json"}});
    const payload={meeting_id:row.meeting_id,meeting_folder_id:row.prefix,audio_folder_id:row.prefix+"AUDIO/",audio_file_id:row.object_key,metadata_file_id:metadataKey,storage_backend:"r2"};
    await env.DB.prepare("UPDATE upload_intents SET state='queued' WHERE id=?").bind(id).run();
    await env.DB.prepare("UPDATE share_links SET used_count=used_count+1 WHERE token_hash=?").bind(hash).run();
    if(row.owner_user_id){
      const meta=JSON.parse(row.metadata_json||"{}"), now=Date.now();
      await env.DB.prepare("INSERT INTO meeting_records (meeting_id,owner_user_id,title,meeting_date,created_at,storage_kind,storage_prefix) VALUES (?,?,?,?,?,'managed_r2',?) ON CONFLICT(meeting_id) DO UPDATE SET title=excluded.title,meeting_date=excluded.meeting_date").bind(row.meeting_id,row.owner_user_id,cleanTitle(meta.title),String(meta.date||"").slice(0,10),now,row.prefix).run();
      const entries=[["original_audio",row.file_name,row.mime_type,row.size_bytes,row.object_key],["meeting_metadata","meeting_metadata.json","application/json",row.metadata_json.length,metadataKey],["processing_status","PROCESSING_STATUS.json","application/json",null,statusKey]];
      for(const [kind,name,mimeType,sizeBytes,key] of entries){await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,object_key,created_at) VALUES (?,?,?,?,?,?,?,'managed_r2',?,?) ON CONFLICT(object_key) DO UPDATE SET byte_size=excluded.byte_size WHERE meeting_artifacts.meeting_id=excluded.meeting_id AND meeting_artifacts.owner_user_id=excluded.owner_user_id").bind(crypto.randomUUID(),row.meeting_id,row.owner_user_id,kind,name,mimeType,sizeBytes,key,now).run();}
    }
    await dispatch(env,payload);
    return json({ok:true,status:"PROCESSING_QUEUED",meeting_id:row.meeting_id});
   }
   return json({error:"Not found"},404);
  } catch(err) { return json({error:String(err?.message||err)},500); }
 }
};
