// Goal Mode — hand an agent a goal, walk away. Runs in a sandboxed workspace
// directory, loops until the agent declares GOAL_COMPLETE or iterations run out.
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runTurn } from "./engines.mjs";

const COMPLETE_MARKER = "GOAL_COMPLETE";

export class GoalRunner {
  constructor(goalsDir, memory, resolveCustom = () => null, persist = () => null) {
    this.goalsDir = goalsDir;
    this.memory = memory;
    this.resolveCustom = resolveCustom; // (customId) -> {baseUrl, apiKey, model} — never persisted
    this.persist = persist; // (note) -> writes a structured vault note (The Loop)
    this.running = new Map(); // id -> { kill }
    mkdirSync(goalsDir, { recursive: true });
  }

  list() {
    if (!existsSync(this.goalsDir)) return [];
    return readdirSync(this.goalsDir)
      .filter((d) => existsSync(join(this.goalsDir, d, "goal.json")))
      .map((d) => JSON.parse(readFileSync(join(this.goalsDir, d, "goal.json"), "utf8")))
      .sort((a, b) => b.created - a.created);
  }

  get(id) {
    const f = join(this.goalsDir, id, "goal.json");
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  }

  log(id) {
    const f = join(this.goalsDir, id, "run.log");
    return existsSync(f) ? readFileSync(f, "utf8") : "";
  }

  create({ title, task, engine, model, autoApprove, maxIters, allowedTools, customId, cardId }) {
    const id = `g_${Date.now()}_${slug(title)}`;
    const dir = join(this.goalsDir, id);
    mkdirSync(dir, { recursive: true });
    const goal = {
      id, title, task, engine, model: model || "",
      autoApprove: !!autoApprove,
      maxIters: Math.min(Math.max(maxIters || 6, 1), 12),
      status: "running", iteration: 0, created: Date.now(), updated: Date.now(),
      allowedTools: allowedTools || null,
      customId: customId || null, // store the id only — the API key is resolved at spawn, never written to disk
      cardId: cardId || null,
      dir,
    };
    this._save(goal);
    this._loop(goal);
    this.memory.add({ kind: "goal", title: `Goal: ${title}`, text: task, engine, ref: id });
    return goal;
  }

  stop(id) {
    const proc = this.running.get(id);
    if (proc) proc.kill();
    const goal = this.get(id);
    if (goal && goal.status === "running") {
      goal.status = "stopped";
      goal.updated = Date.now();
      this._save(goal);
    }
    return goal;
  }

  _save(goal) {
    writeFileSync(join(goal.dir, "goal.json"), JSON.stringify(goal, null, 2));
  }

  _append(goal, text) {
    appendFileSync(join(goal.dir, "run.log"), text);
  }

  _loop(goal) {
    goal.iteration += 1;
    goal.updated = Date.now();
    this._save(goal);
    this._append(goal, `\n\n━━━ Iteration ${goal.iteration}/${goal.maxIters} · ${new Date().toISOString()} ━━━\n`);

    const prompt = goal.iteration === 1
      ? `You are running in Goal Mode inside a sandboxed workspace directory. Work autonomously.\n\nGOAL: ${goal.task}\n\nCreate all files inside the current working directory. If the goal produces a web page or app, name the entry file index.html so it can be previewed. When — and only when — the goal is fully complete, print the exact marker ${COMPLETE_MARKER} on its own line at the end of your reply.`
      : `Continue working on the goal: ${goal.task}\n\nReview what already exists in the current working directory, fix problems, and finish the remaining work. When fully complete, print ${COMPLETE_MARKER} on its own line.`;

    const proc = runTurn(
      {
        engine: goal.engine, model: goal.model, prompt, cwd: goal.dir,
        autoApprove: goal.autoApprove,
        allowedTools: goal.allowedTools,
        custom: goal.customId ? this.resolveCustom(goal.customId) : null,
        resume: goal.iteration > 1 && goal.engine === "codex" ? "last" : (goal.iteration > 1 ? goal.sessionId : null),
      },
      {
        onDelta: (t) => this._append(goal, t),
        onMeta: (m) => { if (m.sessionId) { goal.sessionId = m.sessionId; this._save(goal); } },
        onDone: (full) => {
          this.running.delete(goal.id);
          const current = this.get(goal.id);
          if (current?.status === "stopped") return;
          if (full.includes(COMPLETE_MARKER)) {
            goal.status = "completed";
            goal.updated = Date.now();
            this._save(goal);
            this._append(goal, `\n\n✓ Goal completed after ${goal.iteration} iteration(s).\n`);
            this.memory.add({ kind: "build", title: `Build: ${goal.title}`, text: full.slice(-1500), engine: goal.engine, ref: goal.id });
            // The Loop: persist the outcome to the vault so it compounds.
            try { this.persist({ type: "build", title: goal.title, body: full.slice(-4000), engine: goal.engine, ts: Date.now() }); } catch { /* vault write is best-effort */ }
          } else if (goal.iteration >= goal.maxIters) {
            goal.status = "exhausted";
            goal.updated = Date.now();
            this._save(goal);
            this._append(goal, `\n\n⚠ Iteration budget exhausted without ${COMPLETE_MARKER}.\n`);
          } else {
            this._loop(goal);
          }
        },
        onError: (err) => {
          this.running.delete(goal.id);
          // A user Stop sends SIGTERM which surfaces as onError — don't clobber "stopped".
          if (this.get(goal.id)?.status === "stopped") return;
          goal.status = "failed";
          goal.error = String(err.message || err).slice(0, 2000);
          goal.updated = Date.now();
          this._save(goal);
          this._append(goal, `\n\n✗ Error: ${goal.error}\n`);
        },
      }
    );
    this.running.set(goal.id, proc);
  }
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "goal";
}
