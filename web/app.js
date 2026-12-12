const DRIVE_ROOT_ID = "1kfwyuKxXdywPy9jhZjghFI4yGJEwh-Yl";
const DRIVE_INBOX_ID = "1IfS5M0bvmXYg1Oe_pqg1ZGhx7gHc2ufa";

const CONFIG = {
  clientId: "143751867061-aq2n18bdepa6s23d6mrpufprtd7p87v7.apps.googleusercontent.com",
  driveScope: "https://www.googleapis.com/auth/drive",
  gateway: "https://script.google.com/macros/s/AKfycbwisXCTq0olYGcrJE2e2w1VqFSuLhjVvbGiYhGm4XzwrmAlYKlLudr9DwhYl2SYyFQE3w/exec"
};

let tokenClient = null;
let accessToken = null;
let startedAt = null;
let timerHandle = null;
let meetingRoot = null;
let meetingFolders = null;
let audioUploaded = false;
let retryButton = null;
let recoveryButton = null;
let mediaRecorder = null;
let mediaStream = null;
let recordedChunks = [];
let isRecording = false;
let isStoppingRecording = false;
let recordingStopAt = null;
let pendingProcessingMeeting = null;
let backgroundProcessing = JSON.parse(localStorage.getItem("meeting_mom_processing_queue") || "[]");
// User-removed queued meetings must never be reattached to a later GitHub run.
const cancelledProcessingIds = new Set();
let continuitySourceType = "meeting_id";
let continuityFileText = "";
let continuityFileName = "";

const $ = id => document.getElementById(id);

function status(message, kind="") {
  const el = $("status");
  el.textContent = message;
  el.className = "status " + kind;
}

// These IDs deliberately mirror the visible HTML stages. The percentage is
// supplied by authoritative Drive/GitHub state; this list only controls which
// real stage is highlighted.
const PROCESS_STAGES = ["checking","upload","split","parallel","ai","mom","complete"];
const PROCESS_LABELS = {
  checking: "Meeting request validated / GitHub Run verification",
  upload: "Audio confirmed in Google Drive",
  split: "Automatic 10-minute batch preparation",
  parallel: "Live parallel Whisper + AI batch processing",
  ai: "Final AI consolidation of all batch evidence",
  mom: "Evidence validation and final MoM",
  complete: "Results ready and verified"
};

function showProcessingUI(stage="upload", percent=10, stageEta="Calculating…", totalEta="Calculating…") {
  const card = $("processingCard");
  if (!card) return;
  card.classList.remove("hidden");
  const index = Math.max(0, PROCESS_STAGES.indexOf(stage));
  PROCESS_STAGES.forEach((name, i) => {
    const el = document.querySelector('.stage[data-stage="' + name + '"]');
    if (!el) return;
    el.classList.toggle("done", i < index || stage === "complete" && i === index);
    el.classList.toggle("active", i === index && stage !== "complete");
  });
  $("processingFill").style.width = Math.max(0, Math.min(100, percent)) + "%";
  $("processingPercent").textContent = Math.round(percent) + "%";
  $("processingStageText").textContent = PROCESS_LABELS[stage] || "Processing...";
  $("processingStageEta").textContent = "Stage remaining: " + (stageEta || "—");
  $("processingTotalEta").textContent = "Total estimated remaining: " + (totalEta || "—");
}

function showProcessingStartedUI() {
  showProcessingUI("upload", 10, "Calculating…", "Calculating…");
}

function showRecoveredProcessingUI(message) {
  const card = $("processingCard");
  if (!card) return;
  card.classList.remove("hidden");
  $("processingFill").style.width = "5%";
  $("processingPercent").textContent = "5%";
  PROCESS_STAGES.forEach((name, i) => {
    const el = document.querySelector('.stage[data-stage="' + name + '"]');
    if (!el) return;
    el.classList.remove("done","active");
    el.classList.toggle("active", name === "checking");
  });
  $("processingStageText").textContent = "Existing audio confirmed. No new upload is required.";
  $("processingStageEta").textContent = "Stage remaining: Checking processing status…";
  $("processingTotalEta").textContent = "Total estimated remaining: Calculating…";
  showProcessingSummaryHint(message || "Existing meeting found. Checking what has already been completed.");
}

function showProcessingSummaryHint(text) {
  const el = $("processingSummaryHint");
  if (el && text) el.textContent = text;
}

function setAudioControlsBusy(busy, message="") {
  const start = $("startBtn");
  const upload = $("uploadBtn");
  const file = $("audioFile");
  if (start) start.disabled = !!busy;
  if (upload) upload.disabled = !!busy;
  if (file) file.disabled = !!busy;
  if (busy) {
    if (start) start.classList.add("hidden");
    if (upload) upload.classList.add("hidden");
  } else {
    if (!isRecording) start?.classList.remove("hidden");
    upload?.classList.remove("hidden");
  }
  if (message && $("uploadText")) $("uploadText").textContent = message;
}

function saveBackgroundProcessingQueue() {
  try { localStorage.setItem("meeting_mom_processing_queue", JSON.stringify(backgroundProcessing.slice(0,10))); } catch (_) {}
}

function renderBackgroundProcessing() {
  const card = $("backgroundProcessingCard");
  const list = $("backgroundProcessingList");
  if (!card || !list) return;
  const visible = backgroundProcessing.filter(item => String(item.registryStatus || "").toUpperCase() !== "DELETED");
  if (!visible.length) {
    card.classList.add("hidden"); list.innerHTML = ""; return;
  }
  card.classList.remove("hidden");
  list.innerHTML = visible.map(item => {
    const title=escapeHtml(item.title||"Meeting");
    const statusText=escapeHtml(item.statusText||item.registryStatus||"Checking status…");
    const time=item.created_at?new Date(item.created_at).toLocaleString("en-IN",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"}):"";
    const st=String(item.registryStatus||item.stage||"").toUpperCase();
    const active=["PROCESSING","QUEUED","RUNNING","ANALYZING","TRANSCRIBING","DOWNLOADING","CONVERTING","TRANSLATING","SUMMARIZING","GENERATING_MOM","UPLOADING"].includes(st);
    const paused=st==="PAUSED", failed=st==="FAILED"||item.stage==="failed", completed=st==="COMPLETED"||item.stage==="complete";
    const unattendedActive=active && !item.runId;
    const recoverable=paused || unattendedActive || (st==="CREATED" && Number(item.percent||0)>0);
    let actions="";
    if(active){actions+='<button type="button" class="secondary mini background-pause" data-meeting-id="'+escapeHtml(item.id)+'">PAUSE</button>';}
    if(paused||unattendedActive){actions+='<button type="button" class="secondary mini background-resume" data-meeting-id="'+escapeHtml(item.id)+'">RESUME</button>';}
    if(paused||failed||completed||active||st==="CREATED"||recoverable){actions+='<button type="button" class="secondary mini background-rerun" data-meeting-id="'+escapeHtml(item.id)+'">RE-RUN</button>';}
    actions+='<button type="button" class="danger mini background-delete" data-meeting-id="'+escapeHtml(item.id)+'">DELETE</button>';
    return '<div class="background-row"><div><b>'+title+'</b><div class="muted small">'+time+'</div></div><div class="background-status"><div><b>'+statusText+'</b>'+(item.percent!==undefined?' · '+Math.round(Number(item.percent)||0)+'%':'')+'</div><details class="processing-ids"><summary>Verified Processing IDs</summary><div class="processing-id-line"><b>Meeting ID:</b> '+escapeHtml(item.id||"unavailable")+'</div><div class="processing-id-line"><b>Audio File ID:</b> '+escapeHtml(item.audioFileId||"unavailable")+'</div><div class="processing-id-line"><b>Audio Folder ID:</b> '+escapeHtml(item.audioFolderId||"unavailable")+'</div><div class="processing-id-line"><b>Meeting Folder ID:</b> '+escapeHtml(item.meetingFolderId||"unavailable")+'</div>'+(item.runId?'<div class="processing-id-line"><b>GitHub Run ID:</b> '+escapeHtml(String(item.runId))+'</div><div class="processing-id-line"><a href="https://github.com/RamakrishnaSemaladhari/meeting-mom-online/actions/runs/'+encodeURIComponent(String(item.runId))+'" target="_blank" rel="noopener">Open live GitHub Run</a></div>':'')+(item.meetingFolderId?'<div class="processing-id-line"><a href="https://drive.google.com/drive/folders/'+encodeURIComponent(String(item.meetingFolderId))+'" target="_blank" rel="noopener">Open meeting folder in Google Drive</a></div>':'')+'</details><div class="background-actions">'+actions+'</div></div></div>';
  }).join("");
  list.querySelectorAll(".background-pause").forEach(b=>b.addEventListener("click",()=>controlBackgroundMeeting(b.dataset.meetingId,"pause",b)));
  list.querySelectorAll(".background-resume").forEach(b=>b.addEventListener("click",()=>controlBackgroundMeeting(b.dataset.meetingId,"resume",b)));
  list.querySelectorAll(".background-rerun").forEach(b=>b.addEventListener("click",()=>controlBackgroundMeeting(b.dataset.meetingId,"rerun",b)));
  list.querySelectorAll(".background-delete").forEach(b=>b.addEventListener("click",()=>controlBackgroundMeeting(b.dataset.meetingId,"delete",b)));
}

async function gatewayPost(payload) {
  // Apps Script web apps can reject browser CORS preflight. The request body
  // is intentionally sent as text/plain so it remains a simple no-cors request.
  // The registry is the authoritative confirmation channel and is polled after
  // each control operation.
  await fetch(CONFIG.gateway, {
    method:"POST",
    mode:"no-cors",
    headers:{"Content-Type":"text/plain;charset=UTF-8"},
    body:JSON.stringify(payload)
  });
  return {success:true,status:"REQUESTED"};
}

async function controlBackgroundMeeting(id,action,button) {
  const item=backgroundProcessing.find(x=>x.id===id); if(!item)return;
  if(action==="delete"&&!confirm("Remove this meeting from the active Meeting MoM list? Google Drive audio and existing results will be preserved."))return;
  if(button){button.disabled=true;button.textContent=action==="delete"?"DELETING…":action==="pause"?"PAUSING…":action==="resume"?"RESUMING…":"RE-RUNNING…";}
  try{
    const payload={action:action==="pause"?"pause_processing":action==="resume"?"resume_processing":action==="rerun"?"rerun_processing":"delete_meeting",meeting_id:id,meeting_folder_id:item.meetingFolderId,audio_folder_id:item.audioFolderId,audio_file_id:item.audioFileId,run_id:item.runId?String(item.runId):""};
    const requestStarted=new Date().toISOString();
    const result=await gatewayPost(payload);
    if(action==="delete"){backgroundProcessing=backgroundProcessing.filter(x=>x.id!==id);saveBackgroundProcessingQueue();renderBackgroundProcessing();status("Meeting removed from the active UI. Google Drive files and results were preserved.","success");return;}
    updateBackgroundProcessing(id,{registryStatus:result.status||"PROCESSING",statusText:action==="pause"?"Paused — existing results preserved":action==="resume"?"Resuming processing":"Re-run requested",stage:action==="pause"?"paused":"checking",percent:action==="pause"?Number(item.percent||0):0,runId:""});
    setTimeout(()=>syncRegistryMeetings(),1200);
    if(action==="rerun"||action==="resume") setTimeout(()=>findAndMonitorLatestRun(Object.assign({},item,{runId:""}),requestStarted),2500);
  }catch(err){if(button)button.disabled=false;status("Meeting control failed: "+err.message,"error");}
}

async function requestProcessingCancellation(item) {
  if (!item?.runId || !item?.meetingFolderId) throw new Error("No verified GitHub run is attached to this meeting.");
  await fetch(CONFIG.gateway, {
    method:"POST",
    mode:"no-cors",
    headers:{"Content-Type":"text/plain;charset=UTF-8"},
    body:JSON.stringify({
      action:"cancel_processing",
      meeting_id:item.id,
      meeting_folder_id:item.meetingFolderId,
      run_id:String(item.runId),
      percent:Number(item.percent || 0)
    })
  });
  updateBackgroundProcessing(item.id,{statusText:"Cancellation requested — waiting for GitHub confirmation"});
  setTimeout(function(){monitorDriveProcessingStatus(item);},1500);
}

async function clearBackgroundMeeting(id) {
  const item = backgroundProcessing.find(function(x) { return x.id === id; });
  if (!item) return;

  const active = item.runId && item.stage !== "failed" && item.stage !== "complete";
  if (active) {
    try {
      await requestProcessingCancellation(item);
      status("Stop request sent through the Google Apps Script control tower. Waiting for verified GitHub cancellation.", "success");
    } catch (e) {
      status("Stop request could not be confirmed: " + e.message, "error");
    }
    return;
  }

  // A queued item with no GitHub run ID has not started processing. Removing it
  // also prevents the browser's waiting poll from attaching a future run.
  cancelledProcessingIds.add(id);
  backgroundProcessing = backgroundProcessing.filter(function(x) { return x.id !== id; });
  saveBackgroundProcessingQueue();
  renderBackgroundProcessing();

  if (meetingFolders?.meeting?.id === id) {
    meetingFolders = null;
    audioUploaded = false;
    persistMeetingState();
  }

  status("Previous meeting removed from this page. The Google Drive files were not deleted.", "success");
}

function addBackgroundProcessing(meeting, statusText, extra) {
  if (!meeting || !meeting.meeting || !meeting.meeting.id) return;
  extra = extra || {};
  const existing = backgroundProcessing.find(x => x.id === meeting.meeting.id);
  const item = {
    id: meeting.meeting.id,
    title: meeting.meeting.name || "Meeting",
    statusText: statusText || "Processing request sent",
    created_at: existing && existing.created_at ? existing.created_at : new Date().toISOString(),
    meetingFolderId: extra.meetingFolderId || meeting.meeting.id,
    audioFolderId: extra.audioFolderId || (meeting.audio && meeting.audio.id ? meeting.audio.id : (existing && existing.audioFolderId ? existing.audioFolderId : "")),
    audioFileId: extra.audioFileId || (meeting.audioFile && meeting.audioFile.id ? meeting.audioFile.id : (existing && existing.audioFileId ? existing.audioFileId : "")),
    metadataFileId: extra.metadataFileId || (meeting.metadata && meeting.metadata.id ? meeting.metadata.id : (existing && existing.metadataFileId ? existing.metadataFileId : "")),
    aiFolderId: meeting.ai && meeting.ai.id ? meeting.ai.id : (existing && existing.aiFolderId ? existing.aiFolderId : ""),
    momFolderId: meeting.mom && meeting.mom.id ? meeting.mom.id : (existing && existing.momFolderId ? existing.momFolderId : ""),
    runId: extra.runId || (existing && existing.runId ? existing.runId : ""),
    percent: extra.percent !== undefined ? extra.percent : (existing && existing.percent !== undefined ? existing.percent : 0),
    stage: extra.stage || (existing && existing.stage ? existing.stage : "checking")
  };
  backgroundProcessing = [item, ...backgroundProcessing.filter(x => x.id !== item.id)].slice(0,10);
  saveBackgroundProcessingQueue();
  renderBackgroundProcessing();
  return item;
}

function updateBackgroundProcessing(id, patch) {
  const item = backgroundProcessing.find(x => x.id === id);
  if (!item) return;
  Object.assign(item, patch || {});
  saveBackgroundProcessingQueue();
  renderBackgroundProcessing();
}

function prepareNextMeeting() {
  const previous = meetingFolders;
  if (previous?.meeting?.id) {
    try {
      const history = JSON.parse(localStorage.getItem("meeting_mom_history") || "[]");
      history.unshift({
        meeting: previous.meeting,
        audio: previous.audio,
        transcript: previous.transcript,
        translation: previous.translation,
        ai: previous.ai,
        mom: previous.mom,
        metadata: previous.metadata,
        audioUploaded: !!audioUploaded,
        archived_at: new Date().toISOString()
      });
      localStorage.setItem("meeting_mom_history", JSON.stringify(history.slice(0,20)));
    } catch (_) {}
  }

  meetingFolders = null;
  audioUploaded = false;
  continuitySourceType = "meeting_id";
  continuityFileText = "";
  continuityFileName = "";
  localStorage.removeItem("meeting_mom_active_meeting");

  $("title").value = "";
  $("initiator").value = "";
  $("date").value = todayISO();
  $("startTime").value = "";
  $("endTime").value = "";
  $("venue").value = "";
  $("agenda").value = "";
  if ($("meetingType")) $("meetingType").value = "meeting_mom";
  if ($("meetingSubtype")) $("meetingSubtype").value = "daily_meeting";
  if ($("learningContext")) $("learningContext").value = "";
  if ($("caseReference")) $("caseReference").value = "";
  if ($("legalObjective")) $("legalObjective").value = "";
  if ($("verificationDocuments")) $("verificationDocuments").value = "";
  if ($("draftingInstruction")) $("draftingInstruction").value = "";
  if ($("sessionNotes")) $("sessionNotes").value = "";
  updateTypeUI();
  $("participants").innerHTML = "";
  $("audioFile").value = "";
  if ($("continuityMeeting")) $("continuityMeeting").value = "";
  if ($("continuityStatus")) $("continuityStatus").textContent = "";
  if ($("attendanceCount")) $("attendanceCount").value = "0";
  if ($("attendanceStatus")) $("attendanceStatus").textContent = "Waiting for Meeting Mesh BLE attendance.";
  if ($("attendanceList")) $("attendanceList").innerHTML = "";
  $("timer").textContent = "00:00:00";
  $("processingCard")?.classList.add("hidden");
  $("uploadBox")?.classList.add("hidden");
  updateFilenamePreview();
  setAudioControlsBusy(false);
  renderBackgroundProcessing();
  status("READY FOR NEXT MEETING. You can record or upload the next meeting now.", "success");
}

function setContinuitySource(type) {
  continuitySourceType = type || "meeting_id";
  const map = {Id:"meeting_id",File:"mom_file",Summary:"summary"};
  ["Id","File","Summary"].forEach(function(kind) {
    const tab = $("continuity" + kind + "Tab");
    const panel = $("continuity" + kind + "Panel");
    if (tab) tab.classList.toggle("active", continuitySourceType === map[kind]);
    if (panel) panel.classList.toggle("hidden", continuitySourceType !== map[kind]);
  });
  const badge = $("continuitySourceBadge");
  if (badge) {
    badge.textContent = continuitySourceType === "meeting_id"
      ? ($("continuityMeeting")?.value ? "Meeting ID continuity selected" : "No continuity selected")
      : continuitySourceType === "mom_file"
        ? (continuityFileName ? "Previous MoM file: " + continuityFileName : "Previous MoM file not selected")
        : (($("continuitySummary")?.value || "").trim() ? "Previous summary continuity selected" : "Previous summary not entered");
  }
}

async function extractContinuityFile(file) {
  if (!file) return "";
  const name = String(file.name || "").toLowerCase();
  if (name.endsWith(".txt") || name.endsWith(".md")) return file.text();

  if (name.endsWith(".docx")) {
    const mammoth = await import("https://cdn.jsdelivr.net/npm/mammoth@1.8.0/+esm");
    const arrayBuffer = await file.arrayBuffer();
    const result = await mammoth.extractRawText({arrayBuffer});
    return result.value || "";
  }

  if (name.endsWith(".pdf")) {
    const pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/+esm");
    pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
    const pdf = await pdfjs.getDocument({data: await file.arrayBuffer()}).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      pages.push(content.items.map(x => x.str || "").join(" "));
    }
    return pages.join("\n\n");
  }

  throw new Error("Previous MoM must be DOCX, PDF, TXT or MD.");
}

