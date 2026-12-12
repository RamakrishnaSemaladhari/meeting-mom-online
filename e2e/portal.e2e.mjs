// Real-browser click tests for the Meeting MoM portal (/mom).
// Renders the page straight from the Worker and mocks /api/* so no real data or Access login is needed.
// Run: node --test e2e/portal.e2e.mjs   (needs `playwright`; set CHROME_PATH to use an installed Chrome)
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import worker from "../cloudflare/worker.js";

const ORIGIN = "https://portal.test";
const res = await worker.fetch(new Request(ORIGIN + "/mom"), { ACCESS_TEAM_DOMAIN: "t.example", ACCESS_AUD: "aud" }, { waitUntil() {} });
const HTML = await res.text();
const calls = [];

let browser;
test.before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
});
test.after(async () => { await browser?.close(); });

async function openPortal(viewport = { width: 1280, height: 900 }, options = {}) {
  const ctx = await browser.newContext({ viewport, permissions: ["microphone"] });
  const page = await ctx.newPage();
  page.errors = [];
  page.on("pageerror", e => page.errors.push("pageerror: " + e.message));
  page.on("console", m => { if (m.type() === "error") page.errors.push("console: " + m.text()); });
  page.on("requestfailed", r => page.errors.push("requestfailed: " + r.url()));
  calls.length = 0;
  await page.route(ORIGIN + "/**", r => {
    const u = new URL(r.request().url()), m = r.request().method();
    const pathname = u.pathname.startsWith("/mom/") ? u.pathname.slice(4) : u.pathname;
    if (u.pathname === "/mom") return r.fulfill({ status: 200, contentType: "text/html", body: HTML });
    if (pathname === "/favicon.ico" || pathname === "/apple-touch-icon.png") return r.fulfill({ status: 204, body: "" });
    if (!pathname.startsWith("/api/")) return r.fulfill({ status: 204, body: "" });
    calls.push(m + " " + pathname);
    if (pathname === "/api/session/me") return r.fulfill({ json: { user: { email: "t@example.com", display_name: "Tester" } } });
    if (m === "GET" && pathname === "/api/calendar-events") return r.fulfill({ json: { events: [] } });
    if (m === "POST" && pathname === "/api/calendar-events/sync") return r.fulfill({ json: { ok: true } });
    if (pathname === "/api/meetings") return r.fulfill({ json: { meetings: options.meetings || [] } });
    if (pathname === "/api/export/meeting_demo/manifest") return r.fulfill({ json: options.manifest || { meeting: { title: "Demo meeting" }, artifacts: [] } });
    if (pathname === "/api/share-links") return r.fulfill({ json: { url: "/u/test-token" } });
    if (pathname === "/api/external-references") return r.fulfill({ json: { meeting_id: "ext_1" } });
    if (pathname === "/api/export-all/manifest") return r.fulfill({ json: { artifacts: [] } });
    if (pathname === "/api/session/logout") return r.fulfill({ json: { ok: true } });
    return r.fulfill({ status: 404, json: { error: "unmocked " + pathname } });
  });
  await page.goto(ORIGIN + "/mom");
  await page.waitForSelector("#newMeeting");
  return page;
}
const visible = (page, id) => page.evaluate(i => !document.getElementById(i).hidden, id);

test("page loads with no script errors and greets the user", async () => {
  const page = await openPortal();
  await page.waitForFunction(() => document.getElementById("welcome").textContent.includes("Tester"));
  assert.deepEqual(page.errors, []);
});

test("every tab button shows its own panel", async () => {
  const page = await openPortal();
  for (const t of ["accounts", "meetings", "recorder", "continuity", "settings", "calendar"]) {
    await page.click(`[data-tab="${t}"]`);
    assert.equal(await visible(page, t + "Tab"), true, `${t} tab visible`);
    for (const o of ["calendar", "accounts", "meetings", "recorder", "continuity", "settings"].filter(x => x !== t))
      assert.equal(await visible(page, o + "Tab"), false, `${o} hidden while ${t} active`);
  }
  assert.deepEqual(page.errors, []);
});

test("calendar navigation: previous / next / today / view switch change the range", async () => {
  const page = await openPortal();
  const label = () => page.textContent("#rangeLabel");
  const start = await label();
  await page.click("#next"); const afterNext = await label(); assert.notEqual(afterNext, start);
  await page.click("#prev"); assert.equal(await label(), start);
  await page.click("#next"); await page.click("#today"); assert.equal(await label(), start);
  const before = await label(); await page.selectOption("#view", "week"); assert.notEqual(await label(), before);
  assert.deepEqual(page.errors, []);
});


test("managed meeting tracker shows live progress and downloadable files", async () => {
  const page = await openPortal({ width: 1280, height: 900 }, {
    meetings: [{
      meeting_id: "meeting_demo", title: "Demo meeting", meeting_date: "2026-12-02",
      storage_kind: "managed_r2", status: "TRANSCRIBING", stage: "TRANSCRIBING",
      progress_percent: 45, message: "Transcribing audio", updated_at: "2026-12-02T12:00:00Z",
      history: [{ status: "TRANSCRIBING", at: "2026-12-02T12:00:00Z", message: "Whisper running" }],
      artifacts: [{ artifact_kind: "original_audio", display_name: "meeting.wav", byte_size: 1024 }]
    }],
    manifest: {
      meeting: { title: "Demo meeting" },
      artifacts: [{
        artifact_id: "artifact_demo", artifact_kind: "meeting_minutes",
        display_name: "FINAL_MOM.docx", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        byte_size: 2048, storage_kind: "managed_r2", download_url: "/api/export-artifact/artifact_demo"
      }]
    }
  });
  await page.click('[data-tab="meetings"]');
  await page.waitForSelector('#meetingList button');
  await page.locator("#meetingList").getByRole("button", { name: /^Demo meeting/ }).click();
  await page.waitForSelector("#meetingDetails .managed-download");
  const details = await page.textContent("#meetingDetails");
  assert.match(details, /TRANSCRIBING/);
  assert.match(details, /FINAL_MOM\.docx/);
  assert.match(details, /Whisper running/);
  assert.equal(await page.getAttribute("#meetingDetails .managed-download", "href"), "/mom/api/export-artifact/artifact_demo");
  assert.deepEqual(page.errors, []);
});

