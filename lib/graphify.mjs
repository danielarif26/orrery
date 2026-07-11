// Graphify reader — searches the user's knowledge graphs (graphify-out/graph.json).
// Small graphs are parsed and cached in memory; graphs over a size cap are
// searched with ripgrep/grep line-scanning so we never load 240MB into the heap.
import { existsSync, statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const PARSE_CAP = 40 * 1024 * 1024; // 40MB — parse fully under this
const CANDIDATES = [
  join(homedir(), "openrouter", "graphify-out", "graph.json"),
  join(homedir(), ".claude", "graphify-out", "graph.json"),
];

const cache = new Map(); // path -> { at, nodes, byId, adj }

export function graphifySources() {
  return CANDIDATES.filter(existsSync).map((path) => {
    const size = statSync(path).size;
    return { path, size, mode: size <= PARSE_CAP ? "parsed" : "scanned" };
  });
}

function load(path) {
  const c = cache.get(path);
  const now = Date.now();
  if (c && now - c.at < 300_000) return c;
  const data = JSON.parse(readFileSync(path, "utf8"));
  const nodes = data.nodes || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map();
  for (const l of data.links || data.edges || []) {
    const a = l.source ?? l.a, b = l.target ?? l.b;
    if (a == null || b == null) continue;
    (adj.get(a) || adj.set(a, []).get(a)).push(b);
    (adj.get(b) || adj.set(b, []).get(b)).push(a);
  }
  const entry = { at: now, nodes, byId, adj };
  cache.set(path, entry);
  return entry;
}

/**
 * Search all graphs for nodes whose label/norm_label matches the query.
 * Returns [{ label, file, community, source, neighbors: [labels] }].
 */
export function graphifySearch(query, limit = 24) {
  const terms = (query.toLowerCase().match(/[a-z0-9][a-z0-9-]{1,}/g) || []);
  if (!terms.length) return [];
  const out = [];
  for (const { path, size, mode } of graphifySources()) {
    if (mode === "parsed") {
      const { nodes, byId, adj } = load(path);
      for (const n of nodes) {
        const label = String(n.label || n.norm_label || n.id || "");
        const hay = label.toLowerCase();
        const score = terms.filter((t) => hay.includes(t)).length;
        if (!score) continue;
        const neighbors = (adj.get(n.id) || []).slice(0, 5).map((id) => byId.get(id)?.label).filter(Boolean);
        out.push({
          label, score,
          file: n.source_file || null,
          community: n.community_name || n.community || null,
          source: path.includes(".claude") ? "claude-config" : "openrouter",
          neighbors,
        });
        if (out.length > limit * 4) break;
      }
    } else {
      // Oversized graph — line-scan for label matches without parsing.
      out.push(...scanGraph(path, terms, limit));
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

function scanGraph(path, terms, limit) {
  const bin = hasRg() ? "rg" : "grep";
  // one pattern: lines containing "label": "...term..." (case-insensitive)
  const pattern = `"label"[^,]*(${terms.map(escapeRe).join("|")})`;
  const args = bin === "rg"
    ? ["-i", "-N", "-m", String(limit * 3), pattern, path]
    : ["-i", "-m", String(limit * 3), "-E", pattern, path];
  let res;
  try { res = spawnSync(bin, args, { maxBuffer: 8 * 1024 * 1024, timeout: 8000 }); }
  catch { return []; }
  const out = [];
  for (const line of String(res.stdout || "").split("\n")) {
    const m = line.match(/"label"\s*:\s*"([^"]+)"/);
    if (!m) continue;
    const label = m[1];
    const fileM = line.match(/"source_file"\s*:\s*"([^"]+)"/);
    const hay = label.toLowerCase();
    const score = terms.filter((t) => hay.includes(t)).length || 1;
    out.push({ label, score, file: fileM ? fileM[1] : null, community: null, source: "openrouter", neighbors: [] });
  }
  return out;
}

let _rg;
function hasRg() {
  if (_rg === undefined) _rg = spawnSync("which", ["rg"]).status === 0;
  return _rg;
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