async function saveContinuityContext() {
  if (!meetingFolders?.meeting?.id) throw new Error("Create the new meeting before saving continuity.");

  let text = "";
  let sourceName = "";

  if (continuitySourceType === "meeting_id") {
    const directId = ($("continuityMeetingId")?.value || "").trim();
    if (directId) {
      sourceName = "Previous meeting " + directId;
    } else if ($("continuityMeeting")?.value) {
      sourceName = getSelectedContinuityTitle();
    } else {
      throw new Error("Select a previous meeting or paste its Meeting ID.");
    }
  } else if (continuitySourceType === "mom_file") {
    if (!continuityFileText.trim()) throw new Error("Select and load a previous MoM file first.");
    text = continuityFileText.trim();
    sourceName = continuityFileName || "Previous MoM";
  } else {
    text = ($("continuitySummary")?.value || "").trim();
    if (!text) throw new Error("Enter or speak a previous meeting summary first.");
    sourceName = "Previous meeting summary";
  }

  if (continuitySourceType !== "meeting_id") {
    const existing = await listDriveFiles(
      "'" + meetingFolders.meeting.id + "' in parents and name = 'CONTINUITY_PREVIOUS_MOM.txt' and trashed = false",
      "files(id,name)"
    );
    let fileId = existing[0]?.id;
    if (!fileId) {
      const r = await driveRequest("https://www.googleapis.com/drive/v3/files", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({name:"CONTINUITY_PREVIOUS_MOM.txt",mimeType:"text/plain",parents:[meetingFolders.meeting.id]})
      });
      fileId = (await r.json()).id;
    }
    await uploadTextToFile(fileId, text, "text/plain");
    meetingFolders.continuityFile = {id:fileId,name:"CONTINUITY_PREVIOUS_MOM.txt"};
  }

  continuityFileName = sourceName;
  await updateMeetingMetadata();
  $("continuityStatus").textContent = "Continuity saved: " + sourceName;
  setContinuitySource(continuitySourceType);
  status("Previous meeting continuity saved with this new meeting.", "success");
}

function todayISO() {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset()*60000);
  return local.toISOString().slice(0,10);
}

function formatMeetingDate(value) {
  if (!value) return "";
  const d = new Date(value + "T00:00:00");
  return d.toLocaleDateString("en-GB", {day:"2-digit", month:"short", year:"numeric"});
}

