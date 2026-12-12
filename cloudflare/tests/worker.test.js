import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

test("health endpoint is public and reports R2 gateway", async () => {
  const response = await worker.fetch(new Request("https://mom.example/health"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {ok:true,service:"meeting-mom-r2-gateway",storage:"r2"});
});

test("admin link creation rejects requests without the admin secret", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/share-links", {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({})
  }), { DB: {} });
  assert.equal(response.status, 401);
});

test("unknown routes do not expose storage objects", async () => {
  const response = await worker.fetch(new Request("https://mom.example/anything"), {});
  assert.equal(response.status, 404);
});

test("session endpoints reject unauthenticated callers", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/session/me"), { DB: {} });
  assert.equal(response.status, 401);
});

test("external meeting references cannot be created without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/external-references", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({url:"https://drive.example/file/abc",title:"Prior meeting"})
  }), { DB: {} });
  assert.equal(response.status, 401);
});

test("export manifest cannot be enumerated without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/export/meeting-123/manifest"), { DB: {} });
  assert.equal(response.status, 401);
});

test("artifact download cannot be enumerated without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/export-artifact/artifact-123"), { DB: {} });
  assert.equal(response.status, 401);
});

test("meeting portal is served without exposing meeting data", async () => {
  const response = await worker.fetch(new Request("https://mom.example/app"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /connect-src 'self' https:\/\/meeting-mom-v2-upload\.kingramakrishna\.workers\.dev/);
  const page = await response.text();
  assert.match(page, /Calendar &amp; meetings|Calendar & meetings/);
  assert.match(page, /START RECORDING/);
  assert.match(page, /Meeting type/);
  assert.match(page, /Settings & account management/);
  assert.match(page, /Calling name/);
  assert.match(page, /Official/);
  assert.match(page, /Personal/);
  assert.match(page, /Upcoming calendar meetings/);
  assert.match(page, /Recorded \/ processed in app/);
  assert.match(page, /Create guest upload link/);
  assert.match(page, /Download all available files/);
  assert.match(page, /Upload to Meeting MoM/);
  assert.match(page, /Edit text/);
  assert.match(page, /Link an earlier meeting/);
});

test("processor artifact index rejects requests without its service token", async () => {
  const response = await worker.fetch(new Request("https://mom.example/internal/index-artifacts", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({meeting_id:"meeting-123",artifacts:[]})
  }), { DB: {} });
  assert.equal(response.status, 401);
});

test("authenticated mutations reject cross-origin requests before changing data", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/external-references", {
    method:"POST", headers:{"content-type":"application/json","origin":"https://attacker.example"},
    body:JSON.stringify({url:"https://drive.example/file/abc",title:"Prior meeting"})
  }), { DB: {} });
  assert.equal(response.status, 403);
});

test("free-tier writes fail closed when account usage snapshots are missing", async () => {
  const env = { ADMIN_TOKEN:"test-admin", GUEST_UPLOAD_BASE_URL:"https://guest.example", DB:{ prepare(){ return { all:async()=>({results:[]}) }; } } };
  const response = await worker.fetch(new Request("https://mom.example/api/share-links", {
    method:"POST", headers:{"content-type":"application/json","authorization":"Bearer test-admin"},
    body:JSON.stringify({title:"Test"})
  }), env);
  assert.equal(response.status,503);
  const body=await response.json();
  assert.equal(body.code,"FREE_TIER_MONITOR_UNAVAILABLE");
  assert.match(body.error,/paused to prevent paid usage/i);
});

test("guest multipart upload start persists a resumable R2 session", async () => {
  const token="multipart-test-token-12345678901234567890";
  const intent={id:"intent-large-1",state:"created",file_name:"long-meeting.webm",mime_type:"audio/webm",size_bytes:20*1024*1024,multipart_upload_id:null,multipart_parts_json:"[]"};
  const share={token_hash:"test",expires_at:Date.now()+3600000,max_upload_bytes:2*1024*1024*1024,max_uses:1,used_count:0,disabled:0};
  const DB={prepare(sql){return{bind(...args){return{
    first:async()=>sql.includes("FROM share_links")?share:sql.includes("multipart_parts_json")?intent:sql.includes("SELECT multipart_upload_id")?{multipart_upload_id:intent.multipart_upload_id}:intent,
    run:async()=>{if(sql.includes("SET multipart_upload_id"))intent.multipart_upload_id=args[0];}
  }}}}};
  let created=0;
  const BUCKET={async createMultipartUpload(){created++;return{uploadId:"r2-multipart-1",async abort(){}}}};
  const response=await worker.fetch(new Request("https://guest.example/api/multipart/intent-large-1/start",{
    method:"POST",headers:{origin:"https://5checkmate.com",authorization:"Bearer "+token}
  }),{APP_MODE:"guest",PORTAL_ORIGIN:"https://meeting-mom-v2-staging.kingramakrishna.workers.dev",DB,BUCKET});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.multipart,true);
  assert.equal(body.part_size,16*1024*1024);
  assert.equal(body.uploaded_parts.length,0);
  assert.equal(intent.multipart_upload_id,"r2-multipart-1");
  assert.equal(created,1);
});

test("guest upload API responses carry CORS only for the portal origin", async () => {
  const DB = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  const response = await worker.fetch(new Request("https://guest.example/api/upload-intent", {
    method:"POST",
    headers:{origin:"https://5checkmate.com","content-type":"application/json"},
    body:JSON.stringify({token:"invalid",file_name:"meeting.wav",mime_type:"audio/wav",size:10})
  }), { APP_MODE:"guest", PORTAL_ORIGIN:"https://meeting-mom-v2-staging.kingramakrishna.workers.dev", DB });
  assert.equal(response.status,410);
  assert.equal(response.headers.get("access-control-allow-origin"),"https://5checkmate.com");
});

test("portal worker does not expose public guest upload routes", async () => {
  const response = await worker.fetch(new Request("https://mom.example/share/token"), { APP_MODE:"portal" });
  assert.equal(response.status,404);
});

test("guest upload worker permits only the configured portal origin to preflight recorder uploads", async () => {
  const response = await worker.fetch(new Request("https://guest.example/api/upload-intent", {
    method:"OPTIONS", headers:{origin:"https://5checkmate.com"}
  }), { APP_MODE:"guest", PORTAL_ORIGIN:"https://meeting-mom-v2-staging.kingramakrishna.workers.dev" });
  assert.equal(response.status,204);
  assert.equal(response.headers.get("access-control-allow-origin"),"https://5checkmate.com");
  const denied = await worker.fetch(new Request("https://guest.example/api/upload-intent", {
    method:"OPTIONS", headers:{origin:"https://attacker.example"}
  }), { APP_MODE:"guest" });
  assert.equal(denied.status,404);
});

test("guest worker does not expose authenticated portal routes", async () => {
  const response = await worker.fetch(new Request("https://mom.example/app"), { APP_MODE:"guest" });
  assert.equal(response.status,404);
});

test("custom /mom route serves the portal and normalizes its API prefix", async () => {
  const pageResponse = await worker.fetch(new Request("https://5checkmate.com/mom"), {});
  assert.equal(pageResponse.status, 200);
  const page = await pageResponse.text();
  assert.match(page, /Calendar &amp; meetings|Calendar & meetings/);
  assert.ok(page.includes("location.pathname==='/mom'"));
  const apiResponse = await worker.fetch(new Request("https://5checkmate.com/mom/api/session/me"), { DB: {} });
  assert.equal(apiResponse.status, 401);
  assert.equal((await apiResponse.json()).code, "AUTH_REQUIRED");
});
