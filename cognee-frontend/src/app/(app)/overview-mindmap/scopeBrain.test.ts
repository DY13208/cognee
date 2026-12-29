import { scopeToDocuments, sharesOneGraph } from "./scopeBrain";

const shared = {
  nodes: [
    { id: "d1", type: "TextDocument", stage: "document" },
    { id: "d2", type: "TextDocument", stage: "document" },
    { id: "c1", type: "DocumentChunk", stage: "chunk", document_id: "d1" },
    { id: "c2", type: "DocumentChunk", stage: "chunk" },
    { id: "s1", type: "TextSummary", stage: "summary" },
    { id: "only1", type: "Entity", stage: "entity" },
    { id: "only2", type: "Entity", stage: "entity" },
    { id: "both", type: "Entity", stage: "entity" },
  ],
  links: [
    { source: "c1", target: "d1", relation: "is_part_of" },
    { source: "c2", target: "d2", relation: "is_part_of" },
    { source: "s1", target: "c1", relation: "made_from" },
    { source: "c1", target: "only1", relation: "contains" },
    { source: "c1", target: "both", relation: "contains" },
    { source: "c2", target: "both", relation: "contains" },
    { source: "c2", target: "only2", relation: "contains" },
    { source: "only1", target: "only2", relation: "triggers" },
    { source: "only1", target: "both", relation: "triggers" },
  ],
};

describe("scopeBrain", () => {
  it("notices when two brains are answered with the same graph", () => {
    expect(sharesOneGraph([shared, shared])).toBe(true);
    expect(sharesOneGraph([shared, undefined])).toBe(false);
    expect(sharesOneGraph([scopeToDocuments(shared, ["d1"]), scopeToDocuments(shared, ["d2"])])).toBe(false);
  });

  it("keeps only what comes from the brain's own documents", () => {
    const first = scopeToDocuments(shared, ["d1"]);
    expect(first.nodes.map((node) => node.id)).toEqual(["d1", "c1", "s1", "only1", "both"]);
    expect(first.links).toHaveLength(5);
    const second = scopeToDocuments(shared, ["d2"]);
    expect(second.nodes.map((node) => node.id)).toEqual(["d2", "c2", "only2", "both"]);
  });

  it("gives a brain without documents nothing from the others", () => {
    expect(scopeToDocuments(shared, [])).toEqual({ nodes: [], links: [] });
  });
});