function cleanFilePart(value) {
  return String(value || "").trim()
    .replace(/[\\/:*?"<>|#%{}~&]/g, "_")
    .replace(/\s+/g, " ")
    .slice(0, 100);
}

function getMeetingFileBaseName() {
  const title = cleanFilePart($("title")?.value);
  const date = formatMeetingDate($("date")?.value) || formatMeetingDate(todayISO());
  return (title ? title + " - " : "") + date;
}

function getMoMFileNames() {
  const base = getMeetingFileBaseName();
  return {
    ai: base + " - AI_MOM.docx",
    edited: base + " - EDITED_MOM.docx",
    final: base + " - FINAL_MOM.docx"
  };
}

function updateFilenamePreview() {
  const names = getMoMFileNames();
  const el = $("filenamePreview");
  if (el) el.innerHTML = "MoM filename: <b>" + escapeHtml(names.final) + "</b>";
}

function persistMeetingState() {
  if (!meetingFolders?.meeting?.id) return;
  const state = {
    meeting: meetingFolders.meeting,
    audio: meetingFolders.audio,
    transcript: meetingFolders.transcript,
    translation: meetingFolders.translation,
    ai: meetingFolders.ai,
    mom: meetingFolders.mom,
    referenceDocuments: meetingFolders.referenceDocuments || null,
    metadata: meetingFolders.metadata,
    audioUploaded: !!audioUploaded,
    audioFile: meetingFolders.audioFile || null,
    continuitySourceType,
    continuityFileName
  };
  localStorage.setItem("meeting_mom_active_meeting", JSON.stringify(state));
}

function restoreMeetingState() {
  try {
    const saved = localStorage.getItem("meeting_mom_active_meeting");
    if (!saved) return false;
    const state = JSON.parse(saved);
    if (!state?.meeting?.id || !state?.audio?.id) return false;
    meetingFolders = state;
    audioUploaded = !!state.audioUploaded;
    continuitySourceType = state.continuitySourceType || "meeting_id";
    continuityFileName = state.continuityFileName || "";
    const box = $("uploadBox");
    if (box) {
      box.classList.remove("hidden");
      $("uploadText").textContent = audioUploaded
        ? "Existing meeting audio is available."
        : "Previous meeting workspace restored.";
    }
    const existingJob = backgroundProcessing.find(x => x.id === meetingFolders.meeting.id);
    if (existingJob && existingJob.stage !== "failed" && existingJob.stage !== "complete") {
      showRecoveredProcessingUI("Processing is already in progress for this meeting. You do not need to retry it.");
      if (retryButton) retryButton.classList.add("hidden");
      setTimeout(function(){ if (existingJob.runId) monitorWorkflowRun(existingJob); }, 0);
    } else if (existingJob && existingJob.stage === "failed") {
      ensureRetryButton();
      if (retryButton) retryButton.classList.remove("hidden");
    } else {
      ensureRetryButton();
    }
    return true;
  } catch (_) {
    return false;
  }
}

function ensureRetryButton() {
  if (!meetingFolders?.meeting?.id) return;
  const box = $("uploadBox");
  if (!box) return;
  box.classList.remove("hidden");
  const existingJob = backgroundProcessing.find(x => x.id === meetingFolders.meeting.id);
  if (existingJob && existingJob.stage !== "failed" && existingJob.stage !== "complete") {
    if (retryButton) retryButton.classList.add("hidden");
    return;
  }
  if (retryButton) {
    retryButton.classList.remove("hidden");
    retryButton.disabled = false;
    retryButton.textContent = "RETRY PROCESSING";
    return;
  }
  retryButton = document.createElement("button");
  retryButton.type = "button";
  retryButton.className = "secondary";
  retryButton.textContent = "RETRY PROCESSING";
  retryButton.style.marginTop = "10px";
  retryButton.addEventListener("click", retryProcessing);
  box.appendChild(retryButton);
}

async function loadBackgroundMeetingSnapshot(item) {
  if (!item || !item.meetingFolderId) {
    throw new Error("Saved meeting folder information is missing.");
  }

  const children = await listDriveFiles(
    "'" + item.meetingFolderId + "' in parents and trashed = false"
  );

  const audio = children.find(function(x) {
    return x.name === "AUDIO" &&
      x.mimeType === "application/vnd.google-apps.folder";
  });

  if (!audio) throw new Error("The saved meeting AUDIO folder could not be found.");

  const audioFiles = await listDriveFiles(
    "'" + audio.id + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'"
  );

  if (!audioFiles.length) {
    throw new Error("The saved meeting has no audio file in Google Drive.");
  }

  const subfolders = {};
  ["TRANSCRIPT","TRANSLATION","AI","MOM"].forEach(function(name) {
    subfolders[name] = children.find(function(x) {
      return x.name === name &&
        x.mimeType === "application/vnd.google-apps.folder";
    }) || null;
  });

  const metadata = children.find(function(x) {
    return x.name === "meeting_metadata.json";
  }) || null;

  return {
    meeting: {
      id: item.meetingFolderId,
      name: item.title || "Meeting",
      mimeType: "application/vnd.google-apps.folder"
    },
    audio: audio,
    transcript: subfolders.TRANSCRIPT,
    translation: subfolders.TRANSLATION,
    ai: subfolders.AI,
    mom: subfolders.MOM,
    metadata: metadata,
    audioFile: audioFiles[0],
    audioUploaded: true
  };
}

async function restartBackgroundMeeting(id,button){return controlBackgroundMeeting(id,"rerun",button);}

async function retryProcessing() {
  if (!meetingFolders?.meeting?.id || !meetingFolders?.audio?.id) {
    status("The saved meeting workspace could not be recovered.", "error");
    return;
  }
  if (!audioUploaded) {
    status("This meeting has no confirmed uploaded audio yet.", "error");
    return;
  }
  try {
    ensureRetryButton();
    if (retryButton) {
      retryButton.disabled = true;
      retryButton.textContent = "STARTING PROCESSING...";
    }
    showRecoveredProcessingUI("Existing audio confirmed. Starting processing without uploading it again.");
    status("Existing audio confirmed. Starting processing...", "");
    await notifyProcessingStarted();
    if (retryButton) retryButton.classList.add("hidden");
    if ($("uploadText")) $("uploadText").textContent = "Processing has started. Existing audio will not be uploaded again.";
    showRecoveredProcessingUI("Processing has started. Existing audio will not be uploaded again.");
  } catch (err) {
    if (retryButton) {
      retryButton.disabled = false;
      retryButton.textContent = "RETRY PROCESSING";
    }
    status(err.message, "error");
  }
}

async function syncRegistryMeetings() {
  try {
    const response=await fetch(CONFIG.gateway+"?action=meetings&limit=100");
    const data=await response.json();
    if(!data?.success||!Array.isArray(data.meetings))throw new Error(data?.message||"Meeting registry unavailable");
    data.meetings.forEach(m=>{
      if(!m?.meeting_id||String(m.status).toUpperCase()==="DELETED")return;
      const existing=backgroundProcessing.find(x=>x.id===m.meeting_id);
      addBackgroundProcessing({meeting:{id:m.meeting_id,name:m.meeting_title||"Meeting"},audio:{id:m.audio_folder_id},audioFile:{id:m.audio_file_id}},m.status||"Registered",{
        meetingFolderId:m.meeting_folder_id,audioFolderId:m.audio_folder_id,audioFileId:m.audio_file_id,
        percent:existing?.percent||0,runId:existing?.runId||"",stage:existing?.stage||"checking"
      });
      updateBackgroundProcessing(m.meeting_id,{registryStatus:String(m.status||"").toUpperCase(),statusText:String(m.status||"REGISTERED"),created_at:m.created_at||existing?.created_at||new Date().toISOString(),updated_at:m.updated_at||"",errorCode:m.error_code||"",errorMessage:m.error_message||""});
    });
    renderBackgroundProcessing();
  }catch(err){console.warn("Meeting registry sync failed:",err);}
}

function initGoogle() {
  if (!window.google?.accounts?.oauth2) {
    setTimeout(initGoogle, 300);
    return;
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.clientId,
    scope: CONFIG.driveScope,
    error_callback: (error) => {
      status("Google authorization error: " + (error?.type || error?.message || "unknown error"), "error");
    },
    callback: async (response) => {
      if (response.error) {
        status("Google authorization failed: " + response.error, "error");
        return;
      }
      accessToken = response.access_token;
      sessionStorage.setItem("meeting_mom_google_connected","1");
      $("connectBtn").classList.add("hidden");
      $("appActions")?.classList.remove("hidden");
      $("meetingCard").classList.remove("hidden");
      $("date").value = $("date").value || todayISO();
      renderBackgroundProcessing();
      await syncRegistryMeetings();
      backgroundProcessing
        .filter(item => item && String(item.registryStatus || "").toUpperCase() !== "DELETED")
        .forEach(item => {
          monitorDriveProcessingStatus(item);
          if (item.runId) monitorWorkflowRun(item);
        });
      let restored = false;
      try {
        restored = restoreMeetingState();
        await ensureAppDriveRoot();
        await populateContinuityMeetings();
        await readAttendanceManifest();
        if (restored) {
          const existingJob = meetingFolders?.meeting?.id
            ? backgroundProcessing.find(x => x.id === meetingFolders.meeting.id)
            : null;
          if (existingJob && existingJob.stage !== "failed" && existingJob.stage !== "complete") {
            showRecoveredProcessingUI("Processing is already in progress for this meeting. No retry is required.");
            if (existingJob.runId) monitorWorkflowRun(existingJob);
            status("Google Drive connected. Processing is already in progress.", "success");
          } else {
            status("Google Drive connected. Previous meeting restored.", "success");
          }
        } else {
          status("Google Drive connected. Ready.", "success");
          ensureRecoveryButton();
        }
      } catch (err) {
        if (restored) {
          status("Google Drive connection check is temporarily unavailable. Existing processing status is shown below.", "error");
        } else {
          status(err.message, "error");
        }
      }
    }
  });
}

async function connectGoogle() {
  status("Opening Google authorization...", "");
  if (!tokenClient) {
    status("Google authorization library is still loading. Please wait 2 seconds and try again.", "error");
    return;
  }
  try {
    tokenClient.requestAccessToken({prompt:"select_account"});
  } catch (err) {
    status("Google authorization could not start: " + err.message, "error");
  }
}

let driveTokenRefreshPromise = null;

function refreshDriveAccessToken() {
  if (!tokenClient) return Promise.reject(new Error("Google authorization is not initialized."));
  if (driveTokenRefreshPromise) return driveTokenRefreshPromise;
  driveTokenRefreshPromise = new Promise((resolve, reject) => {
    const previousCallback = tokenClient.callback;
    tokenClient.callback = function(response) {
      tokenClient.callback = previousCallback;
      driveTokenRefreshPromise = null;
      if (response && response.access_token) {
        accessToken = response.access_token;
        sessionStorage.setItem("meeting_mom_google_connected","1");
        resolve(response.access_token);
      } else {
        reject(new Error("Google Drive authorization expired. Please reconnect Google Drive." + (response?.error ? " (" + response.error + ")" : "")));
      }
    };
    try { tokenClient.requestAccessToken({prompt:""}); }
    catch (err) {
      tokenClient.callback = previousCallback;
      driveTokenRefreshPromise = null;
      reject(err);
    }
  });
}

async function driveRequest(url, options={}, retryOn401=true) {
  if (!accessToken) await refreshDriveAccessToken();
  const makeRequest = async () => {
    const headers = Object.assign({}, options.headers || {}, {Authorization:"Bearer "+accessToken});
    return fetch(url, Object.assign({}, options, {headers}));
  };
  let response = await makeRequest();
  if (response.status === 401 && retryOn401) {
    await refreshDriveAccessToken();
    response = await makeRequest();
  }
  if (!response.ok) {
    let detail = "";
    try { detail = await response.text(); } catch (_) {}
    throw new Error("Drive request failed ("+response.status+"): "+detail.slice(0,300));
  }
  return response;
}

async function createFolder(name, parentId) {
  const response = await driveRequest("https://www.googleapis.com/drive/v3/files", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({
      name,
      mimeType:"application/vnd.google-apps.folder",
      parents: parentId ? [parentId] : []
    })
  });
  return response.json();
}

async function listDriveFiles(query, fields="files(id,name,mimeType,parents,createdTime,modifiedTime,webViewLink,webContentLink)") {
  const params = new URLSearchParams({
    q: query,
    pageSize: "100",
    orderBy: "createdTime desc",
    fields: fields
  });
  const response = await driveRequest("https://www.googleapis.com/drive/v3/files?" + params.toString());
  return (await response.json()).files || [];
}

async function ensureAppDriveRoot() {
  // Use the established Meeting MoM workspace by ID.
  // Do not search by name or create a duplicate root.
  if (meetingRoot && meetingRoot.id === DRIVE_ROOT_ID) {
    return meetingRoot;
  }

  const response = await driveRequest(
    "https://www.googleapis.com/drive/v3/files/" +
      DRIVE_ROOT_ID +
      "?fields=id,name,mimeType,parents"
  );
  const root = await response.json();

  if (!root || root.id !== DRIVE_ROOT_ID) {
    throw new Error("The configured MEETING MOM ONLINE Drive root could not be opened.");
  }

  meetingRoot = root;
  sessionStorage.setItem("meeting_mom_app_root", JSON.stringify(root));
  return meetingRoot;
}

async function recoverLatestMeeting() {
  await ensureAppDriveRoot();
  status("Searching Google Drive for the latest Meeting MoM workspace...", "");
  const meetingFoldersList = await listDriveFiles(
    "'" + DRIVE_INBOX_ID + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
  );

  for (const meeting of meetingFoldersList) {
    const children = await listDriveFiles(
      "'" + meeting.id + "' in parents and trashed = false"
    );
    const audio = children.find(x =>
      x.name === "AUDIO" &&
      x.mimeType === "application/vnd.google-apps.folder"
    );
    if (!audio) continue;

    const audioFiles = await listDriveFiles(
      "'" + audio.id + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'"
    );
    if (!audioFiles.length) continue;

    const subfolders = {};
    for (const name of ["TRANSCRIPT","TRANSLATION","AI","MOM","REFERENCE_DOCUMENTS"]) {
      subfolders[name] = children.find(x =>
        x.name === name &&
        x.mimeType === "application/vnd.google-apps.folder"
      ) || null;
    }

    const metadata = children.find(x => x.name === "meeting_metadata.json") || null;
    let metadataData = {};
    if (metadata) {
      try {
        const response = await driveRequest(
          "https://www.googleapis.com/drive/v3/files/" + metadata.id + "?alt=media"
        );
        metadataData = await response.json();
      } catch (_) {}
    }

    meetingFolders = {
      meeting,
      audio,
      transcript: subfolders.TRANSCRIPT,
      translation: subfolders.TRANSLATION,
      ai: subfolders.AI,
      mom: subfolders.MOM,
      referenceDocuments: subfolders.REFERENCE_DOCUMENTS,
      metadata
    };
    audioUploaded = true;
    persistMeetingState();

    if (metadataData.title) $("title").value = metadataData.title;
    if (metadataData.date) $("date").value = metadataData.date;
    if (metadataData.start_time) $("startTime").value = metadataData.start_time;
    if (metadataData.end_time) $("endTime").value = metadataData.end_time;
    if (metadataData.venue) $("venue").value = metadataData.venue;
    if (metadataData.agenda) $("agenda").value = metadataData.agenda;
    if (metadataData.initiator) $("initiator").value = metadataData.initiator;
    if (metadataData.meeting_type) $("meetingType").value = metadataData.meeting_type;
    if (metadataData.meeting_subtype) $("meetingSubtype").value = metadataData.meeting_subtype;
    if (metadataData.learning_context) $("learningContext").value = metadataData.learning_context;
    if (metadataData.case_reference) $("caseReference").value = metadataData.case_reference;
    if (metadataData.legal_objective) $("legalObjective").value = metadataData.legal_objective;
    if (metadataData.drafting_instruction) $("draftingInstruction").value = metadataData.drafting_instruction;
    if (metadataData.session_notes) $("sessionNotes").value = metadataData.session_notes;
    updateTypeUI();
    continuitySourceType = metadataData.continuity_source_type || (metadataData.continuity_meeting_id ? "meeting_id" : "meeting_id");
    if (metadataData.continuity_meeting_id) {
      $("continuityMeeting").value = metadataData.continuity_meeting_id;
      $("continuityMeetingId").value = metadataData.continuity_meeting_id;
    }
    if (metadataData.continuity_summary) $("continuitySummary").value = metadataData.continuity_summary;
    continuityFileName = metadataData.continuity_file_name || "";
    setContinuitySource(continuitySourceType);
    if (Array.isArray(metadataData.participants)) {
      $("participants").innerHTML = "";
      metadataData.participants.forEach(p => addParticipant(p));
    }
    updateFilenamePreview();

    showRecoveredAudio(audioFiles[0]);
    ensureRetryButton();
    if (retryButton) retryButton.classList.remove("hidden");
    status("Previous meeting recovered. Existing audio was not uploaded again.", "success");
    return meetingFolders;
  }

  status("No previous Meeting MoM workspace with audio was found.", "error");
  return null;
}

function showRecoveredAudio(audioFile) {
  if (!audioFile) return;
  const box = $("uploadBox");
  box.classList.remove("hidden");
  if ($("audioFileId")) $("audioFileId").textContent = "Audio File ID: " + (audioFile.id || "unavailable");
  if ($("meetingFolderId")) $("meetingFolderId").textContent = "Meeting Folder ID: " + (meetingFolders?.meeting?.id || "unavailable");
  $("uploadText").innerHTML =
    'Recovered audio: <b>' + escapeHtml(audioFile.name) + '</b>' +
    (audioFile.webViewLink
      ? ' — <a href="' + audioFile.webViewLink + '" target="_blank" rel="noopener">OPEN IN GOOGLE DRIVE</a>'
      : '');
  $("uploadProgress").style.width = "100%";
}

function ensureRecoveryButton() {
  if (recoveryButton) return;
  const box = $("uploadBox");
  if (!box) return;
  recoveryButton = document.createElement("button");
  recoveryButton.type = "button";
  recoveryButton.className = "secondary";
  recoveryButton.textContent = "RECOVER PREVIOUS MEETING";
  recoveryButton.style.marginTop = "10px";
  recoveryButton.addEventListener("click", async () => {
    recoveryButton.disabled = true;
    recoveryButton.textContent = "SEARCHING GOOGLE DRIVE...";
    try {
      await recoverLatestMeeting();
      if (!meetingFolders) {
        recoveryButton.disabled = false;
        recoveryButton.textContent = "RECOVER PREVIOUS MEETING";
      } else {
        recoveryButton.classList.add("hidden");
      }
    } catch (err) {
      recoveryButton.disabled = false;
      recoveryButton.textContent = "RECOVER PREVIOUS MEETING";
      status(err.message, "error");
    }
  });
  box.appendChild(recoveryButton);
}

