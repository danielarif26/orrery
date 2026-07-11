// The Loop — auto write-back. Every agent output is persisted into the vault
// as a structured markdown note (frontmatter + tags + wikilinks), so the next
// session starts smarter. This is the compounding half of the memory system:
// grounding reads the vault, the loop writes to it.
import { mkdirSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const STOP = new Set("the a an and or but if then for of to in on at by is are was were be i you it this that with as from we our your they not do can will would should just really very make get use one two also more most some any all what which who how when where why".split(" "));

// type -> subfolder under <vault>/<root>/
const FOLDERS = { build: "builds", goal: "goals", chat: "chats", research: "research", sop: "skills", journal: "journal", delivery: "deliveries" };

export function writeBack(vaultPath, root, note) {
  if (!vaultPath || !existsSync(vaultPath)) return null;
  const type = FOLDERS[note.type] ? note.type : "chats";
  const dir = join(vaultPath, root, FOLDERS[type]);
  mkdirSync(dir, { recursive: true });

  const date = note.date || isoDate(note.ts);
  const slug = slugify(note.title) || "note";
  const file = join(dir, `${date}-${slug}.md`);

  const body = note.body || "";
  const tags = uniq([type, "agent-os", ...(note.tags || []), ...topKeywords(`${note.title} ${body}`, 4)]).slice(0, 10);
  const links = wikilinks(body, note.title);
  const fm = [
    "---",
    `title: ${yaml(note.title)}`,
    `date: ${date}`,
    `type: ${type}`,
    note.agent ? `agent: ${yaml(note.agent)}` : null,
    note.engine ? `engine: ${note.engine}` : null,
    `source: agent-os`,
    `tags: [${tags.join(", ")}]`,
    "---",
  ].filter(Boolean).join("\n");

  const doc = [
    fm, "",
    `# ${note.title}`, "",
    body,
    links.length ? `\n\n**Related:** ${links.join(" · ")}` : "",
  ].join("\n");

  writeFileSync(file, doc);
  return file.slice(vaultPath.length + 1);
}

// Daily journal — one dated section per call, appended to a monthly note.
export function journalAppend(vaultPath, root, text, ts = Date.now()) {
  if (!vaultPath || !existsSync(vaultPath)) return null;
  const dir = join(vaultPath, root, "journal");
  mkdirSync(dir, { recursive: true });
  const now = isoDate(ts);
  const file = join(dir, `${now.slice(0, 7)}.md`);
  if (!existsSync(file)) writeFileSync(file, `---\ntitle: Journal ${now.slice(0, 7)}\ntype: journal\ntags: [journal, agent-os]\n---\n`);
  appendFileSync(file, `\n- **${now}** ${String(text).replace(/\n+/g, " ").slice(0, 500)}`);
  return file.slice(vaultPath.length + 1);
}

function isoDate(ts) {
  // Local calendar date (not UTC) — a note made at 00:30 in France must file
  // under today, not yesterday. toISOString() is UTC, so shift by the offset.
  const d = ts ? new Date(ts) : new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function slugify(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50); }
function yaml(s) { return `"${String(s || "").replace(/"/g, "'").slice(0, 200)}"`; }
function uniq(a) { return [...new Set(a.filter(Boolean))]; }
function tokenize(s) { return (String(s).toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []).filter((w) => !STOP.has(w)); }
function topKeywords(s, n) {
  const c = {};
  for (const w of tokenize(s)) c[w] = (c[w] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}
// Turn prominent capitalized phrases into [[wikilinks]] so notes join the graph.
function wikilinks(body, title) {
  const found = new Set();
  for (const m of String(body).matchAll(/\b([A-Z][A-Za-z0-9]+(?: [A-Z][A-Za-z0-9]+){0,2})\b/g)) {
    const p = m[1];
    if (p.length > 3 && p !== title && !/^(The|This|That|You|Your|And|But|For)/.test(p)) found.add(p);
    if (found.size >= 6) break;
  }
  return [...found].map((p) => `[[${p}]]`);
}
