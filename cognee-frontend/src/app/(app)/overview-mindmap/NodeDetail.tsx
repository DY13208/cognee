"use client";

import Link from "next/link";
import type { KnowledgeGraph3D } from "./graphLayout";

const TYPE_NAMES: Record<string, string> = {
  Entity: "实体",
  EntityType: "类型",
  DocumentChunk: "原文段落",
  TextSummary: "摘要",
  TextDocument: "文档",
  PdfDocument: "PDF 文档",
  Goal: "目标",
  Plan: "计划",
  Task: "任务",
  Actor: "负责人",
  Evidence: "依据",
  Observation: "观察",
  BusinessObject: "业务对象",
  CPDModel: "项目模型",
};
const MAX_RELATED = 10;

interface NodeDetailProps {
  graph: KnowledgeGraph3D;
  node: number;
  onFocus: (node: number) => void;
  onClose: () => void;
}

export default function NodeDetail({ graph, node: opened, onFocus, onClose }: NodeDetailProps) {
  // An echo has nothing of its own to say, so it opens the node it repeats.
  const index = graph.nodes[opened].origin === "echo" ? graph.nodes[opened].anchor : opened;
  const node = graph.nodes[index];
  const anchor = graph.nodes[node.anchor] ?? node;
  const filler = node.kind === "synapse";
  // A topic cluster is part of a brain, and the brain is what the visitor knows by name.
  const homeOf = (item: { cluster: number }) => graph.clusters[item.cluster].home;
  const cluster = graph.clusters[homeOf(anchor)];

  const kind = node.origin === "excerpt" ? "原文摘录"
    : node.origin === "relation" ? "关联"
      : node.kind === "hub" ? "脑库"
        : node.kind === "core" ? "全部脑库"
          : TYPE_NAMES[node.type ?? ""] ?? node.type ?? "知识";
  const place = node.kind === "entity" || filler ? cluster?.name : null;


  // A hub lists what matters most inside it, the nucleus lists the brains, a node lists its stated relations.
  const related = filler ? []
    : node.kind === "core" ? graph.clusters.slice(1, graph.brainCount + 1).map((item) => ({ node: item.hub, relation: undefined }))
      : node.kind === "hub"
        ? graph.nodes
          .flatMap((item, i) => (item.kind === "entity" && homeOf(item) === node.cluster ? [{ node: i, relation: undefined }] : []))
          .sort((a, b) => graph.nodes[b.node].importance - graph.nodes[a.node].importance)
        : graph.relations.get(index) ?? [];

  return (
    <aside className="omm-detail" key={opened} aria-label={`节点：${node.name}`}>
      <header>
        <h2>{node.name}</h2>
        <button type="button" className="omm-detail-close" aria-label="关闭" onClick={onClose}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
            <path d="M3 3l10 10M13 3 3 13" />
          </svg>
        </button>
      </header>
      <p className="omm-detail-meta">{place ? `${kind}，${place}` : kind}</p>
      {!filler && node.text && <p className="omm-detail-text">{node.text}</p>}

      {filler && (
        <>
          <h3>{node.origin === "excerpt" ? "摘自" : "来自"}</h3>
          <button type="button" onClick={() => onFocus(node.anchor)}>{anchor.name}</button>
          {anchor.text && <p className="omm-detail-text">{anchor.text}</p>}
        </>
      )}

      {related.length > 0 && (
        <>
          <h3>{node.kind === "core" ? "脑库" : node.kind === "hub" ? "主要内容" : "直接关联"}（{related.length}）</h3>
          <ul>
            {related.slice(0, MAX_RELATED).map((item) => (
              <li key={item.node}>
                <button type="button" onClick={() => onFocus(item.node)}>
                  {graph.nodes[item.node].name}
                  {item.relation && <small>{item.relation}</small>}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {cluster?.datasetId && <Link href={`/datasets/${cluster.datasetId}`}>打开脑库 {cluster.name}</Link>}
    </aside>
  );
}