async function createMeetingWorkspace() {
  await ensureAppDriveRoot();
  const title = ($("title").value || "Untitled Meeting").trim().replace(/[\\/:*?"<>|#%{}~&]/g,"_").slice(0,100);
  const stamp = new Date().toISOString().replace(/[-:]/g,"").replace(/\.\d{3}Z$/,"Z");
  // Meeting workspaces belong under the established INBOX.
  const meetingFolder = await createFolder(stamp+"_"+title, DRIVE_INBOX_ID);

  const names = ["AUDIO","TRANSCRIPT","TRANSLATION","AI","MOM","REFERENCE_DOCUMENTS"];
  const folders = {};
  for (const name of names) folders[name] = await createFolder(name, meetingFolder.id);

  const metadata = {
    meeting_id: stamp,
    title: $("title").value.trim(),
    meeting_type: $("meetingType")?.value || "meeting_mom",
    meeting_subtype: $("meetingSubtype")?.value || "general",
    learning_context: $("learningContext")?.value.trim() || "",
    case_reference: $("caseReference")?.value.trim() || "",
    legal_objective: $("legalObjective")?.value.trim() || "",
    drafting_instruction: $("draftingInstruction")?.value.trim() || "",
    session_notes: $("sessionNotes")?.value.trim() || "",
    date: $("date").value,
    start_time: $("startTime").value,
    end_time: $("endTime").value,
    venue: $("venue").value.trim(),
    agenda: $("agenda").value.trim(),
    initiator: $("initiator")?.value.trim() || "",
    continuity_source_type: continuitySourceType,
    continuity_meeting_id: continuitySourceType === "meeting_id"
      ? (($("continuityMeetingId")?.value || "").trim() || $("continuityMeeting")?.value || "")
      : "",
    continuity_meeting_title: continuitySourceType === "meeting_id" ? getSelectedContinuityTitle() : (continuitySourceType === "mom_file" ? (continuityFileName || "Previous MoM") : "Previous meeting summary"),
    continuity_file_name: continuityFileName || "",
    continuity_summary: continuitySourceType === "summary" ? ($("continuitySummary")?.value || "").trim() : "",
    participants: collectParticipants(),
    created_at: new Date().toISOString()
  };

  const meta = await driveRequest("https://www.googleapis.com/drive/v3/files", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({
      name:"meeting_metadata.json",
      mimeType:"application/json",
      parents:[meetingFolder.id]
    })
  });
  const metaFile = await meta.json();

  meetingFolders = {meeting:meetingFolder,audio:folders.AUDIO,transcript:folders.TRANSCRIPT,translation:folders.TRANSLATION,ai:folders.AI,mom:folders.MOM,referenceDocuments:folders.REFERENCE_DOCUMENTS,metadata:metaFile};
  audioUploaded = false;
  persistMeetingState();
  await uploadTextToFile(metaFile.id, JSON.stringify(metadata,null,2), "application/json");
  if (continuitySourceType !== "meeting_id" && (continuityFileText || ($("continuitySummary")?.value || "").trim())) {
    await saveContinuityContext();
  }
  return meetingFolders;
}

async function uploadTextToFile(fileId, text, mimeType) {
  const response = await driveRequest("https://www.googleapis.com/upload/drive/v3/files/"+fileId+"?uploadType=media", {
    method:"PATCH",
    headers:{"Content-Type":mimeType},
    body:text
  });
  return response.json();
}

async function updateMeetingMetadata() {
  if (!meetingFolders?.metadata?.id) {
    throw new Error("Meeting metadata file is not available.");
  }

  const metadata = {
    meeting_id: meetingFolders.meeting.id,
    title: $("title").value.trim(),
    meeting_type: $("meetingType")?.value || "meeting_mom",
    meeting_subtype: $("meetingSubtype")?.value || "general",
    learning_context: $("learningContext")?.value.trim() || "",
    case_reference: $("caseReference")?.value.trim() || "",
    legal_objective: $("legalObjective")?.value.trim() || "",
    drafting_instruction: $("draftingInstruction")?.value.trim() || "",
    session_notes: $("sessionNotes")?.value.trim() || "",
    date: $("date").value,
    start_time: $("startTime").value,
    end_time: $("endTime").value,
    venue: $("venue").value.trim(),
    agenda: $("agenda").value.trim(),
    initiator: $("initiator")?.value.trim() || "",
    continuity_source_type: continuitySourceType,
    continuity_meeting_id: continuitySourceType === "meeting_id" ? (($("continuityMeetingId")?.value || "").trim() || $("continuityMeeting")?.value || "") : "",
    continuity_meeting_title: continuitySourceType === "meeting_id" ? getSelectedContinuityTitle() : (continuitySourceType === "mom_file" ? (continuityFileName || "Previous MoM") : "Previous meeting summary"),
    continuity_file_name: continuityFileName || "",
    continuity_summary: continuitySourceType === "summary" ? ($("continuitySummary")?.value || "").trim() : "",
    participants: collectParticipants(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  await uploadTextToFile(
    meetingFolders.metadata.id,
    JSON.stringify(metadata, null, 2),
    "application/json"
  );

  persistMeetingState();
  updateFilenamePreview();
  return metadata;
}

async function uploadReferenceDocuments() {
  const input = $("verificationDocuments");
  const files = input?.files ? Array.from(input.files) : [];
  if (!files.length) return [];
  if (!meetingFolders?.referenceDocuments?.id) throw new Error("Reference document folder is not available.");
  const uploaded = [];
  for (const file of files) {
    const result = await uploadBlobToDrive(
      meetingFolders.referenceDocuments.id,
      file.name,
      file,
      file.type || "application/octet-stream"
    );
    uploaded.push(result);
  }
  input.value = "";
  return uploaded;
}

async function uploadAudio(file) {
  if (!file) throw new Error("Please select an audio file first.");
  setAudioControlsBusy(true, "Uploading audio to Google Drive...");
  if (!meetingFolders) await createMeetingWorkspace();
  await uploadReferenceDocuments();
  await updateMeetingMetadata();

  $("uploadBox").classList.remove("hidden");
  $("uploadText").textContent = "Starting upload: "+file.name;
  $("uploadProgress").style.width = "0%";

  const mime = file.type || "application/octet-stream";
  const initResponse = await driveRequest(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,createdTime,modifiedTime,webViewLink",
    {
      method:"POST",
      headers:{
        "Content-Type":"application/json; charset=UTF-8",
        "X-Upload-Content-Type":mime,
        "X-Upload-Content-Length":String(file.size)
      },
      body:JSON.stringify({name:file.name,mimeType:mime,parents:[meetingFolders.audio.id]})
    }
  );

  const sessionUrl = initResponse.headers.get("Location");
  if (!sessionUrl) throw new Error("Drive did not return a resumable upload session.");

  const chunkSize = 8 * 1024 * 1024;
  let start = 0;
  while (start < file.size) {
    const end = Math.min(start + chunkSize, file.size);
    const chunk = file.slice(start,end);
    let response = await fetch(sessionUrl,{
      method:"PUT",
      headers:{
        "Authorization":"Bearer "+accessToken,
        "Content-Length":String(chunk.size),
        "Content-Range":"bytes "+start+"-"+(end-1)+"/"+file.size
      },
      body:chunk
    });
    if (response.status === 401) {
      await refreshDriveAccessToken();
      response = await fetch(sessionUrl,{
        method:"PUT",
        headers:{
          "Authorization":"Bearer "+accessToken,
          "Content-Length":String(chunk.size),
          "Content-Range":"bytes "+start+"-"+(end-1)+"/"+file.size
        },
        body:chunk
      });
    }

    if (response.status === 308) {
      const range = response.headers.get("Range");
      if (range) {
        const match = range.match(/(\d+)$/);
        start = match ? Number(match[1])+1 : end;
      } else {
        start = end;
      }
    } else if (response.ok) {
      const uploaded = await response.json();
      meetingFolders.audioFile = uploaded;
      $("uploadProgress").style.width = "100%";
      if ($("audioFileId")) $("audioFileId").textContent = "Audio File ID: " + (uploaded.id || "unavailable");
      if ($("meetingFolderId")) $("meetingFolderId").textContent = "Meeting Folder ID: " + (meetingFolders.meeting?.id || "unavailable");
      $("uploadText").textContent = uploaded.id
        ? "Audio uploaded and verified in Google Drive. File ID is ready for processing."
        : "Audio uploaded to AUDIO folder.";
      audioUploaded = true;
      persistMeetingState();
      ensureRetryButton();
      status("Meeting audio is safely stored. Processing will run in the background; you can prepare the next meeting.", "success");
      return uploaded;
    } else {
      throw new Error("Audio upload failed ("+response.status+").");
    }

    const pct = Math.floor((start/file.size)*100);
    $("uploadProgress").style.width = pct+"%";
    $("uploadText").textContent = "Uploading audio... "+pct+"%";
  }
}

function collectParticipants() {
  return [...document.querySelectorAll(".participant")].map(box => ({
    name: box.querySelector(".pname")?.value.trim() || "",
    designation: box.querySelector(".pdesignation")?.value.trim() || "",
    organisation: box.querySelector(".porg")?.value.trim() || ""
  })).filter(p => p.name || p.designation || p.organisation);
}

function addParticipant(values={}) {
  const box = document.createElement("div");
  box.className = "participant";
  box.innerHTML =
    '<div class="voice-wrap"><input class="pname" placeholder="Name" value="'+escapeHtml(values.name||"")+'"><button type="button" class="secondary voice-btn participantVoice" data-target="pname">🎤</button></div>' +
    '<div class="voice-wrap" style="margin-top:8px"><input class="pdesignation" placeholder="Designation" value="'+escapeHtml(values.designation||"")+'"><button type="button" class="secondary voice-btn participantVoice" data-target="pdesignation">🎤</button></div>' +
    '<div class="voice-wrap" style="margin-top:8px"><input class="porg" placeholder="Organisation (optional)" value="'+escapeHtml(values.organisation||"")+'"><button type="button" class="secondary voice-btn participantVoice" data-target="porg">🎤</button></div>' +
    '<button type="button" class="secondary mini removeParticipant" style="margin-top:8px">Remove</button>';
  box.querySelector(".removeParticipant").addEventListener("click",()=>box.remove());
  box.querySelectorAll(".participantVoice").forEach(btn => {
    btn.addEventListener("click",()=>startFieldVoice(btn, box.querySelector("." + btn.dataset.target)));
  });
  $("participants").appendChild(box);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function saveLocalRecordingBackup(file) {
  if (!file) return null;
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.style.display = "none";
  document.body.appendChild(link);

  try {
    link.click();
  } finally {
    setTimeout(() => {
      try { link.remove(); } catch (_) {}
      try { URL.revokeObjectURL(url); } catch (_) {}
    }, 60000);
  }

  const backupLink = $("localBackupLink");
  if (backupLink) {
    backupLink.href = url;
    backupLink.download = file.name;
    backupLink.textContent = "Local backup: " + file.name;
    backupLink.classList.remove("hidden");
  }
  if ($("localBackupStatus")) {
    $("localBackupStatus").textContent = "Local backup sent to Downloads. Drive upload will proceed now.";
  }
  return url;
}

function formatTime(ms) {
  const total=Math.floor(ms/1000), h=String(Math.floor(total/3600)).padStart(2,"0");
  const m=String(Math.floor(total%3600/60)).padStart(2,"0"), s=String(total%60).padStart(2,"0");
  return h+":"+m+":"+s;
}

function getRecordingMimeType() {
  const choices = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4"
  ];
  return choices.find(type => window.MediaRecorder?.isTypeSupported?.(type)) || "";
}

async function startMeeting() {
  if(isRecording||isStoppingRecording)return;
  try{
    if(!navigator.mediaDevices?.getUserMedia)throw new Error("This browser does not support microphone recording. Use Chrome or Edge on HTTPS.");
    await createMeetingWorkspace(); await uploadReferenceDocuments(); await updateMeetingMetadata();
    mediaStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    const mimeType=getRecordingMimeType();
    mediaRecorder=mimeType?new MediaRecorder(mediaStream,{mimeType}):new MediaRecorder(mediaStream);
    recordedChunks=[]; isStoppingRecording=false; recordingStopAt=null;
    mediaRecorder.ondataavailable=e=>{if(e.data&&e.data.size>0)recordedChunks.push(e.data);};
    mediaRecorder.onerror=e=>console.error("MediaRecorder error:",e.error);
    mediaRecorder.start(1000); isRecording=true; startedAt=Date.now();
    $("startTime").value=new Date(startedAt).toTimeString().slice(0,5);
    $("startBtn").classList.add("hidden"); $("stopBtn").classList.remove("hidden"); $("stopBtn").disabled=false;
    $("stopBtn").textContent="STOP & SAVE RECORDING"; $("recordingDot")?.classList.remove("hidden");
    $("recordingState")&&($("recordingState").textContent="Recording live — speak normally"); $("timer").textContent="00:00:00";
    clearInterval(timerHandle); timerHandle=setInterval(()=>{if(isRecording&&startedAt)$("timer").textContent=formatTime(Date.now()-startedAt);},250);
    status("Microphone recording started. Noise suppression and echo cancellation are enabled.","success");
  }catch(err){
    if(mediaStream){mediaStream.getTracks().forEach(t=>t.stop());mediaStream=null;}
    isRecording=false;isStoppingRecording=false;status(err.message||"Could not start microphone recording.","error");
  }
}

function stopRecorderAndBuildFile() {
  return new Promise((resolve,reject)=>{
    if(!mediaRecorder){reject(new Error("No active recording was found."));return;}
    let settled=false;
    const finish=()=>{
      if(settled)return; settled=true;
      try{
        const mimeType=mediaRecorder.mimeType||"audio/webm"; const blob=new Blob(recordedChunks,{type:mimeType});
        if(!blob.size)throw new Error("Recording stopped but no audio data was captured.");
        const extension=mimeType.includes("mp4")?"m4a":"webm"; const date=$("date").value||todayISO();
        const safeTitle=cleanFilePart($("title").value||"Meeting Recording");
        resolve(new File([blob],safeTitle+" - "+date+" - Recording."+extension,{type:mimeType}));
      }catch(err){reject(err);}
    };
    mediaRecorder.onstop=finish;
    mediaRecorder.onerror=e=>{if(!settled)reject(e.error||new Error("Browser recording failed."));};
    try{if(typeof mediaRecorder.requestData==="function")mediaRecorder.requestData();}catch(_){}
    mediaRecorder.stop();
    setTimeout(()=>{if(!settled&&mediaRecorder?.state==="inactive")finish();},3000);
  });
}

async function stopMeeting() {
  if(!isRecording||isStoppingRecording)return;
  isStoppingRecording=true; recordingStopAt=Date.now();
  const finalDuration=Math.max(0,recordingStopAt-(startedAt||recordingStopAt));
  clearInterval(timerHandle);timerHandle=null;isRecording=false;
  $("timer").textContent=formatTime(finalDuration); $("endTime").value=new Date(recordingStopAt).toTimeString().slice(0,5);
  $("stopBtn").disabled=true;$("stopBtn").textContent="SAVING...";
  $("recordingState")&&($("recordingState").textContent="Stopping recording — saving final audio chunk…");
  try{
    const file=await stopRecorderAndBuildFile(); saveLocalRecordingBackup(file);
    if(mediaStream){mediaStream.getTracks().forEach(t=>t.stop());mediaStream=null;}
    $("recordingDot")?.classList.add("hidden");$("recordingState")&&($("recordingState").textContent="Recording saved — uploading to Google Drive…");
    await uploadAudio(file);await updateMeetingMetadata();
    const completedMeeting=meetingFolders;pendingProcessingMeeting=completedMeeting;prepareNextMeeting();
    try{await notifyProcessingStarted(completedMeeting);addBackgroundProcessing(completedMeeting,"Processing request queued — background processing");pendingProcessingMeeting=null;status("Meeting recording stopped and saved. Processing queued. READY FOR NEXT MEETING.","success");}
    catch(triggerErr){addBackgroundProcessing(completedMeeting,"Waiting to start processing");status("Recording is safely stored. Processing could not be started automatically: "+triggerErr.message,"error");}
  }catch(err){
    if(mediaStream){mediaStream.getTracks().forEach(t=>t.stop());mediaStream=null;}
    $("recordingDot")?.classList.add("hidden");$("recordingState")&&($("recordingState").textContent="Recording stop failed — retry or use the local backup.");
    setAudioControlsBusy(false);status(err.message,"error");
  }finally{
    isStoppingRecording=false;$("stopBtn").disabled=false;$("stopBtn").textContent="STOP & SAVE RECORDING";mediaRecorder=null;
  }
}

async function uploadSelectedAudio() {
  const file = $("audioFile").files[0];
  if (!file) {
    status("Choose an audio file first.", "error");
    return;
  }
  try {
    if (!meetingFolders) await createMeetingWorkspace();
    await uploadAudio(file);
    await updateMeetingMetadata();

    const completedMeeting = meetingFolders;
    pendingProcessingMeeting = completedMeeting;

    // Upload is complete: immediately free the browser for the next meeting.
    prepareNextMeeting();

    try {
      await notifyProcessingStarted(completedMeeting);
      pendingProcessingMeeting = null;
      status("Audio is safely stored. Processing request queued. READY FOR NEXT MEETING.", "success");
    } catch (triggerErr) {
      addBackgroundProcessing(completedMeeting, "Waiting to start processing");
      status("Audio is safely stored. Processing could not be started automatically: " + triggerErr.message, "error");
    }
  } catch (err) {
    setAudioControlsBusy(false);
    status(err.message, "error");
  }
}


async function createInitialProcessingStatus(snapshot) {
  const existing = await listDriveFiles(
    "'" + snapshot.meeting.id + "' in parents and name = 'PROCESSING_STATUS.json' and trashed = false",
    "files(id,name,mimeType,modifiedTime)"
  );
  const payload = JSON.stringify({
    meeting_id: snapshot.meeting.id,
    stage: "QUEUED",
    progress_percent: 5,
    message: "Audio verified. Google control tower is dispatching GitHub Actions.",
    status: "PROCESSING",
    updated_at: new Date().toISOString(),
    github_run_id: null
  }, null, 2);

  if (existing[0]) {
    await uploadTextToFile(existing[0].id, payload, "application/json");
    return existing[0].id;
  }

  const response = await driveRequest("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      name: "PROCESSING_STATUS.json",
      mimeType: "application/json",
      parents: [snapshot.meeting.id]
    })
  });
  const file = await response.json();
  await uploadTextToFile(file.id, payload, "application/json");
  return file.id;
}

