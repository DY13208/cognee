import type { OverviewModel } from "./aggregateOverview";

export type Quality = "high" | "low";
export type NodeKind = "core" | "hub" | "entity" | "synapse";
export type EdgeKind = "tree" | "lateral" | "link";
export type LongLinkKind = "trunk" | "bridge";
/**
 * real: a node of the data source. The others fill the network and only repeat what the data says:
 * excerpt is a sentence of the anchor's text, relation is one of its links, echo is the anchor itself.
 */
export type NodeOrigin = "real" | "excerpt" | "relation" | "echo";
export type ClusterForm = "sphere" | "oblate" | "tall";

export interface KnowledgeNode {
  id: string;
  name: string;
  kind: NodeKind;
  /** 0 is the nucleus; knowledge clusters start at 1. */
  cluster: number;
  /** Shell depth inside the cluster, 0 (hub) to 4 (rim). */
  level: number;
  importance: number;
  origin: NodeOrigin;
  /** The named node this one belongs to; itself for named nodes. */
  anchor: number;
  type?: string;
  text?: string;
  /** Rest position in cluster space. */
  x: number;
  y: number;
  z: number;
}

export interface KnowledgeEdge {
  source: number;
  target: number;
  kind: EdgeKind;
}

export interface LongLink {
  source: number;
  target: number;
  kind: LongLinkKind;
}

export interface KnowledgeCluster {
  id: string;
  name: string;
  datasetId?: string;
  hub: number;
  nodeCount: number;
  form: ClusterForm;
  radius: number;
  orbitRadius: number;
  /** Clusters in one band share a carrier rotation; bands counter-rotate. */
  band: number;
  phase: number;
  /** Angular room the cluster may drift in without touching its neighbour. */
  slack: number;
  tiltX: number;
  tiltZ: number;
  lift: number;
  /** The brain cluster this one belongs to; itself for brains and the nucleus. */
  home: number;
  /** Set on topic clusters: where they float, seen from the centre of their brain. */
  berth?: { reach: number; out: number; up: number; side: number };
}

/** Compressed adjacency: neighbours of i live in [offsets[i], offsets[i + 1]). */
export interface Adjacency {
  offsets: Int32Array;
  neighbors: Int32Array;
  /** Seconds a pulse needs to cross the connection. */
  latency: Float32Array;
}

export interface KnowledgeGraph3D {
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  longLinks: LongLink[];
  /** The nucleus, then the brains, then the topic clusters split off from them. */
  clusters: KnowledgeCluster[];
  brainCount: number;
  /** Clusters 1 to orbitCount circle the nucleus: the brains, or one brain and its topics. */
  orbitCount: number;
  adjacency: Adjacency;
  /** Relations stated by the data, by node index. */
  relations: Map<number, Relation[]>;
  /** Nodes that come from the data source itself; cluster centres are not counted. */
  namedCount: number;
  /** Distance from the centre to the outermost cluster rim. */
  extent: number;
}

export interface Relation {
  node: number;
  relation?: string;
}

export interface MindmapImportNode {
  id: string;
  name: string;
  cluster?: string;
  importance?: number;
}

export interface MindmapImportLink {
  source: string;
  target: string;
  relation?: string;
}

interface SourceMember {
  id: string;
  name: string;
  importance: number;
  type?: string;
  category?: string;
  text?: string;
}

export interface GraphSource {
  title: string;
  /** datasetId is set when the cluster is a brain the visitor can open. */
  clusters: Array<{ id: string; name: string; datasetId?: string; members: SourceMember[] }>;
  links: MindmapImportLink[];
}

const MAX_CLUSTERS = 14;
const MAX_NODES = 6000;
/** With one brain, its topics take the orbit; below the minimum they float beside it instead. */
const SOLO_TOPICS = { limit: 9, least: 3 };
const MAX_BRIDGES = 420;
const CORE_RADIUS = 3.3;
const FORMS: ClusterForm[] = ["sphere", "oblate", "tall"];
const FORM_SCALE: Record<ClusterForm, [number, number]> = { sphere: [1, 1], oblate: [1.1, 0.8], tall: [0.93, 1.1] };
/** Directions for topic clusters: outwards from the nucleus, up, and along the orbit. */
const BERTHS = {
  inner: [[0.12, 0.95, 0.3], [0.12, -0.95, -0.3], [0.1, 0.7, -0.7]],
  outer: [[0.5, 0.84, 0.24], [0.6, -0.76, -0.26], [0.96, 0.12, -0.2]],
};
const LEVEL_RADIUS = [0, 0.32, 0.56, 0.79, 1];
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function targetNodeCount(quality: Quality): number {
  return quality === "high" ? 5200 : 3200;
}

