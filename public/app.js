// Agent OS frontend — vanilla SPA, no build step.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// Attach the per-boot token (injected into the HTML shell) to every same-origin
// API call so a cross-origin/rebound page — which can't read the token — is
// rejected by the server even if it reaches the port.
const OS_TOKEN = window.__OS_TOKEN__ || "";
const _fetch = window.fetch.bind(window);
window.fetch = (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("/api") || u.startsWith("api/")) {
    init.headers = { ...(init.headers || {}), "x-os-token": OS_TOKEN };
  }
  return _fetch(url, init);
};

const state = {
  status: null,
  agents: [],
  tier: "sol",
  engine: "claude",
  model: "opus",
  customId: null,
  agentId: "",
  chatId: "chat_" + Date.now(),
  ws: null,
  streaming: false,
  goals: [],
  kanban: null,
  mmPanel: new Set(),
  mmLanes: {}, // runId -> lane body element
};

const TIER_COLORS = { sol: "#FFB454", terra: "#4FD6BE", luna: "#B497FF" };

// ─────────────────────────────── nav ───────────────────────────────
function showView(view) {
  $$(".rail-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach((v) => v.classList.remove("active"));
  $(`#view-${view}`).classList.add("active");
  if (view === "goals") loadGoals();
  if (view === "workspace") loadBuilds();
  if (view === "kanban") loadKanban();
  if (view === "galaxy") window.galaxyInit($("#galaxySource").value);
  else window.galaxyStop?.();
  if (view === "agents") renderAgents();
  if (view === "seo") renderOffice("seoOffice", "SEO Office");
  if (view === "video") renderOffice("videoStudio", "Studio");
  if (view === "studio") renderOffice("studioOffice", "Content Studio");
  if (view === "knowledge") loadKnowledgeSub();
  if (view === "routines") loadRoutines();
  if (view === "settings") loadSettings();
  if (view === "mastermind") renderMastermindPicks();
}
$$(".rail-item").forEach((btn) => btn.addEventListener("click", () => showView(btn.dataset.view)));

// ───────────────────────────── status ──────────────────────────────
async function loadStatus() {
  state.status = await (await fetch("/api/status")).json();
  state.agents = await (await fetch("/api/agents")).json();
  renderTiers();
  renderEngineSelect();
  renderEngineDots();
  renderAgentSelect();
  $("#goalEngine").innerHTML = engineOptions();
  fillAgentDropdown($("#goalAgent"), true);
  fillAgentDropdown($("#rtAgent"), false);
}
function engineList() {
  const e = state.status.engines;
  const list = [];
  if (e.claude) list.push({ engine: "claude", model: "opus", label: "Claude · opus" }, { engine: "claude", model: "sonnet", label: "Claude · sonnet" }, { engine: "claude", model: "haiku", label: "Claude · haiku" });
  if (e.codex) list.push({ engine: "codex", model: "", label: "Codex · ChatGPT OAuth" });
  for (const c of state.status.custom || []) list.push({ engine: "custom", model: c.model, customId: c.id, label: `${c.name} · API` });
  for (const m of e.ollamaModels || []) list.push({ engine: "ollama", model: m, label: `Ollama · ${m} (free)` });
  return list;
}
function engineOptions() {
  return engineList().map((o) => `<option value="${o.engine}|${o.model}|${o.customId || ""}">${esc(o.label)}</option>`).join("");
}
function renderEngineSelect() {
  $("#engineSelect").innerHTML = engineOptions();
  syncEngineSelect();
}
function syncEngineSelect() {
  const val = `${state.engine}|${state.model}|${state.customId || ""}`;
  const sel = $("#engineSelect");
  if ([...sel.options].some((o) => o.value === val)) sel.value = val;
}
$("#engineSelect").addEventListener("change", (e) => {
  const [engine, model, customId] = e.target.value.split("|");
  state.engine = engine; state.model = model; state.customId = customId || null; state.tier = "custom";
  $$(".tier").forEach((t) => t.classList.remove("sel"));
});
function renderEngineDots() {
  const e = state.status.engines;
  $("#engineDots").innerHTML = ["claude", "codex", "ollama"]
    .map((k) => `<i class="${e[k] ? "on" : ""}" title="${k}: ${e[k] ? "online" : "offline"}"></i>`).join("");
}
function renderTiers() {
  const tiers = state.status.tiers;
  const e = state.status.engines;
  $("#tierSwitcher").innerHTML = Object.entries(tiers).map(([key, t]) => {
    const available = e[t.engine];
    return `<button class="tier ${key === state.tier ? "sel" : ""} ${available ? "" : "off"}"
      data-tier="${key}" style="--tc:${t.color}" ${available ? "" : "disabled"}>
      <b>${t.label}</b><small>${t.tagline}</small></button>`;
  }).join("");
  $$(".tier").forEach((btn) =>
    btn.addEventListener("click", () => {
      const t = state.status.tiers[btn.dataset.tier];
      state.tier = btn.dataset.tier; state.engine = t.engine; state.model = t.model; state.customId = null;
      if (t.engine === "ollama" && !state.status.engines.ollamaModels.includes(t.model)) {
        state.model = state.status.engines.ollamaModels[0] || t.model;
      }
      $$(".tier").forEach((b) => b.classList.remove("sel"));
      btn.classList.add("sel");
      syncEngineSelect();
    })
  );
}
function renderAgentSelect() {
  const sel = $("#agentSelect");
  sel.innerHTML = `<option value="">No agent — raw engine</option>` +
    state.agents.map((a) => `<option value="${a.id}">${a.icon} ${esc(a.name)}</option>`).join("");
  sel.value = state.agentId;
}
$("#agentSelect").addEventListener("change", (e) => { state.agentId = e.target.value; });
function fillAgentDropdown(sel, withNone) {
  sel.innerHTML = (withNone ? `<option value="">No agent</option>` : "") +
    state.agents.map((a) => `<option value="${a.id}">${a.icon} ${esc(a.name)}</option>`).join("");
}

// ─────────────────────────────── chat ──────────────────────────────
function ws() {
  if (state.ws && state.ws.readyState === 1) return Promise.resolve(state.ws);
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(OS_TOKEN)}`);
    sock.onopen = () => { state.ws = sock; resolve(sock); };
    sock.onerror = reject;
    sock.onmessage = (ev) => onWsMessage(JSON.parse(ev.data));
  });
}
const chatBubbles = {}; // runId -> bubble el
function onWsMessage(msg) {
  // mastermind lanes intercept by runId
  if (state.mmLanes[msg.runId]) return onMastermindMsg(msg);
  if (msg.type === "start") {
    chatBubbles[msg.runId] = addMsg("agent", "", msg.agent ? `${msg.agent} · ${msg.engine}` : msg.engine);
    chatBubbles[msg.runId].classList.add("cursor");
  } else if (msg.type === "grounded") {
    addMsg("note", "🧠 grounded in your vault + graphify");
  } else if (msg.type === "delta") {
    const b = chatBubbles[msg.runId];
    if (b) { b.textContent += msg.text; scrollChat(); }
  } else if (msg.type === "done") {
    chatBubbles[msg.runId]?.classList.remove("cursor");
    delete chatBubbles[msg.runId];
    setStreaming(false);
  } else if (msg.type === "error") {
    chatBubbles[msg.runId]?.classList.remove("cursor");
    delete chatBubbles[msg.runId];
    addMsg("err", msg.error);
    setStreaming(false);
  }
}
function addMsg(kind, text, who) {
  $("#chatEmpty")?.remove();
  if (kind === "note") {
    $("#chatEmpty")?.remove();
    const n = document.createElement("div");
    n.className = "msg-note";
    n.textContent = text;
    $("#chatLog").appendChild(n);
    scrollChat();
    return n;
  }
  const div = document.createElement("div");
  div.className = `msg ${kind === "user" ? "user" : kind === "err" ? "err" : "agent"}`;
  const label = kind === "user" ? "You" : kind === "err" ? "Error" : `<span class="eng" style="--tc:${TIER_COLORS[state.tier] || "#FFB454"}">${esc(who || "agent")}</span>`;
  div.innerHTML = `<div class="who">${label}</div><div class="bubble"></div>`;
  div.querySelector(".bubble").textContent = text;
  $("#chatLog").appendChild(div);
  scrollChat();
  return div.querySelector(".bubble");
}
function scrollChat() { const el = $("#chatLog"); el.scrollTop = el.scrollHeight; }
function setStreaming(on) {
  state.streaming = on;
  $("#sendBtn").hidden = on;
  $("#stopBtn").hidden = !on;
}
async function sendChat(promptOverride) {
  const input = $("#chatInput");
  const prompt = (promptOverride ?? input.value).trim();
  if (!prompt || state.streaming) return;
  if (!promptOverride) input.value = "";
  addMsg("user", prompt);
  setStreaming(true);
  (await ws()).send(JSON.stringify({
    type: "chat", engine: state.engine, model: state.model, customId: state.customId,
    agentId: state.agentId || undefined, prompt, chatId: state.chatId,
    ground: $("#groundChk").checked,
  }));
}
$("#sendBtn").addEventListener("click", () => sendChat());
$("#stopBtn").addEventListener("click", async () => { (await ws()).send(JSON.stringify({ type: "stop" })); setStreaming(false); });
$("#chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
});