async function persistProcessingRunId(item, runId) {
  if (!item?.meetingFolderId || !runId || !accessToken) return;
  try {
    const files = await listDriveFiles(
      "'" + item.meetingFolderId + "' in parents and name = 'PROCESSING_STATUS.json' and trashed = false",
      "files(id,name)"
    );
    if (!files.length) return;
    const response = await driveRequest(
      "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(files[0].id) + "?alt=media"
    );
    const data = await response.json();
    data.github_run_id = String(runId);
    data.updated_at = new Date().toISOString();
    await uploadTextToFile(files[0].id, JSON.stringify(data, null, 2), "application/json");
  } catch (_) {}
}

async function readControlStatus(item) {
  if (!item?.meetingFolderId) return null;
  try {
    const files = await listDriveFiles(
      "'" + item.meetingFolderId + "' in parents and name = 'CONTROL_STATUS.json' and trashed = false",
      "files(id,name,modifiedTime)"
    );
    if (!files[0]) return null;
    const response = await driveRequest(
      "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(files[0].id) + "?alt=media"
    );
    return await response.json();
  } catch (_) {
    return null;
  }
}

function renderVerifiedStatus(item, control, processor, batchProgress) {
  const drive = $("verifyDrive"), gh = $("verifyGithub"), pr = $("verifyProcessor"), out = $("verifyOutput");
  const source = $("verifySource"), batches = $("batchProgress");
  if (!drive || !gh || !pr || !out) return;

  const driveOk = !!(item?.meetingFolderId && item?.meetingFolderId === item?.id || item?.meetingFolderId);
  drive.textContent = driveOk ? "✓ Drive workspace identified" : "Drive: not verified";
  drive.className = "verified-item " + (driveOk ? "verified-ok" : "verified-warn");

  const runId = processor?.github_run_id || control?.github?.run_id || item?.runId || "";
  const ghStatus = control?.github?.status || "";
  gh.textContent = runId ? "✓ GitHub Run #" + runId + (ghStatus ? " — " + ghStatus : "") : "GitHub: waiting for run";
  gh.className = "verified-item " + (runId ? "verified-ok" : "verified-warn");

  const pstage = processor?.stage || control?.processor?.stage || control?.control_status || "WAITING";
  pr.textContent = "● Processor: " + pstage;
  pr.className = "verified-item " + (processor ? "verified-ok" : "verified-warn");

  const complete = String(processor?.status || "").toUpperCase() === "COMPLETED";
  const hasMom = complete || !!processor?.completed_at;
  out.textContent = hasMom ? "✓ Final output verified" : "Output: not final yet";
  out.className = "verified-item " + (hasMom ? "verified-ok" : "verified-warn");

  const stamp = processor?.updated_at || control?.updated_at || "";
  source.textContent = stamp ? "Authoritative status updated " + new Date(stamp).toLocaleString("en-IN") + " • Drive processor + GitHub control tower" : "Waiting for authoritative status sources…";

  if (batches) {
    if (!batchProgress) { batches.innerHTML = ""; return; }
    batches.innerHTML = '<div class="batch-item"><span>Parallel batches</span><span class="batch-state">' +
      batchProgress.completed + "/" + batchProgress.total + " complete" +
      (batchProgress.failed ? " • " + batchProgress.failed + " failed" : "") + "</span></div>";
  }
}

async function readProcessingStatus(item) {
  if (!item || !item.meetingFolderId) return null;
  try {
    const files = await listDriveFiles(
      "'" + item.meetingFolderId + "' in parents and name = 'PROCESSING_STATUS.json' and trashed = false",
      "files(id,name,modifiedTime)"
    );
    if (!files[0]) return null;
    const response = await driveRequest(
      "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(files[0].id) + "?alt=media"
    );
    const data = await response.json();
    return data;
  } catch (_) {
    return null;
  }
}

function driveStageToUi(stage) {
  const s = String(stage || "").toUpperCase();
  if (s === "COMPLETED") return "complete";
  if (s === "FAILED" || s === "CANCELLED") return "mom";
  if (s === "QUEUED" || s === "DISPATCHED") return "checking";
  if (s === "SPLITTING") return "split";
  if (s === "ANALYZING" || s === "TRANSCRIBING" || s === "TRANSLATING" ||
      s === "DOWNLOADING" || s === "CONVERTING") return "parallel";
  if (s === "SUMMARIZING") return "ai";
  if (s === "GENERATING_MOM" || s === "UPLOADING") return "mom";
  return "checking";
}