export function sourceFromModel(model: OverviewModel): GraphSource {
  return {
    title: "总览",
    clusters: model.brains.map((brain) => ({
      id: brain.id,
      name: brain.name,
      datasetId: model.sample ? undefined : brain.id,
      // The same entity can sit in two brains, so ids are scoped per brain.
      members: brain.members.map((member) => ({ ...member, id: `${brain.id}/${member.id}` })),
    })),
    links: model.brains.flatMap((brain) =>
      brain.links.map((link) => ({
        source: `${brain.id}/${link.source}`,
        target: `${brain.id}/${link.target}`,
        relation: link.relation,
      }))),
  };
}

export function sourceFromImport(data: {
  title?: string;
  nodes: MindmapImportNode[];
  links: MindmapImportLink[];
}): GraphSource {
  const groups = new Map<string, SourceMember[]>();
  for (const node of data.nodes) {
    const key = node.cluster || "导入图谱";
    const members = groups.get(key) ?? [];
    members.push({ id: node.id, name: node.name, importance: node.importance ?? 0.55 });
    groups.set(key, members);
  }
  return {
    title: data.title || "总览",
    clusters: [...groups.entries()].map(([name, members]) => ({ id: `import-${name}`, name, members })),
    links: data.links,
  };
}

function normalizeClusters(source: GraphSource, budget: number): GraphSource["clusters"] {
  let clusters = source.clusters.length > 0 ? source.clusters : [{ id: "empty", name: source.title, members: [] }];

  if (clusters.length > MAX_CLUSTERS) {
    const sorted = [...clusters].sort((a, b) => b.members.length - a.members.length);
    const rest = sorted.slice(MAX_CLUSTERS - 1);
    clusters = [
      ...sorted.slice(0, MAX_CLUSTERS - 1),
      { id: "rest", name: `其余 ${rest.length} 组`, members: rest.flatMap((cluster) => cluster.members) },
    ];
  }

  const total = clusters.reduce((sum, cluster) => sum + cluster.members.length, 0);
  if (total <= budget) return clusters;
  // Too much real data for the node budget: keep the most important share of each cluster.
  return clusters.map((cluster) => ({
    ...cluster,
    members: [...cluster.members]
      .sort((a, b) => b.importance - a.importance)
      .slice(0, Math.max(1, Math.floor((cluster.members.length / total) * budget))),
  }));
}

interface Slot {
  level: number;
  x: number;
  y: number;
  z: number;
}

function buildSlots(form: ClusterForm, radius: number, count: number, rand: () => number): Slot[] {
  const first = Math.min(count, Math.max(6, Math.min(16, Math.round(count * 0.025))));
  const second = Math.min(count - first, Math.round(count * 0.13));
  const third = Math.min(count - first - second, Math.round(count * 0.33));
  const counts = [first, second, third, count - first - second - third];
  const slots: Slot[] = [];
  const [wide, high] = FORM_SCALE[form];

  counts.forEach((amount, index) => {
    const level = index + 1;
    const spin = rand() * Math.PI * 2;
    for (let i = 0; i < amount; i += 1) {
      // Whole shells keep every cluster round from any side; the uneven depth keeps them from looking machined.
      const r = radius * LEVEL_RADIUS[level] * (level === 1 ? 1 : 0.93 + rand() * 0.12);
      const y = 1 - ((i + 0.5) / amount) * 2;
      const planar = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = GOLDEN_ANGLE * i + spin;
      slots.push({ level, x: Math.cos(theta) * planar * r * wide, y: y * r * high, z: Math.sin(theta) * planar * r * wide });
    }
  });
  return slots;
}

interface Topic {
  head: SourceMember;
  members: SourceMember[];
}

