"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useQueries } from "@tanstack/react-query";
import { TrackPageView } from "@/modules/analytics";
import { useCogniInstance } from "@/modules/tenant/TenantProvider";
import type { CogneeInstance } from "@/modules/instances/types";
import { useFilter, useRefreshDatasetsOnMount } from "@/ui/layout/FilterContext";
import { useOnboardingRedirect } from "../dashboard/hooks/useOnboardingRedirect";
import getBrainGraph from "@/modules/business/getBrainGraph";
import { brainGraphQueryKey } from "@/modules/business/useBrainGraph";
import type { BrainsPayload } from "@/modules/business/types";
import getDatasetData from "@/modules/datasets/getDatasetData";
import PageLoading from "@/ui/elements/PageLoading";
import { aggregateOverview, type OverviewModel } from "./aggregateOverview";
import { sourceFromImport, sourceFromModel, type GraphSource } from "./graphLayout";
import { parseMindmapJson } from "./parseMindmapJson";
import { scopeToDocuments, sharesOneGraph } from "./scopeBrain";
import "./overviewMindmap.css";

const KnowledgeNetworkCanvas = dynamic(() => import("./KnowledgeNetworkCanvas"), { ssr: false });

/** Longest wait for live data before the scene starts with what it has. */
const DATA_WAIT_MS = 12000;
/** Nodes to load for all brains together, and at most for one. */
const NODE_BUDGET = { total: 1500, brain: 1000, least: 500 };
/** The scene shows at most this many brains one by one; the rest are grouped. */
const MAX_BRAINS = 13;

export default function OverviewMindmapPage() {
  const { cogniInstance } = useCogniInstance();
  useOnboardingRedirect();
  if (!cogniInstance) return <PageLoading name="Overview" />;
  return <OverviewMindmapReady cogniInstance={cogniInstance} />;
}

/** Changes only when the graph itself would, so background refetches never restart the scene. */
function signature(model: OverviewModel): string {
  return model.brains
    .map((brain) => `${brain.id}:${brain.name}:${brain.members.length}:${brain.links.length}`)
    .join("|");
}

function OverviewMindmapReady({ cogniInstance }: { cogniInstance: CogneeInstance }) {
  const { datasets, loading } = useFilter();
  useRefreshDatasetsOnMount();
  const maxNodes = Math.max(NODE_BUDGET.least, Math.min(NODE_BUDGET.brain, Math.floor(NODE_BUDGET.total / Math.max(1, datasets.length))));
  // One request per brain. The all-brains endpoint returns every
  // graph in a single response and times out on larger workspaces.
  const graphs = useQueries({
    queries: datasets.slice(0, MAX_BRAINS).map((dataset) => ({
      queryKey: [...brainGraphQueryKey(cogniInstance.instanceId, dataset.id), "topics", maxNodes],
      queryFn: () => getBrainGraph(cogniInstance, dataset.id, { maxNodes, byTopic: true }),
      staleTime: 60_000,
      retry: 1,
      throwOnError: false,
    })),
  });
  // Only needed when the backend keeps all brains in one graph: which documents are whose.
  const shared = sharesOneGraph(graphs.map((query) => query.data));
  const documents = useQueries({
    queries: datasets.slice(0, MAX_BRAINS).map((dataset) => ({
      queryKey: ["overview-mindmap-documents", cogniInstance.instanceId, dataset.id],
      queryFn: async () => ((await getDatasetData(dataset.id, cogniInstance)) as Array<{ id: string }>).map((item) => item.id),
      enabled: shared,
      staleTime: 60_000,
      retry: 1,
      throwOnError: false,
    })),
  });
  const pending = graphs.filter((query) => query.isPending).length + documents.filter((query) => query.isLoading).length;
  const failed = graphs.filter((query) => query.isError && !query.data).length;
  const graphsKey = [...graphs, ...documents].map((query) => query.dataUpdatedAt).join("|");
  const [waited, setWaited] = useState(false);
  const [imported, setImported] = useState<GraphSource | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setWaited(true), DATA_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const model = useMemo(() => {
    const brains: BrainsPayload = {};
    datasets.slice(0, MAX_BRAINS).forEach((dataset, index) => {
      const data = graphs[index]?.data;
      if (!data) return;
      const whole = { nodes: data.nodes ?? [], links: data.links ?? [] };
      const own = documents[index]?.data;
      brains[dataset.id] = { name: dataset.name, node_set_colors: {}, ...(shared && own ? scopeToDocuments(whole, own) : whole) };
    });
    return aggregateOverview({ datasets, brains, sessions: [], runs: [], agents: [] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasets, graphsKey]);
  const modelKey = signature(model);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const live = useMemo(() => sourceFromModel(model), [modelKey]);
  const ready = waited || imported !== null || (!loading && pending === 0);

  const onImport = useCallback(async (file: File) => {
    try {
      setImported(sourceFromImport(parseMindmapJson(JSON.parse(await file.text()))));
      setError(null);
    } catch (cause) {
      setError(cause instanceof SyntaxError || !(cause instanceof Error) ? "这个文件不是有效的 JSON" : cause.message);
    }
  }, []);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(null), 6000);
    return () => window.clearTimeout(timer);
  }, [error]);

  return (
    <div className="omm-page" data-no-i18n>
      <TrackPageView page="Dashboard" />
      {!ready && <p className="omm-waiting" role="status">正在读取脑库</p>}
      {ready && (
        <KnowledgeNetworkCanvas
          source={imported ?? live}
          imported={imported !== null}
          error={error ?? (failed > 0 && !imported ? `${failed} 个脑库读取失败，刷新页面可重试` : null)}
          onImport={onImport}
          onRestore={() => setImported(null)}
        />
      )}
    </div>
  );
}