// ──────────────────────────── mastermind ───────────────────────────
function mmChoices() {
  const list = [];
  const e = state.status.engines;
  if (e.claude) list.push({ key: "claude-opus", label: "Claude opus", engine: "claude", model: "opus" }, { key: "claude-sonnet", label: "Claude sonnet", engine: "claude", model: "sonnet" });
  if (e.codex) list.push({ key: "codex", label: "Codex", engine: "codex", model: "" });
  for (const c of state.status.custom || []) list.push({ key: `custom-${c.id}`, label: c.name, engine: "custom", customId: c.id, model: c.model });
  for (const m of (e.ollamaModels || []).slice(0, 4)) list.push({ key: `ollama-${m}`, label: m.split(":")[0], engine: "ollama", model: m });
  return list;
}
function renderMastermindPicks() {
  const box = $("#mmPanelPicks");
  const choices = mmChoices();
  if (!state.mmPanel.size) choices.slice(0, 3).forEach((c) => state.mmPanel.add(c.key));
  box.innerHTML = choices.map((c) =>
    `<button type="button" class="mm-pick ${state.mmPanel.has(c.key) ? "sel" : ""}" data-key="${c.key}">${esc(c.label)}</button>`).join("");
  $$(".mm-pick", box).forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.key;
    state.mmPanel.has(k) ? state.mmPanel.delete(k) : state.mmPanel.add(k);
    b.classList.toggle("sel");
  }));
}
function onMastermindMsg(msg) {
  const lane = state.mmLanes[msg.runId];
  if (msg.type === "delta") { lane.textContent += msg.text; lane.scrollTop = lane.scrollHeight; }
  else if (msg.type === "error") { lane.textContent += `\n⚠ ${msg.error}`; }
  else if (msg.type === "done") lane.classList.remove("cursor");
}
$("#mmSend").addEventListener("click", async () => {
  const prompt = $("#mmPrompt").value.trim();
  if (!prompt) return;
  const choices = mmChoices().filter((c) => state.mmPanel.has(c.key));
  if (!choices.length) return;
  const lanes = $("#mmLanes");
  lanes.innerHTML = "";
  const panel = choices.map((c, i) => {
    const runId = `mm${Date.now()}_${i}`;
    const laneEl = document.createElement("div");
    laneEl.className = "mm-lane";
    laneEl.innerHTML = `<h4>${esc(c.label)}</h4><div class="lane-body cursor"></div>`;
    lanes.appendChild(laneEl);
    state.mmLanes[runId] = laneEl.querySelector(".lane-body");
    return { engine: c.engine, model: c.model, customId: c.customId, runId };
  });
  (await ws()).send(JSON.stringify({ type: "mastermind", prompt, panel }));
});