async function readParallelBatchProgress(item) {
  if (!item?.meetingFolderId || !accessToken) return null;
  try {
    // The authoritative per-batch status files are stored directly in BATCHES.
    const meetingManifestFiles = await listDriveFiles(
      "'" + item.meetingFolderId + "' in parents and name = 'BATCH_MANIFEST.json' and trashed = false",
      "files(id,name)"
    );
    let manifest = null;
    if (meetingManifestFiles.length) {
      try {
        const r = await driveRequest("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(meetingManifestFiles[0].id) + "?alt=media");
        manifest = await r.json();
      } catch (_) {}
    }

    const meetingChildren = await listDriveFiles(
      "'" + item.meetingFolderId + "' in parents and name = 'BATCHES' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
      "files(id,name)"
    );
    if (!meetingChildren.length) return null;

    const batchStatusFiles = await listDriveFiles(
      "'" + meetingChildren[0].id + "' in parents and name contains 'BATCH_STATUS_' and trashed = false",
      "files(id,name,modifiedTime)"
    );

    const total = Number(manifest?.batch_total || 0) || Math.max(batchStatusFiles.length, 0);
    if (!total) return null;

    const stageScores = {
      DOWNLOADING: 15,
      CONVERTING: 32,
      TRANSCRIBING: 52,
      ANALYZING: 74,
      COMPLETED: 100,
      FAILED: 0
    };
    const stageLabels = {
      DOWNLOADING: "downloading audio",
      CONVERTING: "converting audio",
      TRANSCRIBING: "Whisper transcription",
      ANALYZING: "AI evidence + translation",
      COMPLETED: "completed",
      FAILED: "failed"
    };

    let completed = 0, failed = 0, active = 0, scoreTotal = 0;
    const states = {};
    let latestUpdated = "";

    for (const file of batchStatusFiles) {
      try {
        const r = await driveRequest("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(file.id) + "?alt=media");
        const data = await r.json();
        const state = String(data.status || "").toUpperCase();
        states[state] = (states[state] || 0) + 1;
        if (state === "COMPLETED") completed++;
        else if (state === "FAILED") failed++;
        else active++;
        scoreTotal += stageScores[state] !== undefined ? stageScores[state] : 5;
        if (data.updated_at && (!latestUpdated || data.updated_at > latestUpdated)) latestUpdated = data.updated_at;
      } catch (_) {}
    }

    // 18% is the real completed prepare milestone. The remainder is calculated
    // from the actual states reported by the parallel workers, not a timer.
    const averageScore = batchStatusFiles.length ? (scoreTotal / batchStatusFiles.length) : 0;
    const percent = Math.max(18, Math.min(82, Math.round(18 + (averageScore * 0.64))));

    let dominantState = "QUEUED";
    const dominantCount = Object.keys(states).sort((a,b) => (states[b]||0) - (states[a]||0))[0];
    if (dominantCount) dominantState = dominantCount;

    const activeBreakdown = Object.keys(states)
      .filter(k => k !== "COMPLETED")
      .map(k => states[k] + " " + (stageLabels[k] || k.toLowerCase()))
      .join(" • ");

    return {
      total, completed, failed, active, percent,
      states, dominantState,
      activeBreakdown,
      updatedAt: latestUpdated
    };
  } catch (_) {
    return null;
  }
}

async function monitorDriveProcessingStatus(item) {
  if (!item || cancelledProcessingIds.has(item.id) || item.stage === "complete" || item.stage === "failed") return;
  const control = await readControlStatus(item);
  const data = await readProcessingStatus(item);
  if (data) {
    const pct = Number(data.progress_percent || 5);
    const rawStage = String(data.stage || "QUEUED").toUpperCase();
    const stage = rawStage === "COMPLETED" ? "complete" : rawStage === "FAILED" ? "failed" : rawStage.toLowerCase();
    if (data.github_run_id && !item.runId) {
      item.runId = String(data.github_run_id);
      saveBackgroundProcessingQueue();
      monitorWorkflowRun(Object.assign({}, item, {runId: item.runId}));
    }
    updateBackgroundProcessing(item.id, {
      stage: stage,
      percent: pct,
      statusText: data.message || "Processing"
    });

    if (meetingFolders?.meeting?.id === item.id) {
      const card = $("processingCard");
      if (card) card.classList.remove("hidden");
      if (rawStage === "FAILED") {
        if ($("processingFill")) $("processingFill").style.width = pct + "%";
        if ($("processingPercent")) $("processingPercent").textContent = pct + "%";
        if ($("processingStageText")) $("processingStageText").textContent = data.message || "Processing failed";
        if ($("processingStageEta")) $("processingStageEta").textContent = "Stage remaining: Processing stopped";
        if ($("processingTotalEta")) $("processingTotalEta").textContent = "Total estimated remaining: —";
        if ($("processingSummaryHint")) $("processingSummaryHint").textContent =
          data.error_message ? (data.error_code + ": " + data.error_message) : "Processing failed. You can restart without uploading the audio again.";
      } else {
        const uiStage = driveStageToUi(rawStage);
        const stageLabel = PROCESS_LABELS[uiStage] || data.message || "Processing";
        showProcessingUI(
          uiStage,
          pct,
          rawStage === "COMPLETED" ? "None" : "In progress…",
          rawStage === "COMPLETED" ? "0 minutes" : "Updating…"
        );
        if ($("processingStageText")) $("processingStageText").textContent = data.message || stageLabel;
      }

      if (rawStage === "COMPLETED") {
        if ($("processingSummaryHint")) $("processingSummaryHint").textContent = "Results are ready in Google Drive.";
        return;
      }
    }
  }

  const batchProgress = await readParallelBatchProgress(item);
  renderVerifiedStatus(item, control, data, batchProgress);
  if (batchProgress && item.stage !== "complete" && item.stage !== "failed") {
    const label = batchProgress.failed
      ? "Live batches: " + batchProgress.completed + "/" + batchProgress.total + " complete; " + batchProgress.failed + " failed" +
        (batchProgress.activeBreakdown ? " • " + batchProgress.activeBreakdown : "")
      : "Live batches: " + batchProgress.completed + "/" + batchProgress.total + " complete" +
        (batchProgress.activeBreakdown ? " • " + batchProgress.activeBreakdown : "");
    updateBackgroundProcessing(item.id, {
      percent: batchProgress.percent,
      stage: batchProgress.completed === batchProgress.total ? "ai" : "parallel",
      statusText: label
    });
    if (meetingFolders?.meeting?.id === item.id) {
      showProcessingUI(
        batchProgress.completed === batchProgress.total ? "ai" : "parallel",
        batchProgress.percent,
        batchProgress.failed ? "Review failed batch status" : (batchProgress.total - batchProgress.completed) + " batch(es) remaining",
        "Parallel processing: " + batchProgress.completed + "/" + batchProgress.total + " batches complete"
      );
      if ($("processingStageText")) $("processingStageText").textContent = label;
      if ($("processingSummaryHint")) $("processingSummaryHint").textContent =
        "Each 10-minute batch is processed independently. Final AI consolidation starts after all batches complete.";
    }
  }

  setTimeout(function(){ monitorDriveProcessingStatus(item); }, 4000);
}

async function resolveProcessingSnapshot(snapshot) {
  if (!snapshot?.meeting?.id || !snapshot?.audio?.id) {
    throw new Error("Meeting workspace is incomplete. Please start/prepare the meeting again.");
  }

  let audioFile = snapshot.audioFile || null;
  if (!audioFile?.id) {
    const files = await listDriveFiles(
      "'" + snapshot.audio.id + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      "files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink)"
    );
    if (files.length === 1) {
      audioFile = files[0];
    } else if (files.length > 1) {
      throw new Error("More than one audio file is present. Select the exact meeting recording before processing.");
    } else {
      throw new Error("No audio file is present in the meeting AUDIO folder.");
    }
  }

  if (!audioFile.id) throw new Error("AUDIO_FILE_ID could not be resolved.");
  return Object.assign({}, snapshot, {audioFile});
}

async function notifyProcessingStarted(snapshot, options) {
  options = options || {};
  snapshot = snapshot || meetingFolders;
  if (!snapshot || !snapshot.meeting || !snapshot.audio) {
    throw new Error("Meeting workspace information is missing.");
  }

  snapshot = await resolveProcessingSnapshot(snapshot);
  const requestStarted = new Date().toISOString();

  // Show the live timeline immediately, including when this is a background retry.
  showRecoveredProcessingUI(
    "Processing request sent. Waiting for GitHub Actions to begin."
  );

  try {
    await createInitialProcessingStatus(snapshot);
  } catch (_) {
    // Processor status updates remain authoritative if initial status creation fails.
  }

  // Google Apps Script ContentService responses are redirected to
  // script.googleusercontent.com. A browser fetch that tries to read the
  // cross-origin response can therefore fail with "Failed to fetch" even
  // when the POST itself reached Apps Script. Send a CORS-safe simple POST
  // and use GitHub Actions polling as the authoritative confirmation.
  try {
    await fetch(CONFIG.gateway, {
      method: "POST",
      mode: "no-cors",
      headers: {
        "Content-Type": "text/plain;charset=UTF-8"
      },
      body: JSON.stringify({
        action: "start_processing",
        meeting_id: snapshot.meeting.id,
        meeting_folder_id: snapshot.meeting.id,
        audio_folder_id: snapshot.audio.id,
        audio_file_id: snapshot.audioFile.id,
        metadata_file_id: snapshot.metadata ? snapshot.metadata.id : ""
      })
    });
  } catch (err) {
    throw new Error("Processing gateway request could not be sent: " + err.message);
  }

  const item = addBackgroundProcessing(snapshot, "Gateway request submitted — verifying GitHub dispatch", {
    stage: "checking",
    percent: 5,
    meetingFolderId: snapshot.meeting.id,
    audioFolderId: snapshot.audio.id,
    audioFileId: snapshot.audioFile.id,
    metadataFileId: snapshot.metadata ? snapshot.metadata.id : ""
  });

  if (!options.backgroundOnly) {
    if (retryButton) retryButton.classList.add("hidden");
    if ($("uploadText")) {
      $("uploadText").textContent =
        "Processing request sent. Existing audio will not be uploaded again.";
    }
  }

  monitorDriveProcessingStatus(item);

  setTimeout(function() {
    findAndMonitorLatestRun(item, requestStarted);
  }, 2500);

  return {
    ok: true,
    status: "PROCESSING_REQUEST_SENT"
  };
}

async function findAndMonitorLatestRun(item,requestStarted) {
  if (!item || !item.id || cancelledProcessingIds.has(item.id)) return;
  try {
    // CONTROL_STATUS.json is the authoritative bridge between Apps Script
    // and the exact GitHub Actions run for this meeting. Never guess by
    // selecting the newest repository_dispatch run.
    let control = await readControlStatus(item);
    // A control file older than this request belongs to an earlier run.
    if (control?.updated_at && Date.parse(control.updated_at) < Date.parse(requestStarted) - 60000) control = null;
    const controlledRunId = control?.github?.run_id ? String(control.github.run_id) : "";
    const controlStatus = String(control?.control_status || "").toUpperCase();

    if (controlledRunId) {
      updateBackgroundProcessing(item.id,{
        runId: controlledRunId,
        statusText:"GitHub Actions Run #"+controlledRunId+" verified"
      });
      await persistProcessingRunId(item, controlledRunId);
      monitorWorkflowRun(Object.assign({},item,{runId:controlledRunId}));
      return;
    }

    if (controlStatus === "FAILED") {
      updateBackgroundProcessing(item.id,{
        stage:"failed",
        percent:Number(control?.processor?.progress_percent || 5),
        statusText:control?.processor?.message || "Processing failed",
        errorCode:control?.processor?.error_code || "PROCESSING_FAILED",
        errorMessage:control?.processor?.error_message || ""
      });
      return;
    }

    // The gateway request is sent with mode:"no-cors", so the browser can never read the gateway's reply.
    // The only proof the gateway worked is CONTROL_STATUS.json in the meeting folder. Without it, say so
    // honestly and stop after a bounded wait instead of showing 5% forever.
    const elapsedMs = Date.now() - Date.parse(requestStarted || "");
    if (!control && Number.isFinite(elapsedMs) && elapsedMs > 120000) {
      updateBackgroundProcessing(item.id,{
        stage:"failed",
        percent:5,
        statusText:"The Google gateway did not confirm the request within 2 minutes. Nothing was started on GitHub.",
        errorCode:"GATEWAY_NO_CONFIRMATION",
        errorMessage:"Open " + CONFIG.gateway + "?action=health in a browser. A working Control Tower shows success:true and status:OK. " +
          "If it shows ok:true with version 1.1, the OLD gateway is deployed (redeploy google-apps-script/Code.gs). " +
          "Also confirm the GITHUB_TOKEN script property exists, then press RETRY PROCESSING."
      });
      return;
    }
    if (control && !controlledRunId && Number.isFinite(elapsedMs) && elapsedMs > 300000) {
      updateBackgroundProcessing(item.id,{
        stage:"failed",
        percent:5,
        statusText:"The gateway accepted the request, but no GitHub Actions run appeared within 5 minutes.",
        errorCode:"GITHUB_RUN_NOT_FOUND",
        errorMessage:"Check GitHub: Actions are enabled, .github/workflows/meeting-mom.yml is on the main branch, " +
          "and the GITHUB_TOKEN property can create repository dispatches. Then press RETRY PROCESSING."
      });
      return;
    }

    updateBackgroundProcessing(item.id,{
      statusText: control
        ? "Gateway accepted — waiting for verified GitHub Actions run"
        : "Waiting for the Google gateway to confirm the request…"
    });
    setTimeout(function(){findAndMonitorLatestRun(item,requestStarted);},7000);
  } catch(e) {
    // A status-read failure must not leave the UI displaying 5% forever.
    const elapsedMs = Date.now() - Date.parse(requestStarted || "");
    if (Number.isFinite(elapsedMs) && elapsedMs > 120000) {
      updateBackgroundProcessing(item.id,{
        stage:"failed",
        percent:5,
        statusText:"Cannot verify processing status from Google Drive after 2 minutes.",
        errorCode:"CONTROL_STATUS_READ_FAILED",
        errorMessage:String(e && e.message ? e.message : e) +
          " — Check that the Google Drive status file is accessible and the deployed Apps Script gateway is current. Audio has not been re-uploaded."
      });
      return;
    }
    setTimeout(function(){findAndMonitorLatestRun(item,requestStarted);},15000);
  }
}

async function monitorWorkflowRun(item) {
  if (!item || !item.runId || cancelledProcessingIds.has(item.id)) return;
  try {
    const runResponse = await fetch(
      "https://api.github.com/repos/RamakrishnaSemaladhari/meeting-mom-online/actions/runs/" + item.runId,
      {headers:{"Accept":"application/vnd.github+json"}}
    );
    if (!runResponse.ok) throw new Error("Workflow status unavailable.");
    const run = await runResponse.json();

    const jobsResponse = await fetch(
      "https://api.github.com/repos/RamakrishnaSemaladhari/meeting-mom-online/actions/runs/" + item.runId + "/jobs",
      {headers:{"Accept":"application/vnd.github+json"}}
    );
    if (!jobsResponse.ok) throw new Error("Workflow job status unavailable.");
    const jobsData = await jobsResponse.json();
    const jobs = jobsData.jobs || [];

    // The GitHub run is authoritative for run identity/state. The Drive
    // PROCESSING_STATUS + BATCH_STATUS files are authoritative for the live
    // processing percentage. Never invent a percentage from elapsed time.
    if (run.status === "completed" && run.conclusion !== "success") {
      updateBackgroundProcessing(item.id, {
        stage: "failed",
        statusText: "GitHub Run #" + item.runId + " finished: " + (run.conclusion || "failed")
      });
      if (meetingFolders?.meeting?.id === item.id) {
        ensureRetryButton();
        if (retryButton) {
          retryButton.classList.remove("hidden");
          retryButton.disabled = false;
          retryButton.textContent = "RETRY PROCESSING";
        }
        if ($("processingSummaryHint")) {
          $("processingSummaryHint").textContent =
            "GitHub Run #" + item.runId + " stopped with " + (run.conclusion || "failure") + ". Existing audio remains available for retry.";
        }
      }
      return;
    }

    if (run.status === "completed" && run.conclusion === "success") {
      updateBackgroundProcessing(item.id, {
        stage: "complete",
        percent: 100,
        statusText: "GitHub Run #" + item.runId + " completed successfully"
      });
      if (meetingFolders?.meeting?.id === item.id) {
        if (retryButton) retryButton.classList.add("hidden");
        if ($("uploadText")) $("uploadText").textContent =
          "Processing complete. Existing audio was not uploaded again.";
        if ($("processingSummaryHint")) $("processingSummaryHint").textContent =
          "Final MoM, transcript, translation and evidence are ready in the meeting workspace.";
      }
      await loadMeetingResults(item);
      return;
    }

    const activeJobs = jobs.filter(j => j.status === "in_progress" || j.status === "queued");
    const job = activeJobs[0] || jobs.find(j => /^finalize/.test(j.name)) ||
      jobs.find(j => /^parallel-batches/.test(j.name)) ||
      jobs.find(j => j.name === "prepare") || jobs[0];

    const steps = job?.steps || [];
    const activeStep = steps.find(s => s.status === "in_progress");
    const runText = run.status === "queued"
      ? "GitHub Run #" + item.runId + " is queued"
      : "GitHub Run #" + item.runId + " is running";
    const jobText = job?.name ? " • " + job.name : "";
    const stepText = activeStep?.name ? " • " + activeStep.name : "";

    updateBackgroundProcessing(item.id, {
      statusText: runText + jobText + stepText
    });

    if (meetingFolders?.meeting?.id === item.id) {
      const currentPercent = Number(item.percent || 5);
      showProcessingUI(
        driveStageToUi(item.stage || "dispatch"),
        currentPercent,
        "Live status from Google Drive",
        run.status === "queued" ? "Waiting for GitHub runner" : "Waiting for processor update"
      );
      if ($("processingStageText")) {
        $("processingStageText").textContent = runText + jobText + stepText;
      }
    }

    setTimeout(function(){ monitorWorkflowRun(item); }, 12000);
  } catch(e) {
    setTimeout(function(){ monitorWorkflowRun(item); }, 20000);
  }
}

let currentResultItem = null;

async function downloadDriveFile(fileId, fileName) {
  if (!fileId || !accessToken) throw new Error("Google Drive is not connected.");
  const response = await driveRequest("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || "Meeting_MoM.docx";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function createDocxBlob(title, sections) {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } =
    await import("https://cdn.jsdelivr.net/npm/docx@9.8.1/+esm");

  const children = [
    new Paragraph({
      text: title || "Minutes of Meeting",
      heading: HeadingLevel.TITLE
    })
  ];

  (sections || []).forEach(section => {
    children.push(new Paragraph({
      text: section.heading,
      heading: HeadingLevel.HEADING_1
    }));
    const values = Array.isArray(section.items) ? section.items : [section.text || ""];
    values.forEach(value => {
      const text = String(value || "").trim();
      if (text) children.push(new Paragraph({
        children: [new TextRun(text)]
      }));
    });
  });

  const doc = new Document({
    sections: [{ children }]
  });
  return Packer.toBlob(doc);
}

async function uploadBlobToDrive(parentId, name, blob, mime) {
  if (!parentId) throw new Error("MoM Drive folder is missing.");
  const metadata = JSON.stringify({
    name,
    parents: [parentId],
    mimeType: mime
  });
  const boundary = "meetingmom_" + Date.now();
  const body = new Blob([
    "--" + boundary + "\r\n",
    "Content-Type: application/json; charset=UTF-8\r\n\r\n",
    metadata + "\r\n",
    "--" + boundary + "\r\n",
    "Content-Type: " + mime + "\r\n\r\n",
    blob,
    "\r\n--" + boundary + "--"
  ], { type: "multipart/related; boundary=" + boundary });

  const response = await driveRequest(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        "Content-Type": "multipart/related; boundary=" + boundary
      },
      body
    }
  );
  return response.json();
}

function resultSectionsFromEditor() {
  return [
    { heading: "AI Understanding / Executive Summary", text: $("editSummary")?.value || "" },
    { heading: "Decisions", text: $("editDecisions")?.value || "" },
    { heading: "Action Items", text: $("editActions")?.value || "" },
    { heading: "Pending Follow-up", text: $("editFollowup")?.value || "" },
    { heading: "Full Minutes of Meeting", text: $("editMom")?.value || "" }
  ];
}

async function saveFinalMom() {
  if (!currentResultItem?.momFolderId) {
    status("The meeting MoM Drive folder is not available yet.", "error");
    return;
  }

  const button = $("saveFinalBtn");
  if (button) {
    button.disabled = true;
    button.textContent = "SAVING FINAL MOM...";
  }

  try {
    const names = getMoMFileNames();
    const sections = resultSectionsFromEditor();
    const blob = await createDocxBlob($("resultMeetingName")?.textContent || "Minutes of Meeting", sections);

    // Keep an editable snapshot and a final snapshot in the meeting MOM folder.
    const edited = await uploadBlobToDrive(
      currentResultItem.momFolderId,
      names.edited,
      blob,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    const finalBlob = await createDocxBlob($("resultMeetingName")?.textContent || "Minutes of Meeting", sections);
    const final = await uploadBlobToDrive(
      currentResultItem.momFolderId,
      names.final,
      finalBlob,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );

    setDocumentButton("downloadEditedBtn", edited.id, names.edited);
    setDocumentButton("downloadFinalBtn", final.id, names.final);
    $("editedDocName").textContent = names.edited;
    $("finalDocName").textContent = names.final;
    status("Final MoM saved to Google Drive.", "success");
  } catch (err) {
    status("Final MoM could not be saved: " + err.message, "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "SAVE FINAL MOM";
    }
  }
}

function setDocumentButton(buttonId, fileId, fileName) {
  const button = $(buttonId);
  if (!button) return;
  button.disabled = !fileId;
  button.onclick = fileId
    ? () => downloadDriveFile(fileId, fileName)
    : null;
}

async function loadMeetingResults(item) {
  if (!accessToken || !item?.aiFolderId) return;
  currentResultItem = item;
  try {
    const files=await listDriveFiles("'"+item.aiFolderId+"' in parents and name = 'AI Evidence.json' and trashed = false");
    if (!files.length) return;
    const response=await driveRequest("https://www.googleapis.com/drive/v3/files/"+files[0].id+"?alt=media");
    const evidence=await response.json();
    $("resultMeetingName").textContent=item.title||"Meeting";
    $("editSummary").value=evidence.summary||"";
    $("editDecisions").value=(evidence.decisions||[]).map(function(x){return "- "+(x.decision||"")+" ["+(x.timestamp||"")+"]\n  Evidence: "+(x.evidence||"");}).join("\n");
    $("editActions").value=(evidence.action_items||[]).map(function(x){return "- "+(x.action||"")+" | Owner: "+(x.owner||"Not explicitly assigned")+" | Deadline: "+(x.deadline||"Not explicitly stated")+" | "+(x.timestamp||"")+"\n  Evidence: "+(x.evidence||"");}).join("\n");
    $("editFollowup").value=(evidence.open_questions||[]).map(function(x){return "- "+x;}).join("\n");
    $("editMom").value="AI UNDERSTANDING SUMMARY\n"+(evidence.summary||"")+"\n\nKEY DISCUSSIONS\n"+(evidence.discussion_points||[]).map(function(x){return "- "+x;}).join("\n")+"\n\nDECISIONS\n"+$("editDecisions").value+"\n\nACTION ITEMS\n"+$("editActions").value+"\n\nPENDING FOLLOW-UP\n"+$("editFollowup").value;
    $("resultsCard").classList.remove("hidden");

    // Locate the processor-generated AI MoM document and any previously saved edited/final documents.
    if (item.momFolderId) {
      const docs = await listDriveFiles("'"+item.momFolderId+"' in parents and trashed = false");
      const aiDoc = docs.find(x => /AI_MOM\.docx$/i.test(x.name));
      const editedDoc = docs.find(x => /EDITED_MOM\.docx$/i.test(x.name));
      const finalDoc = docs.find(x => /FINAL_MOM\.docx$/i.test(x.name));
      const names = getMoMFileNames();

      $("aiDocName").textContent = aiDoc?.name || names.ai;
      $("editedDocName").textContent = editedDoc?.name || names.edited;
      $("finalDocName").textContent = finalDoc?.name || names.final;

      setDocumentButton("downloadAiBtn", aiDoc?.id, aiDoc?.name);
      setDocumentButton("downloadEditedBtn", editedDoc?.id, editedDoc?.name);
      setDocumentButton("downloadFinalBtn", finalDoc?.id, finalDoc?.name);

      const openDrive = $("openDriveBtn");
      if (openDrive) {
        openDrive.disabled = false;
        openDrive.onclick = function() {
          window.open("https://drive.google.com/drive/folders/" + item.meetingFolderId, "_blank", "noopener");
        };
      }
    }
  } catch(e) {
    console.warn("Results load failed",e);
  }
}


function toggleEditor(id,buttonId) {
  const el=$(id),btn=$(buttonId); if(!el||!btn)return; el.readOnly=!el.readOnly; btn.textContent=el.readOnly?"EDIT":"DONE";
}
async function copyField(id) { const el=$(id); if(!el)return; if(navigator.clipboard)await navigator.clipboard.writeText(el.value||""); status("Copied to clipboard.","success"); }
function listenField(id) { const el=$(id); if(!el||!window.speechSynthesis)return; speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(el.value||"")); }
function initSpeechButton(buttonId,inputId) {
  const btn=$(buttonId),input=$(inputId); if(!btn||!input)return;
  const SpeechRecognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SpeechRecognition){btn.disabled=true;return;}
  const rec=new SpeechRecognition(); rec.lang="en-IN"; rec.interimResults=false; rec.continuous=false;
  btn.addEventListener("click",function(){rec.start();status("Listening...","");});
  rec.onresult=function(e){input.value=e.results[0][0].transcript;input.dispatchEvent(new Event("input"));};
}

