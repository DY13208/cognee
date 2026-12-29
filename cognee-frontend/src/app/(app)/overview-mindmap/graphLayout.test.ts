import { aggregateOverview, sampleOverview } from "./aggregateOverview";
import { buildKnowledgeGraph, excerpts, sourceFromImport, sourceFromModel, targetNodeCount, type KnowledgeGraph3D } from "./graphLayout";
import { parseMindmapJson } from "./parseMindmapJson";
import { NEVER, propagatePulse } from "./pulse";
import { Rhythm } from "./rhythm";

const sample = () => buildKnowledgeGraph(sourceFromModel(sampleOverview()), "high");

function expectSound(graph: KnowledgeGraph3D) {
  for (const node of graph.nodes) {
    expect(Number.isFinite(node.x + node.y + node.z)).toBe(true);
    expect(graph.clusters[node.cluster]).toBeDefined();
  }
  for (const edge of graph.edges) {
    expect(edge.source).not.toBe(edge.target);
    // Short edges are drawn in one cluster's space, so both ends must live there.
    expect(graph.nodes[edge.source].cluster).toBe(graph.nodes[edge.target].cluster);
  }
}

describe("buildKnowledgeGraph", () => {
  it("fills the node budget on both quality tiers", () => {
    for (const quality of ["high", "low"] as const) {
      const graph = buildKnowledgeGraph(sourceFromModel(sampleOverview()), quality);
      expect(graph.nodes.length).toBeGreaterThanOrEqual(3000 - 20);
      expect(graph.nodes.length).toBeLessThanOrEqual(6000);
      expect(Math.abs(graph.nodes.length - targetNodeCount(quality))).toBeLessThan(20);
      expectSound(graph);
    }
  });

  it("keeps every named entity and connects the whole network", () => {
    const model = sampleOverview();
    const graph = sample();
    const names = new Set(graph.nodes.map((node) => node.name));
    for (const brain of model.brains) {
      expect(names.has(brain.name)).toBe(true);
      for (const member of brain.members) expect(names.has(member.name)).toBe(true);
    }
    const arrival = new Float32Array(graph.nodes.length);
    propagatePulse(graph.adjacency, 0, 0, Infinity, arrival);
    expect(arrival.every((time) => time < NEVER)).toBe(true);
  });

  it("never links two named nodes that the data does not link", () => {
    const graph = sample();
    for (const link of graph.longLinks) {
      if (link.kind !== "bridge") continue;
      const named = [link.source, link.target].filter((index) => graph.nodes[index].kind !== "synapse");
      if (named.length === 0) continue;
      // Topic clusters pull linked entities apart, so named bridges exist, but only for stated relations.
      expect(graph.relations.get(link.source)?.some((item) => item.node === link.target)).toBe(true);
    }
  });

  it("splits topics off every brain and keeps them clear of it", () => {
    const graph = sample();
    const topics = graph.clusters.filter((cluster) => cluster.berth);
    expect(graph.brainCount).toBe(8);
    expect(topics).toHaveLength(16);
    for (const topic of topics) {
      const brain = graph.clusters[topic.home];
      expect(brain.home).toBe(topic.home);
      expect(graph.nodes[topic.hub].kind).toBe("entity");
      expect(topic.berth?.reach).toBeGreaterThan(brain.radius + topic.radius);
    }
  });

  it("lets the topics of a lone brain take the orbit", () => {
    const staff = (name: string) => Array.from({ length: 12 }, (_, i) => `${name}成员${i}`);
    const departments = ["品牌部", "渠道部", "直播组", "彩妆部"];
    const entity = (name: string, type = "Entity") => ({ id: name, name, type, stage: "entity", importance: 0.5 });
    const people = departments.flatMap(staff);
    const nodes = [
      ...departments.map((name) => entity(name)), ...people.map((name) => entity(name)),
      entity("张三"), entity("person", "EntityType"), entity("None", "CPDModel"),
      ...Array.from({ length: 40 }, (_, i) => ({ id: `chunk${i}`, name: `原文${i}`, type: "DocumentChunk", stage: "chunk", importance: 0.9 })),
    ];
    const links = [
      ...departments.flatMap((name) => staff(name).map((member) => ({ source: member, target: name, relation: "belongs_to_department" }))),
      // Better connected than any department, but a person, a nameless record and texts are no topics.
      ...people.flatMap((member) => ["张三", "None"].map((other) => ({ source: other, target: member, relation: "knows" }))),
      { source: "张三", target: "person", relation: "is_a" },
      ...people.map((member, i) => ({ source: `chunk${i % 40}`, target: member, relation: "contains" })),
    ];
    const graph = buildKnowledgeGraph(sourceFromModel(aggregateOverview({
      datasets: [{ id: "a", name: "yiran_cpd" }],
      brains: { a: { name: "yiran_cpd", nodes, links, node_set_colors: {} } },
      sessions: [], runs: [], agents: [],
    })), "high");
    expectSound(graph);
    expect(graph.brainCount).toBe(1);
    const topics = graph.clusters.slice(2);
    expect(topics.map((topic) => topic.name).sort()).toEqual([...departments].sort());
    expect(graph.orbitCount).toBe(5);
    for (const topic of topics) {
      expect(topic.berth).toBeUndefined();
      expect(graph.clusters[topic.home].name).toBe("yiran_cpd");
      expect(topic.datasetId).toBe("a");
    }
    expect(graph.nodes.some((node) => node.name === "None")).toBe(false);
    for (const member of people) expect(graph.nodes.some((node) => node.name === member)).toBe(true);
    // The texts still name their source in the detail panel, but draw no strands across the scene.
    const texts = graph.longLinks.filter((link) => [link.source, link.target].some((i) => graph.nodes[i].type === "DocumentChunk" && graph.nodes[i].kind === "entity"));
    expect(texts).toHaveLength(0);
  });

  it("keeps steps of a cycle and variants of one subject from becoming topics of their own", () => {
    // Name and number of links; the step and the variant are better connected than the topics that should lead.
    const heads: Array<[string, number]> = [["D:刘欢：招聘", 14], ["Laundryou项目利润分", 12], ["公司利润分", 9], ["直播运营部", 8], ["电商运营部", 7]];
    const node = (name: string) => ({ id: name, name, type: "Goal", stage: "entity", importance: 0.5 });
    const parts = heads.flatMap(([name, count]) => Array.from({ length: count }, (_, i) => ({ source: name, target: `${name}的内容${i}甲`, relation: "includes" })));
    const graph = buildKnowledgeGraph(sourceFromModel(aggregateOverview({
      datasets: [{ id: "a", name: "yiran_cpd" }],
      brains: { a: { name: "yiran_cpd", nodes: [...heads.map(([name]) => node(name)), ...parts.map((link) => node(link.target))], links: parts, node_set_colors: {} } },
      sessions: [], runs: [], agents: [],
    })), "high");
    expectSound(graph);
    expect(graph.clusters.slice(2).map((topic) => topic.name).sort()).toEqual(["公司利润分", "直播运营部", "电商运营部"].sort());
    const clusterOf = (name: string) => graph.clusters[graph.nodes.find((item) => item.name === name)!.cluster].name;
    expect(clusterOf("Laundryou项目利润分")).toBe("公司利润分");
    expect(clusterOf("D:刘欢：招聘")).toBe("yiran_cpd");
  });

  it("grows whole, round clusters", () => {
    const graph = sample();
    graph.clusters.forEach((cluster, index) => {
      const own = graph.nodes.filter((node) => node.cluster === index);
      for (const axis of ["x", "y", "z"] as const) {
        const values = own.map((node) => node[axis]);
        // Every side is filled about equally far; a bowl or an open sector would fail this.
        expect(Math.abs(Math.max(...values) + Math.min(...values))).toBeLessThan(cluster.radius * 0.25);
        expect(Math.max(...values)).toBeGreaterThan(cluster.radius * 0.7);
      }
    });
  });

  it("caps oversized imports and groups surplus clusters", () => {
    const nodes = Array.from({ length: 9000 }, (_, i) => ({ id: `n${i}`, name: `节点${i}`, cluster: `组${i % 40}` }));
    const links = nodes.slice(1).map((node, i) => ({ source: `n${Math.floor(i / 3)}`, target: node.id }));
    const graph = buildKnowledgeGraph(sourceFromImport({ nodes, links }), "high");
    expect(graph.nodes.length).toBeLessThanOrEqual(6000);
    expect(graph.clusters.length).toBeLessThanOrEqual(15);
    expectSound(graph);
  });

  it("handles an empty brain", () => {
    expectSound(buildKnowledgeGraph({ title: "空", clusters: [], links: [] }, "low"));
  });
});