// ─────────────────────────────── goals ─────────────────────────────
async function loadGoals() {
  state.goals = await (await fetch("/api/goals")).json();
  const list = $("#goalList");
  list.innerHTML = state.goals.length ? "" : `<div class="panel" style="padding:20px;color:var(--dim)">No goals yet. Launch one — it loops in the background until done.</div>`;
  for (const g of state.goals) {
    const card = document.createElement("div");
    card.className = "goal-card panel";
    card.innerHTML = `
      <div>
        <h3>${esc(g.title)}</h3>
        <div class="gmeta">${esc(g.engine)}${g.model ? " · " + esc(g.model) : ""} · loop ${g.iteration}/${g.maxIters} · ${timeAgo(g.updated)}</div>
      </div>
      <div class="goal-actions">
        <span class="badge ${g.status}">${g.status}</span>
        <button class="btn-ghost" data-log="${g.id}">Log</button>
        ${g.status === "running" ? `<button class="btn-ghost" data-stop="${g.id}">Stop</button>` : ""}
      </div>`;
    list.appendChild(card);
  }
  $$("[data-log]").forEach((b) => b.addEventListener("click", () => openGoalLog(b.dataset.log)));
  $$("[data-stop]").forEach((b) => b.addEventListener("click", async () => {
    await fetch(`/api/goals/${b.dataset.stop}/stop`, { method: "POST" });
    loadGoals();
  }));
}
$("#goalForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const [engine, model, customId] = $("#goalEngine").value.split("|");
  await fetch("/api/goals", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: $("#goalTitle").value, task: $("#goalTask").value,
      engine, model, customId: customId || undefined,
      agentId: $("#goalAgent").value || undefined,
      autoApprove: $("#goalAuto").checked,
      maxIters: +$("#goalIters").value,
    }),
  });
  $("#goalTitle").value = ""; $("#goalTask").value = "";
  loadGoals();
});
let goalLogTimer = null;
async function openGoalLog(id) {
  const g = state.goals.find((x) => x.id === id);
  $("#goalLogTitle").textContent = g ? g.title : id;
  $("#goalLogPanel").hidden = false;
  const tick = async () => {
    $("#goalLogBody").textContent = await (await fetch(`/api/goals/${id}/log`)).text() || "(no output yet)";
  };
  await tick();
  goalLogTimer = setInterval(tick, 2500);
}
$("#goalLogClose").addEventListener("click", () => {
  $("#goalLogPanel").hidden = true;
  clearInterval(goalLogTimer);
});
setInterval(() => { if ($("#view-goals").classList.contains("active")) loadGoals(); }, 6000);

