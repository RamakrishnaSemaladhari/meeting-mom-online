// Runs the real upload-completion handler against SQLite (as D1), an in-memory bucket and a fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";

const TOKEN = "t".repeat(43), HASH = createHash("sha256").update(TOKEN).digest("base64url");
const root = new URL("../", import.meta.url);

function setup({ state = "uploaded", audioBytes = 4 } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql", root), "utf8"));
  for (const f of readdirSync(new URL("migrations/", root)).sort()) db.exec(readFileSync(new URL("migrations/" + f, root), "utf8"));
  const now = Date.now();
  for (const r of ["d1_account", "r2_bucket"]) db.prepare("INSERT OR REPLACE INTO quota_snapshots(resource,observed_bytes,observed_at,healthy,detail) VALUES(?,0,?,1,'')").run(r, now);
  db.prepare("INSERT INTO share_links(token_hash,created_at,expires_at,max_upload_bytes,max_uses) VALUES(?,?,?,?,1)").run(HASH, now, now + 3600000, 100);
  db.prepare("INSERT INTO upload_intents(id,token_hash,meeting_id,object_key,prefix,file_name,mime_type,size_bytes,metadata_json,created_at,state) VALUES('u1',?,'m_12345678','meetings/m_12345678/AUDIO/a.wav','meetings/m_12345678/','a.wav','audio/wav',4,'{}',?,?)").run(HASH, now, state);

  const fail = {};
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    exec() { if (fail.sql && sql.includes(fail.sql)) throw new Error("injected D1 failure"); return db.prepare(sql); },
    async first() { return this.exec().get(...args) ?? null; },
    async all() { return { results: this.exec().all(...args) }; },
    async run() { return { meta: { changes: Number(this.exec().run(...args).changes) } }; }
  });
  const DB = {
    prepare: (sql) => stmt(sql),
    async batch(list) {
      db.exec("BEGIN");
      try { const out = []; for (const s of list) out.push(await s.run()); db.exec("COMMIT"); return out; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    }
  };
  const objects = new Map([["meetings/m_12345678/AUDIO/a.wav", { size: audioBytes }]]);
  const BUCKET = {
    async head(k) { return objects.get(k) ?? null; },
    async put(k, body) { if (fail.put) throw new Error("injected R2 failure"); objects.set(k, { size: String(body).length, body }); }
  };
  const github = { accepted: [], dispatchStatus: 204, dropResponse: false, listStatus: 200 };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith("/dispatches")) {
      if (github.dispatchStatus !== 204) return new Response("no", { status: github.dispatchStatus });
      github.accepted.push(JSON.parse(init.body));
      if (github.dropResponse) throw new Error("connection lost");
      return new Response(null, { status: 204 });
    }
    return Response.json({ workflow_runs: github.accepted.map(a => ({ display_title: "Meeting MoM R2 • " + a.client_payload.meeting_id, conclusion: null })) }, { status: github.listStatus });
  };
  const env = { DB, BUCKET, GITHUB_TOKEN: "x" };
  const complete = async () => {
    const r = await worker.fetch(new Request("https://u.example/api/complete/u1", { method: "POST", headers: { authorization: "Bearer " + TOKEN } }), env);
    return { status: r.status, body: await r.json() };
  };
  const row = () => ({ state: db.prepare("SELECT state FROM upload_intents").get().state, used: db.prepare("SELECT used_count AS n FROM share_links").get().n });
  const age = () => db.prepare("UPDATE upload_intents SET state=?").run("dispatching:" + (Date.now() - 600000));
  return { complete, row, age, github, fail, objects };
}

test("success dispatches once; a repeat changes nothing", async () => {
  const t = setup();
  assert.equal((await t.complete()).status, 200);
  t.objects.set("meetings/m_12345678/PROCESSING_STATUS.json", { body: "COMPLETED" });
  assert.equal((await t.complete()).body.already_queued, true);
  assert.equal(t.github.accepted.length, 1);
  assert.equal(t.github.accepted[0].event_type, "meeting-ready-r2");
  assert.equal(t.objects.get("meetings/m_12345678/PROCESSING_STATUS.json").body, "COMPLETED");
  assert.deepEqual(t.row(), { state: "queued", used: 1 });
});
test("a rejected dispatch can be retried", async () => {
  const t = setup(); t.github.dispatchStatus = 401;
  assert.equal((await t.complete()).status, 500);
  assert.deepEqual(t.row(), { state: "uploaded", used: 0 });
  t.github.dispatchStatus = 204;
  assert.equal((await t.complete()).status, 200);
  assert.equal(t.github.accepted.length, 1);
});
test("D1 failure after an accepted dispatch is reconciled, not re-dispatched", async () => {
  const t = setup(); t.fail.sql = "SET state='queued'";
  assert.equal((await t.complete()).status, 500);
  assert.equal(t.row().used, 0);
  delete t.fail.sql;
  assert.equal((await t.complete()).body.reconciled, true);
  assert.equal(t.github.accepted.length, 1);
  assert.deepEqual(t.row(), { state: "queued", used: 1 });
});
test("a lost GitHub response is reconciled, not re-dispatched", async () => {
  const t = setup(); t.github.dropResponse = true;
  assert.equal((await t.complete()).status, 500);
  assert.equal((await t.complete()).body.reconciled, true);
  assert.equal(t.github.accepted.length, 1);
});
test("an unconfirmed claim waits, then dispatches after the grace period", async () => {
  const t = setup({ state: "dispatching:" + Date.now() });
  assert.equal((await t.complete()).body.code, "DISPATCH_PENDING");
  assert.equal(t.github.accepted.length, 0);
  t.age();
  assert.equal((await t.complete()).status, 200);
  assert.equal(t.github.accepted.length, 1);
});
test("no re-dispatch when GitHub's run list cannot be read", async () => {
  const t = setup({ state: "dispatching:1" }); t.github.listStatus = 403;
  assert.equal((await t.complete()).status, 500);
  assert.equal(t.github.accepted.length, 0);
});
test("concurrent completions dispatch once", async () => {
  const t = setup();
  const results = await Promise.all([t.complete(), t.complete(), t.complete()]);
  assert.equal(t.github.accepted.length, 1);
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.deepEqual(t.row(), { state: "queued", used: 1 });
});
test("an R2 failure before dispatch releases the claim", async () => {
  const t = setup(); t.fail.put = true;
  assert.equal((await t.complete()).status, 500);
  assert.deepEqual(t.row(), { state: "uploaded", used: 0 });
});
test("a size mismatch never dispatches", async () => {
  const t = setup({ audioBytes: 3 });
  assert.equal((await t.complete()).status, 409);
  assert.equal(t.github.accepted.length, 0);
});