/** Filed under these, a node is a detail or a person of some topic, not a topic. */
const DETAIL_CATEGORY = /(^|[\s_-])(person|people|employee|date|time|month|year|quarter|duration|credential|token|key|password|secret|variable|error|url|link|path|file|port|number|amount|value|id)s?($|[\s_-])|^(人物|人员|日期|时间|密码|密钥|错误码?|环境变量)$/i;

/** A step of a plan-do-check-act cycle, such as "D:刘欢：招聘": work inside a topic, not a topic. */
const CYCLE_STEP = /^[PDCA]\s*[:：]/i;
/** Units and projects are how the company sees itself, so they win over a slightly busier tool or channel. */
const UNIT_CATEGORY = /^(department|organization|team|部门|组织|团队)$/i;

/** What several names have in common when they are one subject: 公司利润分 and Laundryou项目利润分. */
function subjectOf(name: string): string | undefined {
  // Departments share endings such as 运营部 without being the same one.
  return /[部组室司店]$/.test(name) ? undefined : /\p{Script=Han}{3}$/u.exec(name)?.[0];
}

function sameSubject(a: string, b: string): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (short.length >= 3 && long.toLowerCase().startsWith(short.toLowerCase())) return true;
  const subject = subjectOf(a);
  return subject !== undefined && subject === subjectOf(b);
}

/** Passages, summaries and files: where knowledge was read, as opposed to what it is about. */
export function isText({ type }: { type?: string }): boolean {
  return type === "DocumentChunk" || type === "TextSummary" || /Document$/.test(type ?? "");
}

function canLead(member: SourceMember): boolean {
  const name = member.name.trim();
  return name.length > 1 && /\p{L}{2}/u.test(name) && !/^\d+\s*[年月日]/.test(name)
    && !CYCLE_STEP.test(name) && member.type !== "Actor" && !DETAIL_CATEGORY.test(member.category ?? "");
}

/**
 * Splits the main topics of a brain off, each with the knowledge the data links to it. Every topic
 * has to bring links the earlier ones did not cover, so one busy corner cannot supply all of them.
 */
function splitTopics(members: SourceMember[], neighbours: Map<string, string[]>, limit: number, solo: boolean): { rest: SourceMember[]; topics: Topic[] } {
  // Chunks, summaries and documents touch everything in their brain, which makes them no topic.
  const entities = new Map(members.filter((member) => !isText(member)).map((member) => [member.id, member]));
  const links = new Map([...entities.keys()].map((id) =>
    [id, [...new Set(neighbours.get(id) ?? [])].filter((other) => other !== id && entities.has(other))]));
  const linked = (id: string) => links.get(id) ?? [];

  const covered = new Set<string>();
  const heads: SourceMember[] = [];
  const candidates = [...entities.values()].filter(canLead);
  while (heads.length < limit) {
    let head: SourceMember | undefined;
    // A lone brain picks from many, so a node with one or two links of its own is no topic there.
    let most = solo ? 2 : 0;
    for (const member of candidates) {
      if (heads.some((other) => sameSubject(other.name, member.name) || other.name.toLowerCase() === member.name.toLowerCase())) continue;
      const fresh = linked(member.id).reduce((sum, id) => sum + (covered.has(id) ? 0 : 1), 0);
      const unit = (member.type === "CPDModel" && member.name.includes("项目")) || UNIT_CATEGORY.test(member.category ?? "");
      const gain = fresh * (solo && unit && fresh > 2 ? 1.5 : 1);
      if (gain > most || (head && gain === most && member.importance > head.importance)) {
        head = member;
        most = gain;
      }
    }
    if (!head) break;
    // The plainest name speaks for the subject: 公司利润分 before Laundryou项目利润分.
    const subject = subjectOf(head.name);
    for (const member of subject ? candidates : []) {
      if (subjectOf(member.name) === subject && member.name.length < head.name.length && linked(member.id).length > 2) head = member;
    }
    heads.push(head);
    for (const id of [head.id, ...linked(head.id)]) covered.add(id);
  }

  // The topics take turns, so a node between two of them does not always go to the larger one.
  const share = Math.max(2, Math.floor(solo ? entities.size * 0.16 : members.length * 0.22));
  const room = solo ? entities.size : members.length * 0.55;
  const taken = new Set(heads.map((head) => head.id));
  const topics = heads.map((head) => {
    // What is about the same subject belongs here before any other topic may ask for it.
    const kin = [...entities.values()].filter((member) => !taken.has(member.id) && sameSubject(member.name, head.name)).slice(0, share);
    for (const member of kin) taken.add(member.id);
    return { head, members: kin, queue: [...linked(head.id)], depth: 1 };
  });
  for (let active = true; active && taken.size < room;) {
    active = false;
    for (const topic of topics) {
      if (topic.members.length >= share || taken.size >= room) continue;
      let id = topic.queue.shift();
      while (id !== undefined && taken.has(id)) id = topic.queue.shift();
      if (id === undefined && solo && topic.depth === 1) {
        // A lone brain has room to show one step more: what the direct neighbours are linked to.
        topic.depth = 2;
        topic.queue = topic.members.flatMap((member) => linked(member.id));
        active = true;
      }
      if (id === undefined) continue;
      taken.add(id);
      topic.members.push(entities.get(id)!);
      active = true;
    }
  }
  const kept = topics.filter((topic) => topic.members.length > 0).map(({ head, members: own }) => ({ head, members: own }));
  const gone = new Set(kept.flatMap((topic) => [topic.head.id, ...topic.members.map((member) => member.id)]));
  return { rest: members.filter((member) => !gone.has(member.id)), topics: kept };
}