function parseVoiceDate(text) {
  const raw=String(text||"").trim().toLowerCase();
  const d=new Date(raw);
  if(!isNaN(d.getTime())) return d.toISOString().slice(0,10);
  const m=raw.match(/(\d{1,2})[\s\/-]+(\d{1,2})[\s\/-]+(\d{2,4})/);
  if(m){let y=Number(m[3]);if(y<100)y+=2000;const dt=new Date(y,Number(m[2])-1,Number(m[1]));if(!isNaN(dt.getTime()))return dt.toISOString().slice(0,10);}
  return text;
}
function parseVoiceTime(text) {
  const raw=String(text||"").toLowerCase().replace(/\./g,"");
  const m=raw.match(/(\d{1,2})(?::|\s+)?(\d{2})?\s*(am|pm)?/);
  if(!m) return text;
  let h=Number(m[1]), min=Number(m[2]||0); const ap=m[3];
  if(ap==="pm"&&h<12)h+=12;if(ap==="am"&&h===12)h=0;
  if(h>23||min>59)return text;
  return String(h).padStart(2,"0")+":"+String(min).padStart(2,"0");
}
function startFieldVoice(button,input,parser) {
  if(!button||!input)return;
  const SpeechRecognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SpeechRecognition){button.disabled=true;return;}
  if(button._recognition){try{button._recognition.abort();}catch(_){}}
  const rec=new SpeechRecognition(); button._recognition=rec;
  rec.lang="en-IN";rec.interimResults=false;rec.continuous=false;
  rec.onstart=()=>{button.classList.add("listening");button.textContent="■";status("Listening for "+(input.getAttribute("placeholder")||input.id)+"...","");};
  rec.onend=()=>{button.classList.remove("listening");button.textContent="🎤";};
  rec.onerror=e=>status("Voice input unavailable: "+(e.error||"unknown error"),"error");
  rec.onresult=e=>{const t=e.results?.[0]?.[0]?.transcript||"";input.value=parser?parser(t):t;input.dispatchEvent(new Event("input",{bubbles:true}));};
  button.onclick=()=>{try{rec.start();}catch(_){}};
}
function getSelectedContinuityTitle() {
  const select=$("continuityMeeting"); if(!select?.value)return "";
  return select.options[select.selectedIndex]?.textContent.replace(/^.*?—\s*/,"").trim()||"";
}
function loadContinuityMeeting() {
  if (continuitySourceType === "mom_file" || continuitySourceType === "summary") {
    saveContinuityContext().catch(e=>status(e.message,"error"));
    return;
  }
  const id=($("continuityMeetingId")?.value || $("continuityMeeting")?.value || "").trim();
  if(!id){clearContinuityMeeting();return;}
  (async function(){
    try {
      const files=await listDriveFiles("'" + id + "' in parents and name = 'meeting_metadata.json' and trashed = false","files(id,name)");
      if(files.length){
        const r=await driveRequest("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(files[0].id)+"?alt=media");
        const m=await r.json();
        if(m.title) $("title").value=m.title+" — Continuation";
        if(m.venue) $("venue").value=m.venue;
        if(m.agenda) $("agenda").value=m.agenda;
        if(m.initiator) $("initiator").value=m.initiator;
        if(m.meeting_type) $("meetingType").value=m.meeting_type;
        if(m.meeting_subtype) $("meetingSubtype").value=m.meeting_subtype;
        if(m.learning_context) $("learningContext").value=m.learning_context;
        if(m.case_reference) $("caseReference").value=m.case_reference;
        if(m.legal_objective) $("legalObjective").value=m.legal_objective;
        if(m.drafting_instruction) $("draftingInstruction").value=m.drafting_instruction;
        if(m.session_notes) $("sessionNotes").value=m.session_notes;
        updateTypeUI();
        if(Array.isArray(m.participants)){$("participants").innerHTML="";m.participants.forEach(p=>addParticipant(p));}
        updateFilenamePreview();
      }
      await updateMeetingMetadata();
      $("continuityStatus").textContent="Previous meeting details loaded. The new recording/upload remains separate.";
      setContinuitySource("meeting_id");
      status("Previous meeting details loaded. New meeting audio will be stored separately.","success");
    }catch(e){$("continuityStatus").textContent=e.message;status(e.message,"error");}
  })();
}
function clearContinuityMeeting() {
  continuitySourceType = "meeting_id";
  continuityFileText = "";
  continuityFileName = "";
  if ($("continuityMeeting")) $("continuityMeeting").value="";
  if ($("continuityMeetingId")) $("continuityMeetingId").value="";
  if ($("continuitySummary")) $("continuitySummary").value="";
  if ($("continuityFile")) $("continuityFile").value="";
  if ($("continuityFileStatus")) $("continuityFileStatus").textContent="Upload the previous MoM. Its text will be extracted and stored privately with this meeting as continuity evidence.";
  if ($("continuityStatus")) $("continuityStatus").textContent="Continuity cleared. This meeting will be treated as a new meeting.";
  setContinuitySource("meeting_id");
  updateMeetingMetadata().catch(()=>{});
}

function renderAttendance(data) {
  const rows=Array.isArray(data?.participants)?data.participants:[];
  const present=rows.filter(x=>String(x.status||"PRESENT").toUpperCase()==="PRESENT");
  $("attendanceCount") && ($("attendanceCount").value=String(present.length));
  $("attendanceStatus") && ($("attendanceStatus").textContent=data?.updated_at
    ? "BLE attendance updated: "+new Date(data.updated_at).toLocaleString("en-IN")
    : "Attendance manifest loaded.");
  const box=$("attendanceList"); if(!box)return;
  box.innerHTML=rows.length ? rows.map(function(p){
    const name=escapeHtml(p.name||"Unmapped participant");
    const device=escapeHtml(p.device_id||"");
    const statusText=escapeHtml(p.status||"PRESENT");
    const seen=escapeHtml(p.last_seen||p.timestamp||"");
    return '<div class="background-row"><div><b>'+name+'</b><div class="muted small">'+device+'</div></div><div class="background-status">'+statusText+(seen?' · '+seen:'')+'</div></div>';
  }).join("") : '<div class="muted small">No BLE attendance records received yet.</div>';
}
async function readAttendanceManifest() {
  if(!meetingFolders?.meeting?.id || !accessToken) return null;
  const files=await listDriveFiles("'"+meetingFolders.meeting.id+"' in parents and name = 'BLE_ATTENDANCE.json' and trashed = false","files(id,name,modifiedTime)");
  if(!files.length) {
    renderAttendance({participants:[]});
    $("attendanceStatus") && ($("attendanceStatus").textContent="Waiting for Meeting Mesh BLE attendance...");
    return null;
  }
  const r=await driveRequest("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(files[0].id)+"?alt=media");
  const data=await r.json();
  renderAttendance(data);
  return data;
}
async function saveAttendanceManifest(data) {
  if(!meetingFolders?.meeting?.id || !accessToken) throw new Error("Create/connect the meeting before importing attendance.");
  const payload={
    protocol:"meeting-mesh-attendance-v1",
    meeting_id:meetingFolders.meeting.id,
    updated_at:new Date().toISOString(),
    participants:Array.isArray(data?.participants)?data.participants:[]
  };
  const files=await listDriveFiles("'"+meetingFolders.meeting.id+"' in parents and name = 'BLE_ATTENDANCE.json' and trashed = false","files(id,name)");
  if(files.length) {
    await uploadTextToFile(files[0].id,JSON.stringify(payload,null,2),"application/json");
  } else {
    const r=await driveRequest("https://www.googleapis.com/drive/v3/files",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"BLE_ATTENDANCE.json",mimeType:"application/json",parents:[meetingFolders.meeting.id]})});
    const f=await r.json();
    await uploadTextToFile(f.id,JSON.stringify(payload,null,2),"application/json");
  }
  renderAttendance(payload);
}
async function importAttendanceJson(file) {
  if(!file)return;
  try {
    const data=JSON.parse(await file.text());
    if(!Array.isArray(data.participants)) throw new Error("Attendance JSON must contain a participants array.");
    await saveAttendanceManifest(data);
    status("BLE attendance manifest imported into the private meeting workspace.","success");
  } catch(e) { status("Attendance import failed: "+e.message,"error"); }
}

