// Engine drivers — each speaks to an agent backend and streams text deltas.
// Auth model: no API keys handled here. `claude` uses the local Claude Code
// login, `codex` uses ChatGPT OAuth (~/.codex/auth.json), `ollama` is local.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import http from "node:http";

const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434";

export const TIERS = {
  sol: {
    label: "Sol",
    tagline: "Flagship — deepest reasoning",
    engine: "claude",
    model: "opus",
    color: "#FFB454",
  },
  terra: {
    label: "Terra",
    tagline: "Everyday driver — ChatGPT OAuth, no API key",
    engine: "codex",
    model: "",
    color: "#4FD6BE",
  },
  luna: {
    label: "Luna",
    tagline: "Fast + free — runs locally",
    engine: "ollama",
    model: "qwen2.5:7b-instruct",
    color: "#B497FF",
  },
};

export function detectEngines(cb) {
  const result = { claude: false, codex: false, ollama: false, ollamaModels: [] };
  let pending = 3;
  const done = () => { if (--pending === 0) cb(result); };

  for (const bin of ["claude", "codex"]) {
    const p = spawn("which", [bin]);
    p.on("close", (code) => { result[bin] = code === 0; done(); });
    p.on("error", () => done());
  }

  http.get(`${OLLAMA_URL}/api/tags`, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      try {
        result.ollama = true;
        result.ollamaModels = (JSON.parse(body).models || []).map((m) => m.name);
        lastOllamaModels = result.ollamaModels; // cache for empty-model fallback
      } catch { /* ollama answered garbage — leave as not detected */ }
      done();
    });
  }).on("error", done);
}

/**
 * Run a single chat turn against an engine.
 * opts: { engine, model, prompt, system, cwd, resume, history, autoApprove,
 *         allowedTools, custom: {baseUrl, apiKey, model} }
 * handlers: { onDelta(text), onMeta(obj), onDone(fullText), onError(err) }
 * Returns { kill() }.
 */
// Cap concurrent agent processes so a burst of chats/goals can't exhaust the box.
const MAX_CONCURRENT = Number(process.env.AGENTOS_MAX_CONCURRENT) || 6;
let activeCount = 0;
const waitQueue = [];
let lastOllamaModels = []; // most recent detected models, for empty-model fallback

export function runTurn(opts, handlers) {
  const dispatch = () => {
    mkdirSync(opts.cwd, { recursive: true });
    if (opts.engine === "claude") return runClaude(opts, handlers);
    if (opts.engine === "codex") return runCodex(opts, handlers);
    if (opts.engine === "ollama") return runOllama(opts, handlers);
    if (opts.engine === "custom") return runOpenAICompat(opts, handlers);
    handlers.onError(new Error(`Unknown engine: ${opts.engine}`));
    return { kill() {} };
  };

  // Wrap terminal handlers so each finish frees a slot and drains the queue.
  let settled = false;
  const release = () => {
    if (settled) return;
    settled = true;
    activeCount--;
    const next = waitQueue.shift();
    if (next) next();
  };
  const origDone = handlers.onDone, origErr = handlers.onError;
  handlers.onDone = (f) => { release(); origDone?.(f); };
  handlers.onError = (e) => { release(); origErr?.(e); };

  const job = { proc: null, cancelled: false };
  const start = () => {
    if (job.cancelled) { release(); return; }
    activeCount++;
    job.proc = dispatch();
  };

  if (activeCount < MAX_CONCURRENT) start();
  else waitQueue.push(start);

  return {
    kill: () => {
      if (job.proc) job.proc.kill();
      else { job.cancelled = true; const i = waitQueue.indexOf(start); if (i >= 0) waitQueue.splice(i, 1); }
    },
  };
}

function lineSplitter(onLine) {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  };
}

