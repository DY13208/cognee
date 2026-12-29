import { aggregateOverview, sampleOverview } from "./aggregateOverview";

describe("aggregateOverview", () => {
  it("falls back to labelled sample data when the workspace has no brains", () => {
    const model = aggregateOverview({
      datasets: [],
      brains: {},
      sessions: [],
      runs: [],
      agents: [],
    });
    expect(model.sample).toBe(true);
    expect(model.brainCount).toBe(sampleOverview().brainCount);
    expect(model.brains[0]?.name).toBe("客户记忆");
  });

  it("counts entities and relations from live brain summaries", () => {
    const model = aggregateOverview({
      datasets: [{ id: "brain-1", name: "产品手册" }],
      brains: {
        "brain-1": {
          name: "产品手册",
          node_set_colors: {},
          nodes: [
            { id: "e1", name: "召回路径", stage: "entity", importance: 0.9 },
            { id: "e2", name: "写入", stage: "entity", importance: 0.4 },
            { id: "d1", name: "手册.pdf", stage: "document" },
          ],
          links: [
            { source: "e1", target: "e2", relation: "depends_on" },
            { source: "d1", target: "e1", relation: "mentions" },
          ],
        },
      },
      sessions: [
        {
          session_id: "s1",
          user_id: "agent-1",
          dataset_id: "brain-1",
          status: "running",
          effective_status: "running",
          started_at: null,
          last_activity_at: null,
          ended_at: null,
          tokens_in: 0,
          tokens_out: 0,
          cost_usd: 0,
          error_count: 0,
          last_model: null,
        },
      ],
      runs: [
        {
          id: "r1",
          pipeline_name: "cognify",
          status: "failed",
          dataset_id: "brain-1",
          dataset_name: "产品手册",
          owner_id: null,
          owner_email: null,
          created_at: null,
          pipeline_run_id: null,
          kind: "pipeline",
          operation_name: null,
          origin: null,
          outcome: "failed",
          tokens_in: null,
          tokens_out: null,
          started_at: null,
          ended_at: null,
          user_id: null,
          session_id: null,
          parent_operation_id: null,
          background: null,
        },
      ],
      agents: [{ id: "agent-1", email: "cursor@local" }],
    });

    expect(model.sample).toBe(false);
    expect(model.brainCount).toBe(1);
    expect(model.entityCount).toBe(2);
    expect(model.relationCount).toBe(2);
    expect(model.sessionCount).toBe(1);
    expect(model.liveSessions).toBe(1);
    expect(model.reviewCount).toBe(1);
    expect(model.entities[0]?.name).toBe("召回路径");
    expect(model.agents[0]?.live).toBe(true);
  });

  it("names chunks by their first line and leaves out store bookkeeping", () => {
    const text = "# 会议纪要\n\n## 待办归属\n\n每条待办只有一名负责人，协作者另行列出。没有截止日期的待办不进入周报。";
    const model = aggregateOverview({
      datasets: [{ id: "m", name: "会议" }],
      brains: { m: { name: "会议", links: [], node_set_colors: {}, nodes: [
        { id: "c", name: text.replace(/\s+/g, " "), type: "DocumentChunk", stage: "chunk", text },
        { id: "t", name: "concept", type: "EntityType", stage: "type" },
        { id: "g", name: "Topics", type: "GlobalContextSummary", stage: "context" },
      ] } },
      sessions: [], runs: [], agents: [],
    });
    expect(model.brains[0].members.map((member) => member.name)).toEqual(["会议纪要"]);
    expect(model.brains[0].members[0].text).toMatch(/^会议纪要\n待办归属\n每条待办/);
  });
});