async function populateContinuityMeetings() {
  const select=$("continuityMeeting"); if(!select||!accessToken)return;
  try {
    const folders=await listDriveFiles("'"+DRIVE_INBOX_ID+"' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false","files(id,name,createdTime)");
    const rows=[];
    for(const folder of folders.slice(0,20)){
      let title=folder.name;
      try {
        const files=await listDriveFiles("'"+folder.id+"' in parents and name = 'meeting_metadata.json' and trashed = false","files(id,name)");
        if(files.length){
          const r=await driveRequest("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(files[0].id)+"?alt=media");
          const m=await r.json(); if(m.title)title=m.title;
        }
      }catch(_){}
      rows.push({id:folder.id,title,createdTime:folder.createdTime});
    }
    rows.sort((a,b)=>String(b.createdTime).localeCompare(String(a.createdTime)));
    select.innerHTML='<option value="">No previous meeting — start fresh</option>'+rows.map(x=>'<option value="'+escapeHtml(x.id)+'">'+escapeHtml(new Date(x.createdTime).toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"}))+' — '+escapeHtml(x.title)+'</option>').join("");
  }catch(e){console.warn("Continuity list failed",e);}
}
async function loadContinuityMeeting() {
  const id=$("continuityMeeting")?.value;
  if(!id){$("continuityStatus").textContent="Continuity cleared. This meeting will be treated as a new meeting.";return;}
  try {
    const files=await listDriveFiles("'"+id+"' in parents and name = 'meeting_metadata.json' and trashed = false","files(id,name)");
    if(files.length){
      const r=await driveRequest("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(files[0].id)+"?alt=media");
      const m=await r.json();
      if(m.title)$("title").value=m.title+" — Continuation";
      if(m.venue)$("venue").value=m.venue;
      if(m.agenda)$("agenda").value=m.agenda;
      if(m.initiator)$("initiator").value=m.initiator;
      if(Array.isArray(m.participants)){$("participants").innerHTML="";m.participants.forEach(p=>addParticipant(p));}
      updateFilenamePreview();
    }
    $("continuityStatus").textContent="Previous meeting context loaded. Your new recording/upload remains separate.";
    status("Previous meeting context loaded. New meeting audio will be stored separately.","success");
  }catch(e){$("continuityStatus").textContent=e.message;status(e.message,"error");}
}
function clearContinuityMeeting() {
  $("continuityMeeting").value="";
  $("continuityStatus").textContent="Continuity cleared.";
}


function updateTypeUI() {
  const type = $("meetingType")?.value || "meeting_mom";
  const subtype = $("meetingSubtype");
  const legal = type === "legal_client_case" || type === "legal_stage_1_analysis" ||
                type === "legal_stage_2_verification" || type === "legal_stage_3_drafting";
  const show = (id, yes) => $(id)?.classList.toggle("visible", !!yes);
  show("lectureFields", type === "lecture_learning");
  show("legalFields", legal);
  show("verificationFields", type === "legal_stage_2_verification" || type === "continuity_comparison");
  show("draftingFields", type === "legal_stage_3_drafting");
  if (subtype) {
    const defaults = {
      meeting_mom: ["daily_meeting","weekly_meeting","monthly_meeting","review_meeting","planning_meeting","project_meeting","general"],
      notes: ["personal_notes","meeting_notes","field_notes","case_notes","general"],
      lecture_learning: ["private_lecture","classroom","public_lecture","training","self_learning"],
      business_management: ["daily_management","weekly_review","sales_review","operations","strategy","project_review","general"],
      hr_interview: ["interview","appraisal","employee_discussion","professional_discussion","onboarding"],
      legal_client_case: ["client_consultation","case_discussion","strategy_discussion","legal_update"],
      legal_stage_1_analysis: ["facts_issues","provisions_charges","case_strategy","risk_analysis"],
      legal_stage_2_verification: ["document_verification","evidence_cross_check","title_document_review","case_document_review"],
      legal_stage_3_drafting: ["notice","reply","petition","agreement","opinion","other_drafting"],
      continuity_comparison: ["previous_mom","document_comparison","business_continuity","handover","project_history"]
    };
    const labels = {
      daily_meeting:"Daily Meeting",weekly_meeting:"Weekly Meeting",monthly_meeting:"Monthly Meeting",review_meeting:"Review Meeting",
      planning_meeting:"Planning Meeting",project_meeting:"Project Meeting",general:"General",personal_notes:"Personal Notes",
      meeting_notes:"Meeting Notes",field_notes:"Field Notes",case_notes:"Case Notes",private_lecture:"Private Lecture",
      classroom:"Classroom",public_lecture:"Public Lecture",training:"Training",self_learning:"Self Learning",
      daily_management:"Daily Management",weekly_review:"Weekly Review",sales_review:"Sales Review",operations:"Operations",
      strategy:"Strategy",project_review:"Project Review",interview:"Interview",appraisal:"Appraisal",employee_discussion:"Employee Discussion",
      professional_discussion:"Professional Discussion",onboarding:"Onboarding",client_consultation:"Client Consultation",
      case_discussion:"Case Discussion",strategy_discussion:"Strategy Discussion",legal_update:"Legal Update",facts_issues:"Facts / Issues",
      provisions_charges:"Possible Provisions / Charges",case_strategy:"Case Strategy",risk_analysis:"Risk Analysis",
      document_verification:"Document Verification",evidence_cross_check:"Evidence Cross-check",title_document_review:"Title / Document Review",
      case_document_review:"Case Document Review",notice:"Notice",reply:"Reply",petition:"Petition",agreement:"Agreement",
      opinion:"Legal Opinion",other_drafting:"Other Drafting",previous_mom:"Previous MoM",document_comparison:"Document Comparison",
      business_continuity:"Business Continuity",handover:"Handover",project_history:"Project History"
    };
    const list = defaults[type] || defaults.meeting_mom;
    const old = subtype.value;
    subtype.innerHTML = list.map(v => '<option value="' + v + '">' + (labels[v] || v) + '</option>').join("");
    subtype.value = list.includes(old) ? old : list[0];
  }
}
document.addEventListener("DOMContentLoaded",function(){
  $("connectBtn")?.addEventListener("click",connectGoogle);
  $("addParticipant")?.addEventListener("click",function(){addParticipant();});
  $("uploadBtn")?.addEventListener("click",uploadSelectedAudio);
  $("startBtn")?.addEventListener("click",startMeeting);
  $("stopBtn")?.addEventListener("click",stopMeeting);
  $("audioFile")?.addEventListener("change",function(){const f=$("audioFile").files[0];if(f)status("Audio selected: "+f.name+". Ready to upload.","");});
  ["title","date","startTime","endTime","venue","agenda","sessionNotes","learningContext","caseReference","legalObjective","draftingInstruction"].forEach(function(id){$(id)?.addEventListener("input",function(){updateFilenamePreview(); if(meetingFolders) updateMeetingMetadata().catch(()=>{});});});
  $("meetingType")?.addEventListener("change",function(){updateTypeUI(); if(meetingFolders) updateMeetingMetadata().catch(()=>{});});
  $("meetingSubtype")?.addEventListener("change",function(){if(meetingFolders) updateMeetingMetadata().catch(()=>{});});
  updateTypeUI();
  [["editSummaryBtn","editSummary"],["editDecisionsBtn","editDecisions"],["editActionsBtn","editActions"],["editFollowupBtn","editFollowup"],["editMomBtn","editMom"]].forEach(function(x){$(x[0])?.addEventListener("click",function(){toggleEditor(x[1],x[0]);});});
  [["copySummaryBtn","editSummary"],["copyDecisionsBtn","editDecisions"],["copyActionsBtn","editActions"],["copyFollowupBtn","editFollowup"],["copyMomBtn","editMom"]].forEach(function(x){$(x[0])?.addEventListener("click",function(){copyField(x[1]);});});
  [["listenSummaryBtn","editSummary"],["listenDecisionsBtn","editDecisions"],["listenActionsBtn","editActions"],["listenFollowupBtn","editFollowup"],["listenMomBtn","editMom"]].forEach(function(x){$(x[0])?.addEventListener("click",function(){listenField(x[1]);});});
  $("saveFinalBtn")?.addEventListener("click",saveFinalMom);
  initSpeechButton("titleVoice","title"); initSpeechButton("agendaVoice","agenda");
  startFieldVoice($("initiatorVoice"),$("initiator"));
  startFieldVoice($("dateVoice"),$("date"),parseVoiceDate);
  startFieldVoice($("startTimeVoice"),$("startTime"),parseVoiceTime);
  startFieldVoice($("endTimeVoice"),$("endTime"),parseVoiceTime);
  startFieldVoice($("venueVoice"),$("venue"));
  $("loadContinuityBtn")?.addEventListener("click",loadContinuityMeeting);
  $("clearContinuityBtn")?.addEventListener("click",clearContinuityMeeting);
  $("continuityIdTab")?.addEventListener("click",()=>setContinuitySource("meeting_id"));
  $("continuityFileTab")?.addEventListener("click",()=>setContinuitySource("mom_file"));
  $("continuitySummaryTab")?.addEventListener("click",()=>setContinuitySource("summary"));
  $("continuityMeeting")?.addEventListener("change",()=>{if ($("continuityMeeting").value) $("continuityMeetingId").value=""; setContinuitySource("meeting_id");});
  $("continuityMeetingId")?.addEventListener("input",()=>{if ($("continuityMeetingId").value.trim()) $("continuityMeeting").value=""; setContinuitySource("meeting_id");});
  $("continuitySummaryVoice") && startFieldVoice($("continuitySummaryVoice"),$("continuitySummary"));
  $("continuitySummary")?.addEventListener("input",()=>{continuitySourceType="summary";setContinuitySource("summary");});
  $("continuityFile")?.addEventListener("change",async function(){
    const file=this.files?.[0]; if(!file)return;
    try {
      continuityFileText=await extractContinuityFile(file);
      continuityFileName=file.name;
      continuitySourceType="mom_file";
      $("continuityFileStatus").textContent="Extracted " + continuityFileText.length.toLocaleString() + " characters from " + file.name + ". Press LOAD CONTINUITY.";
      setContinuitySource("mom_file");
    } catch(e) {
      continuityFileText=""; continuityFileName="";
      $("continuityFileStatus").textContent=e.message;
      status("Previous MoM extraction failed: "+e.message,"error");
    }
  });
  $("newMeetingBtn")?.addEventListener("click",prepareNextMeeting);
  $("homeMeetingBtn")?.addEventListener("click",function(){window.scrollTo({top:0,behavior:"smooth"});});
  $("refreshAttendanceBtn")?.addEventListener("click",async function(){try{await readAttendanceManifest();}catch(e){status("Attendance refresh failed: "+e.message,"error");}});
  $("importAttendanceBtn")?.addEventListener("click",function(){$("attendanceJsonFile")?.click();});
  $("attendanceJsonFile")?.addEventListener("change",function(){importAttendanceJson(this.files?.[0]);});
  updateFilenamePreview(); renderBackgroundProcessing(); initGoogle();
});