// ───────────────────────────── routines ────────────────────────────
async function loadRoutines() {
  const items = await (await fetch("/api/routines")).json();
  const list = $("#routineList");
  list.innerHTML = items.length ? "" : `<div class="panel" style="padding:20px;color:var(--dim)">No routines. Create one — a daily news sweep, a weekly audit, anything on a timer.</div>`;
  for (const r of items) {
    const agent = state.agents.find((a) => a.id === r.agentId);
    const next = r.lastRun ? r.lastRun + r.everyHours * 3600_000 : Date.now();
    const card = document.createElement("div");
    card.className = "goal-card panel";
    card.innerHTML = `
      <div>
        <h3>${esc(r.title)}</h3>
        <div class="gmeta">${agent ? esc(agent.icon + " " + agent.name) : esc(r.engine)} · every ${r.everyHours}h · next ${next < Date.now() ? "on next tick" : "in " + Math.round((next - Date.now()) / 3600_000 * 10) / 10 + "h"}</div>
      </div>
      <div class="goal-actions">
        <span class="badge ${r.enabled ? "running" : "stopped"}">${r.enabled ? "armed" : "off"}</span>
        <button class="btn-ghost" data-fire="${r.id}">Run now</button>
        <button class="btn-ghost" data-toggle="${r.id}">${r.enabled ? "Disable" : "Enable"}</button>
        <button class="btn-ghost" data-del="${r.id}">✕</button>
      </div>`;
    list.appendChild(card);
  }
  $$("[data-fire]", list).forEach((b) => b.addEventListener("click", async () => {
    await fetch(`/api/routines/${b.dataset.fire}/run`, { method: "POST" });
    showView("goals");
  }));
  $$("[data-toggle]", list).forEach((b) => b.addEventListener("click", async () => {
    const items2 = await (await fetch("/api/routines")).json();
    const r = items2.find((x) => x.id === b.dataset.toggle);
    r.enabled = !r.enabled;
    await fetch("/api/routines", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r) });
    loadRoutines();
  }));
  $$("[data-del]", list).forEach((b) => b.addEventListener("click", async () => {
    await fetch(`/api/routines/${b.dataset.del}`, { method: "DELETE" });
    loadRoutines();
  }));
}
$("#routineForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await fetch("/api/routines", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: $("#rtTitle").value, task: $("#rtTask").value,
      agentId: $("#rtAgent").value || null,
      everyHours: +$("#rtEvery").value,
      autoApprove: $("#rtAuto").checked,
    }),
  });
  $("#rtTitle").value = ""; $("#rtTask").value = "";
  loadRoutines();
});