// ---------------------------------------------------------------- claude ---
function runClaude(opts, handlers) {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (opts.model) args.push("--model", safeModel(opts.model));
  if (opts.resume) args.push("--resume", opts.resume);
  if (opts.system) args.push("--append-system-prompt", opts.system);
  if (opts.allowedTools) args.push("--allowedTools", opts.allowedTools);
  if (opts.autoApprove) args.push("--dangerously-skip-permissions");
  // `--` terminates option parsing: a prompt starting with "-" can't be read as a flag.
  args.push("--", opts.prompt);

  // Sanitize env so a nested claude uses the user's own login, not whatever
  // harness/proxy spawned this server (e.g. ANTHROPIC_BASE_URL breaks auth).
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "CLAUDECODE" || key === "ANTHROPIC_BASE_URL" || key.startsWith("CLAUDE_CODE_") || key.startsWith("CLAUDE_AGENT_")) delete env[key];
  }
  const p = spawn("claude", args, { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"] });

  let full = "";
  let errBuf = "";
  p.stdout.on("data", lineSplitter((line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === "system" && ev.subtype === "init" && ev.session_id) {
      handlers.onMeta({ sessionId: ev.session_id, model: ev.model });
    } else if (ev.type === "stream_event") {
      const d = ev.event?.delta;
      if (d?.type === "text_delta" && d.text) { full += d.text; handlers.onDelta(d.text); }
    } else if (ev.type === "assistant" && !full) {
      for (const block of ev.message?.content || []) {
        if (block.type === "text" && block.text) { full += block.text; handlers.onDelta(block.text); }
      }
    } else if (ev.type === "result") {
      if (!full && ev.result) { full = ev.result; handlers.onDelta(ev.result); }
    }
  }));
  p.stderr.on("data", (c) => (errBuf += c));
  p.on("close", (code) => {
    // Claude prints auth failures as normal output (exit 0), so a Goal loop
    // would otherwise retry an unrecoverable error N times. Detect and hard-fail.
    const authFail = /not logged in|please run \/login|invalid api key|authentication_error|401|403|credit balance/i.test(full || errBuf);
    if (authFail) {
      handlers.onError(new Error(`Claude not authenticated: ${(full || errBuf).trim().slice(0, 200)}\nLaunch the server from your own terminal (keychain login) or pick another engine.`));
      return;
    }
    if (code === 0 || full) handlers.onDone(full);
    else handlers.onError(new Error(errBuf.trim() || `claude exited ${code}`));
  });
  p.on("error", (e) => handlers.onError(e));
  return { kill: () => p.kill("SIGTERM") };
}