describe("node meaning", () => {
  const live = () => {
    const nodes = Array.from({ length: 30 }, (_, i) => ({
      id: `e${i}`, name: `实体${i}`, stage: "entity", type: "Entity", importance: 1 - i / 40,
      description: i === 0 ? "续约窗口在每年三月开放。逾期后需要重新报价。" : undefined,
    }));
    const links = nodes.slice(1).map((node, i) => ({ source: `e${Math.floor(i / 3)}`, target: node.id, relation: "depends_on" }));
    return buildKnowledgeGraph(sourceFromModel(aggregateOverview({
      datasets: [{ id: "a", name: "liangce" }, { id: "b", name: "yiran" }],
      brains: { a: { name: "liangce", nodes, links, node_set_colors: {} } },
      sessions: [], runs: [], agents: [],
    })), "high");
  };

  it("gives every node a name and ties it to a named node of the same brain", () => {
    const graph = live();
    for (const node of graph.nodes) {
      expect(node.name).not.toBe("");
      const anchor = graph.nodes[node.anchor];
      expect(anchor.kind).not.toBe("synapse");
      if (node.cluster > 0) expect(anchor.cluster).toBe(node.cluster);
    }
  });

  it("only says what the data already contains", () => {
    for (const graph of [live(), sample()]) {
      const fillers = graph.nodes.filter((node) => node.kind === "synapse");
      expect(new Set(fillers.map((node) => node.origin))).toEqual(new Set(["excerpt", "relation", "echo"]));
      for (const node of fillers) {
        const anchor = graph.nodes[node.anchor];
        if (node.origin === "excerpt") expect(anchor.text).toContain(node.name);
        else expect(node.name).toContain(anchor.name);
      }
    }
  });

  it("has complete seed content: every entry has text and every link has both ends", () => {
    for (const brain of sampleOverview().brains) {
      const ids = new Set(brain.members.map((member) => member.id));
      for (const member of brain.members) expect(excerpts(member.text).length).toBeGreaterThan(1);
      for (const link of brain.links) expect(ids.has(link.source) && ids.has(link.target)).toBe(true);
    }
  });

  it("keeps the relations the data states, in both directions", () => {
    const graph = live();
    const at = (name: string) => graph.nodes.findIndex((node) => node.kind === "entity" && node.name === name);
    expect(graph.relations.get(at("实体0"))).toContainEqual({ node: at("实体1"), relation: "depends on" });
    expect(graph.relations.get(at("实体1"))).toContainEqual({ node: at("实体0"), relation: "depends on" });
  });

  it("splits stored text into sentences", () => {
    expect(excerpts("第一句说明了背景。第二句给出结论！短。")).toEqual(["第一句说明了背景。", "第二句给出结论！"]);
    expect(excerpts(undefined)).toEqual([]);
  });
});