// ───────────────────────────── workspace ───────────────────────────
async function loadBuilds() {
  const builds = await (await fetch("/api/builds")).json();
  const grid = $("#buildsGrid");
  grid.innerHTML = builds.length ? "" : `<div class="panel" style="padding:20px;color:var(--dim)">Nothing built yet. Goals and chats that create files land here, previewable.</div>`;
  for (const b of builds) {
    const card = document.createElement("div");
    card.className = "build-card";
    const previewUrl = b.preview ? encodeURI(b.preview) : "";
    const fileUrl = "/workspace/" + b.files[0].split("/").map(encodeURIComponent).join("/");
    card.innerHTML = `
      <div class="build-thumb">${b.preview ? `<iframe src="${esc(previewUrl)}" loading="lazy" tabindex="-1" sandbox="allow-scripts"></iframe>` : `<div class="nofile">▣</div>`}</div>
      <div class="build-body">
        <h3 title="${esc(b.title)}">${esc(b.title)}</h3>
        <div class="bmeta">${esc(b.area)} · ${b.files.length} file${b.files.length > 1 ? "s" : ""} · ${timeAgo(b.updated)}</div>
        <div class="row">
          ${b.preview ? `<button class="btn-solar" data-preview="${esc(previewUrl)}" data-title="${esc(b.title)}">Preview</button>` : ""}
          <a class="btn-ghost" href="${esc(fileUrl)}" target="_blank" rel="noopener">Files</a>
        </div>
      </div>`;
    grid.appendChild(card);
  }
  $$("[data-preview]").forEach((btn) => btn.addEventListener("click", () => {
    $("#pmTitle").textContent = btn.dataset.title;
    $("#pmFrame").src = btn.dataset.preview;
    $("#pmOpen").href = btn.dataset.preview;
    $("#previewModal").hidden = false;
  }));
}
$("#pmClose").addEventListener("click", () => { $("#previewModal").hidden = true; $("#pmFrame").src = "about:blank"; });
$("#buildsRefresh").addEventListener("click", loadBuilds);

// ────────────────────────────── kanban ─────────────────────────────
async function loadKanban() {
  state.kanban = await (await fetch("/api/kanban")).json();
  renderKanban();
}
function renderKanban() {
  const board = $("#kanbanBoard");
  board.innerHTML = "";
  state.kanban.columns.forEach((col, ci) => {
    const el = document.createElement("div");
    el.className = "kcol";
    el.dataset.col = ci;
    el.innerHTML = `<h4>${esc(col)}</h4>`;
    for (const card of state.kanban.cards.filter((c) => c.col === ci)) {
      const c = document.createElement("div");
      c.className = "kcard";
      c.draggable = true;
      c.dataset.id = card.id;
      c.innerHTML = `<span>${esc(card.text)}${card.agent ? `<i class="ktag">⚡ ${esc(card.agent)}${card.flag ? " · " + esc(card.flag) : ""}</i>` : ""}</span>
        <span class="row-h">${!card.goalId ? `<button class="krun" title="Hand to an agent">▶</button>` : ""}<button class="kdel" title="Delete">✕</button></span>`;
      c.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", card.id));
      c.querySelector(".kdel").addEventListener("click", () => {
        state.kanban.cards = state.kanban.cards.filter((x) => x.id !== card.id);
        saveKanban();
      });
      c.querySelector(".krun")?.addEventListener("click", async () => {
        const agentId = promptAgent();
        if (agentId === null) return;
        await fetch("/api/kanban/run", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: card.id, agentId: agentId || undefined, autoApprove: true }),
        });
        loadKanban();
      });
      el.appendChild(c);
    }
    el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("drag-over"); });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.classList.remove("drag-over");
      const id = e.dataTransfer.getData("text/plain");
      const card = state.kanban.cards.find((c) => c.id === id);
      if (card) { card.col = ci; saveKanban(); }
    });
    board.appendChild(el);
  });
}
function promptAgent() {
  const names = state.agents.map((a, i) => `${i + 1} ${a.name}`).join("  ·  ");
  const pick = prompt(`Which agent runs this card? Enter a number, or leave empty for the raw Builder.\n\n${names}`);
  if (pick === null) return null;
  const i = parseInt(pick, 10);
  return Number.isFinite(i) && state.agents[i - 1] ? state.agents[i - 1].id : "";
}
async function saveKanban() {
  await fetch("/api/kanban", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(state.kanban) });
  renderKanban();
}
$("#kanbanAdd").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#kanbanInput").value.trim();
  if (!text) return;
  state.kanban.cards.push({ id: "k" + Date.now(), text, col: 0 });
  $("#kanbanInput").value = "";
  saveKanban();
});
setInterval(() => { if ($("#view-kanban").classList.contains("active")) loadKanban(); }, 7000);

