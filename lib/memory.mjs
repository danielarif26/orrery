// Memory system — append-only JSONL event log + keyword graph for the galaxy view.
import { appendFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const STOP = new Set(("the a an and or but if then else for of to in on at by is are was were be been i you it this that with as from we our your they he she not no yes do does did done can could will would should just really very make made get got use used using new one two also more most some any all what which who how when where why".split(" ")));

export class Memory {
  constructor(file) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.events = [];
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { this.events.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
      }
    }
  }

  add(ev) {
    const record = {
      id: ev.id || `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ts: Date.now(),
      kind: ev.kind, // chat | goal | build | workflow
      title: (ev.title || "").slice(0, 140),
      text: (ev.text || "").slice(0, 4000),
      engine: ev.engine || null,
      ref: ev.ref || null, // e.g. chat session id, goal id, build path
    };
    this.events.push(record);
    appendFileSync(this.file, JSON.stringify(record) + "\n");
    return record;
  }

  search(q, limit = 30) {
    const terms = tokenize(q);
    if (!terms.length) return this.events.slice(-limit).reverse();
    return this.events
      .map((e) => {
        const hay = tokenize(e.title + " " + e.text);
        const score = terms.filter((t) => hay.includes(t)).length;
        return { e, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || b.e.ts - a.e.ts)
      .slice(0, limit)
      .map((r) => r.e);
  }

  // Nodes + edges for the galaxy: edge when two events share >=2 keywords,
  // plus chain edges between events of the same session/goal.
  graph(maxNodes = 120) {
    const events = this.events.slice(-maxNodes);
    const kw = events.map((e) => topKeywords(e.title + " " + e.text, 8));
    const nodes = events.map((e, i) => ({
      id: e.id, kind: e.kind, title: e.title || e.kind, ts: e.ts,
      engine: e.engine, ref: e.ref, keywords: kw[i],
    }));
    const edges = [];
    for (let i = 0; i < events.length; i++) {
      for (let j = i + 1; j < events.length; j++) {
        if (events[i].ref && events[i].ref === events[j].ref) {
          edges.push({ a: events[i].id, b: events[j].id, w: 2 });
          continue;
        }
        const shared = kw[i].filter((k) => kw[j].includes(k)).length;
        if (shared >= 2) edges.push({ a: events[i].id, b: events[j].id, w: shared });
      }
    }
    return { nodes, edges };
  }
}

function tokenize(s) {
  return (s.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []).filter((w) => !STOP.has(w));
}

function topKeywords(s, n) {
  const counts = {};
  for (const w of tokenize(s)) counts[w] = (counts[w] || 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}