describe("propagatePulse", () => {
  it("lights neighbours in order of accumulated latency and respects reach", () => {
    // 0 -1s- 1 -1s- 2, plus a slow 0 -5s- 2 shortcut
    const graph = {
      offsets: Int32Array.from([0, 2, 4, 6]),
      neighbors: Int32Array.from([1, 2, 0, 2, 1, 0]),
      latency: Float32Array.from([1, 5, 1, 1, 1, 5]),
    };
    const out = new Float32Array(3);
    expect(propagatePulse(graph, 0, 10, 60, out)).toBe(12);
    expect([...out]).toEqual([10, 11, 12]);
    propagatePulse(graph, 0, 10, 1.5, out);
    expect(out[2]).toBe(NEVER);
  });
});

describe("Rhythm", () => {
  it("advances about equally at 30 and 120 FPS, with uneven speed", () => {
    const run = (fps: number) => {
      const rhythm = new Rhythm(() => 0.5);
      let slowest = Infinity;
      let fastest = 0;
      let surges = 0;
      for (let i = 0; i < fps * 60; i += 1) {
        surges += rhythm.update(1 / fps).filter((event) => event === "surge").length;
        slowest = Math.min(slowest, rhythm.rate);
        fastest = Math.max(fastest, rhythm.rate);
      }
      return { flow: rhythm.flow, slowest, fastest, surges };
    };
    const slow = run(30);
    const fast = run(120);
    expect(Math.abs(slow.flow - fast.flow) / fast.flow).toBeLessThan(0.08);
    expect(fast.slowest).toBeLessThan(0.35);
    expect(fast.fastest).toBeGreaterThan(3);
    expect(fast.surges).toBeGreaterThanOrEqual(2);
  });
});

