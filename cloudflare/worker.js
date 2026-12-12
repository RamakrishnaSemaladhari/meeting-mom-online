import { verifyAccessAssertion, createApplicationSession, requireApplicationUser, revokeApplicationSession } from "./auth.js";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
function corsJson(request, env, data, status = 200) {
  const response = json(data, status);
  const origin = request.headers.get("origin");
  const allowedOrigins = [env.PORTAL_ORIGIN, "https://5checkmate.com", "https://meeting-mom-v2-staging.kingramakrishna.workers.dev"].filter(Boolean);
  if (env.APP_MODE !== "guest" || !allowedOrigins.includes(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
  headers.set("access-control-allow-headers", "authorization, content-type");
  headers.set("access-control-max-age", "600");
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, headers });
}

const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' https://meeting-mom-v2-upload.kingramakrishna.workers.dev; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
async function sha(value) { return b64url(await crypto.subtle.digest("SHA-256", enc.encode(value))); }
function safeName(s) { return String(s || "meeting-audio").replace(/[^a-zA-Z0-9._ -]/g,"_").replace(/\s+/g," ").slice(0,140) || "meeting-audio"; }
function cleanTitle(s) { return String(s || "Untitled Meeting").replace(/[\\/:*?"<>|#%{}~&]/g,"_").trim().slice(0,120) || "Untitled Meeting"; }
function randomToken() { const a = new Uint8Array(32); crypto.getRandomValues(a); return b64url(a); }

function calendarB64(value){const raw=String(value||"").replace(/-/g,"+").replace(/_/g,"/");return Uint8Array.from(atob(raw+"=".repeat((4-raw.length%4)%4)),c=>c.charCodeAt(0));}
async function calendarCryptoKey(env){if(!env.CALENDAR_TOKEN_ENCRYPTION_KEY)throw new Error("Calendar token encryption is not configured.");const raw=calendarB64(env.CALENDAR_TOKEN_ENCRYPTION_KEY);if(raw.length!==32)throw new Error("CALENDAR_TOKEN_ENCRYPTION_KEY must be a base64url-encoded 32-byte key.");return crypto.subtle.importKey("raw",raw,{name:"AES-GCM"},false,["encrypt","decrypt"]);}
async function encryptCalendarToken(env,value){const iv=crypto.getRandomValues(new Uint8Array(12)),key=await calendarCryptoKey(env),cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,enc.encode(value));return {cipher:b64url(cipher),iv:b64url(iv)};}
async function calendarProviderProfile(provider,accessToken){const endpoint=provider==="google"?"https://www.googleapis.com/oauth2/v2/userinfo":"https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName";const r=await fetch(endpoint,{headers:{authorization:"Bearer "+accessToken}});if(!r.ok)throw new Error("Calendar provider profile lookup failed (HTTP "+r.status+").");const d=await r.json();return {id:String(d.id||""),email:String(d.email||d.mail||d.userPrincipalName||"").toLowerCase(),name:String(d.name||d.displayName||"")};}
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
 const content = `<div class="top"><div><div class="eyebrow">MEETING MOM · WORKSPACE</div><h1>Calendar & meetings</h1><p id="welcome">Your meetings, across work and personal calendars.</p><div class="actions"><button id="welcomeCreate" class="primary">Create meeting</button><button id="welcomeRecord" class="primary">Record meeting</button><button id="welcomeContinue" class="quiet">Continue previous meeting</button></div></div><button id="refresh" class="quiet">Refresh</button></div>
 <nav class="tabs"><button data-tab="calendar" class="active">Calendar</button><button data-tab="accounts">Accounts & sync</button><button data-tab="meetings">Meetings</button><button data-tab="recorder">Recorder</button><button data-tab="continuity">Files & continuity</button><button data-tab="settings">Settings</button></nav>
 <section id="calendarTab">
  <div class="toolbar"><button id="prev" class="quiet">‹</button><strong id="rangeLabel"></strong><button id="next" class="quiet">›</button><button id="today" class="quiet">Today</button><select id="view"><option value="month">Month</option><option value="week">Week</option><option value="15">15 days</option><option value="day">1 day</option><option value="half">Half day</option></select></div>
  <div class="summary"><div><b id="count">0</b><span>Meetings in view</span></div><div><b id="todayCount">0</b><span>Today</span></div><div><b id="sourceCount">0</b><span>Calendars</span></div></div><div class="summary"><div><b id="totalMeetings">0</b><span>Total meetings</span></div><div><b id="upcomingMeetings">0</b><span>Upcoming calendar meetings</span></div><div><b id="completedMeetings">0</b><span>Recorded / processed in app</span></div></div>
  <div id="calendar" class="calendar"></div>
  <div class="actions"><button id="newMeeting" class="secondary">+ New meeting</button><button id="sync" class="secondary">Sync calendar</button><button id="simulate" class="quiet">Run test simulation</button></div>
  <p class="hint" id="syncStatus">Connect Google or Microsoft in Accounts & sync. Calendar changes are saved to your Meeting MoM account.</p>
 </section>
 <section id="accountsTab" hidden><h2>Calendar sources & availability</h2><p class="hint">Connect multiple work and personal calendars under this one Meeting MoM account. The combined view is intended to show commitments, overlapping meetings and availability across providers. Each source retains its own identity and classification.</p><div class="account"><div><b>Microsoft 365 / Outlook calendars</b><p>Delegated read-only calendar access</p><small id="workState">Not connected · Entra app registration required</small></div><button class="secondary" disabled title="Requires Microsoft Entra configuration">Connect</button></div><div class="account"><div><b>Personal Microsoft calendars</b><p>Personal Microsoft calendar</p><small id="personalState">Not connected · Entra app registration required</small></div><button class="secondary" disabled title="Requires Microsoft Entra configuration">Connect</button></div><div class="account"><div><b>Google Calendar / Google Workspace</b><p>Connect securely using your Google account. Read-only calendar access.</p><small>Secure Google account authorisation</small></div><button class="secondary" id="connectGoogleProvider">Connect Google</button></div><div class="account"><div><b>Microsoft 365 / Outlook</b><p>Connect personal or company Microsoft calendars.</p><small>Automatic updates after authorisation</small></div><button class="secondary" id="connectMicrosoftProvider">Connect Microsoft</button></div><div class="account"><div><b>Other calendar providers</b><p>Additional calendar providers can be added after their secure connection flow is configured.</p><small>Custom-domain email may use Google Workspace or Microsoft 365 underneath.</small></div></div><div class="actions"><button id="sync2" class="primary">Sync selected calendars</button><button id="disconnect" class="quiet">Clear imported calendar data</button></div></section>
 <section id="meetingsTab" hidden><h2>Meeting status dashboard</h2><p class="hint">Track every managed meeting, monitor its processing stages and download available files.</p><div id="meetingList"></div><section id="meetingDetails" class="managed-detail" hidden></section></section>
 <section id="recorderTab" hidden><h2>Meeting recorder</h2><p class="hint">Recording starts only after you press START RECORDING. Microphone access is requested by that action; calendar sync never activates the microphone.</p>
  <div class="account"><div><b id="recState">Ready · Not recording</b><small id="localState">Local copy not started</small><small id="onlineState">Online copy: not connected</small></div><button id="folderBtn" class="secondary">Choose recording folder</button></div>
  <div class="actions"><button id="startRecording" class="primary">RECORD</button><button id="pauseRecording" class="secondary" disabled>PAUSE</button><button id="resumeRecording" class="secondary" disabled>RESUME</button><button id="stopRecording" class="secondary" disabled>STOP</button><button id="downloadRecording" class="quiet" disabled>Download</button><button id="uploadRecording" class="primary" disabled>Upload to Meeting MoM</button></div>
  <label>Meeting date<input id="recordingDate" type="date" required></label><label>Meeting type<select id="recordingType" required><option value="">Select meeting type (required)</option><option>General Discussion</option><option>Personal Meeting</option><option>Family Meeting</option><option>Daily Office Meeting</option><option>Weekly Review</option><option>Monthly Review</option><option>Sales Review</option><option>Management Review</option><option>Strategy Meeting</option><option>Classroom Lecture</option><option>Online Class</option><option>Training Session</option><option>Workshop</option><option>Seminar</option><option>Project Kick-off</option><option>Daily Stand-up</option><option>Sprint Planning</option><option>Sprint Review</option><option>Retrospective</option><option>Status Review</option><option>Risk Review</option><option>Job Interview</option><option>Performance Review</option><option>Appraisal</option><option>Client Discussion</option><option>Consultation</option><option>Research Discussion</option><option>Brainstorming</option><option>Site Visit Notes</option><option>Daily Operations</option><option>Team Handover</option><option>Incident Review</option><option>Compliance Review</option><option>Vendor Meeting</option></select></label><label>Recording title<input id="recordingTitle" maxlength="120" value="Meeting recording"></label><label>Meeting to record<select id="recordingMeeting"><option value="">Create a new meeting</option></select></label><label>Upload mode<select id="recordingMode"><option value="offline">Offline — save locally, upload when permitted</option><option value="online">Online — upload automatically after STOP</option></select></label>
  <p class="hint" id="recordingHint">Local recording uses browser storage. Online upload sends the saved recording to private R2 storage and starts GitHub processing. Keep the local copy until the server confirms receipt.</p>
 </section>
 <section id="settingsTab" hidden><h2>Settings & account management</h2><p class="hint">Set your display name, classify calendar accounts, and choose where meeting outputs should be stored. Provider sign-in is enabled only after secure OAuth setup.</p><div class="panel"><h3>Calling name</h3><label>Name shown in greetings and meeting workspace<input id="callingName" maxlength="80" placeholder="Your preferred name"></label><button id="saveProfile" class="secondary">Save name</button></div><div class="panel"><h3>Additional calendar sources</h3><p class="hint">One Meeting MoM sign-in can read multiple authorised calendars. Add work, personal, company and custom-domain calendar sources; classify each as Official or Personal to detect overlaps and availability.</p><div id="accountRows"></div><form id="addAccount"><label>Calendar provider<select name="provider"><option value="microsoft">Microsoft 365 / Outlook</option><option value="google">Google Calendar / Google Workspace</option><option value="caldav">CalDAV / custom-domain calendar</option><option value="caldav">Other / custom-domain calendar (CalDAV)</option></select></label><label>Calendar email / account<input name="email" type="email" required placeholder="name@company.com"></label><label>Calendar label<input name="label" maxlength="60" placeholder="Company Work / Personal Gmail"></label><label>Classification<select name="kind"><option value="official">Official</option><option value="personal">Personal</option></select></label><button class="secondary">Add calendar source</button></form><p id="accountStatus" class="hint"></p><div class="actions"></div><p class="hint">Enter an email address and connect through the provider sign-in page. Never enter your email password here. Read-only calendar permission is requested; your Meeting MoM login remains unchanged.</p></div><div class="panel"><h3>Meeting output storage</h3><label>Preferred output location<select id="storageChoice"><option value="local">Local device / selected folder</option><option value="app">Meeting MoM online app storage (R2)</option><option value="drive">Personal Google Drive / OneDrive (provider connection required)</option></select></label><p class="hint" id="storageHint">Local device storage is the current recorder capability. R2 and personal drive routing are not yet enabled for this recorder.</p></div><div class="panel"><h3>Account & privacy</h3><button id="exportSettings" class="secondary">Export all my data</button><button id="logoutSettings" class="quiet">Sign out</button><p class="hint">Use Files & continuity for downloading available server files and linking previous meeting records.</p></div></section>
 <section id="continuityTab" hidden><h2>Files & meeting continuity</h2>
  <div class="account"><div><b>Share a recording for processing</b><p>Create a time-limited guest upload link for an existing recording.</p></div></div>
  <form id="share"><label>Meeting title<input name="title" maxlength="120" required></label><label>Link validity (hours)<input name="ttl" type="number" min="1" max="168" value="24"></label><label>Maximum file size (MB)<input name="size" type="number" min="1" max="2048" value="2048"></label><button class="primary">Create guest upload link</button></form><p id="shareout" class="hint"></p>
  <hr><h2>Link an earlier meeting</h2><p class="hint">A link is a reference only. It does not authorize Meeting MoM to read a private drive file.</p>
  <form id="external"><label>Meeting title<input name="title" required maxlength="120"></label><label>External share URL<input name="url" type="url" required></label><label>Provider<input name="provider" placeholder="Google Drive / OneDrive / Dropbox"></label><label>Meeting date<input name="date" type="date"></label><label>Compact action history (JSON, optional)<textarea name="snapshot" rows="4" placeholder='[{"action_id":"A1","action":"Confirm supplier quote","owner":"Name","status":"open","evidence_note":""}]'></textarea></label><button class="secondary">Save external reference</button></form><p id="extout" class="hint"></p>
  <hr><h2>Export all my data</h2><button id="export" class="secondary">Download all available files</button><p id="exportout" class="hint"></p><button id="logout" class="quiet">Sign out</button>
 </section>
 <dialog id="eventDialog"><form method="dialog"><div class="dialogtop"><h2 id="dialogTitle">Meeting</h2><button class="quiet">Close</button></div><label>Meeting title<input id="editTitle" maxlength="160"></label><label>Start<input id="editStart" type="datetime-local"></label><label>End<input id="editEnd" type="datetime-local"></label><label>Calendar / account<input id="editSource" maxlength="100"></label><label>Venue / meeting link<input id="editLocation" maxlength="500"></label><label>Agenda<textarea id="editDescription" rows="3"></textarea></label><label>Meeting type<select id="editType"><option>General Discussion</option><option>Personal Meeting</option><option>Family Meeting</option><option>Daily Office Meeting</option><option>Weekly Review</option><option>Monthly Review</option><option>Sales Review</option><option>Management Review</option><option>Strategy Meeting</option><option>Classroom Lecture</option><option>Online Class</option><option>Training Session</option><option>Workshop</option><option>Seminar</option><option>Project Kick-off</option><option>Daily Stand-up</option><option>Sprint Planning</option><option>Sprint Review</option><option>Retrospective</option><option>Status Review</option><option>Risk Review</option><option>Job Interview</option><option>Performance Review</option><option>Appraisal</option><option>Client Discussion</option><option>Consultation</option><option>Research Discussion</option><option>Brainstorming</option><option>Site Visit Notes</option><option>Daily Operations</option><option>Team Handover</option><option>Incident Review</option><option>Compliance Review</option><option>Vendor Meeting</option></select></label><label>Meeting classification<select id="editClass"><option value="official">Official</option><option value="personal">Personal</option></select></label><p class="hint">Edits are saved in this browser. Calendar refreshes will not silently replace them.</p><button id="saveEvent" class="primary" value="save">Save changes</button></form></dialog>
 <div id="toast" role="status"></div>`;
 const script = `const $=id=>document.getElementById(id);const KEY='mom_calendar_events_v1';let events=JSON.parse(localStorage.getItem(KEY)||'[]');let cursor=new Date();cursor.setHours(0,0,0,0);let selected=null;let managedTrackerTimer=null;const views=['month','week','15','day','half'];const fmt=d=>d.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'});const iso=d=>new Date(d).toISOString();const save=()=>{localStorage.setItem(KEY,JSON.stringify(events));syncCalendarEvents()};const toast=t=>{$('toast').textContent=t;$('toast').classList.add('show');setTimeout(()=>$('toast').classList.remove('show'),2800)};function startOfWeek(d){const x=new Date(d);x.setDate(x.getDate()-((x.getDay()+6)%7));return x}function shift(d,n){const x=new Date(d);x.setDate(x.getDate()+n);return x}function range(){let s,e,v=$('view').value;if(v==='month'){s=new Date(cursor.getFullYear(),cursor.getMonth(),1);s=startOfWeek(s);e=shift(startOfWeek(new Date(cursor.getFullYear(),cursor.getMonth()+1,0)),7)}else if(v==='week'){s=startOfWeek(cursor);e=shift(s,7)}else if(v==='15'){s=shift(cursor,-7);e=shift(s,15)}else if(v==='half'){s=new Date(cursor);s.setHours(cursor.getHours()<12?0:12,0,0,0);e=shift(s,0);e.setHours(s.getHours()+12)}else{s=new Date(cursor);e=shift(s,1)}return [s,e]}function visible(){const [s,e]=range();return events.filter(x=>new Date(x.end)>s&&new Date(x.start)<e)}function render(){const v=$('view').value,[s,e]=range();$('rangeLabel').textContent=v==='month'?cursor.toLocaleDateString(undefined,{month:'long',year:'numeric'}):fmt(s)+' – '+fmt(shift(e,-1));const list=visible();$('count').textContent=list.length;$('todayCount').textContent=events.filter(x=>new Date(x.start).toDateString()===new Date().toDateString()).length;$('sourceCount').textContent=new Set(events.map(x=>x.source||'Manual')).size;const root=$('calendar');root.replaceChildren();if(v==='month'||v==='week'||v==='15'){root.className='calendar gridview';const days=Math.round((e-s)/86400000);for(let i=0;i<days;i++){const d=shift(s,i),cell=document.createElement('div');cell.className='daycell'+(d.toDateString()===new Date().toDateString()?' today':'');const head=document.createElement('div');head.className='dayhead';head.textContent=d.toLocaleDateString(undefined,{weekday:'short',day:'numeric'});cell.append(head);for(const ev of list.filter(x=>new Date(x.start).toDateString()===d.toDateString()).slice(0,4)){const b=document.createElement('button');b.className='eventchip';b.textContent=new Date(ev.start).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+' '+ev.title;b.onclick=()=>openEvent(ev.id);cell.append(b)}const n=list.filter(x=>new Date(x.start).toDateString()===d.toDateString()).length;if(n>4){const more=document.createElement('small');more.textContent='+'+(n-4)+' more';cell.append(more)}root.append(cell)}}else{root.className='calendar agenda';const hours=v==='half'?Array.from({length:12},(_,i)=>i+(s.getHours())):Array.from({length:24},(_,i)=>i);for(const h of hours){const row=document.createElement('div');row.className='hourrow';const label=document.createElement('span');label.textContent=String(h%24).padStart(2,'0')+':00';const slot=document.createElement('div');slot.className='hourslot';for(const ev of list.filter(x=>new Date(x.start).getHours()===h%24)){const b=document.createElement('button');b.className='eventchip';b.textContent=new Date(ev.start).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+' · '+ev.title;b.onclick=()=>openEvent(ev.id);slot.append(b)}row.append(label,slot);root.append(row)}}renderMeetingList();refreshDashboard()}function renderMeetingList(){const root=$('meetingList');root.replaceChildren();for(const ev of [...visible()].sort((a,b)=>new Date(a.start)-new Date(b.start))){const el=document.createElement('article');el.className='listitem';const b=document.createElement('button');b.className='eventchip';b.textContent=fmt(new Date(ev.start))+' · '+new Date(ev.start).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+' · '+ev.title;b.onclick=()=>openEvent(ev.id);const meta=document.createElement('small');meta.textContent=(ev.source||'Manual')+(ev.location?' · '+ev.location:'');el.append(b,meta);if(ev.status==='recorded'&&ev.recordingId){const dl=document.createElement('button');dl.className='secondary';dl.textContent='Download local recording';dl.onclick=async()=>{try{const parts=await getRecordingChunks(ev.recordingId);const blob=new Blob(parts,{type:'audio/webm'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=(ev.title||'meeting-recording')+'.webm';a.click();URL.revokeObjectURL(url)}catch(err){toast('Local recording unavailable: '+err.message)}};el.append(dl)}const status=document.createElement('small');status.textContent='Type: '+(ev.meetingType||'General Discussion')+' · '+(ev.classification||'personal')+' · '+(ev.status||'upcoming')+' · '+(ev.recordingLocation||'Calendar only');el.append(status);root.append(el)}for(const m of serverMeetings){const el=document.createElement('article');el.className='listitem';const b=document.createElement('button');b.className='eventchip';b.textContent=(m.title||'Managed meeting')+' · '+(m.meeting_date||'Date not set')+' · '+(m.storage_kind||'App storage');b.onclick=()=>openManagedMeeting(m.meeting_id);const note=document.createElement('small');note.textContent='Status: '+(m.status||'REGISTERED')+' · Stage: '+(m.stage||m.status||'REGISTERED')+(m.progress_percent!==null&&m.progress_percent!==undefined?' · '+m.progress_percent+'%':'')+(m.updated_at?' · Updated '+new Date(m.updated_at).toLocaleString():'')+(m.message?' · '+m.message:'');el.append(b,note);if(m.history&&m.history.length){const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Stage history';details.append(summary);for(const h of m.history){const line=document.createElement('small');line.textContent=(h.status||h.stage)+' · '+(h.at||'')+' · '+(h.message||'');details.append(line)}el.append(details)}if(m.artifacts&&m.artifacts.length){const outputs=document.createElement('small');outputs.textContent='Available outputs: '+m.artifacts.map(a=>a.display_name).join(', ');el.append(outputs)}root.append(el)}if(!root.children.length)root.textContent='No meetings in this view.'}async function openManagedMeeting(meetingId){
 const panel=$('meetingDetails');if(!panel)return;
 panel.hidden=false;panel.textContent='Loading live status and files…';
 if(managedTrackerTimer){clearInterval(managedTrackerTimer);managedTrackerTimer=null;}
 await refreshManagedMeeting(meetingId);
 managedTrackerTimer=setInterval(()=>refreshManagedMeeting(meetingId),12000);
}
async function refreshManagedMeeting(meetingId){
 const panel=$('meetingDetails');if(!panel||panel.hidden)return;
 try{
  const results=await Promise.all([api('/api/export/'+encodeURIComponent(meetingId)+'/manifest'),api('/api/meetings')]);
  const manifest=results[0],latest=results[1].meetings||[];
  serverMeetings=latest;
  const meeting=latest.find(x=>x.meeting_id===meetingId)||{};
  const state=String(meeting.status||meeting.stage||'REGISTERED').toUpperCase();
  const percent=Math.max(0,Math.min(100,Number(meeting.progress_percent)||0));
  panel.replaceChildren();
  const head=document.createElement('div');head.className='managed-head';
  const title=document.createElement('h3');title.textContent=manifest.meeting?.title||'Meeting outputs';
  const close=document.createElement('button');close.className='quiet';close.textContent='Close';close.onclick=()=>{panel.hidden=true;if(managedTrackerTimer){clearInterval(managedTrackerTimer);managedTrackerTimer=null;}};
  head.append(title,close);panel.append(head);
  const stateEl=document.createElement('div');stateEl.className='managed-state';stateEl.textContent=state+' · '+(meeting.stage||state);panel.append(stateEl);
  const progress=document.createElement('div');progress.className='managed-progress';const fill=document.createElement('i');fill.style.width=percent+'%';progress.append(fill);panel.append(progress);
  const detail=document.createElement('p');detail.className='hint';detail.textContent=(meeting.message||'Waiting for processor status update')+' · '+percent+'%'+(meeting.updated_at?' · Updated '+new Date(meeting.updated_at).toLocaleString():'');panel.append(detail);
  if(meeting.error_message){const err=document.createElement('p');err.className='managed-error';err.textContent=(meeting.error_code?meeting.error_code+' · ':'')+meeting.error_message;panel.append(err);}
  if(meeting.history?.length){const histTitle=document.createElement('h4');histTitle.textContent='Processing history';panel.append(histTitle);for(const h of meeting.history){const line=document.createElement('div');line.className='managed-history';line.textContent=(h.status||h.stage||'Update')+' · '+(h.at?new Date(h.at).toLocaleString():'')+' · '+(h.message||'');panel.append(line);}}
  const filesTitle=document.createElement('h4');filesTitle.textContent='Generated files & original recording';panel.append(filesTitle);
  const artifacts=manifest.artifacts||[];
  if(!artifacts.length){const empty=document.createElement('p');empty.className='hint';empty.textContent='No files have been indexed yet. This panel refreshes automatically while processing is active.';panel.append(empty);}
  for(const file of artifacts){
   const row=document.createElement('div');row.className='managed-file';
   const info=document.createElement('div');const name=document.createElement('b');name.textContent=file.display_name||file.artifact_kind||'File';const sub=document.createElement('small');sub.textContent=(file.artifact_kind||'output')+' · '+(Number(file.byte_size||0)?(Number(file.byte_size)/1024/1024).toFixed(2)+' MB':'size pending');info.append(name,sub);row.append(info);
   if(file.download_url){const link=document.createElement('a');link.className='managed-download';link.href=location.pathname.startsWith('/mom')&&file.download_url.startsWith('/api/')?'/mom'+file.download_url:file.download_url;link.textContent='Download';row.append(link);}
   else if(file.external_url){const link=document.createElement('a');link.href=file.external_url;link.target='_blank';link.rel='noopener';link.textContent='Open source';row.append(link);}
   else {const unavailable=document.createElement('small');unavailable.textContent='Not downloadable';row.append(unavailable);}
   if(file.artifact_id && /\\.(txt|md)$/i.test(file.display_name||'')){
    const edit=document.createElement('button');edit.className='secondary';edit.textContent='Edit text';edit.onclick=async()=>{
     try{
      const source=await api('/api/editable-artifact/'+encodeURIComponent(file.artifact_id));
      const editor=document.createElement('section');editor.className='panel artifact-editor';
      const heading=document.createElement('h4');heading.textContent='Edit · '+(file.display_name||'Meeting text');
      const area=document.createElement('textarea');area.rows=16;area.value=source.content;area.style.width='100%';area.style.minHeight='280px';area.style.fontFamily='ui-monospace,monospace';area.style.lineHeight='1.5';
      const controls=document.createElement('div');controls.className='actions';
      const save=document.createElement('button');save.className='primary';save.textContent='Save edited text';
      const cancel=document.createElement('button');cancel.className='quiet';cancel.textContent='Close editor';cancel.onclick=()=>editor.remove();
      save.onclick=async()=>{save.disabled=true;try{const result=await api('/api/editable-artifact/'+encodeURIComponent(file.artifact_id),{method:'PUT',headers:{'content-type':'text/plain; charset=utf-8'},body:area.value});toast(result.backup_created?'Changes saved; previous version backed up.':'Changes saved.');await refreshManagedMeeting(meetingId)}catch(err){toast('Save failed: '+err.message);save.disabled=false}};
      controls.append(save,cancel);editor.append(heading,area,controls);panel.append(editor);editor.scrollIntoView({behavior:'smooth',block:'start'});
     }catch(err){toast('Could not open editor: '+err.message)}
    };row.append(edit);
   }
   panel.append(row);
  }
  const refresh=document.createElement('button');refresh.className='secondary';refresh.textContent='REFRESH NOW';refresh.onclick=()=>refreshManagedMeeting(meetingId);panel.append(refresh);
  if(['COMPLETED','PARTIAL','PARTIAL_REVIEW_REQUIRED','FAILED','REFERENCE_ONLY'].includes(state)&&managedTrackerTimer){clearInterval(managedTrackerTimer);managedTrackerTimer=null;}
 }catch(err){panel.textContent='Could not load meeting details: '+err.message;}
}
function openEvent(id){selected=events.find(x=>x.id===id);if(!selected)return;$('dialogTitle').textContent='Edit meeting';$('editTitle').value=selected.title;$('editStart').value=toLocal(selected.start);$('editEnd').value=toLocal(selected.end);$('editSource').value=selected.source||'Manual';$('editLocation').value=selected.location||'';$('editDescription').value=selected.description||'';$('editType').value=selected.meetingType||'General Discussion';$('editClass').value=selected.classification||'official';$('eventDialog').showModal()}function toLocal(x){const d=new Date(x);return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}$('saveEvent').onclick=e=>{e.preventDefault();if(!selected)return;Object.assign(selected,{title:$('editTitle').value.trim()||'Untitled meeting',start:new Date($('editStart').value).toISOString(),end:new Date($('editEnd').value).toISOString(),source:$('editSource').value,location:$('editLocation').value,description:$('editDescription').value,meetingType:$('editType').value,classification:$('editClass').value,edited:true});save();$('eventDialog').close();render();toast('Meeting changes saved on this device.')};function unescapeICS(s){return s.replace(/\\\\n/gi,'\\n').replace(/\\\\,/g,',').replace(/\\\\;/g,';').replace(/\\\\\\\\/g,'\\\\')}function parseICS(text,source){const lines=text.replace(/\\r?\\n[ \\t]/g,'').split(/\\r?\\n/),out=[];let item=null;for(const line of lines){if(line==='BEGIN:VEVENT'){item={};continue}if(line==='END:VEVENT'&&item){const get=k=>Object.entries(item).find(([key])=>key.split(';')[0]===k)?.[1]||'';const parseDate=s=>{if(!s)return null;const m=s.match(/^(\\d{4})(\\d{2})(\\d{2})(?:T(\\d{2})(\\d{2})(\\d{2})?(Z)?)?$/);if(!m)return new Date(s);return new Date(Number(m[1]),Number(m[2])-1,Number(m[3]),Number(m[4]||0),Number(m[5]||0),Number(m[6]||0))};const a=parseDate(get('DTSTART')),b=parseDate(get('DTEND'))||new Date(+a+3600000);if(a&&!isNaN(+a))out.push({id:'ics_'+crypto.randomUUID(),title:unescapeICS(get('SUMMARY'))||'Untitled event',start:a.toISOString(),end:b.toISOString(),source,location:unescapeICS(get('LOCATION')),description:unescapeICS(get('DESCRIPTION')),uid:get('UID'),revision:get('SEQUENCE'),edited:false});item=null;continue}if(item){const p=line.indexOf(':');if(p>0)item[line.slice(0,p)]=line.slice(p+1)}}return out}async function importFiles(files){let added=0,updated=0;for(const file of files){const incoming=parseICS(await file.text(),file.name);for(const ev of incoming){const old=events.find(x=>x.uid&&x.uid===ev.uid&&x.source===ev.source);if(old){if(!old.edited){Object.assign(old,ev);updated++}}else{events.push(ev);added++}}}save();render();if($('icsState'))$('icsState').textContent=events.length+' imported calendar events';$('syncStatus').textContent='Last manual .ics sync: '+new Date().toLocaleString()+' · '+added+' added · '+updated+' updated';toast('Calendar sync complete: '+added+' added, '+updated+' refreshed.')}$('sync').onclick=async()=>{await syncCalendarEvents();await loadCalendarEvents();$('syncStatus').textContent='Calendar records synchronised with your Meeting MoM account.';toast('Calendar records synchronised.');};$('sync2').onclick=async()=>{await syncCalendarEvents();await loadCalendarEvents();$('syncStatus').textContent='Calendar records synchronised with your Meeting MoM account.';toast('Calendar records synchronised.');};$('disconnect').onclick=()=>{if(confirm('Clear all imported calendar events from this browser?')){events=events.filter(x=>x.source==='Manual');save();render();if($('icsState'))$('icsState').textContent='Imported calendar data cleared';toast('Imported calendar data cleared.')}};$('view').onchange=render;$('prev').onclick=()=>{const v=$('view').value;cursor=v==='month'?new Date(cursor.getFullYear(),cursor.getMonth()-1,1):shift(cursor,v==='15'?-15:v==='day'?-1:v==='half'?-0.5:-7);render()};$('next').onclick=()=>{const v=$('view').value;cursor=v==='month'?new Date(cursor.getFullYear(),cursor.getMonth()+1,1):shift(cursor,v==='15'?15:v==='day'?1:v==='half'?1:7);render()};$('today').onclick=()=>{cursor=new Date();cursor.setHours(0,0,0,0);render()};$('welcomeCreate').onclick=()=>$('newMeeting').click();$('welcomeContinue').onclick=()=>document.querySelector('[data-tab="meetings"]').click();
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x===b));['calendar','accounts','meetings','recorder','continuity','settings'].forEach(x=>$(x+'Tab').hidden=x!==b.dataset.tab);if(b.dataset.tab==='meetings')renderMeetingList()});$('newMeeting').onclick=()=>{const now=new Date(),end=new Date(+now+3600000),ev={id:'manual_'+crypto.randomUUID(),title:'New meeting',start:now.toISOString(),end:end.toISOString(),source:'Manual',meetingType:'General Discussion',classification:'official',status:'planned',edited:true};events.push(ev);save();render();openEvent(ev.id)};$('refresh').onclick=async()=>{try{const d=await api('/api/meetings');serverMeetings=d.meetings||[];serverManagedCount=serverMeetings.length;renderMeetingList();refreshDashboard();$('welcome').textContent='Hi there, '+(settings.callingName||window.meetingUser||'')+' · '+d.meetings.length+' app-managed meetings';toast('Meeting records refreshed.')}catch(e){toast('Could not refresh: '+e.message)}};async function api(p,options={}){const base=location.pathname==='/mom'||location.pathname.startsWith('/mom/')?'/mom':'';const target=base&&p.startsWith('/api/')?base+p:p;const r=await fetch(target,{credentials:'same-origin',...options}),d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');return d}let calendarSyncBusy=false;async function syncCalendarEvents(){if(calendarSyncBusy)return;calendarSyncBusy=true;try{await api('/api/calendar-events/sync',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({events:events.map(x=>({id:x.id,title:x.title,start:x.start,end:x.end,source:x.source,meetingType:x.meetingType,classification:x.classification,status:x.status}))})})}catch(e){$('syncStatus').textContent='Calendar status is saved on this device; server sync pending: '+e.message}finally{calendarSyncBusy=false}}
async function loadCalendarEvents(){try{const d=await api('/api/calendar-events');const by=new Map(events.map(x=>[x.id,x]));for(const ev of d.events||[]){if(!by.has(ev.id))events.push({...ev,edited:false,serverSynced:true});else if(!by.get(ev.id).edited)Object.assign(by.get(ev.id),ev)}save();render()}catch(e){$('syncStatus').textContent='Cross-device calendar sync unavailable: '+e.message}}
api('/api/session/me').then(m=>{window.meetingUser=m.user.display_name||m.user.email.split('@')[0];$('welcome').textContent='Hi there, '+(settings.callingName||window.meetingUser)+'! What meeting would you like to organise today?'}).catch(()=>{});$('simulate').onclick=()=>{const d=new Date();d.setHours(10,0,0,0);const mk=(id,title,offset,duration,source)=>({id,title,start:new Date(+d+offset).toISOString(),end:new Date(+d+offset+duration).toISOString(),source,uid:'simulation-'+id,revision:'1'});const a=mk('sim-work','SIMULATION · Work review',0,3600000,'Simulation · Work');const b=mk('sim-personal','SIMULATION · Personal appointment',1800000,3600000,'Simulation · Personal');const c=mk('sim-followup','SIMULATION · Follow-up',86400000,1800000,'Simulation · Work');events=events.filter(x=>!String(x.id).startsWith('sim-')).concat(a,b,c);const changed=events.find(x=>x.id==='sim-work');changed.title='SIMULATION · Work review (updated)';changed.revision='2';save();cursor=new Date(d);$('view').value='day';render();$('syncStatus').textContent='Simulation passed: 3 events across 2 calendars; overlapping events shown; updated event revision retained; no real provider contacted.';toast('Simulation complete: 3 sample events, 2 sources, 1 overlap, 1 update.');};
// Local-first recorder: microphone is requested only from the explicit Start button.
let recorder=null,mediaStream=null,recordingId=null,recordingBlob=null,folderHandle=null,chunkIndex=0,chunkWrites=Promise.resolve();
const openChunkDB=()=>new Promise((resolve,reject)=>{const req=indexedDB.open('meeting-mom-local-recordings',1);req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains('chunks'))db.createObjectStore('chunks',{keyPath:'id'});};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)});
async function persistChunk(blob){const db=await openChunkDB();await new Promise((resolve,reject)=>{const tx=db.transaction('chunks','readwrite');tx.objectStore('chunks').put({id:recordingId+':'+String(chunkIndex++).padStart(8,'0'),recordingId,blob,createdAt:Date.now()});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close();$('localState').textContent='Local copy saved · '+chunkIndex+' chunks';}
$('folderBtn').onclick=async()=>{if(!window.showDirectoryPicker){toast('Folder saving is not supported in this browser. Download remains available.');return}try{folderHandle=await window.showDirectoryPicker({mode:'readwrite'});$('folderBtn').textContent='Recording folder selected';toast('Recording folder selected for this session.')}catch(e){if(e.name!=='AbortError')toast('Folder selection unavailable: '+e.message)}};
$('recordingDate').value=new Date().toISOString().slice(0,10);
$('recordingMode').value=localStorage.getItem('mom_recording_mode_v1')||'offline';
$('recordingMode').onchange=()=>localStorage.setItem('mom_recording_mode_v1',$('recordingMode').value);
$('recordingMeeting').onchange=()=>{const ev=events.find(x=>x.id===$('recordingMeeting').value);if(ev){$('recordingTitle').value=ev.title||'';$('recordingDate').value=(ev.start||'').slice(0,10);$('recordingType').value=ev.meetingType||''}};
$('startRecording').onclick=async()=>{
 if(recorder&&['recording','paused'].includes(recorder.state))return;
 const date=$('recordingDate').value,type=$('recordingType').value;
 if(!date||!type){toast('Meeting date and meeting type are required before recording.');return}
 let ev=events.find(x=>x.id===$('recordingMeeting').value);
 if(!ev){const start=new Date(date+'T09:00:00');ev={id:'manual_'+crypto.randomUUID(),title:$('recordingTitle').value.trim()||type,start:start.toISOString(),end:new Date(+start+3600000).toISOString(),source:'Manual',meetingType:type,classification:'official',status:'planned',edited:true};events.push(ev);save();render();$('recordingMeeting').value=ev.id}
 else{ev.meetingType=type;const d=new Date(date+'T'+new Date(ev.start).toTimeString().slice(0,8));ev.start=d.toISOString();ev.title=$('recordingTitle').value.trim()||ev.title;save()}
 $('recState').textContent='Requesting microphone permission';
 try{
  if(!navigator.mediaDevices?.getUserMedia)throw new Error('This browser does not provide microphone recording. Use a current HTTPS browser.');
  mediaStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
  recordingId='rec_'+crypto.randomUUID();chunkIndex=0;recordingBlob=null;$('downloadRecording').disabled=true;$('uploadRecording').disabled=true;chunkWrites=Promise.resolve();
  const db=await openChunkDB();db.close();
  const mime=['audio/webm;codecs=opus','audio/webm','audio/mp4'].find(x=>MediaRecorder.isTypeSupported?.(x))||'';
  recorder=new MediaRecorder(mediaStream,mime?{mimeType:mime}:undefined);
  recorder.ondataavailable=e=>{if(e.data&&e.data.size){chunkWrites=chunkWrites.then(()=>persistChunk(e.data)).catch(err=>{$('localState').textContent='Local storage error · '+err.message;$('recordingHint').textContent='Local storage failed. Stop and download any recoverable audio.'})}};
  recorder.onstop=async()=>{
   await chunkWrites;
   try{recordingBlob=new Blob(await getRecordingChunks(recordingId),{type:recorder.mimeType||'audio/webm'})}catch(e){recordingBlob=null;$('recordingHint').textContent='Could not assemble local recording: '+e.message}
   const current=events.find(x=>x.id===$('recordingMeeting').value);
   if(current){current.status=recordingBlob?.size?'recorded':'recording-error';current.recordingLocation='local-indexeddb';current.recordingId=recordingId;current.recordingMode=$('recordingMode').value;save();refreshDashboard()}
   $('recState').textContent=recordingBlob?.size?'Recording saved locally':'Recording save failed';
   $('localState').textContent=recordingBlob?.size?'Local copy assembled · '+chunkIndex+' chunks':'No verified local copy';
   $('downloadRecording').disabled=!recordingBlob?.size;$('uploadRecording').disabled=!recordingBlob?.size;
   if(recordingBlob?.size && $('recordingMode').value==='online') uploadRecordingToR2(recordingBlob,current).catch(e=>{ $('onlineState').textContent='Upload failed · '+e.message+' · use Upload to Meeting MoM to retry'; $('recordingHint').textContent='The local recording is safe. Upload can be retried without recording again.'; });
   if(folderHandle&&recordingBlob?.size){try{const permission=await folderHandle.queryPermission({mode:'readwrite'});if(permission==='granted'){const h=await folderHandle.getFileHandle((current?.title||'Meeting recording').replace(/[^a-z0-9-_ ]/gi,'_')+'.webm',{create:true});const w=await h.createWritable();await w.write(recordingBlob);await w.close();$('localState').textContent='Local copy saved to selected folder'}}catch(e){$('recordingHint').textContent='Folder permission unavailable; use Download. '+e.message}}
   mediaStream?.getTracks().forEach(t=>t.stop());mediaStream=null;
   $('startRecording').disabled=false;$('pauseRecording').disabled=true;$('resumeRecording').disabled=true;$('stopRecording').disabled=true;
  };
  recorder.start(5000);$('recState').textContent='Recording';$('localState').textContent='Saving audio locally';$('onlineState').textContent=$('recordingMode').value==='offline'?'Offline mode · queued for later upload':'Online mode · upload queue will run when connected';
  $('startRecording').disabled=true;$('pauseRecording').disabled=false;$('resumeRecording').disabled=true;$('stopRecording').disabled=false;
  $('recordingHint').textContent='Microphone recording is active. Audio chunks are being saved locally; network state must not interrupt capture.';
  if(navigator.storage?.persist)await navigator.storage.persist();
 }catch(e){mediaStream?.getTracks().forEach(t=>t.stop());mediaStream=null;$('recState').textContent='Microphone unavailable';$('startRecording').disabled=false;toast('Could not start recording: '+e.message)}
};
$('pauseRecording').onclick=()=>{if(recorder?.state==='recording'){recorder.pause();$('recState').textContent='Recording paused';$('pauseRecording').disabled=true;$('resumeRecording').disabled=false}};
$('resumeRecording').onclick=()=>{if(recorder?.state==='paused'){recorder.resume();$('recState').textContent='Recording';$('pauseRecording').disabled=false;$('resumeRecording').disabled=true}};
async function getRecordingChunks(id){const db=await openChunkDB();const chunks=await new Promise((resolve,reject)=>{const tx=db.transaction('chunks','readonly'),req=tx.objectStore('chunks').getAll();req.onsuccess=()=>resolve(req.result.filter(x=>x.recordingId===id).sort((a,b)=>a.id.localeCompare(b.id)).map(x=>x.blob));req.onerror=()=>reject(req.error)});db.close();return chunks}
async function restoreLatestLocalRecording(){
 try{
  const saved=events.filter(x=>x.recordingId).slice(-1)[0];if(!saved)return;
  const chunks=await getRecordingChunks(saved.recordingId);if(!chunks.length)return;
  recordingId=saved.recordingId;chunkIndex=chunks.length;recordingBlob=new Blob(chunks,{type:chunks[0]?.type||'audio/webm'});
  $('recordingTitle').value=saved.title||'Meeting recording';
  if(saved.start)$('recordingDate').value=new Date(saved.start).toISOString().slice(0,10);
  $('recordingMeeting').value=saved.id;
  $('downloadRecording').disabled=false;$('uploadRecording').disabled=!!saved.serverMeetingId;
  $('localState').textContent='Local recording restored · '+chunks.length+' chunks';
  $('onlineState').textContent=saved.serverMeetingId?'Already uploaded · Meeting ID '+saved.serverMeetingId:'Local copy restored · ready to upload or retry';
  $('recordingHint').textContent=saved.serverMeetingId?'The original local recording is still available for download. The server copy is tracked in Meetings.':'A saved local recording was recovered from this browser. Upload it to Meeting MoM or download the local copy.';
 }catch(e){$('localState').textContent='Local recording recovery unavailable · '+e.message}
}
async function uploadRecordingToR2(blob,meeting){
 if(!blob?.size)throw new Error('No completed local recording is available.');
 if(meeting?.serverMeetingId){$('onlineState').textContent='Already uploaded · Meeting ID '+meeting.serverMeetingId;return {meeting_id:meeting.serverMeetingId,already_queued:true};}
 const maxBytes=2*1024*1024*1024;if(blob.size>maxBytes)throw new Error('Recording exceeds the current 2 GB per-file limit. The local copy is retained; contact the administrator to raise the configured cap.');
 const title=String(meeting?.title||$('recordingTitle').value||'Meeting recording').trim();
 const date=$('recordingDate').value||new Date().toISOString().slice(0,10);
 const extension=(blob.type||'').includes('mp4')?'mp4':'webm';
 const filename=(title.replace(/[^a-z0-9-_ ]/gi,'_').trim()||'meeting-recording')+'.'+extension;
 const mime=blob.type||'audio/webm',sessionKey='mom_r2_upload_'+String(recordingId||'active');
 const meta={title,date,start_time:meeting?.start?new Date(meeting.start).toTimeString().slice(0,5):'',end_time:new Date().toTimeString().slice(0,5),venue:meeting?.location||'',agenda:meeting?.description||'',meeting_type:meeting?.meetingType||$('recordingType').value||'General Discussion',source:'in_app_recorder'};
 const createSession=async()=>{
  const share=await api('/api/share-links',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title,ttl_hours:24,max_upload_bytes:maxBytes})});
  const shareUrl=new URL(share.url,location.origin),token=decodeURIComponent(shareUrl.pathname.split('/').filter(Boolean).pop()||'');
  if(!token)throw new Error('Secure upload link did not contain an upload token.');
  const guest=shareUrl.origin;
  const ir=await fetch(guest+'/api/upload-intent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token,file_name:filename,mime_type:mime,size:blob.size,metadata:meta})});
  const intent=await ir.json();if(!ir.ok)throw new Error(intent.error||('Upload session failed: HTTP '+ir.status));
  const saved={guest,token,upload_id:intent.upload_id,filename,size:blob.size,mime};
  try{sessionStorage.setItem(sessionKey,JSON.stringify(saved))}catch(_){}
  return {session:saved,intent};
 };
 $('uploadRecording').disabled=true;$('onlineState').textContent='Preparing secure upload…';
 try{
  let session=null,intent=null;
  try{session=JSON.parse(sessionStorage.getItem(sessionKey)||'null')}catch(_){}
  if(!session||session.filename!==filename||Number(session.size)!==blob.size||session.mime!==mime){
   const created=await createSession();session=created.session;intent=created.intent;
  }else{
   const ir=await fetch(session.guest+'/api/upload-intent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:session.token,file_name:filename,mime_type:mime,size:blob.size,metadata:meta})});
   intent=await ir.json();
   if(ir.status===410){const created=await createSession();session=created.session;intent=created.intent;}
   else if(!ir.ok)throw new Error(intent.error||('Upload session failed: HTTP '+ir.status));
  }
  $('onlineState').textContent='Uploading recording to private storage…';
  if(!intent.already_uploaded){
   if(blob.size>8*1024*1024){
    const sr=await fetch(session.guest+'/api/multipart/'+encodeURIComponent(intent.upload_id)+'/start',{method:'POST',headers:{authorization:'Bearer '+session.token}}),started=await sr.json();
    if(!sr.ok)throw new Error(started.error||('Could not start resumable upload: HTTP '+sr.status));
    if(!started.already_uploaded){
     const partSize=started.part_size||16*1024*1024,doneParts=new Set((started.uploaded_parts||[]).map(p=>p.partNumber));
     for(let offset=0,part=1;offset<blob.size;offset+=partSize,part++){
      const end=Math.min(blob.size,offset+partSize);if(doneParts.has(part))continue;
      $('onlineState').textContent='Uploading recording · '+Math.round(Math.min(blob.size,offset)/blob.size*100)+'% · part '+part;
      const pr=await fetch(session.guest+'/api/multipart/'+encodeURIComponent(intent.upload_id)+'/'+part,{method:'PUT',headers:{authorization:'Bearer '+session.token,'content-type':'application/octet-stream'},body:blob.slice(offset,end)});
      const partResult=await pr.json();if(!pr.ok)throw new Error(partResult.error||('Upload part '+part+' failed: HTTP '+pr.status));
      try{sessionStorage.setItem(sessionKey,JSON.stringify({...session,uploaded_parts:part}))}catch(_){}
     }
     $('onlineState').textContent='Finalising resumable upload…';
     const fr=await fetch(session.guest+'/api/multipart/'+encodeURIComponent(intent.upload_id)+'/complete',{method:'POST',headers:{authorization:'Bearer '+session.token}});
     const finished=await fr.json();if(!fr.ok)throw new Error(finished.error||('Could not complete multipart upload: HTTP '+fr.status));
    }
   }else{
    await new Promise((resolve,reject)=>{const xhr=new XMLHttpRequest();xhr.open('PUT',new URL(intent.upload_url,session.guest).toString());xhr.setRequestHeader('authorization','Bearer '+session.token);xhr.setRequestHeader('content-type',mime);xhr.upload.onprogress=e=>{if(e.lengthComputable)$('onlineState').textContent='Uploading to private storage · '+Math.round(e.loaded/e.total*100)+'%'};xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve():reject(new Error('R2 upload failed: HTTP '+xhr.status));xhr.onerror=()=>reject(new Error('Network error while uploading. The local copy is retained.'));xhr.send(blob)});
   }
  }
  $('onlineState').textContent='Verifying upload and starting GitHub Actions…';
  const cr=await fetch(session.guest+'/api/complete/'+encodeURIComponent(intent.upload_id),{method:'POST',headers:{authorization:'Bearer '+session.token}});const done=await cr.json();if(!cr.ok)throw new Error(done.error||done.code||('Processing dispatch failed: HTTP '+cr.status));
  try{sessionStorage.removeItem(sessionKey)}catch(_){}
  $('onlineState').textContent='Uploaded · GitHub processing queued · Meeting ID '+done.meeting_id;
  $('recordingHint').textContent='The original recording remains saved locally and has been registered in private R2 storage. Track the processing result in Meetings.';
  if(meeting){meeting.serverMeetingId=done.meeting_id;meeting.status='uploaded';save()}
  try{const latest=await api('/api/meetings');serverMeetings=latest.meetings||[];serverManagedCount=serverMeetings.length;renderMeetingList();refreshDashboard()}catch(_){ }
  toast('Recording uploaded. GitHub processing has been queued.');
  return done;
 }finally{$('uploadRecording').disabled=!recordingBlob?.size}
}
$('uploadRecording').onclick=async()=>{const meeting=events.find(x=>x.id===$('recordingMeeting').value);try{await uploadRecordingToR2(recordingBlob,meeting)}catch(e){$('onlineState').textContent='Upload failed · '+e.message;toast('Upload failed: '+e.message)}}
$('stopRecording').onclick=()=>{if(recorder&&['recording','paused'].includes(recorder.state)){recorder.stop();$('recState').textContent='Finalising local recording';$('pauseRecording').disabled=true;$('resumeRecording').disabled=true;$('stopRecording').disabled=true;$('onlineState').textContent='Recording finalising locally. Upload will be available when the local copy is assembled.'}};
$('downloadRecording').onclick=()=>{if(!recordingBlob)return;const u=URL.createObjectURL(recordingBlob),a=document.createElement('a');a.href=u;a.download=(($('recordingTitle').value||'Meeting recording').replace(/[^a-z0-9-_ ]/gi,'_'))+'.webm';a.click();URL.revokeObjectURL(u)};
$('share').onsubmit=async e=>{e.preventDefault();const f=e.target,o=$('shareout');try{const d=await api('/api/share-links',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,ttl_hours:+f.elements.ttl.value,max_upload_bytes:+f.elements.size.value*1048576})});const a=document.createElement('a');a.href=d.url;a.textContent=location.origin+d.url;o.replaceChildren(a)}catch(x){o.textContent=x.message}};
$('external').onsubmit=async e=>{e.preventDefault();const f=e.target,o=$('extout');try{const snapshot=f.elements.snapshot.value.trim()?JSON.parse(f.elements.snapshot.value):{};const d=await api('/api/external-references',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,url:f.elements.url.value,provider:f.elements.provider.value,meeting_date:f.elements.date.value,continuity_snapshot:snapshot})});o.textContent='External reference saved: '+d.meeting_id;f.reset()}catch(x){o.textContent=x.message}};
$('export').onclick=async()=>{const o=$('exportout');try{const d=await api('/api/export-all/manifest');const blob=new Blob([JSON.stringify(d,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='meeting-mom-export-manifest.json';a.click();let n=0;for(const x of d.artifacts){if(!x.download_url)continue;const r=await fetch(x.download_url,{credentials:'same-origin'});if(!r.ok)continue;const b=await r.blob(),u=URL.createObjectURL(b),link=document.createElement('a');link.href=u;link.download=x.display_name||('artifact-'+x.artifact_id);link.click();URL.revokeObjectURL(u);n++}o.textContent='Manifest downloaded. Requested '+n+' available files; check browser download permissions.'}catch(e){o.textContent=e.message}};
$('logout').onclick=async()=>{try{await api('/api/session/logout',{method:'POST'})}finally{location.reload()}};
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x===b));['calendar','accounts','meetings','recorder','continuity','settings'].forEach(x=>$(x+'Tab').hidden=x!==b.dataset.tab);if(b.dataset.tab==='meetings')renderMeetingList()});

// Settings, account classification and dashboard summaries.
let serverManagedCount=0,serverMeetings=[];const SETTINGS_KEY='mom_settings_v1';let settings=JSON.parse(localStorage.getItem(SETTINGS_KEY)||'{"callingName":"","accounts":[],"storageChoice":"local"}');
const saveSettings=()=>localStorage.setItem(SETTINGS_KEY,JSON.stringify(settings));
function classifySource(source){const s=String(source||'').toLowerCase();const match=settings.accounts.find(a=>s.includes(a.email.toLowerCase()));return match?match.kind:'personal'}
function accountClass(email){const x=settings.accounts.find(a=>a.email.toLowerCase()===String(email||'').toLowerCase());return x?.kind||'personal'}
function refreshDashboard(){const now=Date.now();$('totalMeetings').textContent=events.length+serverManagedCount;$('upcomingMeetings').textContent=events.filter(x=>new Date(x.start).getTime()>=now).length;$('completedMeetings').textContent=events.filter(x=>['recorded','processed'].includes(x.status)).length+serverManagedCount;const sel=$('recordingMeeting');if(sel){const keep=sel.value;sel.replaceChildren(new Option('Create or select a meeting first',''));for(const ev of events){const o=new Option(ev.title,ev.id);sel.add(o)}if(keep)sel.value=keep}}
function renderAccounts(){const root=$('accountRows');root.replaceChildren();if(!settings.accounts.length){root.textContent='No email accounts added yet.';return}for(const a of settings.accounts){const row=document.createElement('div');row.className='account';const info=document.createElement('div'),title=document.createElement('b'),meta=document.createElement('small'),select=document.createElement('select'),remove=document.createElement('button');title.textContent=a.label||a.email;meta.textContent=(a.provider||'calendar')+' · '+a.email+' · source classification only until provider connection is authorised';select.innerHTML='<option value="official">Official</option><option value="personal">Personal</option>';select.value=a.kind;select.onchange=()=>{a.kind=select.value;saveSettings();events.forEach(e=>{if(e.accountEmail?.toLowerCase()===a.email.toLowerCase())e.classification=a.kind});save();render();toast('Account classification updated.')};remove.textContent='Remove';remove.className='quiet';remove.onclick=()=>{settings.accounts=settings.accounts.filter(x=>x.email!==a.email);saveSettings();renderAccounts()};info.append(title,meta);row.append(info,select,remove);root.append(row)}}
$('callingName').value=settings.callingName||'';if(settings.callingName)$('welcome').textContent='Hi there, '+settings.callingName+'! What meeting would you like to organise today?';$('storageChoice').value=settings.storageChoice||'local';$('saveProfile').onclick=()=>{settings.callingName=$('callingName').value.trim();saveSettings();$('welcome').textContent='Hi there, '+(settings.callingName||window.meetingUser||'there')+'! What meeting would you like to organise today?';toast('Calling name saved on this device.')};
$('addAccount').onsubmit=async e=>{e.preventDefault();const f=e.target,email=f.elements.email.value.trim(),provider=f.elements.provider.value;if(provider==='caldav'){$('accountStatus').textContent='Automatic CalDAV connection is not enabled yet. This provider requires a secure endpoint and credential flow.';return}try{$('accountStatus').textContent='Opening secure provider authorisation…';const d=await api('/api/calendar-connections/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({provider,email,label:f.elements.label.value.trim()||email,classification:f.elements.kind.value})});location.href=d.authorization_url}catch(err){$('accountStatus').textContent=err.message}};$('connectGoogleProvider').onclick=()=>{const email=prompt('Google Calendar email address');if(email)startCalendarConnect('google',email,'personal')};$('connectMicrosoftProvider').onclick=()=>{const email=prompt('Microsoft 365 / Outlook calendar email address');if(email)startCalendarConnect('microsoft',email,'official')};async function startCalendarConnect(provider,email,classification){try{const d=await api('/api/calendar-connections/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({provider,email,classification,label:email})});location.href=d.authorization_url}catch(e){toast(e.message)}}
$('storageChoice').onchange=()=>{settings.storageChoice=$('storageChoice').value;saveSettings();$('storageHint').textContent=settings.storageChoice==='local'?'Local device storage selected. Folder selection and download are available; browser support varies.':settings.storageChoice==='app'?'Meeting MoM R2 storage selected. Use Online upload mode or Upload to Meeting MoM after recording.':'Personal cloud drive selected as a preference only. Connect a provider before uploads can be enabled.'};
$('exportSettings').onclick=()=>$('export').click();$('logoutSettings').onclick=()=>$('logout').click();
$('welcomeRecord').onclick=()=>{document.querySelector('[data-tab="recorder"]').click();if(!$('recordingMeeting').value){const ev={id:'manual_'+crypto.randomUUID(),title:'New meeting',start:new Date().toISOString(),end:new Date(Date.now()+3600000).toISOString(),source:'Manual',meetingType:'General Discussion',classification:'official',edited:true,status:'planned'};events.push(ev);save();render();$('recordingMeeting').value=ev.id;$('recordingTitle').value=ev.title}};
$('recordingMeeting').onchange=()=>{const ev=events.find(x=>x.id===$('recordingMeeting').value);if(ev){$('recordingTitle').value=ev.title;$('recordingHint').textContent='Recording for '+ev.title+' · '+(ev.meetingType||'General Discussion')+' · '+(ev.classification||'official')}};
$('startRecording').addEventListener('click',()=>{const ev=events.find(x=>x.id===$('recordingMeeting').value);if(ev){ev.status='recording';ev.title=$('recordingTitle').value||ev.title;save();refreshDashboard()}});
renderAccounts();refreshDashboard();loadCalendarEvents();
api('/api/meetings').then(d=>{serverMeetings=d.meetings||[];serverManagedCount=serverMeetings.length;renderMeetingList();refreshDashboard()}).catch(()=>{});
render();restoreLatestLocalRecording();`;
 return html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Meeting MoM Calendar</title><style>
 :root{font:15px Inter,system-ui,sans-serif;color:#eaf0ff;background:#0b1220;color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:22px;background:radial-gradient(ellipse at 15% 0%,#1d3154 0,transparent 38%),#0b1220}.shell{max-width:1200px;margin:auto;background:#121e31;border:1px solid #293b58;border-radius:22px;padding:24px;box-shadow:0 20px 70px #0006}.top,.toolbar,.actions,.dialogtop{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.eyebrow{font-size:11px;letter-spacing:2px;color:#83b9ff;font-weight:800}h1{font-size:clamp(25px,4vw,36px);margin:6px 0}h2{font-size:19px}p{color:#aebbd0;line-height:1.5}.tabs{display:flex;gap:8px;border-bottom:1px solid #30415d;margin:22px 0 18px}.tabs button{background:none;color:#aebbd0;border:0;border-bottom:2px solid transparent;border-radius:0}.tabs button.active{color:#fff;border-color:#70a9ff}.toolbar{justify-content:flex-start;margin:12px 0}.toolbar strong{min-width:180px}button,select,input,textarea{font:inherit;border-radius:10px;padding:10px 13px;border:1px solid #435673;background:#0d1728;color:#eaf0ff}button{cursor:pointer}button:disabled{opacity:.4;cursor:not-allowed}.quiet{background:#1a2a42}.primary{background:#397de8;border:0;color:white;font-weight:700}.secondary{background:#243955}.filebtn{display:inline-flex;align-items:center;justify-content:center;padding:11px 15px;border-radius:10px;cursor:pointer}.summary{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:16px 0}.summary div{background:#1a2a42;padding:12px 15px;border-radius:13px}.summary b{display:block;font-size:24px}.summary span,.hint,small{font-size:12px;color:#9eafc8}.panel{background:#172840;border:1px solid #304766;border-radius:14px;padding:16px;margin:14px 0}.panel h3{margin:0 0 8px}.panel button{margin:5px 8px 5px 0}.panel hr{border:0;border-top:1px solid #30415d;margin:18px 0}.calendar{border:1px solid #30415d;border-radius:14px;overflow:hidden}.gridview{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}.daycell{min-height:105px;padding:7px;border-right:1px solid #30415d;border-bottom:1px solid #30415d;min-width:0}.daycell.today{background:#1b3454}.dayhead{font-size:12px;color:#aabbd4;margin-bottom:7px}.eventchip{display:block;width:100%;text-align:left;background:#234a78;border:0;padding:6px 7px;margin:3px 0;font-size:11px;white-space:normal;overflow-wrap:anywhere}.agenda{padding:8px 14px}.hourrow{display:grid;grid-template-columns:55px 1fr;min-height:48px;border-bottom:1px solid #293b58}.hourrow>span{font-size:12px;color:#9eafc8;padding-top:9px}.hourslot{padding:3px}.actions{justify-content:flex-start;margin:15px 0}.account,.listitem{display:flex;align-items:center;justify-content:space-between;gap:15px;padding:16px 0;border-bottom:1px solid #30415d}.account p{margin:5px 0}.account small{display:block}.listitem{align-items:flex-start;flex-direction:column}.listitem button{max-width:100%}.managed-detail{margin-top:18px;padding:18px;border:1px solid #3b5274;border-radius:16px;background:#172840}.managed-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.managed-head h3{margin:0}.managed-head button{width:auto;margin:0}.managed-state{margin-top:12px;font-weight:800;color:#b9d8ff}.managed-progress{height:10px;border-radius:99px;background:#30415d;overflow:hidden;margin:10px 0}.managed-progress i{display:block;height:100%;background:#4ade80;transition:width .3s}.managed-file{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 0;border-top:1px solid #30415d}.managed-file small{display:block}.managed-download{white-space:nowrap;background:#244b78;padding:8px 12px;border-radius:9px;text-decoration:none}.managed-error{color:#fca5a5;background:#451f2a;padding:10px;border-radius:9px}.managed-history{font-size:12px;padding:7px 0;border-top:1px solid #30415d;color:#c3d0e4}label{display:block;margin:12px 0 5px}label input,label textarea{display:block;width:100%;margin-top:5px}dialog{width:min(94vw,520px);background:#15243a;color:#eef3ff;border:1px solid #476080;border-radius:16px;padding:22px}dialog::backdrop{background:#020617bb}.dialogtop{margin-bottom:12px}#toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#294b70;padding:12px 18px;border-radius:12px;opacity:0;pointer-events:none;transition:.2s}#toast.show{opacity:1}.hint{margin-top:12px}@media(max-width:700px){.tabs{overflow-x:auto;flex-wrap:nowrap;-webkit-overflow-scrolling:touch}.tabs button{flex:none;white-space:nowrap}select,input,textarea{max-width:100%}body{padding:7px}.shell{padding:14px;border-radius:15px}.gridview{grid-template-columns:repeat(2,minmax(0,1fr))}.daycell{min-height:90px}.summary b{font-size:20px}.toolbar select{width:100%}.account{align-items:flex-start;flex-direction:column}.account button,.account .filebtn{width:100%}.top{align-items:flex-start}}
 </style><main class="shell">${content}</main><script>${script}</script></html>`);
}
function page(title, content, script = "") { return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark;font:16px system-ui}body{margin:0;background:#101827;color:#eef2ff;display:grid;min-height:100vh;place-items:center}.card{width:min(92vw,620px);box-sizing:border-box;background:#1b2638;border:1px solid #34445e;border-radius:18px;padding:28px;box-shadow:0 18px 60px #0005}h1{font-size:1.5rem;margin:0 0 8px}p{color:#b7c4d9;line-height:1.5}label{display:block;margin:16px 0 6px;color:#d9e2f1}input,textarea,button{font:inherit;width:100%;box-sizing:border-box;border-radius:10px;padding:12px;border:1px solid #53637d;background:#101827;color:#eef2ff}button{margin-top:20px;background:#2563eb;border:0;font-weight:650;cursor:pointer}button:disabled{opacity:.5}small{color:#aab8cc}.status{margin-top:16px;white-space:pre-wrap;color:#9ed5b0}.bar{height:8px;background:#34445e;border-radius:8px;overflow:hidden;margin-top:12px}.bar>i{display:block;height:100%;width:0;background:#60a5fa;transition:width .2s}a{color:#93c5fd}
</style><main class="card">${content}</main><script>${script}</script></html>`; }
async function validateShare(env, token) {
  if (!token || token.length < 30) return null;
  const row = await env.DB.prepare("SELECT token_hash, expires_at, max_upload_bytes, max_uses, used_count, disabled FROM share_links WHERE token_hash = ?").bind(await sha(token)).first();
  if (!row || row.disabled || Date.now() > row.expires_at || row.used_count >= row.max_uses) return null;
  return row;
}
// An upload is "dispatching:<ms>" from the moment one request claims it until GitHub's acceptance is recorded in D1.
const DISPATCH_GRACE_MS = 5*60*1000;
const isDispatching = (state) => String(state||"").startsWith("dispatching:");
async function findDispatchedRun(env, meetingId, sinceMs) {
  const since = new Date(sinceMs - 60000).toISOString().replace(/\.\d{3}Z$/,"Z");
  const response = await fetch("https://api.github.com/repos/" + (env.GITHUB_REPOSITORY || "RamakrishnaSemaladhari/meeting-mom-online") + "/actions/workflows/meeting-mom-r2.yml/runs?event=repository_dispatch&per_page=100&created=" + encodeURIComponent(">=" + since), {
    headers:{ "authorization":"Bearer " + env.GITHUB_TOKEN, "accept":"application/vnd.github+json", "x-github-api-version":"2022-11-28", "user-agent":"meeting-mom-r2-gateway" }
  });
  if (!response.ok) throw new Error("Cannot confirm the earlier dispatch: GitHub run list returned HTTP " + response.status);
  const runs = (await response.json()).workflow_runs || [];
  return runs.some(r => String(r.display_title||r.name||"").endsWith(" " + meetingId) && !["cancelled","skipped"].includes(r.conclusion));
}
async function moveState(env, id, from, to) {
  const result = await env.DB.prepare("UPDATE upload_intents SET state=? WHERE id=? AND state=?").bind(to,id,from).run();
  return result.meta.changes === 1;
}
async function recordDispatched(env, id, hash, claim) {
  // One transaction, both guarded by the claim, so the share link is counted exactly once.
  await env.DB.batch([
    env.DB.prepare("UPDATE share_links SET used_count=used_count+1 WHERE token_hash=? AND EXISTS (SELECT 1 FROM upload_intents WHERE id=? AND state=?)").bind(hash,id,claim),
    env.DB.prepare("UPDATE upload_intents SET state='queued' WHERE id=? AND state=?").bind(id,claim)
  ]);
}
async function dispatch(env, payload) {
  const response = await fetch("https://api.github.com/repos/" + (env.GITHUB_REPOSITORY || "RamakrishnaSemaladhari/meeting-mom-online") + "/dispatches", {
    method:"POST", headers:{ "authorization":"Bearer " + env.GITHUB_TOKEN, "accept":"application/vnd.github+json", "content-type":"application/json", "x-github-api-version":"2022-11-28", "user-agent":"meeting-mom-r2-gateway" },
    body:JSON.stringify({event_type:"meeting-ready-r2",client_payload:payload})
  });
  if (response.status !== 204) {
    const error = new Error("GitHub dispatch failed with HTTP " + response.status + ": " + (await response.text()).slice(0,300));
    error.rejected = response.status >= 400 && response.status < 500; // definitely not accepted
    throw error;
  }
}
async function syncR2ArtifactsForMeeting(env, meetingId, meeting, processorStatus = {}) {
  if (!meeting || meeting.storage_kind !== "managed_r2" || !meeting.storage_prefix) return 0;
  const reviewOnly = String(processorStatus.output_policy || '').toUpperCase() === 'TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM';
  let cursor, indexed = 0;
  do {
    const page = await env.BUCKET.list({ prefix: meeting.storage_prefix, limit: 1000, cursor });
    for (const object of page.objects || []) {
      const key = String(object.key || "");
      if (!key.startsWith(meeting.storage_prefix) || key.includes("..") || key.startsWith("/")) continue;
      const relative = key.slice(meeting.storage_prefix.length);
      if (!relative || relative.startsWith("BATCHES/") || relative.startsWith("EDIT_HISTORY/") || relative.endsWith("/") || ["PROCESSING_STATUS.json","meeting_metadata.json"].includes(relative)) continue;
      const name = relative.split("/").pop();
      if (reviewOnly && (!relative.startsWith("TRANSCRIPT/") || !["REVIEW ONLY - Timestamped Transcript.txt","PROCESSING QUALITY SUMMARY.txt"].includes(name))) continue;
      const lower = name.toLowerCase();
      const kind = lower.includes("transcript") ? "transcript" :
        lower.includes("translation") ? "translation" :
        lower.includes("evidence") ? "ai_evidence" :
        lower.includes("summary") ? "summary" :
        lower.includes("mom") || lower.endsWith(".docx") ? "meeting_minutes" :
        lower.includes("status") ? "processing_status" :
        lower.includes("metadata") ? "meeting_metadata" :
        lower.includes("audio") || /\.(mp3|m4a|wav|aac|ogg|flac|mp4|webm)$/i.test(name) ? "original_audio" : "processor_output";
      const ext = lower.split(".").pop();
      const mime = object.httpMetadata?.contentType || ({
        txt:"text/plain; charset=utf-8", md:"text/markdown; charset=utf-8",
        json:"application/json", docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        pdf:"application/pdf", wav:"audio/wav", mp3:"audio/mpeg", m4a:"audio/mp4",
        webm:"audio/webm", mp4:"video/mp4"
      }[ext] || "application/octet-stream");
      await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,object_key,created_at) VALUES (?,?,?,?,?,?,?,'managed_r2',?,?) ON CONFLICT(object_key) WHERE object_key IS NOT NULL DO UPDATE SET artifact_kind=excluded.artifact_kind,display_name=excluded.display_name,mime_type=excluded.mime_type,byte_size=excluded.byte_size WHERE meeting_artifacts.meeting_id=excluded.meeting_id AND meeting_artifacts.owner_user_id=excluded.owner_user_id")
        .bind(crypto.randomUUID(), meetingId, meeting.owner_user_id, kind, name, mime, Number(object.size)||0, key, Date.now()).run();
      indexed++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return indexed;
}
function guestTrackingPage(token) { const body="<h1>Meeting MoM — Processing Status</h1><p>Your recording has been received. This page shows verified processing updates for this upload.</p><div id=\"status\" class=\"status\">Checking status…</div><div class=\"bar\"><i id=\"fill\"></i></div><div id=\"steps\"></div><p id=\"updated\" class=\"small\"></p><div id=\"outputs\"></div><button id=\"refresh\">Refresh status</button>"; const script="const token="+JSON.stringify(token)+",st=document.getElementById('status'),steps=document.getElementById('steps'),fill=document.getElementById('fill');const labels=['QUEUED','DOWNLOADING','CONVERTING','TRANSCRIBING','TRANSLATING','ANALYZING','SUMMARIZING','GENERATING_MOM','UPLOADING','COMPLETED','PARTIAL','FAILED'];function esc(x){return String(x||'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}async function load(){try{const r=await fetch('/api/guest-status?token='+encodeURIComponent(token),{cache:'no-store'}),d=await r.json();if(!r.ok)throw Error(d.error||'Status unavailable');const n=labels.indexOf(d.status),p=d.progress_percent;st.innerHTML='<b>'+esc(d.title)+'</b><br><strong>'+esc(d.status)+'</strong><br>'+esc(d.message)+(d.error_message?'<br><span class=\"error\">'+esc(d.error_code)+' · '+esc(d.error_message)+'</span>':'');fill.style.width=(p===null?0:Math.max(0,Math.min(100,p)))+'%';steps.innerHTML=labels.map((x,i)=>'<div class=\"step '+(i<n?'done':i===n?'active':'')+'\">'+(i<n?'✓':i===n?'●':'○')+' '+x.replaceAll('_',' ')+'</div>').join('');document.getElementById('updated').textContent='Last updated: '+(d.updated_at?new Date(d.updated_at).toLocaleString():'Awaiting processor update');document.getElementById('outputs').innerHTML=(d.artifacts||[]).map(a=>'<div><a href=\"/api/guest-download?token='+encodeURIComponent(token)+'&key='+encodeURIComponent(a.object_key)+'\">'+esc(a.display_name)+'</a> · '+esc(a.artifact_kind)+'</div>').join('');}catch(e){st.textContent=e.message;}}document.getElementById('refresh').onclick=load;load();setInterval(load,10000);"; return html(page("Meeting MoM Status",body,script)); }

function uploadPage(token) {
  const content = `<h1>Meeting MoM — Secure Upload</h1><p>This private upload link is intended for one meeting recording. The file is transferred directly to private object storage.</p>
<form id="f"><label>Meeting title</label><input name="title" maxlength="120" required placeholder="Meeting title"><label>Meeting date</label><input name="date" type="date"><label>Start time</label><input name="start_time" type="time"><label>End time</label><input name="end_time" type="time"><label>Venue / mode</label><input name="venue" maxlength="200"><label>Agenda / notes</label><textarea name="agenda" rows="3" maxlength="5000"></textarea><label>Audio recording</label><input name="audio" type="file" accept="audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac,.mp4,.webm" required><small>Keep this page open until the upload is confirmed.</small><button id="go">Upload recording securely</button></form><div class="bar"><i id="bar"></i></div><div class="status" id="status" role="status"></div>`;
  const script = `const token=${JSON.stringify(token)};const f=document.getElementById('f'),btn=document.getElementById('go'),st=document.getElementById('status'),bar=document.getElementById('bar');f.addEventListener('submit',async e=>{e.preventDefault();const file=f.elements.audio.files[0];if(!file)return;btn.disabled=true;st.textContent='Preparing secure upload…';try{const meta={title:f.elements.title.value,date:f.elements.date.value,start_time:f.elements.start_time.value,end_time:f.elements.end_time.value,venue:f.elements.venue.value,agenda:f.elements.agenda.value};const ir=await fetch('/api/upload-intent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token,file_name:file.name,mime_type:file.type||'application/octet-stream',size:file.size,metadata:meta})});const intent=await ir.json();if(!ir.ok)throw new Error(intent.error||'Could not prepare upload');if(!intent.already_uploaded){if(file.size>8*1024*1024){const sr=await fetch('/api/multipart/'+encodeURIComponent(intent.upload_id)+'/start',{method:'POST',headers:{authorization:'Bearer '+token}}),started=await sr.json();if(!sr.ok)throw new Error(started.error||'Could not start resumable upload');if(!started.already_uploaded){const partSize=started.part_size||16*1024*1024,done=new Set((started.uploaded_parts||[]).map(p=>p.partNumber)),total=Math.ceil(file.size/partSize);for(let offset=0,part=1;offset<file.size;offset+=partSize,part++){if(done.has(part))continue;const end=Math.min(file.size,offset+partSize),pr=await fetch('/api/multipart/'+encodeURIComponent(intent.upload_id)+'/'+part,{method:'PUT',headers:{authorization:'Bearer '+token,'content-type':'application/octet-stream'},body:file.slice(offset,end)}),pd=await pr.json();if(!pr.ok)throw new Error(pd.error||('Upload part '+part+' failed'));const percent=Math.round(end/file.size*100);bar.style.width=percent+'%';st.textContent='Uploading recording… '+percent+'% · part '+part+' of '+total;}const fr=await fetch('/api/multipart/'+encodeURIComponent(intent.upload_id)+'/complete',{method:'POST',headers:{authorization:'Bearer '+token}}),fd=await fr.json();if(!fr.ok)throw new Error(fd.error||'Could not complete multipart upload');}}else{st.textContent='Uploading '+file.name+'…';const xhr=new XMLHttpRequest();await new Promise((resolve,reject)=>{xhr.open('PUT',intent.upload_url);xhr.setRequestHeader('authorization','Bearer '+token);xhr.setRequestHeader('content-type',file.type||'application/octet-stream');xhr.upload.onprogress=e=>{if(e.lengthComputable){const p=Math.round(e.loaded/e.total*100);bar.style.width=p+'%';st.textContent='Uploading recording… '+p+'%';}};xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve():reject(new Error('Upload failed: HTTP '+xhr.status));xhr.onerror=()=>reject(new Error('Network error during upload'));xhr.send(file);});}}else{bar.style.width='100%';}st.textContent='Upload complete. Registering meeting for processing…';const cr=await fetch('/api/complete/'+encodeURIComponent(intent.upload_id),{method:'POST',headers:{authorization:'Bearer '+token}});const done=await cr.json();if(!cr.ok)throw new Error(done.error||'Could not register meeting');bar.style.width='100%';st.innerHTML='Recording received. <b>Processing has been queued.</b> You can close this page and track progress here: <a href="/track/'+encodeURIComponent(token)+'">Open secure status tracker</a>';}catch(err){st.textContent=err.message;btn.disabled=false;}});`;
  return html(page("Secure Meeting Upload",content,script));
}
function adminPage() {
  const content = `<h1>Meeting MoM — Create Upload Link</h1><p>Administrator access is required. Create a time-limited link for a guest to upload one recording.</p><form id="f"><label>Admin token</label><input name="token" type="password" required autocomplete="off"><label>Meeting title (optional)</label><input name="title" maxlength="120" placeholder="Meeting title"><label>Link validity (hours)</label><input name="ttl" type="number" min="1" max="168" value="24"><label>Maximum audio size (MB)</label><input name="size" type="number" min="1" max="2048" value="2048"><button>Create secure upload link</button></form><div class="status" id="out"></div>`;
  const script = `document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const f=e.target,o=document.getElementById('out');o.textContent='Creating…';const r=await fetch('/api/share-links',{method:'POST',headers:{authorization:'Bearer '+f.elements.token.value,'content-type':'application/json'},body:JSON.stringify({title:f.elements.title.value,ttl_hours:Number(f.elements.ttl.value),max_upload_bytes:Number(f.elements.size.value)*1024*1024})});const d=await r.json();if(!r.ok){o.textContent=d.error||'Failed';return;}const link=location.origin+d.url;o.innerHTML='Upload link created. Copy and share it:<br><a href="'+link+'">'+link+'</a><br>Expires: '+new Date(d.expires_at).toLocaleString();});`;
  return html(page("Meeting MoM Admin",content,script));
}
export default {
 async scheduled(controller,env,ctx) { ctx.waitUntil(refreshAccountUsage(env)); },
 async fetch(request, env) {
  const url = new URL(request.url), rawPath = url.pathname, basePath = rawPath === "/mom" || rawPath === "/mom/" || rawPath.startsWith("/mom/") ? "/mom" : "", path = basePath ? (rawPath.slice(4) || "/") : rawPath;
  const guestRoute = path === "/health" || path.startsWith("/share/") || path.startsWith("/track/") || path === "/api/guest-status" || path === "/api/guest-download" || path === "/api/upload-intent" || path.startsWith("/api/upload/") || path.startsWith("/api/multipart/") || path.startsWith("/api/complete/") || path === "/internal/quota-reserve" || path === "/internal/index-artifacts";
  if (env.APP_MODE === "guest" && !guestRoute) return json({error:"Not found"},404);
  if (env.APP_MODE === "portal" && guestRoute) return json({error:"Not found"},404);
  const portalOrigins = [env.PORTAL_ORIGIN, "https://5checkmate.com", "https://meeting-mom-v2-staging.kingramakrishna.workers.dev"].filter(Boolean);
  const requestOrigin = request.headers.get("origin");
  if (request.method === "OPTIONS" && guestRoute && portalOrigins.includes(requestOrigin)) return new Response(null,{status:204,headers:{"access-control-allow-origin":requestOrigin,"access-control-allow-methods":"GET, POST, PUT, OPTIONS","access-control-allow-headers":"authorization, content-type","access-control-max-age":"600","vary":"Origin"}});
  try {
   if (request.method === "GET" && path === "/health") return json({ok:true,service:"meeting-mom-r2-gateway",storage:"r2"});
   if (request.method === "GET" && (rawPath === "/mom" || rawPath === "/mom/")) return appPage();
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

   if (request.method === "GET" && path === "/api/calendar-connections/callback") {
    const state=String(url.searchParams.get("state")||""),code=String(url.searchParams.get("code")||"");
    if(!state||!code)return html(page("Calendar connection not completed","<h1>Calendar connection not completed</h1><p>The provider did not return an authorisation code. Return to Meeting MoM and try again.</p>"),400);
    const stateHash=await sha(state),pending=await env.DB.prepare("SELECT * FROM calendar_oauth_states WHERE state_hash=? AND expires_at>?").bind(stateHash,Date.now()).first();
    if(!pending)return html(page("Calendar connection expired","<h1>Connection expired</h1><p>This authorisation request is invalid or expired. Return to Meeting MoM and start again.</p>"),400);
    await env.DB.prepare("DELETE FROM calendar_oauth_states WHERE state_hash=?").bind(stateHash).run();
    const google=pending.provider==="google",clientId=google?env.GOOGLE_CALENDAR_CLIENT_ID:env.MICROSOFT_CALENDAR_CLIENT_ID,clientSecret=google?env.GOOGLE_CALENDAR_CLIENT_SECRET:env.MICROSOFT_CALENDAR_CLIENT_SECRET;
    if(!clientId||!clientSecret||!env.CALENDAR_TOKEN_ENCRYPTION_KEY)return html(page("Calendar connection unavailable","<h1>Calendar connection unavailable</h1><p>Provider application or secure token storage is not configured. No calendar was connected.</p>"),503);
    const redirectUri=url.origin+basePath+"/api/calendar-connections/callback",tokenUrl=google?"https://oauth2.googleapis.com/token":"https://login.microsoftonline.com/common/oauth2/v2.0/token";
    const form=new URLSearchParams({client_id:clientId,client_secret:clientSecret,grant_type:"authorization_code",code,redirect_uri:redirectUri,code_verifier:pending.code_verifier});
    const tr=await fetch(tokenUrl,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:form});
    const td=await tr.json();if(!tr.ok||!td.access_token)return html(page("Calendar authorisation failed","<h1>Calendar authorisation failed</h1><p>The provider did not issue a usable token. Check provider app settings and try again.</p>"),400);
    const profile=await calendarProviderProfile(pending.provider,td.access_token);if(!profile.email)return html(page("Calendar account unavailable","<h1>Could not identify calendar account</h1><p>The provider did not return an email address. No connection was saved.</p>"),400);
    const access=await encryptCalendarToken(env,td.access_token),refresh=td.refresh_token?await encryptCalendarToken(env,td.refresh_token):null,now=Date.now(),connectionId=crypto.randomUUID();
    const existing=await env.DB.prepare("SELECT connection_id FROM calendar_connections WHERE owner_user_id=? AND provider=? AND provider_account_id=?").bind(pending.owner_user_id,pending.provider,profile.id).first();
    if(existing){await env.DB.prepare("UPDATE calendar_connections SET email=?,label=?,classification=?,status='connected',access_token_ciphertext=?,access_token_iv=?,refresh_token_ciphertext=?,refresh_token_iv=?,token_expires_at=?,scopes=?,last_sync_error='',updated_at=? WHERE connection_id=? AND owner_user_id=?").bind(profile.email,pending.label||profile.email,pending.classification,access.cipher,access.iv,refresh?.cipher||null,refresh?.iv||null,now+Number(td.expires_in||3600)*1000,String(td.scope||""),now,existing.connection_id,pending.owner_user_id).run();}
    else{await env.DB.prepare("INSERT INTO calendar_connections(connection_id,owner_user_id,provider,provider_account_id,email,label,classification,status,access_token_ciphertext,access_token_iv,refresh_token_ciphertext,refresh_token_iv,token_expires_at,scopes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'connected',?,?,?,?,?,?,?,?)").bind(connectionId,pending.owner_user_id,pending.provider,profile.id,profile.email,pending.label||profile.email,pending.classification,access.cipher,access.iv,refresh?.cipher||null,refresh?.iv||null,now+Number(td.expires_in||3600)*1000,String(td.scope||""),now,now).run();}
    return Response.redirect(url.origin+(basePath||"")+(basePath?"/":"/app")+"?calendar=connected",302);
   }
   if (request.method === "GET" && path === "/api/calendar-connections") {
    let user;try{user=await requireApplicationUser(request,env);}catch{return json({error:"Authentication required."},401);}
    const rows=await env.DB.prepare("SELECT connection_id,provider,email,label,classification,status,scopes,last_synced_at,last_sync_error,created_at,updated_at FROM calendar_connections WHERE owner_user_id=? AND status<>'disconnected' ORDER BY created_at").bind(user.user_id).all();
    return json({ok:true,connections:rows.results||[]});
   }
   if (request.method === "POST" && path === "/api/calendar-connections/start") {
    const denied=originDenied(request);if(denied)return denied;
    let user;try{user=await requireApplicationUser(request,env);}catch{return json({error:"Authentication required."},401);}
    const body=await request.json(),provider=String(body.provider||""),email=String(body.email||"").trim().toLowerCase(),classification=body.classification==="official"?"official":"personal",label=String(body.label||email).trim().slice(0,80);
    if(!["google","microsoft"].includes(provider))return json({error:"Use Google or Microsoft for automatic OAuth connection. CalDAV support is a separate provider flow."},400);
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:"Enter a valid calendar email address."},400);
    const google=provider==="google",clientId=google?env.GOOGLE_CALENDAR_CLIENT_ID:env.MICROSOFT_CALENDAR_CLIENT_ID,clientSecret=google?env.GOOGLE_CALENDAR_CLIENT_SECRET:env.MICROSOFT_CALENDAR_CLIENT_SECRET;
    if(!clientId||!clientSecret||!env.CALENDAR_TOKEN_ENCRYPTION_KEY)return json({error:"Calendar provider setup is incomplete. Configure the provider client ID, client secret and CALENDAR_TOKEN_ENCRYPTION_KEY before connecting users."},503);
    const state=randomToken(),verifier=randomToken()+randomToken(),challenge=b64url(await crypto.subtle.digest("SHA-256",enc.encode(verifier))),now=Date.now();
    await env.DB.prepare("DELETE FROM calendar_oauth_states WHERE expires_at<=?").bind(now).run();
    await env.DB.prepare("INSERT INTO calendar_oauth_states(state_hash,owner_user_id,provider,email_hint,label,classification,code_verifier,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(await sha(state),user.user_id,provider,email,label,classification,verifier,now+10*60*1000,now).run();
    const redirectUri=url.origin+basePath+"/api/calendar-connections/callback",authUrl=new URL(google?"https://accounts.google.com/o/oauth2/v2/auth":"https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    authUrl.search=new URLSearchParams({client_id:clientId,response_type:"code",redirect_uri:redirectUri,response_mode:"query",scope:google?"openid email https://www.googleapis.com/auth/calendar.readonly":"openid profile email offline_access User.Read Calendars.Read",state,code_challenge:challenge,code_challenge_method:"S256",access_type:"offline",prompt:"consent select_account"}).toString();
    return json({ok:true,authorization_url:authUrl.toString()});
   }
   if (request.method === "DELETE" && path.startsWith("/api/calendar-connections/")) {
    const denied=originDenied(request);if(denied)return denied;
    let user;try{user=await requireApplicationUser(request,env);}catch{return json({error:"Authentication required."},401);}
    const id=decodeURIComponent(path.slice("/api/calendar-connections/".length));await env.DB.prepare("UPDATE calendar_connections SET status='disconnected',access_token_ciphertext='',access_token_iv='',refresh_token_ciphertext=NULL,refresh_token_iv=NULL,updated_at=? WHERE connection_id=? AND owner_user_id=?").bind(Date.now(),id,user.user_id).run();
    return json({ok:true});
   }
   if (request.method === "GET" && path === "/api/calendar-events") {
    let user; try { user=await requireApplicationUser(request,env); } catch { return json({error:"Authentication required."},401); }
    const rows=await env.DB.prepare("SELECT event_id AS id,title,start_at AS start,end_at AS end,source,meeting_type AS meetingType,classification,status,stage,progress_percent,message,stage_history_json,updated_at FROM meeting_calendar_events WHERE owner_user_id=? ORDER BY start_at").bind(user.user_id).all();
    return json({ok:true,events:(rows.results||[]).map(x=>({...x,history:JSON.parse(x.stage_history_json||'[]'),stage_history_json:undefined}))});
   }
   if (request.method === "POST" && path === "/api/calendar-events/sync") {
    const denied=originDenied(request); if(denied)return denied;
    let user; try { user=await requireApplicationUser(request,env); } catch { return json({error:"Authentication required."},401); }
    const body=await request.json(), items=Array.isArray(body.events)?body.events:[];
    if(items.length>500) return json({error:"A sync batch may contain at most 500 calendar events."},413);
    const now=Date.now(); let saved=0;
    for(const ev of items){
      const id=String(ev.id||"").slice(0,180),title=cleanTitle(ev.title),start=String(ev.start||""),end=String(ev.end||"");
      if(!id||!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end))||Date.parse(end)<=Date.parse(start)) continue;
      const status=String(ev.status||"planned").toLowerCase()==="recording"?"RECORDING":String(ev.status||"").toLowerCase()==="recorded"?"RECORDED_LOCAL":"SCHEDULED";
      const old=await env.DB.prepare("SELECT status,stage_history_json FROM meeting_calendar_events WHERE event_id=? AND owner_user_id=?").bind(id,user.user_id).first();
      const history=old?JSON.parse(old.stage_history_json||"[]"):[];
      if(!old||old.status!==status) history.push({status,stage:status,message:"Calendar record synchronised",at:new Date(now).toISOString()});
      await env.DB.prepare("INSERT INTO meeting_calendar_events(event_id,owner_user_id,title,start_at,end_at,source,meeting_type,classification,status,stage,progress_percent,message,stage_history_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'',?,?) ON CONFLICT(event_id,owner_user_id) DO UPDATE SET title=excluded.title,start_at=excluded.start_at,end_at=excluded.end_at,source=excluded.source,meeting_type=excluded.meeting_type,classification=excluded.classification,status=excluded.status,stage=excluded.stage,stage_history_json=excluded.stage_history_json,updated_at=excluded.updated_at")
       .bind(id,user.user_id,title,start,end,String(ev.source||"Manual").slice(0,100),String(ev.meetingType||"General Discussion").slice(0,80),ev.classification==="official"?"official":"personal",status,status,JSON.stringify(history.slice(-100)),now).run();
      saved++;
    }
    return json({ok:true,saved});
   }
   if (request.method === "GET" && path === "/api/meetings") {
    let user; try { user=await requireApplicationUser(request,env); } catch { return json({error:"Authentication required."},401); }
    const rows=await env.DB.prepare("SELECT meeting_id,title,meeting_date,created_at,storage_kind,storage_prefix FROM meeting_records WHERE owner_user_id=? AND deleted_at IS NULL ORDER BY meeting_date DESC,created_at DESC").bind(user.user_id).all();
    const meetings=[];
    for(const row of rows.results||[]){
      let processor=null;
      if(row.storage_kind==="managed_r2" && row.storage_prefix){
        const obj=await env.BUCKET.get(row.storage_prefix+"PROCESSING_STATUS.json");
        if(obj){try{processor=await obj.json();}catch(_){}}
      }
      const artifacts=await env.DB.prepare("SELECT artifact_kind,display_name,mime_type,byte_size,created_at FROM meeting_artifacts WHERE meeting_id=? AND owner_user_id=? ORDER BY created_at").bind(row.meeting_id,user.user_id).all();
      const status=processor?.status|| (row.storage_kind==="external_reference"?"REFERENCE_ONLY":"REGISTERED");
      meetings.push({...row,storage_prefix:undefined,status,stage:processor?.stage||status,progress_percent:processor?.progress_percent??null,message:processor?.message||"",updated_at:processor?.updated_at||null,completed_at:processor?.completed_at||null,error_code:processor?.error_code||null,error_message:processor?.error_message||null,history:Array.isArray(processor?.history)?processor.history:[],artifacts:artifacts.results||[]});
    }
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
    const meeting = await env.DB.prepare("SELECT meeting_id,title,meeting_date,created_at,storage_kind,storage_prefix,owner_user_id FROM meeting_records WHERE meeting_id=? AND owner_user_id=? AND deleted_at IS NULL").bind(meetingId,user.user_id).first();
    if (!meeting) return json({error:"Meeting not found."},404);
    if (meeting.storage_kind === "managed_r2" && meeting.storage_prefix) {
      const statusObject = await env.BUCKET.get(meeting.storage_prefix + "PROCESSING_STATUS.json");
      const processorStatus = statusObject ? await statusObject.json() : {};
      const terminalStatus = String(processorStatus.status || processorStatus.stage || "").toUpperCase();
      if (["COMPLETED", "PARTIAL", "FAILED"].includes(terminalStatus)) await syncR2ArtifactsForMeeting(env, meetingId, meeting, processorStatus);
    }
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
   if ((request.method === "GET" || request.method === "PUT") && path.startsWith("/api/editable-artifact/")) {
    if(request.method==="PUT"){const denied=originDenied(request);if(denied)return denied;}
    let user;try{user=await requireApplicationUser(request,env);}catch{return json({error:"Authentication required."},401);}
    const artifactId=decodeURIComponent(path.slice("/api/editable-artifact/".length));
    const artifact=await env.DB.prepare("SELECT a.artifact_id,a.meeting_id,a.display_name,a.mime_type,a.storage_kind,a.object_key,m.storage_prefix FROM meeting_artifacts a JOIN meeting_records m ON m.meeting_id=a.meeting_id WHERE a.artifact_id=? AND a.owner_user_id=? AND m.owner_user_id=? AND m.deleted_at IS NULL").bind(artifactId,user.user_id,user.user_id).first();
    if(!artifact||artifact.storage_kind!=="managed_r2"||!artifact.object_key||!artifact.object_key.startsWith(artifact.storage_prefix||""))return json({error:"Editable file not found."},404);
    if(!/\.(txt|md)$/i.test(artifact.display_name||"")||!/^text\/(plain|markdown)/i.test(artifact.mime_type||""))return json({error:"Only plain-text and Markdown meeting outputs can be edited in the browser. Download DOCX files to edit them in Word."},415);
    if(request.method==="GET"){
      const object=await env.BUCKET.get(artifact.object_key);if(!object)return json({error:"Stored file is missing."},404);
      return json({ok:true,artifact_id:artifactId,display_name:artifact.display_name,content:await object.text()});
    }
    const content=await request.text(),bytes=enc.encode(content);
    if(bytes.length>2*1024*1024)return json({error:"Edited text exceeds the 2 MB limit."},413);
    const old=await env.BUCKET.get(artifact.object_key),stamp=Date.now();
    if(old){const historyKey=(artifact.storage_prefix||"")+"EDIT_HISTORY/"+artifactId+"/"+stamp+"-"+artifact.display_name.replace(/[^a-zA-Z0-9._ -]/g,"_");await env.BUCKET.put(historyKey,old.body,{httpMetadata:{contentType:artifact.mime_type||"text/plain; charset=utf-8"}});}
    await env.BUCKET.put(artifact.object_key,content,{httpMetadata:{contentType:artifact.mime_type||"text/plain; charset=utf-8"},customMetadata:{edited_by:user.user_id,edited_at:String(stamp)}});
    await env.DB.prepare("UPDATE meeting_artifacts SET byte_size=? WHERE artifact_id=? AND owner_user_id=?").bind(bytes.length,artifactId,user.user_id).run();
    return json({ok:true,saved:true,byte_size:bytes.length,edited_at:new Date(stamp).toISOString(),backup_created:!!old});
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
    const statusObject=await env.BUCKET.get((meeting.storage_prefix||("meetings/"+meetingId+"/"))+"PROCESSING_STATUS.json"),processorStatus=statusObject?await statusObject.json():{};
    const reviewOnly=String(processorStatus.output_policy||"").toUpperCase()==="TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM";
    let indexed=0;
    for(const a of artifacts){
      const key=String(a.object_key||"");
      const prefix=meeting.storage_prefix||("meetings/"+meetingId+"/"),relative=key.slice(prefix.length);
      if(!key.startsWith(prefix) || key.includes("..") || key.startsWith("/") || relative.startsWith("BATCHES/") || relative.startsWith("EDIT_HISTORY/")) return json({error:"Artifact key is outside the published meeting outputs."},400);
      const name=String(a.display_name||key.split("/").pop()).slice(0,180), mime=String(a.mime_type||"application/octet-stream").slice(0,120);
      if(reviewOnly&&(!relative.startsWith("TRANSCRIPT/")||!["REVIEW ONLY - Timestamped Transcript.txt","PROCESSING QUALITY SUMMARY.txt"].includes(name))) return json({error:"Only review transcript outputs may be indexed for this partial meeting."},400);
      const kind=name.toLowerCase().includes("transcript")?"transcript":name.toLowerCase().includes("translation")?"translation":name.toLowerCase().includes("evidence")?"ai_evidence":name.toLowerCase().includes("summary")?"summary":name.toLowerCase().includes("mom")||name.toLowerCase().endsWith(".docx")?"meeting_minutes":name.toLowerCase().includes("status")?"processing_status":name.toLowerCase().includes("metadata")?"meeting_metadata":name.toLowerCase().includes("audio")||/\\.(mp3|m4a|wav|aac|ogg|flac|mp4|webm)$/i.test(name)?"original_audio":"processor_output";
      await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,object_key,created_at) VALUES (?,?,?,?,?,?,?,'managed_r2',?,?) ON CONFLICT(object_key) WHERE object_key IS NOT NULL DO UPDATE SET artifact_kind=excluded.artifact_kind,display_name=excluded.display_name,mime_type=excluded.mime_type,byte_size=excluded.byte_size WHERE meeting_artifacts.meeting_id=excluded.meeting_id AND meeting_artifacts.owner_user_id=excluded.owner_user_id")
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
    const maxBytes = Math.min(Number(env.MAX_UPLOAD_BYTES)||2*1024*1024*1024,Math.max(1,Number(body.max_upload_bytes)||Number(env.MAX_UPLOAD_BYTES)||2*1024*1024*1024));
    await env.DB.prepare("INSERT INTO share_links (token_hash, created_at, expires_at, max_upload_bytes, max_uses, used_count, disabled, title, owner_user_id) VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?)").bind(hash,Date.now(),expires,maxBytes,cleanTitle(body.title),ownerUserId).run();
    return json({ok:true,url:guestBase+"/share/"+token,expires_at:expires,max_upload_bytes:maxBytes});
   }
   if (request.method === "GET" && path.startsWith("/track/")) {
    const token=path.slice(7);
    const row=await env.DB.prepare("SELECT meeting_id FROM upload_intents WHERE token_hash=?").bind(await sha(token)).first();
    if(!row) return html(page("Tracking link unavailable","<h1>Tracking link unavailable</h1><p>This tracking link is invalid.</p>"),404);
    return guestTrackingPage(token);
   }
   if (request.method === "GET" && path === "/api/guest-download") {
    const token=String(url.searchParams.get("token")||""),key=String(url.searchParams.get("key")||"");
    if(token.length<32||token.length>128)return json({error:"Invalid tracking reference."},400);
    const row=await env.DB.prepare("SELECT prefix FROM upload_intents WHERE token_hash=?").bind(await sha(token)).first();
    if(!row||!key.startsWith(row.prefix)||key.includes("..")||key.startsWith("/")||key.slice(row.prefix.length).startsWith("BATCHES/")||key.slice(row.prefix.length).startsWith("EDIT_HISTORY/")||["PROCESSING_STATUS.json","meeting_metadata.json"].includes(key.slice(row.prefix.length)))return json({error:"File not found."},404);
    const relative=key.slice(row.prefix.length);
    const statusObject=await env.BUCKET.get(row.prefix+"PROCESSING_STATUS.json"),processorStatus=statusObject?await statusObject.json():{};
    const reviewOnly=String(processorStatus.output_policy||"").toUpperCase()==="TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM";
    if(reviewOnly&&(!relative.startsWith("TRANSCRIPT/")||!["REVIEW ONLY - Timestamped Transcript.txt","PROCESSING QUALITY SUMMARY.txt"].includes(relative.split("/").pop())))return json({error:"File not found."},404);
    const object=await env.BUCKET.get(key);if(!object)return json({error:"File not found."},404);
    const name=key.split("/").pop().replace(/[^a-zA-Z0-9._ -]/g,"_").slice(0,140);
    return new Response(object.body,{status:200,headers:{"content-type":object.httpMetadata?.contentType||"application/octet-stream","content-length":String(object.size),"content-disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(name),"cache-control":"no-store","x-content-type-options":"nosniff"}});
   }
   if (request.method === "GET" && path === "/api/guest-status") {
    const token=String(url.searchParams.get("token")||"");
    if(token.length<32 || token.length>128) return json({error:"Invalid tracking reference."},400);
    const row=await env.DB.prepare("SELECT u.meeting_id,u.file_name,u.size_bytes,u.state,u.created_at,u.prefix,m.title,m.meeting_date FROM upload_intents u LEFT JOIN meeting_records m ON m.meeting_id=u.meeting_id WHERE u.token_hash=?").bind(await sha(token)).first();
    if(!row) return json({error:"Tracking reference not found."},404);
    let processor=null; const object=await env.BUCKET.get(row.prefix+"PROCESSING_STATUS.json");
    if(object){try{processor=await object.json();}catch(_){}}
    const status=String(processor?.status||processor?.stage||(row.state==="queued"?"QUEUED":row.state==="uploaded"||isDispatching(row.state)?"RECEIVED":row.state.toUpperCase())).toUpperCase();
    const history=Array.isArray(processor?.history)?processor.history:[];
    let artifacts=[];
    if(["COMPLETED","PARTIAL","FAILED"].includes(status)){const reviewOnly=String(processor?.output_policy||"").toUpperCase()==="TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM";const reviewNames=["REVIEW ONLY - Timestamped Transcript.txt","PROCESSING QUALITY SUMMARY.txt"];const listed=await env.BUCKET.list({prefix:row.prefix,limit:1000});artifacts=(listed.objects||[]).filter(o=>{const rel=String(o.key||"").slice(row.prefix.length),name=rel.split("/").pop();return rel&&!rel.startsWith("BATCHES/")&&!rel.startsWith("EDIT_HISTORY/")&&!rel.endsWith("/")&&!["PROCESSING_STATUS.json","meeting_metadata.json"].includes(rel)&&(!reviewOnly||(rel.startsWith("TRANSCRIPT/")&&reviewNames.includes(name)))}).map(o=>{const name=String(o.key).split("/").pop(),lower=name.toLowerCase();return {display_name:name,artifact_kind:lower.includes("transcript")?"transcript":lower.includes("summary")?"summary":lower.includes("mom")||lower.endsWith(".docx")?"meeting_minutes":lower.includes("translation")?"translation":"processor_output",object_key:o.key}})}
    return json({ok:true,meeting_id:row.meeting_id,title:row.title||"Meeting upload",meeting_date:row.meeting_date||"",file_name:row.file_name,size_bytes:row.size_bytes,upload_state:row.state,status,stage:processor?.stage||status,progress_percent:Number.isFinite(Number(processor?.progress_percent))?Number(processor.progress_percent):null,message:processor?.message||"Recording received; waiting for processor status.",updated_at:processor?.updated_at||null,started_at:processor?.started_at||null,completed_at:processor?.completed_at||null,error_code:processor?.error_code||null,error_message:processor?.error_message||null,history,artifacts});
   }
   if (request.method === "GET" && path.startsWith("/share/")) {
    const token = path.slice(7), valid = await validateShare(env,token);
    if (valid) return uploadPage(token);
    const tokenHash = await sha(token);
    const pending = await env.DB.prepare("SELECT id FROM upload_intents WHERE token_hash=? AND (state IN ('uploaded','queued') OR state LIKE 'dispatching:%')").bind(tokenHash).first();
    return pending ? uploadPage(token) : html(page("Upload link unavailable","<h1>Upload link unavailable</h1><p>This link has expired, has already been used, or is invalid. Contact the meeting organiser for a new link.</p>"),410);
   }
   if (request.method === "POST" && path === "/api/upload-intent") {
    const body = await request.json(), token = String(body.token||""), valid = await validateShare(env,token);
    if (!valid) return corsJson(request, env, {error:"This upload link is invalid, expired or already used."},410);
    const size = Number(body.size)||0;
    if (size <= 0 || size > valid.max_upload_bytes) return corsJson(request, env, {error:"File size is empty or exceeds this link's upload limit."},413);
    const mime = String(body.mime_type||"").toLowerCase();
    const name = safeName(body.file_name);
    if (!(mime.startsWith("audio/") || /\.(mp3|m4a|wav|aac|ogg|flac|mp4|webm)$/i.test(name))) return corsJson(request, env, {error:"Please select an audio recording."},415);
    const tokenHash = await sha(token);
    const prior = await env.DB.prepare("SELECT id, state, file_name, mime_type, size_bytes FROM upload_intents WHERE token_hash=?").bind(tokenHash).first();
    if (prior) {
      if (prior.file_name === name && prior.mime_type === mime && Number(prior.size_bytes) === size) {
        if (prior.state === "created") return corsJson(request, env, {ok:true,upload_id:prior.id,upload_url:"/api/upload/"+prior.id,reused:true});
        if (prior.state === "uploaded" || prior.state === "queued" || isDispatching(prior.state)) return corsJson(request, env, {ok:true,upload_id:prior.id,upload_url:"/api/upload/"+prior.id,already_uploaded:true,reused:true});
      }
      return corsJson(request, env, {error:"This one-use upload link already has a different or completed upload attempt.",code:"UPLOAD_INTENT_ALREADY_EXISTS"},409);
    }
    const q=await freeTierGate(env,{workerRequest:true,classA:1,storageBytes:size,d1Bytes:8192,d1Reason:"meeting upload intent"}); if(!q.ok)return corsJson(request, env, {error:q.message,code:q.code},q.status);
    const id = crypto.randomUUID(), meetingId = new Date().toISOString().replace(/[-:]/g,"").replace(/\.\d{3}Z$/,"Z")+"_"+crypto.randomUUID().slice(0,8);
    const prefix = "meetings/"+meetingId+"/", key = prefix+"AUDIO/"+name;
    const metadata = {...(body.metadata||{}),meeting_id:meetingId,title:cleanTitle(body.metadata?.title),created_at:new Date().toISOString(),language_mode:"auto"};
    const shareOwner=await env.DB.prepare("SELECT owner_user_id FROM share_links WHERE token_hash=?").bind(await sha(token)).first();
    await env.DB.prepare("INSERT INTO upload_intents (id, token_hash, meeting_id, object_key, prefix, file_name, mime_type, size_bytes, metadata_json, created_at, state, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?)").bind(id,await sha(token),meetingId,key,prefix,name,mime,size,JSON.stringify(metadata),Date.now(),shareOwner?.owner_user_id||null).run();
    await env.DB.prepare("INSERT INTO quota_object_reservations(object_key,meeting_id,reserved_bytes,created_at,state) VALUES(?,?,?,?, 'reserved')").bind(key,meetingId,size,Date.now()).run();
    return corsJson(request, env, {ok:true,upload_id:id,upload_url:"/api/upload/"+id});
   }
   if (request.method === "POST" && path.startsWith("/api/multipart/") && path.endsWith("/start")) {
    const id=path.slice("/api/multipart/".length,-"/start".length).replace(/\/$/,""),token=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""),hash=await sha(token);
    const row=await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    if(!row||!await validateShare(env,token))return corsJson(request,env,{error:"Upload authorization expired or invalid."},403);
    if(row.state==="uploaded"||row.state==="queued"||isDispatching(row.state))return corsJson(request,env,{ok:true,already_uploaded:true});
    if(row.state!=="created")return corsJson(request,env,{error:"Upload is not in a multipart-capable state."},409);
    let uploadId=row.multipart_upload_id||"";
    if(!uploadId){
     const upload=await env.BUCKET.createMultipartUpload(row.object_key,{httpMetadata:{contentType:row.mime_type},customMetadata:{meeting_id:row.meeting_id,upload_intent_id:id}});
     uploadId=upload.uploadId;
     await env.DB.prepare("UPDATE upload_intents SET multipart_upload_id=?,multipart_parts_json='[]' WHERE id=? AND state='created' AND (multipart_upload_id IS NULL OR multipart_upload_id='')").bind(uploadId,id).run();
     const refreshed=await env.DB.prepare("SELECT multipart_upload_id FROM upload_intents WHERE id=?").bind(id).first();
     if(refreshed?.multipart_upload_id!==uploadId){try{await upload.abort()}catch(_){};uploadId=refreshed?.multipart_upload_id||"";}
    }
    if(!uploadId)return corsJson(request,env,{error:"Could not initialise resumable storage upload."},503);
    const latest=await env.DB.prepare("SELECT multipart_parts_json FROM upload_intents WHERE id=?").bind(id).first();
    return corsJson(request,env,{ok:true,multipart:true,upload_id:id,part_size:16*1024*1024,uploaded_parts:JSON.parse(latest?.multipart_parts_json||"[]")});
   }
   if (request.method === "PUT" && path.startsWith("/api/multipart/")) {
    const bits=path.slice("/api/multipart/".length).split("/"),id=bits[0],partNumber=Number(bits[1]),token=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""),hash=await sha(token);
    if(!id||!Number.isInteger(partNumber)||partNumber<1||partNumber>10000)return corsJson(request,env,{error:"Invalid multipart upload part."},400);
    const row=await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    if(!row||row.state!=="created"||!row.multipart_upload_id||!await validateShare(env,token))return corsJson(request,env,{error:"Multipart upload authorization expired or invalid."},403);
    const partSize=16*1024*1024,totalParts=Math.ceil(Number(row.size_bytes)/partSize),expectedSize=partNumber<totalParts?partSize:Number(row.size_bytes)-(totalParts-1)*partSize;
    if(partNumber>totalParts||Number(request.headers.get("content-length")||0)!==expectedSize)return corsJson(request,env,{error:"Multipart part size does not match the expected recording segment."},400);
    const upload=env.BUCKET.resumeMultipartUpload(row.object_key,row.multipart_upload_id);
    const result=await upload.uploadPart(partNumber,request.body);
    const parts=JSON.parse(row.multipart_parts_json||"[]").filter(p=>p.partNumber!==partNumber);
    parts.push({partNumber,etag:result.etag});parts.sort((a,b)=>a.partNumber-b.partNumber);
    await env.DB.prepare("UPDATE upload_intents SET multipart_parts_json=? WHERE id=? AND state='created'").bind(JSON.stringify(parts),id).run();
    return corsJson(request,env,{ok:true,part_number:partNumber,etag:result.etag,uploaded_parts:parts.length,total_parts:totalParts});
   }
   if (request.method === "POST" && path.startsWith("/api/multipart/") && path.endsWith("/complete")) {
    const id=path.slice("/api/multipart/".length,-"/complete".length).replace(/\/$/,""),token=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""),hash=await sha(token);
    const row=await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    if(!row)return corsJson(request,env,{error:"Multipart upload intent not found."},403);
    if(row.state==="uploaded")return corsJson(request,env,{ok:true,uploaded:true,already_uploaded:true});
    if(row.state!=="created"||!row.multipart_upload_id||!await validateShare(env,token))return corsJson(request,env,{error:"Multipart upload is not ready to complete."},409);
    const parts=JSON.parse(row.multipart_parts_json||"[]").sort((a,b)=>a.partNumber-b.partNumber),partSize=16*1024*1024,totalParts=Math.ceil(Number(row.size_bytes)/partSize);
    if(parts.length!==totalParts||parts.some((p,i)=>p.partNumber!==i+1||!p.etag))return corsJson(request,env,{error:"Some recording segments are still missing. Resume the upload and retry."},409);
    const upload=env.BUCKET.resumeMultipartUpload(row.object_key,row.multipart_upload_id);
    await upload.complete(parts.map(p=>({partNumber:p.partNumber,etag:p.etag})));
    const stored=await env.BUCKET.head(row.object_key);
    if(!stored||stored.size!==row.size_bytes)return corsJson(request,env,{error:"Completed multipart object failed size verification."},409);
    await env.DB.prepare("UPDATE upload_intents SET state='uploaded' WHERE id=? AND state='created'").bind(id).run();
    return corsJson(request,env,{ok:true,uploaded:true,verified_bytes:stored.size});
   }
   if (request.method === "PUT" && path.startsWith("/api/upload/")) {
    const id = path.slice("/api/upload/".length), token = (request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""), hash = await sha(token);
    const row = await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    const valid = await validateShare(env,token);
    if (!row || row.state !== "created" || !valid) return corsJson(request, env, {error:"Upload authorization expired or invalid."},403);
    const q=await freeTierGate(env,{workerRequest:true,classA:1}); if(!q.ok)return corsJson(request, env, {error:q.message,code:q.code},q.status);
    const type = request.headers.get("content-type") || row.mime_type;
    if (Number(request.headers.get("content-length")||row.size_bytes) !== row.size_bytes) return corsJson(request, env, {error:"Upload size does not match the declared size."},400);
    await env.BUCKET.put(row.object_key,request.body,{httpMetadata:{contentType:type},customMetadata:{meeting_id:row.meeting_id,upload_intent_id:id}});
    await env.DB.prepare("UPDATE upload_intents SET state='uploaded' WHERE id=?").bind(id).run();
    return corsJson(request, env, {ok:true,uploaded:true});
   }
   if (request.method === "POST" && path.startsWith("/api/complete/")) {
    const id=path.slice(14), token=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,""), hash=await sha(token);
    const row=await env.DB.prepare("SELECT * FROM upload_intents WHERE id=? AND token_hash=?").bind(id,hash).first();
    if(!row) return corsJson(request, env, {error:"Upload intent not found for this authorization."},403);
    const accepted = row.state==="queued" || isDispatching(row.state);
    if(!accepted && (row.state!=="uploaded" || !await validateShare(env,token))) return corsJson(request, env, {error:"Upload is incomplete or the link is no longer valid."},403);
    // Already dispatched: never reset status, recount the share link or dispatch twice.
    if(row.state==="queued") return corsJson(request, env, {ok:true,status:"PROCESSING_QUEUED",meeting_id:row.meeting_id,already_queued:true});
    const q=await freeTierGate(env,{workerRequest:true,classA:2,classB:1,d1Bytes:8192,d1Reason:"meeting completion"}); if(!q.ok)return corsJson(request, env, {error:q.message,code:q.code},q.status);
    const obj=await env.BUCKET.head(row.object_key);
    if(!obj || obj.size!==row.size_bytes) return corsJson(request, env, {error:"Stored audio verification failed."},409);
    const claim="dispatching:"+Date.now();
    if(isDispatching(row.state)){
      const claimedAt=Number(row.state.split(":")[1]);
      if(await findDispatchedRun(env,row.meeting_id,claimedAt)){
        await recordDispatched(env,id,hash,row.state);
        return corsJson(request, env, {ok:true,status:"PROCESSING_QUEUED",meeting_id:row.meeting_id,reconciled:true});
      }
      if(Date.now()-claimedAt<DISPATCH_GRACE_MS) return corsJson(request, env, {error:"Processing start is still being confirmed. Retry in a few minutes.",code:"DISPATCH_PENDING"},409);
    }
    if(!await moveState(env,id,row.state,claim)) return corsJson(request, env, {error:"Another request is already starting processing.",code:"DISPATCH_PENDING"},409);
    try {
    const metadataKey=row.prefix+"meeting_metadata.json";
    await env.BUCKET.put(metadataKey,row.metadata_json,{httpMetadata:{contentType:"application/json; charset=utf-8"}});
    const statusKey=row.prefix+"PROCESSING_STATUS.json";
    if(!await env.BUCKET.head(statusKey)) await env.BUCKET.put(statusKey,JSON.stringify({meeting_id:row.meeting_id,status:"QUEUED",stage:"QUEUED",progress_percent:0,message:"Audio received; waiting for processor",created_at:new Date().toISOString()},null,2),{httpMetadata:{contentType:"application/json"}});
    const payload={meeting_id:row.meeting_id,meeting_folder_id:row.prefix,audio_folder_id:row.prefix+"AUDIO/",audio_file_id:row.object_key,metadata_file_id:metadataKey,storage_backend:"r2"};
    if(row.owner_user_id){
      const meta=JSON.parse(row.metadata_json||"{}"), now=Date.now();
      await env.DB.prepare("INSERT INTO meeting_records (meeting_id,owner_user_id,title,meeting_date,created_at,storage_kind,storage_prefix) VALUES (?,?,?,?,?,'managed_r2',?) ON CONFLICT(meeting_id) DO UPDATE SET title=excluded.title,meeting_date=excluded.meeting_date").bind(row.meeting_id,row.owner_user_id,cleanTitle(meta.title),String(meta.date||"").slice(0,10),now,row.prefix).run();
      const entries=[["original_audio",row.file_name,row.mime_type,row.size_bytes,row.object_key],["meeting_metadata","meeting_metadata.json","application/json",row.metadata_json.length,metadataKey],["processing_status","PROCESSING_STATUS.json","application/json",null,statusKey]];
      for(const [kind,name,mimeType,sizeBytes,key] of entries){await env.DB.prepare("INSERT INTO meeting_artifacts (artifact_id,meeting_id,owner_user_id,artifact_kind,display_name,mime_type,byte_size,storage_kind,object_key,created_at) VALUES (?,?,?,?,?,?,?,'managed_r2',?,?) ON CONFLICT(object_key) WHERE object_key IS NOT NULL DO UPDATE SET byte_size=excluded.byte_size WHERE meeting_artifacts.meeting_id=excluded.meeting_id AND meeting_artifacts.owner_user_id=excluded.owner_user_id").bind(crypto.randomUUID(),row.meeting_id,row.owner_user_id,kind,name,mimeType,sizeBytes,key,now).run();}
    }
    await dispatch(env,payload).catch(e=>{e.dispatchAttempted=true;throw e;});
    } catch(error) {
      // Release the claim only when GitHub cannot have accepted the event; otherwise keep it for reconciliation.
      if(!error.dispatchAttempted || error.rejected) await moveState(env,id,claim,"uploaded");
      throw error;
    }
    await recordDispatched(env,id,hash,claim);
    return corsJson(request, env, {ok:true,status:"PROCESSING_QUEUED",meeting_id:row.meeting_id});
   }
   return json({error:"Not found"},404);
  } catch(err) { return corsJson(request, env, {error:String(err?.message||err)},500); }
 }
};
// CI revalidation: calendar workspace template-literal syntax correction.


