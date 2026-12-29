import type { Dataset } from "@/ui/layout/FilterContext";
import type { SessionRow } from "@/modules/sessions/getSessions";
import type { PipelineRun } from "@/ui/elements/AgentActivityTerminal";
import type { BrainsPayload, BusinessGraphNode } from "@/modules/business/types";
import seed from "./seedBrains.json";

export interface OverviewEntity {
  id: string;
  name: string;
  brainId: string;
  importance: number;
  /** Class name from the graph, e.g. Entity, Goal, DocumentChunk. */
  type?: string;
  /** What the extraction filed an entity under, e.g. department, brand, person. */
  category?: string;
  /** Description or original text stored with the node. */
  text?: string;
}

export interface OverviewBrain {
  id: string;
  name: string;
  entityCount: number;
  relationCount: number;
  documentCount: number;
  entities: OverviewEntity[];
  /** Every named node of the brain, used by the 3D graph. `entities` is only the top few. */
  members: OverviewEntity[];
  links: OverviewLink[];
}

export interface OverviewLink {
  source: string;
  target: string;
  relation?: string;
}

export interface OverviewFeedItem {
  id: string;
  kind: "build" | "read" | "check" | "qa";
  text: string;
}

export interface OverviewAgent {
  id: string;
  name: string;
  live: boolean;
}

export interface OverviewModel {
  sample: boolean;
  brains: OverviewBrain[];
  entities: OverviewEntity[];
  brainCount: number;
  entityCount: number;
  relationCount: number;
  sessionCount: number;
  reviewCount: number;
  liveSessions: number;
  feed: OverviewFeedItem[];
  agents: OverviewAgent[];
}

/**
 * Shown while the workspace has no brain yet. scripts/seed_overview_brains.mjs writes the same
 * content into a real backend, so the page looks alike before and after.
 */
const SAMPLE_BRAINS: OverviewBrain[] = seed.brains.map((brain) => {
  const brainId = `sample-${brain.id}`;
  const members = brain.entries.map((entry, index) => ({
    id: `${brainId}/${entry.name}`,
    name: entry.name,
    brainId,
    importance: Number((0.94 - index * 0.05).toFixed(2)),
    type: "Entity",
    text: entry.text,
  }));
  const links = brain.links.map(([source, target, relation]) => ({
    source: `${brainId}/${source}`,
    target: `${brainId}/${target}`,
    relation,
  }));
  return {
    id: brainId,
    name: brain.name,
    entityCount: members.length,
    relationCount: links.length,
    documentCount: 1,
    entities: members.slice(0, 8),
    members,
    links,
  };
});

function isEntity(node: BusinessGraphNode): boolean {
  const stage = String(node.stage || node.type || "").toLowerCase();
  return stage === "entity" || stage === "type" || (!stage && !!node.name);
}

/** Bookkeeping of the graph store, not knowledge. */
const INTERNAL_TYPES = new Set(["NodeSet", "EntityType", "GlobalContextSummary"]);
const MAX_NAME = 36;

/** Chunks and summaries carry their whole text as a name; show its first line instead. */
function displayName(node: BusinessGraphNode): string {
  const name = nodeName(node);
  if (name.length <= MAX_NAME) return name;
  const line = (nodeText(node) ?? name).split("\n")[0].trim();
  return line.length <= MAX_NAME ? line : `${line.slice(0, MAX_NAME - 1)}…`;
}

function namedMembers(nodes: BusinessGraphNode[], links: OverviewLink[], brainId: string): OverviewEntity[] {
  const categories = new Map(nodes.filter((node) => node.type === "EntityType").map((node) => [node.id, nodeName(node)]));
  const categoryOf = new Map(links.flatMap((link) => {
    const category = link.relation === "is_a" ? categories.get(link.target) : undefined;
    return category ? [[link.source, category] as const] : [];
  }));
  return nodes
    // Some records were stored with the word None for a missing name.
    .filter((node) => !node.is_unnamed && !INTERNAL_TYPES.has(String(node.type)) && !["", "None"].includes(String(node.name || "").trim()))
    .map((node) => ({
      id: node.id,
      name: displayName(node),
      brainId,
      importance: Number(node.importance ?? 0),
      type: node.type,
      category: categoryOf.get(node.id),
      text: nodeText(node),
    }));
}