// ────────────────────────────── agents ─────────────────────────────
function renderAgents() {
  const grid = $("#agentsGrid");
  grid.innerHTML = "";
  for (const a of state.agents) {
    const card = document.createElement("div");
    card.className = "agent-card";
    card.innerHTML = `<div class="a-ico">${a.icon}</div><h3>${esc(a.name)}</h3>
      <div class="a-group">${esc(a.group)}</div>
      <div class="a-sys">${esc(a.system)}</div>
      <div class="a-eng">${esc(a.engine)}${a.model ? " · " + esc(a.model) : ""}${a.allowedTools ? " · 🌐 web" : ""}</div>`;
    card.addEventListener("click", () => {
      state.agentId = a.id;
      state.engine = a.engine; state.model = a.model || "";
      showView("chat");
      renderAgentSelect();
      syncEngineSelect();
      $("#chatInput").focus();
    });
    grid.appendChild(card);
  }
}

// ────────────────────────────── offices ────────────────────────────
const OFFICE_PIPELINES = {
  "SEO Office": [
    { title: "Content sprint (goal)", role: "Keyword → 5 briefs → 5 publish-ready articles as files, saved to Builds.", agentId: "seo-writer", goal: true,
      task: (input) => `Run a full SEO content sprint for: ${input}.\n1) Pick the 5 best long-tail keywords.\n2) Write a brief per keyword.\n3) Write each article (900+ words) as a separate .md file in this directory.\nCreate an index.html listing the articles with links.` },
    { title: "Site audit (goal)", role: "Technical audit of a URL, saved as a report.", agentId: "technical-auditor", goal: true,
      task: (input) => `Audit ${input} for technical SEO. Save the full prioritized report as index.html (styled, readable).` },
  ],
  "Studio": [
    { title: "Full video package (goal)", role: "Titles, hook, script, shot list, thumbnail brief — saved as files.", agentId: "video-director", goal: true,
      task: (input) => `Create a complete video package for: ${input}. Save as index.html: 5 titles, 60s hook script, full outline with retention beats, B-roll list, thumbnail concept, description + tags, chapters.` },
  ],
  "Content Studio": [
    { title: "Faceless YouTube video (goal)", role: "Research → script → B-roll list → thumbnail → description, saved as a production sheet.", agentId: "faceless-yt", goal: true,
      task: (input) => `Produce a complete faceless YouTube video package for: ${input}. Save index.html (production sheet) and script.txt.` },
    { title: "Viral radar sweep (goal)", role: "Top 6 trending stories in your niche + angles + best pick.", agentId: "viral-radar", goal: true,
      task: (input) => `Run a viral-topic radar sweep for the niche: ${input}. Save the ranked digest as a dated .md file.` },
    { title: "Content factory — 5 articles (goal)", role: "One keyword → 5 publish-ready articles + publish checklist.", agentId: "content-factory", goal: true,
      task: (input) => `Run the content factory for: ${input}. Write 5 distinct articles as .md files plus an index.html with a publish checklist.` },
    { title: "Blog article + publish (goal)", role: "SEO article + a ready-to-run publish command (Netlify/WordPress).", agentId: "blog-publisher", goal: true,
      task: (input) => `Write a publish-ready SEO article for: ${input}. Save the .md and output the exact publish command (do not deploy).` },
  ],
};
function renderOffice(elId, group) {
  const grid = $(`#${elId}`);
  grid.innerHTML = "";
  for (const wf of OFFICE_PIPELINES[group] || []) {
    const desk = document.createElement("div");
    desk.className = "desk pipeline";
    desk.innerHTML = `<h3>⚡ ${esc(wf.title)}</h3><div class="d-role">${esc(wf.role)}</div>
      <textarea rows="2" placeholder="Topic / keyword / URL…"></textarea>
      <div class="row-h"><button class="btn-solar">Launch</button></div>`;
    desk.querySelector("button").addEventListener("click", async () => {
      const input = desk.querySelector("textarea").value.trim();
      if (!input) return;
      const agent = state.agents.find((a) => a.id === wf.agentId);
      await fetch("/api/goals", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: `${wf.title.replace(" (goal)", "")}: ${input.slice(0, 50)}`,
          task: wf.task(input),
          engine: agent?.engine || "claude", model: agent?.model || "sonnet",
          agentId: wf.agentId, autoApprove: true, maxIters: 5,
        }),
      });
      showView("goals");
    });
    grid.appendChild(desk);
  }
  for (const a of state.agents.filter((x) => x.group === group)) {
    const desk = document.createElement("div");
    desk.className = "desk";
    desk.innerHTML = `<h3>${a.icon} ${esc(a.name)}</h3><div class="d-role">${esc(a.system.slice(0, 140))}…</div>
      <textarea rows="2" placeholder="Brief this desk…"></textarea>
      <div class="row-h"><button class="btn-solar">Send</button></div>`;
    desk.querySelector("button").addEventListener("click", () => {
      const input = desk.querySelector("textarea").value.trim();
      if (!input) return;
      state.agentId = a.id; state.engine = a.engine; state.model = a.model || "";
      showView("chat");
      renderAgentSelect(); syncEngineSelect();
      sendChat(input);
    });
    grid.appendChild(desk);
  }
}