describe("Rhythm without bursts", () => {
  it("keeps flowing but never surges", () => {
    const rhythm = new Rhythm(() => 0.5);
    for (let i = 0; i < 600; i += 1) rhythm.update(1 / 60);
    rhythm.bursts = false;
    const before = rhythm.flow;
    const events: string[] = [];
    for (let i = 0; i < 60 * 60; i += 1) events.push(...rhythm.update(1 / 60));
    expect(events).not.toContain("surge");
    expect(events).toContain("beat");
    expect(rhythm.surge).toBeLessThan(0.001);
    expect(rhythm.flow - before).toBeGreaterThan(30);
  });
});

describe("parseMindmapJson", () => {
  it("reads nodes and links", () => {
    const parsed = parseMindmapJson({
      nodes: [
        { id: "a", name: "写入", cluster: "产品" },
        { id: "b", label: "召回", group: "产品" },
      ],
      links: [{ source: "a", target: "b" }],
    });
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.links[0]).toEqual({ source: "a", target: "b" });
  });

  it("reads brain lists", () => {
    const parsed = parseMindmapJson({
      brains: [{ id: "m", name: "会议纪要", entities: ["待办归属"] }],
    });
    expect(parsed.nodes.map((node) => node.name)).toEqual(["会议纪要", "待办归属"]);
  });

  it("reads nested mindmap trees, with first-level branches as clusters", () => {
    const parsed = parseMindmapJson({
      root: {
        data: { text: "年度计划" },
        children: [
          { data: { text: "产品" }, children: [{ data: { text: "发布" }, children: [{ data: { text: "验收" } }] }] },
          { data: { text: "团队" } },
        ],
      },
    });
    expect(parsed.title).toBe("年度计划");
    expect(parsed.nodes.map((node) => [node.name, node.cluster])).toEqual([["发布", "产品"], ["验收", "产品"], ["团队", "团队"]]);
    expect(parsed.links).toHaveLength(1);
  });

  it("explains unusable files", () => {
    expect(() => parseMindmapJson([])).toThrow("JSON 需要是对象");
    expect(() => parseMindmapJson({ foo: 1 })).toThrow("nodes、brains 或 children");
  });
});
