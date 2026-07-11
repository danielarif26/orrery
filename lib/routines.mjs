// Routines — scheduled agent runs ("set it to run every N hours, watch it fire").
// Each routine launches a Goal Mode run on its interval; output lands in the
// workspace and memory like any other goal.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class Routines {
  constructor(file, goals, agents) {
    this.file = file;
    this.goals = goals;
    this.agents = agents;
    mkdirSync(dirname(file), { recursive: true });
    this.items = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    this.timer = setInterval(() => this.tick(), 60_000);
  }

  list() { return this.items; }

  upsert(r) {
    if (!r.title || !r.task || !r.everyHours) throw new Error("title, task, everyHours required");
    const item = {
      id: r.id || `r_${Date.now()}`,
      title: String(r.title).slice(0, 120),
      task: String(r.task).slice(0, 4000),
      agentId: r.agentId || null,
      engine: r.engine || "claude",
      model: r.model || "",
      everyHours: Math.min(Math.max(Number(r.everyHours), 0.25), 168),
      enabled: r.enabled !== false,
      autoApprove: !!r.autoApprove,
      lastRun: r.lastRun || 0,
    };
    const i = this.items.findIndex((x) => x.id === item.id);
    if (i >= 0) this.items[i] = item; else this.items.push(item);
    this._save();
    return item;
  }

  remove(id) {
    this.items = this.items.filter((x) => x.id !== id);
    this._save();
  }

  runNow(id) {
    const r = this.items.find((x) => x.id === id);
    if (!r) return null;
    return this._fire(r);
  }

  tick() {
    const now = Date.now();
    for (const r of this.items) {
      if (!r.enabled) continue;
      if (now - r.lastRun < r.everyHours * 3600_000) continue;
      try { this._fire(r); }
      catch (e) { console.error(`routine ${r.id} failed:`, e.message); } // one bad routine must not kill the timer
    }
  }

  _fire(r) {
    const agent = r.agentId ? this.agents.get(r.agentId) : null;
    const goal = this.goals.create({
      title: `⏱ ${r.title} · ${new Date().toISOString().slice(0, 16)}`,
      task: agent ? `${agent.system}\n\n---\n\n${r.task}` : r.task,
      engine: agent?.engine || r.engine,
      model: agent?.model ?? r.model,
      autoApprove: r.autoApprove,
      maxIters: 3,
      allowedTools: agent?.allowedTools,
    });
    r.lastRun = Date.now(); // only mark as run once create() succeeded
    this._save();
    return goal;
  }

  _save() { writeFileSync(this.file, JSON.stringify(this.items, null, 2)); }
}