test("New meeting opens the editable meeting dialog; Save closes it", async () => {
  const page = await openPortal();
  await page.click("#newMeeting");
  assert.equal(await page.evaluate(() => document.getElementById("eventDialog").open), true);
  await page.fill("#editTitle", "E2E meeting");
  await page.click("#saveEvent");
  assert.equal(await page.evaluate(() => document.getElementById("eventDialog").open), false);
  assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem("mom_calendar_events_v1")).some(e => e.title === "E2E meeting")));
  assert.deepEqual(page.errors, []);
});

test("welcome buttons: Record opens the recorder", async () => {
  const page = await openPortal();
  await page.click("#welcomeRecord");
  assert.equal(await visible(page, "recorderTab"), true);
  assert.deepEqual(page.errors, []);
});

test("recorder: mic is NOT requested on load or when type is missing; Record -> Pause -> Resume -> Stop works", async () => {
  const page = await openPortal();
  await page.addInitScript(() => {});
  await page.evaluate(() => { window.__gum = 0; const o = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = (...a) => { window.__gum++; return o(...a); }; });
  await page.click('[data-tab="recorder"]');
  assert.equal(await page.evaluate(() => window.__gum), 0, "no microphone request before Record");
  await page.selectOption("#recordingType", { index: 0 }).catch(() => {});
  await page.evaluate(() => { document.getElementById("recordingType").value = ""; });
  await page.click("#startRecording");
  assert.equal(await page.evaluate(() => window.__gum), 0, "no microphone request without meeting type");
  await page.evaluate(() => { const s = document.getElementById("recordingType"); s.selectedIndex = Math.max(1, s.selectedIndex); if (!s.value) s.selectedIndex = 1; });
  await page.click("#startRecording");
  await page.waitForFunction(() => document.getElementById("recState").textContent === "Recording");
  assert.equal(await page.evaluate(() => window.__gum), 1, "microphone requested once, after click");
  await page.click("#pauseRecording");
  assert.match(await page.textContent("#recState"), /paused/i);
  await page.click("#resumeRecording");
  assert.equal(await page.textContent("#recState"), "Recording");
  await page.waitForTimeout(1200);
  await page.click("#stopRecording");
  await page.waitForFunction(() => /saved locally/i.test(document.getElementById("recState").textContent), null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => document.getElementById("downloadRecording").disabled), false);
  assert.deepEqual(page.errors, []);
});

test("settings: profile, unsupported CalDAV guard, export and sign out", async () => {
  const page = await openPortal();
  await page.click('[data-tab="settings"]');
  await page.fill("#callingName", "Rama"); await page.click("#saveProfile");
  assert.match(await page.textContent("#welcome"), /Rama/);
  await page.selectOption('#addAccount [name="provider"]', "caldav");
  await page.fill('#addAccount [name="email"]', "work@example.com");
  await page.click("#addAccount button");
  assert.match(await page.textContent("#accountStatus"), /CalDAV connection is not enabled yet/i);
  await page.click("#exportSettings"); await page.waitForFunction(() => document.getElementById("exportout").textContent.length > 0);
  assert.ok(calls.includes("GET /api/export-all/manifest"));
  await Promise.all([page.waitForNavigation().catch(() => {}), page.click("#logoutSettings")]);
  assert.ok(calls.includes("POST /api/session/logout"));
});

test("files & continuity: guest upload link and external reference call the API", async () => {
  const page = await openPortal();
  await page.click('[data-tab="continuity"]');
  await page.fill('#share [name="title"]', "Guest recording"); await page.click("#share button");
  await page.waitForFunction(() => document.getElementById("shareout").textContent.includes("/u/test-token"));
  await page.fill('#external [name="title"]', "Earlier meeting"); await page.fill('#external [name="url"]', "https://example.com/doc");
  await page.click("#external button");
  await page.waitForFunction(() => document.getElementById("extout").textContent.includes("ext_1"));
  assert.ok(calls.includes("POST /api/share-links") && calls.includes("POST /api/external-references"));
  assert.deepEqual(page.errors, []);
});

test("mobile viewport: no horizontal overflow", async () => {
  const page = await openPortal({ width: 390, height: 800 });
  for (const t of ["calendar", "recorder", "settings"]) {
    await page.click(`[data-tab="${t}"]`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${t} fits ${390}px`);
  }
});

test("calendar provider controls are present and enabled for OAuth connection", async () => {
  const page = await openPortal();
  await page.click('[data-tab="accounts"]');
  const controls = await page.evaluate(() => ["connectGoogleProvider", "connectMicrosoftProvider"].map(i => {
    const el = document.getElementById(i); return !!el && !el.disabled;
  }));
  assert.deepEqual(controls, [true, true]);
  assert.deepEqual(page.errors, []);
});
