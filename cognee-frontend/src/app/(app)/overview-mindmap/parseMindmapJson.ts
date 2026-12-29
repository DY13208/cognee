import type { MindmapImportLink, MindmapImportNode } from "./graphLayout";

export interface ParsedMindmapJson {
  title?: string;
  nodes: MindmapImportNode[];
  links: MindmapImportLink[];
}

const DEFAULT_CLUSTER = "导入图谱";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(record: Record<string, unknown>): string | null {
  // Mindmap editors that nest the label ({ data: { text } }) are read too.
  const data = asRecord(record.data);
  for (const value of [record.name, record.label, record.title, record.text, record.topic, data?.text, data?.name]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function readImportance(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readChildren(record: Record<string, unknown>): unknown[] {
  return Array.isArray(record.children) ? record.children : [];
}

/** Nested trees: each first-level branch becomes a cluster. */
function parseTree(root: Record<string, unknown>): ParsedMindmapJson {
  const nodes: MindmapImportNode[] = [];
  const links: MindmapImportLink[] = [];

  readChildren(root).forEach((branchValue, branchIndex) => {
    const branch = asRecord(branchValue);
    if (!branch) return;
    const cluster = readText(branch) ?? `分支 ${branchIndex + 1}`;
    // Iterative walk, so a very deep map cannot overflow the stack.
    const stack: Array<{ record: Record<string, unknown>; parent: string | null; depth: number }> = [
      { record: branch, parent: null, depth: 1 },
    ];
    while (stack.length > 0) {
      const item = stack.pop();
      if (!item) break;
      let id: string | null = null;
      if (item.depth > 1) {
        id = `t-${nodes.length}`;
        nodes.push({
          id,
          name: readText(item.record) ?? "未命名节点",
          cluster,
          importance: readImportance(item.record.importance, Math.max(0.2, 1 - item.depth * 0.18)),
        });
        if (item.parent) links.push({ source: item.parent, target: id });
      }
      for (const childValue of readChildren(item.record)) {
        const child = asRecord(childValue);
        if (child) stack.push({ record: child, parent: id, depth: item.depth + 1 });
      }
    }
    // A branch with no children still has to show up.
    if (!nodes.some((node) => node.cluster === cluster)) {
      nodes.push({ id: `t-${nodes.length}`, name: cluster, cluster, importance: 0.8 });
    }
  });

  if (nodes.length === 0) throw new Error("JSON 里没有可用节点");
  return { title: readText(root) ?? undefined, nodes, links };
}

export function parseMindmapJson(raw: unknown): ParsedMindmapJson {
  const root = asRecord(raw);
  if (!root) throw new Error("JSON 需要是对象");

  if (Array.isArray(root.brains)) {
    const nodes: MindmapImportNode[] = [];
    const links: MindmapImportLink[] = [];
    for (const brainValue of root.brains) {
      const brain = asRecord(brainValue);
      if (!brain) continue;
      const cluster = readText(brain) ?? "未命名脑库";
      const brainId = String(brain.id ?? cluster);
      nodes.push({ id: brainId, name: cluster, cluster, importance: 0.9 });
      const entities = Array.isArray(brain.entities) ? brain.entities : [];
      for (const entityValue of entities) {
        const entity = typeof entityValue === "string" ? { name: entityValue } : asRecord(entityValue);
        if (!entity) continue;
        const record = entity as Record<string, unknown>;
        const id = String(record.id ?? `${brainId}-${nodes.length}`);
        nodes.push({
          id,
          name: readText(record) ?? "未命名节点",
          cluster,
          importance: readImportance(record.importance, 0.6),
        });
        links.push({ source: brainId, target: id });
      }
    }
    if (nodes.length === 0) throw new Error("JSON 里没有可用节点");
    return { title: readText(root) ?? undefined, nodes, links };
  }

  if (!Array.isArray(root.nodes)) {
    const tree = asRecord(root.root) ?? root;
    if (Array.isArray(tree.children)) return parseTree(tree);
    throw new Error("JSON 需要包含 nodes、brains 或 children");
  }

  const nodes: MindmapImportNode[] = root.nodes.map((value, index) => {
    const record = asRecord(value) ?? {};
    const id = String(record.id ?? `n-${index}`);
    const cluster = [record.cluster, record.group, record.brain].find(
      (item) => (typeof item === "string" && item.trim() !== "") || typeof item === "number",
    );
    return {
      id,
      name: readText(record) ?? id,
      cluster: cluster == null ? DEFAULT_CLUSTER : String(cluster),
      importance: readImportance(record.importance, 0.55),
    };
  });

  const linkValues = Array.isArray(root.links) ? root.links : Array.isArray(root.edges) ? root.edges : [];
  const links: MindmapImportLink[] = [];
  for (const value of linkValues) {
    const record = asRecord(value);
    if (!record) continue;
    const source = record.source ?? record.from;
    const target = record.target ?? record.to;
    if (source == null || target == null) continue;
    links.push({ source: String(source), target: String(target) });
  }

  if (nodes.length === 0) throw new Error("JSON 里没有可用节点");
  return { title: readText(root) ?? undefined, nodes, links };
}
