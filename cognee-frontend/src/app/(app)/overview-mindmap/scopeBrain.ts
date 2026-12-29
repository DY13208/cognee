import type { BusinessGraphLink, BusinessGraphNode } from "@/modules/business/types";

interface BrainGraph {
  nodes: BusinessGraphNode[];
  links: BusinessGraphLink[];
}

function isDocument(node: BusinessGraphNode): boolean {
  return node.stage === "document" || /Document$/.test(String(node.type ?? ""));
}

/**
 * With ENABLE_BACKEND_ACCESS_CONTROL=false all brains live in one graph, and the backend answers every
 * brain with all of it. A document can only belong to one brain, so seeing it twice gives that away.
 */
export function sharesOneGraph(graphs: Array<BrainGraph | undefined>): boolean {
  const seen = new Set<string>();
  for (const graph of graphs) {
    for (const node of graph?.nodes ?? []) {
      if (!isDocument(node)) continue;
      if (seen.has(node.id)) return true;
      seen.add(node.id);
    }
  }
  return false;
}

/** The part of a shared graph that comes from the given documents: their chunks and what those contain. */
export function scopeToDocuments(graph: BrainGraph, documentIds: Iterable<string>): BrainGraph {
  const documents = new Set(documentIds);
  const foreign = new Set<string>();
  const kept = new Set<string>();
  const chunks = new Set<string>();
  for (const node of graph.nodes) {
    if (documents.has(node.id)) kept.add(node.id);
    else if (isDocument(node)) foreign.add(node.id);
    if (documents.has(String(node.document_id ?? ""))) chunks.add(node.id);
  }
  for (const link of graph.links) {
    if (link.relation === "is_part_of" && documents.has(link.target)) chunks.add(link.source);
  }
  for (const id of chunks) kept.add(id);
  for (const link of graph.links) {
    if (chunks.has(link.source) && !foreign.has(link.target)) kept.add(link.target);
    if (chunks.has(link.target) && !foreign.has(link.source)) kept.add(link.source);
  }
  return {
    nodes: graph.nodes.filter((node) => kept.has(node.id)),
    links: graph.links.filter((link) => kept.has(link.source) && kept.has(link.target)),
  };
}
