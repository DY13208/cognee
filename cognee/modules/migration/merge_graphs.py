"""Deterministic graph union with typed entity identity and lossless provenance.

Inputs are ordered by preference: the first source supplies displayed values.
This module is pure: it neither reads databases nor deletes source datasets.
"""

from copy import deepcopy
from uuid import NAMESPACE_URL, uuid5


def verify_graph_snapshot(expected: dict, actual: dict) -> None:
    """Fail closed if any node, edge or saved content property has changed.

    Storage timestamps are operational and intentionally excluded. Added nodes,
    edges, and non-null properties are considered changes too.
    """

    def clean(properties):
        return {
            k: v
            for k, v in properties.items()
            if k not in ("created_at", "updated_at") and v is not None
        }

    expected_nodes = {str(n["id"]): clean(n) for n in expected["nodes"]}
    actual_nodes = {str(n["id"]): clean(n) for n in actual["nodes"]}
    if expected_nodes != actual_nodes:
        raise ValueError("Node snapshot properties or identities changed")
    expected_edges = {(s, t, r): clean(p) for s, t, r, p in expected["edges"]}
    actual_edges = {(s, t, r): clean(p) for s, t, r, p in actual["edges"]}
    if len(expected_edges) != len(expected["edges"]) or len(actual_edges) != len(actual["edges"]):
        raise ValueError("Edge identities are ambiguous")
    if expected_edges != actual_edges:
        raise ValueError("Edge snapshot properties or identities changed")


def _normalize(value):
    return " ".join(str(value or "").split()).casefold()


def _remap(value, mapping):
    if isinstance(value, str):
        return mapping.get(value, value)
    if isinstance(value, list):
        return [_remap(item, mapping) for item in value]
    if isinstance(value, dict):
        return {key: _remap(item, mapping) for key, item in value.items()}
    return value


def merge_graphs(sources: list[dict], target: str) -> dict:
    """Union raw nodes and (source, target, relation, properties) edge tuples.

    Entity identity uses normalized names and the complete set of ``is_a``
    EntityType names. Untyped/unnamed entities keep source-local identity.
    Non-entity records remain distinct. Exact source values are retained in
    ``metadata.merge_sources`` for nodes and ``merge_sources`` for edges.
    """
    if not sources or not target:
        raise ValueError("Sources and target must be nonempty")
    names = [source["source"] for source in sources]
    if len(names) != len(set(names)):
        raise ValueError("Source identifiers must be unique")
    node_map, groups = {}, {}
    for source in sources:
        source_name = source["source"]
        nodes = {str(n["id"]): n for n in source["nodes"]}
        if len(nodes) != len(source["nodes"]):
            raise ValueError("Duplicate node ID in source")
        entity_types = {}
        for start, end, relation, _ in source["edges"]:
            if start not in nodes or end not in nodes:
                raise ValueError(f"Unresolved edge endpoint in {source_name}")
            if relation == "is_a" and nodes[end]["type"] == "EntityType":
                label = _normalize(nodes[end].get("name"))
                if label:
                    entity_types.setdefault(start, set()).add(label)
        mapping = node_map[source_name] = {}
        for old_id, node in nodes.items():
            name, kind = _normalize(node.get("name")), node["type"]
            types = tuple(sorted(entity_types.get(old_id, ())))
            if kind == "Entity" and name and types:
                identity = ("Entity", name, types)
            elif kind == "EntityType" and name:
                identity = ("EntityType", name)
            elif kind == "Entity":
                identity = ("untyped-entity", source_name, old_id)
            else:
                identity = ("record", source_name, old_id)
            new_id = str(uuid5(NAMESPACE_URL, f"{target}:{identity!r}"))
            mapping[old_id] = new_id
            groups.setdefault(new_id, []).append((source_name, node))
    merged_nodes = []
    for new_id, members in groups.items():
        first_source, first = members[0]
        node = _remap(deepcopy(first), node_map[first_source])
        node["id"] = new_id
        metadata = node.get("metadata")
        if not isinstance(metadata, dict):
            metadata = {"source_metadata": metadata}
        metadata["merge_sources"] = [
            {"source": source, "node_id": n["id"], "properties": deepcopy(n)}
            for source, n in members
        ]
        node["metadata"] = metadata
        merged_nodes.append(node)
    merged_edges = {}
    for source in sources:
        source_name = source["source"]
        mapping = node_map[source_name]
        for start, end, relation, original in source["edges"]:
            key = (mapping[start], mapping[end], relation)
            if key not in merged_edges:
                props = _remap(deepcopy(original), mapping)
                props.update(
                    source_node_id=key[0],
                    target_node_id=key[1],
                    relationship_name=relation,
                    edge_object_id=str(uuid5(NAMESPACE_URL, f"{target}:edge:{key!r}")),
                    merge_sources=[],
                )
                merged_edges[key] = props
            merged_edges[key]["merge_sources"].append(
                {
                    "source": source_name,
                    "source_node_id": start,
                    "target_node_id": end,
                    "properties": deepcopy(original),
                }
            )
    return {
        "nodes": merged_nodes,
        "edges": [(*key, props) for key, props in merged_edges.items()],
        "node_map": node_map,
        "input_nodes": sum(len(s["nodes"]) for s in sources),
        "input_edges": sum(len(s["edges"]) for s in sources),
    }