// ─────────────────────────── memory search ─────────────────────────
let memTimer = null;
$("#memSearch").addEventListener("input", (e) => {
  clearTimeout(memTimer);
  memTimer = setTimeout(async () => {
    const q = e.target.value.trim();
    const box = $("#memResults");
    if (!q) { box.hidden = true; return; }
    const hits = await (await fetch(`/api/memory/search?q=${encodeURIComponent(q)}`)).json();
    box.hidden = false;
    box.innerHTML = hits.length
      ? hits.map((h) => `<div class="mem-hit"><b>${esc(h.title)}</b><small>${esc(h.kind)} · ${esc(h.engine || "")} · ${timeAgo(h.ts)}</small></div>`).join("")
      : `<div class="mem-hit">No matches.</div>`;
  }, 250);
});
$("#galaxySource").addEventListener("change", (e) => window.galaxyInit(e.target.value));

// ───────────────────────────── knowledge ───────────────────────────
async function loadKnowledgeSub() {
  try {
    const s = await (await fetch("/api/knowledge/sources")).json();
    const graphs = s.graphs.map((g) => `${g.path.split("/").slice(-2).join("/")} (${g.sizeMB}MB, ${g.mode})`).join(" · ");
    $("#knowledgeSub").textContent = `Vault: ${s.vault} · Graphs: ${graphs || "none found"}`;
  } catch { /* keep default text */ }
}
let kbTimer = null;
$("#kbSearch").addEventListener("input", (e) => {
  clearTimeout(kbTimer);
  kbTimer = setTimeout(async () => {
    const q = e.target.value.trim();
    const box = $("#kbResults");
    if (!q) { box.innerHTML = ""; return; }
    box.innerHTML = `<div class="kb-col"><h3>Searching…</h3></div>`;
    const r = await (await fetch(`/api/knowledge/search?q=${encodeURIComponent(q)}`)).json();
    box.innerHTML = `
      <div class="kb-col">
        <h3>📓 Vault notes (${r.vault.length})</h3>
        ${r.vault.map((v) => `<div class="kb-hit"><b>${esc(v.title)}</b><small>${esc(v.path)}</small><p>${esc(v.snippet || "")}</p></div>`).join("") || `<div class="kb-hit">No notes.</div>`}
      </div>
      <div class="kb-col">
        <h3>🕸️ Graph entities (${r.graph.length})</h3>
        ${r.graph.map((g) => `<div class="kb-hit"><b>${esc(g.label)}</b>${g.community ? `<small>${esc(g.community)}</small>` : ""}${g.neighbors?.length ? `<p>→ ${esc(g.neighbors.join(", "))}</p>` : ""}${g.file ? `<small>${esc(String(g.file).split("/").slice(-1)[0])}</small>` : ""}</div>`).join("") || `<div class="kb-hit">No entities.</div>`}
      </div>`;
  }, 300);
});

