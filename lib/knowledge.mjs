// Knowledge retriever — merges the Obsidian vault and graphify graphs into a
// single "context pack" that grounds any agent's answer in the user's own data.
import { vaultSearch, readNote } from "./vault.mjs";
import { graphifySearch } from "./graphify.mjs";

/**
 * Retrieve relevant context for a query.
 * Returns { vault: [...], graph: [...] }.
 */
export function retrieve(vaultPath, query, { vaultN = 5, graphN = 12 } = {}) {
  const vault = vaultSearch(vaultPath, query, vaultN).map((h) => ({
    title: h.title, path: h.path, snippet: h.snippet,
  }));
  const graph = graphifySearch(query, graphN).map((g) => ({
    label: g.label, file: g.file, community: g.community, neighbors: g.neighbors,
  }));
  return { vault, graph };
}

/**
 * Build a plain-text context block to prepend to an agent prompt.
 * Includes short excerpts from the top vault notes plus graph entities.
 */
export function contextPack(vaultPath, query, opts = {}) {
  const { vault, graph } = retrieve(vaultPath, query, opts);
  if (!vault.length && !graph.length) return "";
  const parts = ["# Grounding context from the user's own knowledge base", ""];

  if (vault.length) {
    parts.push("## Relevant notes (Obsidian vault)");
    for (const v of vault) {
      const body = readNote(vaultPath, v.path);
      const excerpt = body ? body.replace(/^---[\s\S]*?---/, "").trim().slice(0, 700) : v.snippet;
      parts.push(`### ${v.title}\n${excerpt}\n`);
    }
  }
  if (graph.length) {
    parts.push("## Related entities (knowledge graph)");
    for (const g of graph.slice(0, 10)) {
      const nb = g.neighbors?.length ? ` — linked to: ${g.neighbors.join(", ")}` : "";
      parts.push(`- **${g.label}**${g.community ? ` (${g.community})` : ""}${nb}`);
    }
    parts.push("");
  }
  parts.push("---", "Use the context above when it is relevant. If it does not answer the question, say so and answer from general knowledge.", "");
  return parts.join("\n").slice(0, 9000);
}