function distanceSq(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

/** Orders members so that a node always comes after the parent it hangs from. */
function hierarchy(members: SourceMember[], neighbours: Map<string, string[]>, roots: number): Array<{ member: SourceMember; parent: string | null }> {
  const byId = new Map(members.map((member) => [member.id, member]));
  const ranked = [...members].sort((a, b) =>
    b.importance - a.importance || (neighbours.get(b.id)?.length ?? 0) - (neighbours.get(a.id)?.length ?? 0));
  const seen = new Set<string>();
  const ordered: Array<{ member: SourceMember; parent: string | null }> = [];
  const visit = (member: SourceMember) => {
    if (seen.has(member.id)) return;
    seen.add(member.id);
    ordered.push({ member, parent: null });
  };
  ranked.slice(0, roots).forEach(visit);
  let cursor = 0;
  const drain = () => {
    while (cursor < ordered.length) {
      const current = ordered[cursor];
      cursor += 1;
      for (const id of neighbours.get(current.member.id) ?? []) {
        const next = byId.get(id);
        if (!next || seen.has(id)) continue;
        seen.add(id);
        ordered.push({ member: next, parent: current.member.id });
      }
    }
  };
  drain();
  for (const member of ranked) {
    visit(member);
    drain();
  }
  return ordered;
}

export function buildKnowledgeGraph(source: GraphSource, quality: Quality): KnowledgeGraph3D {
  const target = Math.min(MAX_NODES, targetNodeCount(quality));
  const coreCount = Math.round(target * 0.08);
  const sourceClusters = normalizeClusters(source, MAX_NODES - coreCount - MAX_CLUSTERS - 1);
  const rand = seededRandom(hashSeed(sourceClusters.map((cluster) => cluster.id).join("|")));

  const nodes: KnowledgeNode[] = [];
  const edges: KnowledgeEdge[] = [];
  const longLinks: LongLink[] = [];
  const clusters: KnowledgeCluster[] = [];
  const indexById = new Map<string, number>();
  const edgeKeys = new Set<string>();
  const parentOf: number[] = [];

  const addEdge = (a: number, b: number, kind: EdgeKind): boolean => {
    if (a === b) return false;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (edgeKeys.has(key)) return false;
    edgeKeys.add(key);
    edges.push({ source: a, target: b, kind });
    return true;
  };

  const neighbours = new Map<string, string[]>();
  for (const link of source.links) {
    neighbours.set(link.source, [...(neighbours.get(link.source) ?? []), link.target]);
    neighbours.set(link.target, [...(neighbours.get(link.target) ?? []), link.source]);
  }

  // Share the filler budget by the square root of real size, so small brains stay visible.
  const real = sourceClusters.reduce((sum, cluster) => sum + cluster.members.length, 0);
  const filler = Math.max(0, target - coreCount - sourceClusters.length - 1 - real);
  const brains = sourceClusters.length;
  const topicLimit = brains === 1 ? SOLO_TOPICS.limit : brains <= 5 ? 3 : brains <= 9 ? 2 : brains <= 12 ? 1 : 0;
  const split = sourceClusters.map((cluster) => splitTopics(cluster.members, neighbours, topicLimit, brains === 1));
  const ringed = brains === 1 && split[0].topics.length >= SOLO_TOPICS.least;
  const orbits: Array<{ id: string; name: string; datasetId?: string; members: SourceMember[]; head?: SourceMember }> =
    sourceClusters.map((cluster, i) => ({ ...cluster, members: split[i].rest }));
  if (ringed) {
    const { datasetId } = sourceClusters[0];
    orbits.push(...split[0].topics.map(({ head, members }) => ({ id: head.id, name: head.name, datasetId, members, head })));
  }
  const total = orbits.length;
  const topics = ringed ? [] : split.flatMap((part, i) => part.topics.map((topic, berth) => ({ ...topic, home: i + 1, berth })));
  const weightOf = (size: number) => Math.sqrt(size + 24);
  const weights = orbits.map((orbit) => weightOf(orbit.members.length));
  const topicWeights = topics.map((topic) => weightOf(topic.members.length) * 0.24);
  const weightSum = [...weights, ...topicWeights].reduce((sum, weight) => sum + weight, 0);
  const counts = orbits.map((orbit, i) => orbit.members.length + Math.floor((weights[i] / weightSum) * filler));
  const topicCounts = topics.map((topic, i) => topic.members.length + Math.floor((topicWeights[i] / weightSum) * filler));

  const growCluster = (index: number, form: ClusterForm, radius: number, count: number, members: SourceMember[], hub: number) => {
    const slots = buildSlots(form, radius, count, rand);
    const taken = new Int32Array(slots.length).fill(-1);
    const placed = new Map<string, { node: number; level: number }>();
    const levelStart = [0, 0, 0, 0, 0, slots.length];
    for (let level = 1; level <= 4; level += 1) {
      const start = slots.findIndex((slot) => slot.level >= level);
      levelStart[level] = start < 0 ? slots.length : start;
    }
    const base = nodes.length;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      nodes.push({
        id: `syn-${index}-${i}`,
        name: "",
        kind: "synapse",
        cluster: index,
        level: slot.level,
        importance: 0.12 + rand() * 0.3,
        origin: "echo",
        anchor: -1,
        x: slot.x,
        y: slot.y,
        z: slot.z,
      });
    }

    const parents = new Int32Array(slots.length).fill(-1);
    for (const { member, parent } of hierarchy(members, neighbours, levelStart[2])) {
      const parentPlace = parent ? placed.get(parent) : undefined;
      const from = levelStart[Math.min(4, (parentPlace?.level ?? 0) + 1)];
      let best = -1;
      let bestScore = Infinity;
      for (let pass = 0; pass < 2 && best < 0; pass += 1) {
        for (let i = pass === 0 ? from : 0; i < slots.length; i += 1) {
          if (taken[i] >= 0) continue;
          // Without a parent the first free slot is the innermost one.
          const score = parentPlace ? distanceSq(slots[i], nodes[parentPlace.node]) : i;
          if (score < bestScore) {
            bestScore = score;
            best = i;
          }
          if (!parentPlace) break;
        }
      }
      if (best < 0) break;
      taken[best] = 1;
      const nodeIndex = base + best;
      const node = nodes[nodeIndex];
      node.id = member.id;
      node.name = member.name;
      node.kind = "entity";
      node.origin = "real";
      node.anchor = nodeIndex;
      node.type = member.type;
      node.text = member.text;
      node.importance = Math.min(1, Math.max(0.3, member.importance || 0.5));
      if (parentPlace) parents[best] = parentPlace.node;
      placed.set(member.id, { node: nodeIndex, level: node.level });
      if (!indexById.has(member.id)) indexById.set(member.id, nodeIndex);
    }

    for (let i = 0; i < slots.length; i += 1) {
      const level = slots[i].level;
      let parent = parents[i];
      if (parent < 0 && level === 1) parent = hub;
      if (parent < 0) {
        let best = Infinity;
        for (let j = levelStart[level - 1]; j < levelStart[level]; j += 1) {
          const score = distanceSq(slots[i], slots[j]);
          if (score < best) {
            best = score;
            parent = base + j;
          }
        }
      }
      parentOf[base + i] = parent < 0 ? hub : parent;
      addEdge(parentOf[base + i], base + i, "tree");
    }

    // Short arcs along each shell.
    for (let level = 2; level <= 4; level += 1) {
      const start = levelStart[level];
      const end = levelStart[level + 1];
      const reach = (radius * (level === 2 ? 0.62 : level === 3 ? 0.44 : 0.34)) ** 2;
      for (let i = start; i < end; i += 1) {
        const wanted = rand() < 0.36 ? 2 : 1;
        let firstIndex = -1;
        let secondIndex = -1;
        let firstScore = reach;
        let secondScore = reach;
        for (let j = start; j < end; j += 1) {
          if (j === i) continue;
          const score = distanceSq(slots[i], slots[j]);
          if (score < firstScore) {
            secondScore = firstScore;
            secondIndex = firstIndex;
            firstScore = score;
            firstIndex = j;
          } else if (score < secondScore) {
            secondScore = score;
            secondIndex = j;
          }
        }
        if (firstIndex >= 0) addEdge(base + i, base + firstIndex, "lateral");
        if (wanted > 1 && secondIndex >= 0) addEdge(base + i, base + secondIndex, "lateral");
      }
    }
  };

  nodes.push({ id: "core", name: source.title, kind: "core", cluster: 0, level: 0, importance: 1, origin: "real", anchor: 0, x: 0, y: 0, z: 0 });
  clusters.push({
    id: "core", name: source.title, hub: 0, nodeCount: coreCount, form: "sphere", radius: CORE_RADIUS,
    orbitRadius: 0, band: 0, phase: 0, slack: 0, tiltX: 0, tiltZ: 0, lift: 0, home: 0,
  });
  growCluster(0, "sphere", CORE_RADIUS, coreCount, [], 0);

  const radii = counts.map((count) => Math.min(6.4, Math.max(2.8, 2.15 * Math.cbrt(count / 60))));
  const largest = Math.max(...radii);
  const innerCount = total <= 4 ? total : Math.floor(total * 0.4);
  const ringFor = (slice: number[], minimum: number) =>
    Math.max(minimum, slice.reduce((sum, radius) => sum + radius * 2 + 2.6, 0) / (Math.PI * 2));
  const innerRing = ringFor(radii.slice(0, innerCount), 8.6 + largest);
  const outerRing = ringFor(radii.slice(innerCount), innerRing + largest * 2 + 0.6);

  orbits.forEach((cluster, i) => {
    const index = i + 1;
    const { head } = cluster;
    const inner = i < innerCount;
    const slot = inner ? i : i - innerCount;
    const slots = inner ? innerCount : total - innerCount;
    const orbitRadius = inner ? innerRing : outerRing;
    const free = (Math.PI * 2) / slots - (radii[i] * 2 + 1) / orbitRadius;
    const hub = nodes.length;
    nodes.push({
      id: head ? head.id : `hub-${cluster.id}`, name: cluster.name, kind: head ? "entity" : "hub", cluster: index, level: 0,
      importance: 0.95, origin: "real", anchor: hub, type: head?.type, text: head?.text, x: 0, y: 0, z: 0,
    });
    if (!indexById.has(cluster.id)) indexById.set(cluster.id, hub);
    clusters.push({
      id: cluster.id,
      name: cluster.name,
      datasetId: cluster.datasetId,
      hub,
      nodeCount: counts[i],
      form: FORMS[i % FORMS.length],
      radius: radii[i],
      orbitRadius,
      band: inner ? 0 : 1,
      phase: (slot / slots) * Math.PI * 2 + (inner ? 0.5 : 0),
      slack: Math.min(0.42, Math.max(0, free * 0.42)),
      tiltX: (rand() - 0.5) * 0.34 + (inner ? 0.16 : -0.1),
      tiltZ: (rand() - 0.5) * 0.34,
      lift: (rand() - 0.5) * (inner ? 3 : 7),
      home: head ? 1 : index,
    });
    growCluster(index, FORMS[i % FORMS.length], radii[i], counts[i], cluster.members, hub);
    longLinks.push({ source: 0, target: hub, kind: "trunk" });
  });

  topics.forEach(({ head, members, home, berth }, i) => {
    const index = clusters.length;
    const brain = clusters[home];
    const hub = nodes.length;
    const radius = Math.min(2.4, Math.max(1.3, 1.5 * Math.cbrt(topicCounts[i] / 60)));
    const [out, up, side] = BERTHS[home <= innerCount && innerCount < total ? "inner" : "outer"][berth % 3];
    const reach = brain.radius * 1.2 + radius + 1.1;
    nodes.push({
      id: head.id, name: head.name, kind: "entity", cluster: index, level: 0, importance: 0.95,
      origin: "real", anchor: hub, type: head.type, text: head.text, x: 0, y: 0, z: 0,
    });
    if (!indexById.has(head.id)) indexById.set(head.id, hub);
    clusters.push({
      id: head.id, name: head.name, datasetId: brain.datasetId, hub, nodeCount: topicCounts[i], form: "sphere", radius,
      orbitRadius: brain.orbitRadius + out * reach, band: brain.band, phase: rand() * Math.PI * 2, slack: 0,
      tiltX: (rand() - 0.5) * 0.6, tiltZ: (rand() - 0.5) * 0.6, lift: 0, home, berth: { reach, out, up, side },
    });
    growCluster(index, "sphere", radius, topicCounts[i], members, hub);
    longLinks.push({ source: brain.hub, target: hub, kind: "trunk" });
  });

  const relations = new Map<number, Relation[]>();
  const relate = (from: number, to: number, relation?: string) => {
    const list = relations.get(from) ?? [];
    if (!list.some((item) => item.node === to)) list.push({ node: to, relation });
    relations.set(from, list);
  };
  const stated = new Map<number, string[]>();
  let bridges = 0;
  for (const link of source.links) {
    const a = indexById.get(link.source);
    const b = indexById.get(link.target);
    if (a == null || b == null || a === b) continue;
    const relation = relationName(link.relation);
    relate(a, b, relation);
    relate(b, a, relation);
    const sentence = [nodes[a].name, relation ?? "—", nodes[b].name].join(" ");
    for (const end of [a, b]) stated.set(end, [...(stated.get(end) ?? []), sentence]);
    if (nodes[a].cluster === nodes[b].cluster) addEdge(a, b, "link");
    // A brain's texts mention all of its topics; drawn, those strands would bury the relations between topics.
    else if (bridges < MAX_BRIDGES && !(isBookkeeping(link.relation) && clusters[nodes[a].cluster].home === clusters[nodes[b].cluster].home)) {
      longLinks.push({ source: a, target: b, kind: "bridge" });
      bridges += 1;
    }
  }

  describeFillers(nodes, parentOf, stated);

  // Ambient fibres between neighbouring clusters. They only join unnamed nodes, so they never
  // claim a relation between two pieces of real knowledge.
  if (total > 1) {
    const ranges = clusters.map((cluster) => [cluster.hub + 1, cluster.hub + cluster.nodeCount] as const);
    const perPair = quality === "high" ? 22 : 10;
    const pickAmbient = (index: number): number => {
      const [from, to] = ranges[index];
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const candidate = from + Math.floor(rand() * (to - from + 1));
        if (nodes[candidate]?.kind === "synapse") return candidate;
      }
      return -1;
    };
    for (let i = 0; i < total; i += 1) {
      for (const step of total > 4 ? [1, 3] : [1]) {
        const a = i + 1;
        const b = ((i + step) % total) + 1;
        if (a === b) continue;
        for (let k = 0; k < perPair / step; k += 1) {
          const from = pickAmbient(a);
          const to = pickAmbient(b);
          if (from >= 0 && to >= 0) longLinks.push({ source: from, target: to, kind: "bridge" });
        }
      }
    }
    for (let index = total + 1; index < clusters.length; index += 1) {
      for (let k = 0; k < perPair / 2; k += 1) {
        const from = pickAmbient(clusters[index].home);
        const to = pickAmbient(index);
        if (from >= 0 && to >= 0) longLinks.push({ source: from, target: to, kind: "bridge" });
      }
    }
  }

  const extent = clusters.reduce((max, cluster) => Math.max(max, cluster.orbitRadius + cluster.radius), CORE_RADIUS);
  return {
    nodes,
    edges,
    longLinks,
    clusters,
    brainCount: brains,
    orbitCount: total,
    adjacency: buildAdjacency(nodes.length, edges, longLinks, rand),
    relations,
    namedCount: nodes.reduce((sum, node) => sum + (node.kind === "entity" ? 1 : 0), 0),
    extent,
  };
}