// ───────────────────────────── settings ────────────────────────────
async function loadSettings() {
  const list = await (await fetch("/api/custom-engines")).json();
  const box = $("#customList");
  box.innerHTML = list.length ? "" : `<div class="custom-item"><span class="ci-meta">No custom APIs yet.</span></div>`;
  for (const c of list) {
    const item = document.createElement("div");
    item.className = "custom-item";
    item.innerHTML = `<div><b>${esc(c.name)}</b><div class="ci-meta">${esc(c.baseUrl)} · ${esc(c.model)} · key ${esc(c.apiKey || "none")}</div></div>
      <button class="btn-ghost" data-ce-del="${c.id}">Remove</button>`;
    box.appendChild(item);
  }
  $$("[data-ce-del]", box).forEach((b) => b.addEventListener("click", async () => {
    await fetch(`/api/custom-engines/${b.dataset.ceDel}`, { method: "DELETE" });
    await loadStatus(); loadSettings();
  }));

  const e = state.status.engines;
  $("#engineStatusList").innerHTML = [
    ["claude", "Claude CLI — your Claude login"],
    ["codex", "Codex CLI — ChatGPT OAuth"],
    ["ollama", `Ollama — ${e.ollamaModels.length} local models`],
  ].map(([k, label]) => `<div class="custom-item"><span>${esc(label)}</span><span class="badge ${e[k] ? "running" : "failed"}">${e[k] ? "online" : "offline"}</span></div>`).join("");
  $("#vaultPathShow").textContent = state.status.vaultPath;

  renderPresets();
  const s = await (await fetch("/api/settings")).json();
  $("#loopEnabled").checked = !!s.loop?.enabled;
  $("#loopChat").checked = !!s.loop?.writeChat;
  $("#loopRoot").value = s.loop?.root || "AgentOS";

  const channels = await (await fetch("/api/channels")).json();
  const cbox = $("#channelList");
  if (cbox) cbox.innerHTML = channels.map((c) =>
    `<div class="custom-item"><span>${esc(c.label)} <span class="ci-meta">${esc(c.bin)}</span></span><span class="badge ${c.available ? "running" : "failed"}">${c.available ? "wired" : "missing"}</span></div>`).join("");
}
$("#loopSave").addEventListener("click", async () => {
  await fetch("/api/settings", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ loop: { enabled: $("#loopEnabled").checked, writeChat: $("#loopChat").checked, root: $("#loopRoot").value.trim() || "AgentOS" } }),
  });
  $("#loopSave").textContent = "Saved ✓";
  setTimeout(() => ($("#loopSave").textContent = "Save"), 1500);
});
$("#journalForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#journalInput").value.trim();
  if (!text) return;
  await fetch("/api/loop/journal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  $("#journalInput").value = "";
  $("#journalInput").placeholder = "Logged ✓ — add another…";
});

// One-click presets for common OpenAI-compatible gateways. They prefill the
// form; the user adds their own key/model and submits.
const ENGINE_PRESETS = [
  { name: "OmniRoute", baseUrl: "http://localhost:8790/v1", model: "auto", hint: "free multi-provider gateway" },
  { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "meta-llama/llama-3.3-70b-instruct:free", hint: "" },
  { name: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile", hint: "" },
  { name: "GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash", hint: "" },
];
function renderPresets() {
  const row = $("#presetRow");
  if (!row) return;
  row.innerHTML = ENGINE_PRESETS.map((p, i) => `<button type="button" class="mm-pick" data-preset="${i}" title="${esc(p.hint)}">${esc(p.name)}</button>`).join("");
  $$("[data-preset]", row).forEach((b) => b.addEventListener("click", () => {
    const p = ENGINE_PRESETS[+b.dataset.preset];
    $("#ceName").value = p.name;
    $("#ceBase").value = p.baseUrl;
    $("#ceModel").value = p.model;
    $("#ceKey").focus();
  }));
}

$("#customForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/custom-engines", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: $("#ceName").value, baseUrl: $("#ceBase").value, model: $("#ceModel").value, apiKey: $("#ceKey").value }),
  });
  if (res.ok) { $("#ceName").value = $("#ceBase").value = $("#ceModel").value = $("#ceKey").value = ""; }
  await loadStatus();
  loadSettings();
});

// ─────────────────────────────── utils ─────────────────────────────
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

loadStatus();
