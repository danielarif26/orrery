// Obsidian vault reader — turns a vault of markdown notes into the star map:
// every note a star, every wikilink a constellation line, recency = glow.
import { readdirSync, statSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { join, basename, resolve, sep } from "node:path";

const SKIP_DIRS = new Set([".obsidian", ".git", "node_modules", ".trash", "graphify-out", "Graph Imports"]);
const MAX_NOTES = 1200;

let cache = { at: 0, data: null, vaultPath: null };

export function vaultGraph(vaultPath) {
  if (!vaultPath || !existsSync(vaultPath)) return { notes: 0, links: 0, nodes: [], edges: [], vault: null };
  const now = Date.now();
  if (cache.data && cache.vaultPath === vaultPath && now - cache.at < 60_000) return cache.data;

  const files = [];
  walk(vaultPath, files, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  const picked = files.slice(0, MAX_NOTES);

  const byName = new Map(); // note title (lowercase) -> node index
  const nodes = picked.map((f, i) => {
    const title = basename(f.path, ".md");
    byName.set(title.toLowerCase(), i);
    return {
      id: `v${i}`,
      title,
      path: f.path.slice(vaultPath.length + 1),
      mtime: f.mtime,
      size: f.size,
      folder: f.path.slice(vaultPath.length + 1).split("/").slice(0, -1).join("/") || "root",
    };
  });

  const edges = [];
  const seen = new Set();
  picked.forEach((f, i) => {
    let text;
    try { text = readFileSync(f.path, "utf8"); } catch { return; }
    for (const m of text.matchAll(/\[\[([^\]|#\n]+)/g)) {
      const target = m[1].trim().toLowerCase();
      const j = byName.get(target);
      if (j !== undefined && j !== i) {
        const key = i < j ? `${i}-${j}` : `${j}-${i}`;
        if (!seen.has(key)) { seen.add(key); edges.push({ a: `v${i}`, b: `v${j}` }); }
      }
    }
  });

  const data = { notes: nodes.length, links: edges.length, nodes, edges, vault: vaultPath };
  cache = { at: now, data, vaultPath };
  return data;
}

// Full-text search across notes (ripgrep if available, else bounded walk).
export function vaultSearch(vaultPath, query, limit = 20) {
  if (!vaultPath || !existsSync(vaultPath)) return [];
  const terms = (query.toLowerCase().match(/[a-z0-9][a-z0-9-]{1,}/g) || []);
  if (!terms.length) return [];
  const files = [];
  walk(vaultPath, files, 0);
  const scored = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(f.path, "utf8"); } catch { continue; }
    const hay = text.toLowerCase();
    const title = basename(f.path, ".md");
    const titleHay = title.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (titleHay.includes(t)) score += 3;
      if (hay.includes(t)) score += 1;
    }
    if (!score) continue;
    // pull a snippet around the first hit
    const idx = hay.indexOf(terms.find((t) => hay.includes(t)));
    const snippet = text.slice(Math.max(0, idx - 80), idx + 220).replace(/\s+/g, " ").trim();
    scored.push({ title, path: f.path.slice(vaultPath.length + 1), score, mtime: f.mtime, snippet });
  }
  return scored.sort((a, b) => b.score - a.score || b.mtime - a.mtime).slice(0, limit);
}

export function readNote(vaultPath, relPath) {
  // Contain to the vault: resolve, compare against base + separator (a bare
  // prefix test would let a sibling like ObsidianMind-secret/ through), and
  // realpath to defeat a symlink planted inside the vault pointing elsewhere.
  const base = resolve(vaultPath);
  const full = resolve(base, relPath);
  if (full !== base && !full.startsWith(base + sep)) return null;
  if (!full.endsWith(".md") || !existsSync(full)) return null;
  try {
    const real = realpathSync(full);
    if (real !== base && !real.startsWith(base + sep)) return null;
    return readFileSync(real, "utf8").slice(0, 20_000);
  } catch { return null; }
}

function walk(dir, out, depth) {
  // No file-count early-out: capping raw traversal order would drop recent notes
  // that live in later-walked folders before mtime sorting ever sees them.
  if (depth > 8) return;
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out, depth + 1);
    else if (name.endsWith(".md")) out.push({ path: full, mtime: st.mtimeMs, size: st.size });
  }
}
