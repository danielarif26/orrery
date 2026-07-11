// Agent OS — local agent operating system server.
// One dashboard for Claude (Claude Code login), Codex (ChatGPT OAuth) and
// Ollama (local, free). No API keys are read or stored by this server.
import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { detectEngines, runTurn, TIERS } from "./lib/engines.mjs";
import { Memory } from "./lib/memory.mjs";
import { GoalRunner } from "./lib/goals.mjs";
import { AgentStore } from "./lib/agents.mjs";
import { Routines } from "./lib/routines.mjs";
import { vaultGraph, readNote, vaultSearch } from "./lib/vault.mjs";
import { graphifySearch, graphifySources } from "./lib/graphify.mjs";
import { retrieve, contextPack } from "./lib/knowledge.mjs";
import { writeBack, journalAppend } from "./lib/writeback.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4477;
const DATA = join(__dirname, "data");
const WORKSPACE = join(__dirname, "workspace");
for (const d of [DATA, join(WORKSPACE, "chats"), join(WORKSPACE, "goals"), join(WORKSPACE, "builds")]) {
  mkdirSync(d, { recursive: true });
}

const memory = new Memory(join(DATA, "memory.jsonl"));
// resolveCustom re-reads the key from the 0600 file at spawn — never persisted into a goal.
const goals = new GoalRunner(join(WORKSPACE, "goals"), memory, (id) => customEngine(id), persistNote);
const agents = new AgentStore(join(DATA, "agents.json"));
const routines = new Routines(join(DATA, "routines.json"), goals, agents);

// ------------------------------------------------------------ settings ----
const SETTINGS_FILE = join(DATA, "settings.json");
const defaultSettings = {
  vaultPath: join(homedir(), "openrouter", "ObsidianMind"),
  loop: { enabled: true, root: "AgentOS", writeChat: false }, // The Loop: auto write-back of outputs
};
function getSettings() {
  try { return { ...defaultSettings, ...JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) }; }
  catch { return { ...defaultSettings }; }
}
function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2));
  return next;
}
// The Loop persist callback — writes a structured note into the vault when enabled.
function persistNote(note) {
  const s = getSettings();
  if (!s.loop?.enabled) return null;
  return writeBack(s.vaultPath, s.loop.root || "AgentOS", note);
}

// --------------------------------------------------- custom API engines ----
// Third-party OpenAI-compatible APIs the user plugs in (OpenRouter, GLM,
// Kimi, Groq, local vLLM...). Keys live only in data/engines-custom.json
// (gitignored) and are never returned to the browser unmasked.
const CUSTOM_FILE = join(DATA, "engines-custom.json");
function customEngines() {
  try { return JSON.parse(readFileSync(CUSTOM_FILE, "utf8")); } catch { return []; }
}
function customEngine(id) { return customEngines().find((e) => e.id === id) || null; }
function maskKey(k) { return k ? `••••${String(k).slice(-4)}` : ""; }

const app = express();

// ── Security boundary ─────────────────────────────────────────────────────
// This server has no user accounts; it acts with your CLI logins and can run
// autonomous agents. Three controls keep a malicious web page you happen to
// visit from reaching it: a Host allowlist (defeats DNS-rebinding), an Origin
// check (defeats cross-site fetch/WebSocket), and a per-boot token injected
// into the served HTML (defence in depth). All are enforced below.
const OS_TOKEN = randomUUID();
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
const originOk = (o) => !o || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(o);

app.use((req, res, next) => {
  // Anti-rebinding: the Host header of a rebound attacker domain is NOT localhost.
  if (!ALLOWED_HOSTS.has(req.headers.host)) return res.status(403).type("text").send("bad host");
  // Anti cross-site: a browser sends the *attacker* page's Origin on cross-site calls.
  if (!originOk(req.headers.origin)) return res.status(403).type("text").send("bad origin");
  next();
});

// Token gate for the JSON/stream API (not the HTML shell or workspace assets).
function tokenGate(req, res, next) {
  if (req.get("x-os-token") === OS_TOKEN) return next();
  res.status(401).type("text").send("missing token");
}

app.use(express.json({ limit: "2mb" }));

// Serve the HTML shell with the token injected; everything else static.
app.get(["/", "/index.html"], (_req, res) => {
  let html = readFileSync(join(__dirname, "public", "index.html"), "utf8");
  html = html.replace("</head>", `<script>window.__OS_TOKEN__=${JSON.stringify(OS_TOKEN)}</script></head>`);
  res.type("html").send(html);
});
app.use(express.static(join(__dirname, "public")));