// ----------------------------------------------------------------- codex ---
function runCodex(opts, handlers) {
  const args = ["exec", "--json", "--skip-git-repo-check", "-C", opts.cwd];
  if (opts.model) args.push("-m", safeModel(opts.model));
  if (opts.autoApprove) args.push("--full-auto"); // sandboxed workspace-write
  if (opts.resume) args.splice(1, 0, "resume", "--last"); // codex exec resume --last
  const promptText = opts.system ? `${opts.system}\n\n---\n\n${opts.prompt}` : opts.prompt;
  args.push("--", promptText);

  const env = { ...process.env };
  delete env.ANTHROPIC_BASE_URL; // don't leak the harness proxy into codex
  const p = spawn("codex", args, { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let full = "";
  let errBuf = "";
  let lastApiError = "";
  const handleEvent = (ev) => {
    // Tolerate both event shapes across codex versions.
    const msg = ev.msg || ev;
    const type = msg.type || "";
    if (type === "agent_message_delta" && msg.delta) { full += msg.delta; handlers.onDelta(msg.delta); }
    else if (type === "agent_message" && msg.message) {
      if (!full) { full = msg.message; handlers.onDelta(msg.message); }
    } else if ((type === "item.completed" || type === "item_completed")) {
      const item = msg.item || ev.item;
      if (item?.type === "agent_message" && item.text && !full) { full = item.text; handlers.onDelta(item.text); }
    } else if (type === "session_configured" || type === "session.created" || type === "thread.started") {
      handlers.onMeta({ sessionId: msg.session_id || msg.thread_id || msg.id });
    } else if (type === "error" && msg.message) {
      lastApiError = msg.message;
      // Hard auth/billing failures never recover — kill instead of retrying for minutes.
      if (/401|402|403|deactivated|unauthorized/i.test(msg.message)) {
        p.kill("SIGTERM");
        handlers.onError(new Error(`Codex auth/billing error: ${msg.message.slice(0, 400)}\nTip: switch engine (Claude or a free Ollama model) from the dropdown.`));
        handlers.onError = () => {}; handlers.onDone = () => {};
      }
    } else if (type === "turn.failed") {
      handlers.onError(new Error(msg.error?.message || lastApiError || "codex turn failed"));
      handlers.onError = () => {}; handlers.onDone = () => {};
    }
  };
  const split = lineSplitter((line) => {
    try { handleEvent(JSON.parse(line)); }
    catch { /* non-JSON progress line — ignore */ }
  });
  p.stdout.on("data", split);
  p.stderr.on("data", (c) => (errBuf += c));
  p.on("close", (code) => {
    if (full) handlers.onDone(full);
    else if (code === 0) handlers.onDone(full);
    else handlers.onError(new Error(lastApiError || lastLines(errBuf) || `codex exited ${code}`));
  });
  p.on("error", (e) => handlers.onError(e)); // wrapper so the auth-kill null-out applies here too
  return { kill: () => p.kill("SIGTERM") };
}

// Model ids are simple slugs; reject anything that could be read as a flag/path.
function safeModel(m) {
  const s = String(m);
  return /^[A-Za-z0-9._:\/-]{1,120}$/.test(s) && !s.startsWith("-") ? s : "";
}

function lastLines(s, n = 5) {
  return s.trim().split("\n").slice(-n).join("\n");
}

// ------------------------------------------------- custom OpenAI-compat ---
// Any third-party API the user provides: OpenRouter, GLM, Kimi, MiniMax,
// Groq, Nvidia, local vLLM — anything speaking /chat/completions SSE.
function runOpenAICompat(opts, handlers) {
  const { baseUrl, apiKey, model } = opts.custom || {};
  if (!baseUrl) { handlers.onError(new Error("Custom engine has no baseUrl configured")); return { kill() {} }; }
  const messages = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  messages.push(...(opts.history || []), { role: "user", content: opts.prompt });

  const ctrl = new AbortController();
  let full = "";
  (async () => {
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model: model || opts.model, messages, stream: true }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new Error(`API ${res.status}: ${body}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            const ev = JSON.parse(payload);
            const t = ev.choices?.[0]?.delta?.content || ev.choices?.[0]?.message?.content || "";
            if (t) { full += t; handlers.onDelta(t); }
          } catch { /* partial SSE line */ }
        }
      }
      handlers.onDone(full);
    } catch (e) {
      if (e.name !== "AbortError") handlers.onError(e);
    }
  })();
  return { kill: () => ctrl.abort() };
}

// ---------------------------------------------------------------- ollama ---
function runOllama(opts, handlers) {
  // Empty model → first installed model, so agents shipped with model:"" work
  // on any machine regardless of which models the user has pulled.
  const model = opts.model || lastOllamaModels[0] || "llama3.2";
  const messages = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  messages.push(...(opts.history || []), { role: "user", content: opts.prompt });
  const body = JSON.stringify({ model, messages, stream: true });
  let full = "";
  let finished = false;
  const finish = () => { if (!finished) { finished = true; handlers.onDone(full); } };
  let errText = "";
  const req = http.request(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
  }, (res) => {
    const bad = res.statusCode >= 400; // e.g. 404 model-not-found returns an error JSON with no `done`
    res.on("data", lineSplitter((line) => {
      if (bad) { errText += line; return; }
      try {
        const ev = JSON.parse(line);
        if (ev.error) { errText += ev.error; return; }
        const t = ev.message?.content;
        if (t) { full += t; handlers.onDelta(t); }
        if (ev.done) finish();
      } catch { /* partial line */ }
    }));
    // Always resolve on end: without this a model-not-found error hangs the turn (and any goal) forever.
    res.on("end", () => {
      if (bad || (!full && errText)) handlers.onError(new Error(`Ollama: ${(errText || "empty response").slice(0, 300)}`));
      else finish();
    });
    res.on("error", (e) => { if (!finished) { finished = true; handlers.onError(e); } });
  });
  req.on("error", (e) => { if (!finished) { finished = true; handlers.onError(new Error(`Ollama unreachable: ${e.message}`)); } });
  req.write(body);
  req.end();
  return { kill: () => req.destroy() };
}