/** Relations the pipeline itself creates; all others come from the text and are shown as written. */
const PIPELINE_RELATIONS: Record<string, string> = {
  contains: "包含",
  is_part_of: "属于",
  made_from: "提炼自",
  summarizes: "概括",
  summarized_in: "概括于",
  next_chunk: "下一段",
};

function isBookkeeping(relation: string | undefined): boolean {
  return relation !== undefined && (relation in PIPELINE_RELATIONS || relation === "is_a" || relation === "belongs_to_set");
}

function relationName(relation: string | undefined): string | undefined {
  return relation ? PIPELINE_RELATIONS[relation] ?? relation.replaceAll("_", " ") : undefined;
}

/** Sentences of a stored text that can stand on their own. */
export function excerpts(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const part of text.split(/(?<=[。！？；!?;])|(?<=\.)\s|\n/)) {
    const sentence = part.replace(/^[\s\-*#•·\d.、]+/, "").trim();
    if (sentence.length >= 6 && sentence.length <= 160) seen.add(sentence);
  }
  return [...seen];
}

/** Gives every filler node something to say that the named node it grows from already contains. */
function describeFillers(nodes: KnowledgeNode[], parentOf: number[], stated: Map<number, string[]>): void {
  const ranked = nodes
    .flatMap((node, index) => (node.kind === "entity" ? [index] : []))
    .sort((a, b) => nodes[b].importance - nodes[a].importance);
  const pools = new Map<number, Array<{ origin: NodeOrigin; name: string }>>();
  const used = new Map<number, number>();
  let mirrored = 0;
  nodes.forEach((node, index) => {
    if (node.kind !== "synapse") return;
    // The nucleus belongs to no brain; its nodes stand for the most important knowledge of all of them.
    const anchor = node.cluster === 0
      ? ranked[mirrored++ % Math.max(1, ranked.length)] ?? 0
      : nodes[parentOf[index]]?.anchor ?? 0;
    node.anchor = anchor;
    let pool = pools.get(anchor);
    if (!pool) {
      pool = [
        ...excerpts(nodes[anchor].text).map((name) => ({ origin: "excerpt" as const, name })),
        ...(stated.get(anchor) ?? []).map((name) => ({ origin: "relation" as const, name })),
        { origin: "echo" as const, name: nodes[anchor].name },
      ];
      pools.set(anchor, pool);
    }
    const turn = used.get(anchor) ?? 0;
    used.set(anchor, turn + 1);
    const { origin, name } = pool[turn % pool.length];
    node.origin = origin;
    node.name = name;
  });
}

const LATENCY = { tree: 0.24, lateral: 0.46, link: 0.3, trunk: 1.15, bridge: 1.5 } as const;

function buildAdjacency(count: number, edges: KnowledgeEdge[], longLinks: LongLink[], rand: () => number): Adjacency {
  const all = [...edges, ...longLinks];
  const offsets = new Int32Array(count + 1);
  for (const edge of all) {
    offsets[edge.source + 1] += 1;
    offsets[edge.target + 1] += 1;
  }
  for (let i = 0; i < count; i += 1) offsets[i + 1] += offsets[i];
  const cursor = offsets.slice(0, count);
  const neighbors = new Int32Array(all.length * 2);
  const latency = new Float32Array(all.length * 2);
  for (const edge of all) {
    // Uneven latencies keep a wavefront ragged instead of a perfect expanding ring.
    const seconds = LATENCY[edge.kind] * (0.65 + rand() * 0.8);
    neighbors[cursor[edge.source]] = edge.target;
    latency[cursor[edge.source]] = seconds;
    cursor[edge.source] += 1;
    neighbors[cursor[edge.target]] = edge.source;
    latency[cursor[edge.target]] = seconds;
    cursor[edge.target] += 1;
  }
  return { offsets, neighbors, latency };
}