// Workspace static mount, but never expose goal metadata / logs / dotfiles.
app.use("/workspace", (req, res, next) => {
  if (/(^|\/)(goal\.json|run\.log)$/.test(req.path) || /(^|\/)\./.test(req.path)) return res.status(404).end();
  // AI-generated pages run here — deny them a path back into the API origin.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:");
  next();
}, express.static(WORKSPACE));

// All /api routes require the token.
app.use("/api", tokenGate);

// ------------------------------------------------------------- engines ----
let engineStatus = { claude: false, codex: false, ollama: false, ollamaModels: [] };
const refreshEngines = () => detectEngines((r) => (engineStatus = r));
refreshEngines();
setInterval(refreshEngines, 60_000);

app.get("/api/status", (_req, res) => {
  res.json({
    engines: engineStatus,
    tiers: TIERS,
    port: PORT,
    custom: customEngines().map((e) => ({ id: e.id, name: e.name, model: e.model, baseUrl: e.baseUrl })),
    vaultPath: getSettings().vaultPath,
  });
});

// ---------------------------------------------------- custom engine API ----
app.get("/api/custom-engines", (_req, res) => {
  res.json(customEngines().map((e) => ({ ...e, apiKey: maskKey(e.apiKey) })));
});
app.post("/api/custom-engines", (req, res) => {
  const { name, baseUrl, apiKey, model } = req.body || {};
  if (!name || !baseUrl || !model) return res.status(400).json({ error: "name, baseUrl and model are required" });
  if (!/^https?:\/\//.test(baseUrl)) return res.status(400).json({ error: "baseUrl must be http(s)" });
  const list = customEngines();
  const item = { id: `c_${randomUUID().slice(0, 8)}`, name: String(name).slice(0, 60), baseUrl: String(baseUrl).slice(0, 300), apiKey: String(apiKey || "").slice(0, 300), model: String(model).slice(0, 120) };
  list.push(item);
  writeFileSync(CUSTOM_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
  res.json({ ...item, apiKey: maskKey(item.apiKey) });
});
app.delete("/api/custom-engines/:id", (req, res) => {
  const list = customEngines().filter((e) => e.id !== req.params.id);
  writeFileSync(CUSTOM_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
  res.json({ ok: true });
});

// -------------------------------------------------------------- agents ----
app.get("/api/agents", (_req, res) => res.json(agents.list()));
app.post("/api/agents", (req, res) => {
  try { res.json(agents.save(req.body)); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});

// ------------------------------------------------------------ routines ----
app.get("/api/routines", (_req, res) => res.json(routines.list()));
app.post("/api/routines", (req, res) => {
  try { res.json(routines.upsert(req.body || {})); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});
app.delete("/api/routines/:id", (req, res) => { routines.remove(req.params.id); res.json({ ok: true }); });
app.post("/api/routines/:id/run", (req, res) => {
  const g = routines.runNow(req.params.id);
  if (!g) return res.status(404).json({ error: "routine not found" });
  res.json(g);
});

// ------------------------------------------------------------ channels ----
// Which posting/reading CLIs are installed for the automation agents to drive.
import { spawnSync } from "node:child_process";
const CHANNEL_BINS = [
  { id: "twitter", label: "X / Twitter (read + post)", bin: "twitter" },
  { id: "rdt", label: "Reddit (read + post)", bin: "rdt" },
  { id: "opencli", label: "OpenCLI (xhs / fb / ig)", bin: "opencli" },
  { id: "gh", label: "GitHub", bin: "gh" },
];
let channelCache = null, channelAt = 0;
app.get("/api/channels", (_req, res) => {
  if (channelCache && Date.now() - channelAt < 60_000) return res.json(channelCache);
  channelCache = CHANNEL_BINS.map((c) => ({ ...c, available: spawnSync("which", [c.bin]).status === 0 }));
  channelAt = Date.now();
  res.json(channelCache);
});

// ------------------------------------------------------------- settings ----
app.get("/api/settings", (_req, res) => res.json(getSettings()));
app.post("/api/settings", (req, res) => {
  const b = req.body || {};
  const patch = {};
  if (b.loop && typeof b.loop === "object") {
    patch.loop = {
      enabled: !!b.loop.enabled,
      root: /^[A-Za-z0-9 _-]{1,40}$/.test(b.loop.root || "") ? b.loop.root : "AgentOS",
      writeChat: !!b.loop.writeChat,
    };
  }
  res.json(saveSettings(patch));
});

// --------------------------------------------------------------- loop ----
// Self-authored SOP: after a task, ask the agent to write the reusable procedure.
app.post("/api/loop/sop", (req, res) => {
  const { title, body } = req.body || {};
  if (!title || !body) return res.status(400).json({ error: "title and body required" });
  const s = getSettings();
  const path = writeBack(s.vaultPath, s.loop?.root || "AgentOS", { type: "sop", title, body: String(body).slice(0, 8000), ts: Date.now() });
  res.json({ path });
});
// Journal — one dated line becomes future context.
app.post("/api/loop/journal", (req, res) => {
  const { text } = req.body || {};
  if (!text) return res.status(400).json({ error: "text required" });
  const s = getSettings();
  const path = journalAppend(s.vaultPath, s.loop?.root || "AgentOS", text);
  res.json({ path });
});

// --------------------------------------------------------------- vault ----
app.get("/api/vault/graph", (_req, res) => {
  try { res.json(vaultGraph(getSettings().vaultPath)); }
  catch (e) { res.status(500).json({ error: String(e.message) }); }
});
app.get("/api/vault/note", (req, res) => {
  const text = readNote(getSettings().vaultPath, String(req.query.path || ""));
  if (text === null) return res.status(404).json({ error: "note not found" });
  res.type("text/plain").send(text);
});

// ----------------------------------------------------------- knowledge ----
// Grounding: search the Obsidian vault + graphify knowledge graphs together.
app.get("/api/knowledge/sources", (_req, res) => {
  res.json({
    vault: getSettings().vaultPath,
    graphs: graphifySources().map((g) => ({ path: g.path, sizeMB: +(g.size / 1048576).toFixed(1), mode: g.mode })),
  });
});
app.get("/api/knowledge/search", (req, res) => {
  const q = String(req.query.q || "");
  res.json({
    vault: vaultSearch(getSettings().vaultPath, q, 12),
    graph: graphifySearch(q, 18),
  });
});

// --------------------------------------------------------------- goals ----
app.get("/api/goals", (_req, res) => res.json(goals.list()));
app.post("/api/goals", (req, res) => {
  const { title, task, engine, model, autoApprove, maxIters, agentId, customId, cardId } = req.body || {};
  if (!title || !task || !engine) return res.status(400).json({ error: "title, task and engine are required" });
  const agent = agentId ? agents.get(agentId) : null;
  if (engine === "custom" && !customEngine(customId)) return res.status(400).json({ error: "unknown custom engine" });
  res.json(goals.create({
    title,
    task: agent ? `${agent.system}\n\n---\n\n${task}` : task,
    engine, model, autoApprove, maxIters, cardId,
    allowedTools: agent?.allowedTools,
    customId: engine === "custom" ? customId : null, // resolve key at spawn, never persist it
  }));
});
app.get("/api/goals/:id/log", (req, res) => {
  res.type("text/plain").send(goals.log(req.params.id));
});
app.post("/api/goals/:id/stop", (req, res) => {
  const g = goals.stop(req.params.id);
  if (!g) return res.status(404).json({ error: "goal not found" });
  res.json(g);
});

// -------------------------------------------------------------- builds ----
// A "build" is any goal/chat/manual directory in the workspace that produced files.
app.get("/api/builds", (_req, res) => {
  const builds = [];
  for (const area of ["goals", "builds", "chats"]) {
    const base = join(WORKSPACE, area);
    if (!existsSync(base)) continue;
    for (const dir of readdirSync(base)) {
      const full = join(base, dir);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const files = walkFiles(full).filter((f) => !f.endsWith("goal.json") && !f.endsWith("run.log"));
      if (!files.length) continue;
      const entry = files.find((f) => f.endsWith("index.html")) || files.find((f) => f.endsWith(".html"));
      let title = dir;
      const gj = join(full, "goal.json");
      if (existsSync(gj)) { try { title = JSON.parse(readFileSync(gj, "utf8")).title; } catch { /* keep dir name */ } }
      builds.push({
        id: `${area}/${dir}`, title, area,
        files: files.map((f) => f.slice(WORKSPACE.length + 1)),
        preview: entry ? `/workspace/${entry.slice(WORKSPACE.length + 1)}` : null,
        updated: st.mtimeMs,
      });
    }
  }
  builds.sort((a, b) => b.updated - a.updated);
  res.json(builds);
});

function walkFiles(dir, depth = 0) {
  if (depth > 3) return [];
  let out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) out = out.concat(walkFiles(full, depth + 1));
    else out.push(full);
  }
  return out;
}

// -------------------------------------------------------------- memory ----
app.get("/api/memory/search", (req, res) => res.json(memory.search(String(req.query.q || ""))));
app.get("/api/memory/graph", (_req, res) => res.json(memory.graph()));

// -------------------------------------------------------------- kanban ----
const KANBAN_FILE = join(DATA, "kanban.json");
const defaultKanban = { columns: ["Triage", "To Do", "Running", "Review", "Done"], cards: [] };
function loadKanban() {
  return existsSync(KANBAN_FILE) ? JSON.parse(readFileSync(KANBAN_FILE, "utf8")) : defaultKanban;
}
app.get("/api/kanban", (_req, res) => {
  // Reflect each agent-run card's live goal status WITHOUT persisting on read
  // (a GET with side effects races the drag POST). The column move is computed
  // for the response only; the durable position is written when a card is
  // handed to an agent (/api/kanban/run) and by explicit drags (POST).
  const board = loadKanban();
  for (const card of board.cards) {
    if (!card.goalId) continue;
    const g = goals.get(card.goalId);
    if (!g) { card.flag = null; continue; }
    const target =
      g.status === "running" ? "Running" :
      g.status === "completed" ? "Review" :
      ["failed", "exhausted", "stopped"].includes(g.status) ? "To Do" : null;
    if (target) {
      const ci = board.columns.indexOf(target);
      if (ci >= 0) card.col = ci;
    }
    card.flag = (g.status === "running" || g.status === "completed") ? null : g.status;
  }
  res.json(board);
});
// Hand a card to an agent: creates a goal, links it, moves card to Running.
app.post("/api/kanban/run", (req, res) => {
  const { cardId, agentId, engine, model, autoApprove } = req.body || {};
  const board = loadKanban();
  const card = board.cards.find((c) => c.id === cardId);
  if (!card) return res.status(404).json({ error: "card not found" });
  const agent = agentId ? agents.get(agentId) : null;
  const g = goals.create({
    title: card.text.slice(0, 80),
    task: agent ? `${agent.system}\n\n---\n\n${card.text}` : card.text,
    engine: agent?.engine || engine || "claude",
    model: agent?.model ?? model ?? "",
    autoApprove: !!autoApprove,
    maxIters: 4,
    allowedTools: agent?.allowedTools,
    cardId,
  });
  card.goalId = g.id;
  card.agent = agent?.name || engine || "claude";
  card.col = Math.max(board.columns.indexOf("Running"), 0);
  writeFileSync(KANBAN_FILE, JSON.stringify(board, null, 2));
  res.json({ board, goal: g });
});
app.post("/api/kanban", (req, res) => {
  const board = req.body;
  if (!board || !Array.isArray(board.cards)) return res.status(400).json({ error: "invalid board" });
  writeFileSync(KANBAN_FILE, JSON.stringify(board, null, 2));
  res.json(board);
});

// ----------------------------------------------------------- workflows ----
const WF_FILE = join(DATA, "workflows.json");
const seedWorkflows = [
  { id: "wf_seo", name: "SEO Audit Brief", engine: "claude", icon: "🔍",
    prompt: "Act as a senior technical SEO. Produce a prioritized SEO audit plan for this site/topic, covering crawlability, Core Web Vitals, structured data, content gaps and quick wins:\n\n{{input}}" },
  { id: "wf_video", name: "Video Package", engine: "claude", icon: "🎬",
    prompt: "Create a full YouTube video package for the topic below: 5 title options (named entity + concrete stake), a 60-second hook script, chapter outline, description with keywords, and a thumbnail concept.\n\nTopic: {{input}}" },
  { id: "wf_music", name: "Music Prompt Lab", engine: "ollama", icon: "🎵",
    prompt: "Write 5 detailed generative-music prompts (style, mood, BPM, instrumentation, structure, vocals or none) for this use case:\n\n{{input}}" },
  { id: "wf_post", name: "Blog Post Draft", engine: "codex", icon: "✍️",
    prompt: "Write a well-structured 900-word blog post with H2/H3 sections, a concrete intro, and an actionable conclusion. Topic:\n\n{{input}}" },
];
app.get("/api/workflows", (_req, res) => {
  res.json(existsSync(WF_FILE) ? JSON.parse(readFileSync(WF_FILE, "utf8")) : seedWorkflows);
});
app.post("/api/workflows", (req, res) => {
  const list = req.body;
  if (!Array.isArray(list)) return res.status(400).json({ error: "expected an array of workflows" });
  writeFileSync(WF_FILE, JSON.stringify(list, null, 2));
  res.json(list);
});

// ------------------------------------------------------------- chat WS ----
const server = createServer(app);
const wss = new WebSocketServer({
  server, path: "/ws",
  verifyClient: ({ origin, req }) => {
    if (!ALLOWED_HOSTS.has(req.headers.host)) return false;
    if (!originOk(origin)) return false;
    const url = new URL(req.url, "http://localhost");
    return url.searchParams.get("token") === OS_TOKEN;
  },
});

const VALID_ENGINES = new Set(["claude", "codex", "ollama", "custom"]);

wss.on("connection", (ws) => {
  const active = new Map(); // runId -> proc
  const sessions = {}; // per-connection engine session state

  const send = (obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };

  const startTurn = ({ engine, model, prompt, chatId, agentId, customId, runId, ground }) => {
    if (!VALID_ENGINES.has(engine)) return send({ type: "error", chatId, runId, error: `unknown engine ${engine}` });
    const agent = agentId ? agents.get(agentId) : null;
    const custom = engine === "custom" ? customEngine(customId) : null;
    if (engine === "custom" && !custom) return send({ type: "error", chatId, runId, error: "custom engine not configured — add it in Settings" });

    const sessKey = `${chatId}:${engine}:${model || ""}:${customId || ""}:${agentId || ""}`;
    const sess = sessions[sessKey] || (sessions[sessKey] = { history: [], resume: null });
    const cwd = join(WORKSPACE, "chats", safeName(chatId || "default"));
    send({ type: "start", chatId, runId, engine, agent: agent?.name });

    // Grounding: pull relevant context from the vault + graphify and prepend it
    // to the system prompt. Only on the first turn (resume already has context).
    let system = agent?.system || "";
    if (ground && !sess.resume && sess.history.length === 0) {
      const ctx = contextPack(getSettings().vaultPath, prompt);
      if (ctx) { system = `${ctx}\n\n${system}`; send({ type: "grounded", chatId, runId }); }
    }

    const proc = runTurn(
      {
        engine, model, prompt, cwd,
        system: system || undefined,
        allowedTools: agent?.allowedTools,
        custom,
        resume: sess.resume, history: sess.history,
      },
      {
        onDelta: (t) => send({ type: "delta", chatId, runId, text: t }),
        onMeta: (m) => { if (m.sessionId) sess.resume = m.sessionId; },
        onDone: (full) => {
          active.delete(runId);
          sess.history.push({ role: "user", content: prompt }, { role: "assistant", content: full });
          if (sess.history.length > 40) sess.history.splice(0, sess.history.length - 40);
          // Evict oldest mastermind sessions so a long-lived socket can't grow keys forever.
          const keys = Object.keys(sessions);
          if (keys.length > 60) delete sessions[keys[0]];
          if (engine === "codex") sess.resume = "last";
          send({ type: "done", chatId, runId, text: full });
          memory.add({ kind: "chat", title: (agent ? `${agent.name}: ` : "") + prompt.slice(0, 110), text: full, engine, ref: chatId });
          // The Loop (chat is opt-in — off by default to avoid vault noise).
          if (getSettings().loop?.writeChat && full.length > 200) {
            try { persistNote({ type: "chat", title: prompt.slice(0, 80), body: `**Prompt:** ${prompt}\n\n**${agent?.name || engine}:**\n\n${full.slice(0, 6000)}`, agent: agent?.name, engine, ts: Date.now() }); } catch { /* best-effort */ }
          }
        },
        onError: (err) => {
          active.delete(runId);
          send({ type: "error", chatId, runId, error: String(err.message || err).slice(0, 1500) });
        },
      }
    );
    active.set(runId, proc);
  };

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === "stop") {
      if (msg.runId && active.has(msg.runId)) { active.get(msg.runId).kill(); active.delete(msg.runId); }
      else { for (const p of active.values()) p.kill(); active.clear(); }
      return;
    }
    if (msg.type === "chat") {
      startTurn({ ...msg, runId: msg.runId || randomUUID().slice(0, 8), ground: !!msg.ground });
      return;
    }
    if (msg.type === "mastermind") {
      // One prompt, several minds in parallel — each streams into its own lane.
      const panel = Array.isArray(msg.panel) ? msg.panel.slice(0, 6) : [];
      const chatId = `mm_${Date.now()}`;
      for (const p of panel) {
        startTurn({ engine: p.engine, model: p.model, agentId: p.agentId, customId: p.customId, prompt: msg.prompt, chatId, runId: p.runId || randomUUID().slice(0, 8) });
      }
      return;
    }
  });

  ws.on("close", () => { for (const p of active.values()) p.kill(); });
});

function safeName(s) {
  return normalize(String(s)).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
}

// Localhost only — this server has no auth layer and must never face a network.
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Agent OS running → http://localhost:${PORT}`);
});