/** The first field that says more than the name does. */
function nodeText(node: BusinessGraphNode): string | undefined {
  for (const key of ["description", "text", "summary", "content"]) {
    const value = node[key];
    if (typeof value !== "string") continue;
    // Line breaks separate headings from sentences, so they stay; Markdown marks go.
    const text = value.replace(/[^\S\n]+/g, " ").replace(/^ ?#+ */gm, "").replace(/\s*\n\s*/g, "\n").trim();
    if (text && text !== String(node.name || "").trim()) return text.slice(0, 1200);
  }
  return undefined;
}

function isDocument(node: BusinessGraphNode): boolean {
  const stage = String(node.stage || node.type || "").toLowerCase();
  return stage === "document" || stage === "chunk" || stage === "summary";
}

function nodeName(node: BusinessGraphNode): string {
  const name = String(node.name || "").trim();
  return name || "未命名节点";
}

function runKind(run: PipelineRun): OverviewFeedItem["kind"] {
  const label = `${run.operation_name || ""} ${run.pipeline_name || ""}`.toLowerCase();
  if (label.includes("search") || label.includes("recall")) return "read";
  if (label.includes("improve") || label.includes("memify")) return "check";
  if (run.kind === "operation") return "qa";
  return "build";
}

function runText(run: PipelineRun): string {
  const action = run.operation_name || run.pipeline_name || "记忆任务";
  const target = run.dataset_name || "工作区";
  const status = run.status || run.outcome || "进行中";
  return `${action} · ${target} · ${status}`;
}

export function sampleOverview(): OverviewModel {
  const entities = SAMPLE_BRAINS.flatMap((brain) => brain.entities);
  return {
    sample: true,
    brains: SAMPLE_BRAINS,
    entities,
    brainCount: SAMPLE_BRAINS.length,
    entityCount: SAMPLE_BRAINS.reduce((sum, brain) => sum + brain.entityCount, 0),
    relationCount: SAMPLE_BRAINS.reduce((sum, brain) => sum + brain.relationCount, 0),
    sessionCount: 7,
    reviewCount: 2,
    liveSessions: 1,
    feed: [
      { id: "f1", kind: "build", text: "写入 · 产品手册 · 完成" },
      { id: "f2", kind: "read", text: "召回 · 客户记忆 · 完成" },
      { id: "f3", kind: "check", text: "整理 · 会议纪要 · 进行中" },
      { id: "f4", kind: "qa", text: "核对 · 报价口径 · 待确认" },
    ],
    agents: [
      { id: "a1", name: "Claude Code", live: true },
      { id: "a2", name: "Cursor", live: false },
      { id: "a3", name: "Codex", live: false },
    ],
  };
}

export function aggregateOverview(input: {
  datasets: Dataset[];
  brains: BrainsPayload | undefined;
  sessions: SessionRow[];
  runs: PipelineRun[];
  agents: { id: string; email: string; agent_type?: string }[];
}): OverviewModel {
  const brains: OverviewBrain[] = [];
  const seen = new Set<string>();

  for (const dataset of input.datasets) {
    const summary = input.brains?.[dataset.id];
    const nodes = summary?.nodes ?? [];
    const entities = nodes
      .filter(isEntity)
      .map((node) => ({
        id: node.id,
        name: nodeName(node),
        brainId: dataset.id,
        importance: Number(node.importance ?? 0),
      }))
      .sort((a, b) => b.importance - a.importance)
      .slice(0, 8);
    brains.push({
      id: dataset.id,
      name: dataset.name || summary?.name || "未命名脑库",
      entityCount: nodes.filter(isEntity).length,
      relationCount: summary?.links.length ?? 0,
      documentCount: nodes.filter(isDocument).length,
      entities,
      members: namedMembers(nodes, summary?.links ?? [], dataset.id),
      links: summary?.links ?? [],
    });
    seen.add(dataset.id);
  }

  if (input.brains) {
    for (const [id, summary] of Object.entries(input.brains)) {
      if (seen.has(id)) continue;
      const nodes = summary.nodes ?? [];
      brains.push({
        id,
        name: summary.name || "未命名脑库",
        entityCount: nodes.filter(isEntity).length,
        relationCount: summary.links.length,
        documentCount: nodes.filter(isDocument).length,
        entities: nodes.filter(isEntity).slice(0, 8).map((node) => ({
          id: node.id,
          name: nodeName(node),
          brainId: id,
          importance: Number(node.importance ?? 0),
        })),
        members: namedMembers(nodes, summary.links, id),
        links: summary.links,
      });
    }
  }

  if (brains.length === 0) return sampleOverview();

  const liveSessions = input.sessions.filter((session) => session.effective_status === "running").length;
  const reviewCount = input.runs.filter((run) => {
    const status = `${run.status || ""} ${run.outcome || ""}`.toLowerCase();
    return status.includes("fail") || status.includes("error") || status.includes("pending");
  }).length;

  const feed = input.runs.slice(0, 12).map((run) => ({
    id: run.id,
    kind: runKind(run),
    text: runText(run),
  }));

  const agents = input.agents.slice(0, 8).map((agent) => ({
    id: agent.id,
    name: agent.email.split("@")[0] || agent.agent_type || "代理",
    live: input.sessions.some(
      (session) => session.effective_status === "running" && session.user_id === agent.id,
    ),
  }));

  return {
    sample: false,
    brains,
    entities: brains.flatMap((brain) => brain.entities).slice(0, 24),
    brainCount: brains.length,
    entityCount: brains.reduce((sum, brain) => sum + brain.entityCount, 0),
    relationCount: brains.reduce((sum, brain) => sum + brain.relationCount, 0),
    sessionCount: input.sessions.length,
    reviewCount,
    liveSessions,
    feed: feed.length > 0 ? feed : [{ id: "empty", kind: "qa", text: "还没有记忆动态" }],
    agents: agents.length > 0 ? agents : [{ id: "none", name: "尚未接入代理", live: false }],
  };
}
