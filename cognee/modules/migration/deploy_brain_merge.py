"""One-time, offline deployment migration: keep a single production brain.

``yiran`` is appended to the live ``yiran_cpd`` brain, ``liangce`` is backed up and removed.
Nothing that already exists in ``yiran_cpd`` is rewritten: ids, properties and embeddings of its
own nodes stay as they are, so everything that refers to them keeps working.

Invoked by scripts/compose-up.sh while API/MCP writers are stopped. Exact dataset ids, names and
the owner are pinned, so other workspaces are never touched. Every step can be repeated: an
interrupted run is simply started again, and sources are deleted only after the target has been
read back and compared.
"""

import argparse
import asyncio
import hashlib
import json
import os
import shutil
from collections import defaultdict
from copy import deepcopy
from dataclasses import astuple
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote, urlparse
from uuid import UUID, uuid5

OWNER = "418fe831-2c54-489d-af03-4727f52c29be"
TARGET_NAME = "yiran_cpd"
TARGET_ID = "dd3aa689-ec26-5887-9730-310eec869d1c"
MERGE_IDS = {"yiran": "a6730829-09a9-5de8-94a5-e72ed53b547b"}
DROP_IDS = {"liangce": "eb595e6c-1863-5680-9c9b-bab3cfa05218"}
MIGRATION_ID = "production-yiran-into-yiran-cpd-v1"
WRITE_BATCH = 200


def choose_action(rows: list[dict], completed: bool) -> bool:
    """Decide without side effects whether the migration has to run."""
    if completed:
        # A client may recreate a brain under the same name, which yields the same id. That is
        # new data and must never be removed by a later deployment.
        return False
    pinned = {**MERGE_IDS, **DROP_IDS, TARGET_NAME: TARGET_ID}
    found = {str(row["id"]): row for row in rows if str(row["id"]) in pinned.values()}
    for name, dataset_id in pinned.items():
        row = found.get(dataset_id)
        if row and (row["name"] != name or str(row["owner_id"]) != OWNER):
            raise ValueError("Pinned production dataset identity changed")
    if not any(dataset_id in found for dataset_id in (*MERGE_IDS.values(), *DROP_IDS.values())):
        return False
    if TARGET_ID not in found:
        raise ValueError(f"Target brain {TARGET_NAME} is missing; refusing to remove its sources")
    return True


def plan_append(source: dict, target: dict) -> dict:
    """What has to be added to ``target`` so that it contains ``source``.

    Node ids are derived from content, so an entity both brains know already has one id. The
    target's version of such a node wins; the source's version stays available in the backup.
    """
    existing = {node["id"]: node for node in target["nodes"]}
    nodes, shared = [], []
    for node in source["nodes"]:
        known = existing.get(node["id"])
        if known is None:
            nodes.append(node)
        elif known.get("type") != node.get("type"):
            raise ValueError("Same node id with different types in source and target")
        else:
            shared.append(node["id"])
    known_edges = {tuple(edge[:3]) for edge in target["edges"]}
    edges = [edge for edge in source["edges"] if tuple(edge[:3]) not in known_edges]
    return {"nodes": nodes, "edges": edges, "shared": shared}


def move_pipeline_status(status: dict | None, source_id: str, target_id: str) -> dict | None:
    """Completion is recorded per dataset; without this the moved document is extracted again."""
    if not status:
        return status
    moved = deepcopy(dict(status))
    for per_dataset in moved.values():
        if isinstance(per_dataset, dict) and source_id in per_dataset:
            per_dataset[target_id] = per_dataset.pop(source_id)
    return moved


def rekey(source_ref_key: str, target_id: str) -> str:
    from cognee.infrastructure.databases.provenance.source_refs import (
        make_chunk_source_ref_key,
        make_source_ref_key,
        parse_source_ref_key,
    )

    ref = parse_source_ref_key(source_ref_key)
    if ref.chunk_id is None:
        return make_source_ref_key(UUID(target_id), ref.data_id)
    return make_chunk_source_ref_key(UUID(target_id), ref.data_id, ref.chunk_id)


def _save(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=1, default=str), encoding="utf-8"
    )
    temporary.replace(path)


def _file(uri: str) -> Path:
    parsed = urlparse(uri)
    if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
        raise ValueError("This migration requires locally stored original files")
    return Path(unquote(parsed.path))


def _sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _json(value):
    return json.loads(json.dumps(value, default=str))


def _row(item) -> dict:
    return {column.name: getattr(item, column.name) for column in item.__table__.columns}


def _say(message: str) -> None:
    print(f"[{MIGRATION_ID}] {message}", flush=True)


def _context(dataset_id: str):
    from cognee.context_global_variables import set_database_global_context_variables

    return set_database_global_context_variables(UUID(dataset_id), UUID(OWNER))


async def _read_graph(dataset_id: str) -> dict:
    from cognee.infrastructure.databases.graph import get_graph_engine

    async with _context(dataset_id):
        nodes, edges = await (await get_graph_engine()).get_graph_data()
    return {
        "nodes": [{**props, "id": str(node_id)} for node_id, props in nodes],
        "edges": [(str(s), str(t), str(r), props) for s, t, r, props in edges],
    }


async def _read_refs(dataset_id: str) -> tuple[dict, dict]:
    """Which documents own each node and edge."""
    from cognee.infrastructure.databases.graph import get_graph_engine

    async with _context(dataset_id):
        engine = await get_graph_engine()
        return (
            await engine.find_node_source_refs_by_dataset(dataset_id),
            await engine.find_edge_source_refs_by_dataset(dataset_id),
        )


async def _require_graph_ownership(dataset_ids: list[str]) -> None:
    from cognee.context_global_variables import backend_access_control_enabled
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.provenance.markers import stores_provenance_in_graph

    if not backend_access_control_enabled():
        raise RuntimeError("Brains share one graph in this deployment; refusing migration")
    for dataset_id in dataset_ids:
        async with _context(dataset_id):
            engine = await get_graph_engine()
            # An empty graph is what an interrupted deletion leaves behind.
            if not await engine.is_empty() and not await stores_provenance_in_graph(engine):
                raise RuntimeError(
                    f"Graph {dataset_id} predates in-graph ownership; refusing migration"
                )


async def _documents(db, dataset_id: str) -> list:
    from sqlalchemy import select

    from cognee.modules.data.models import Data

    async with db.get_async_session() as session:
        statement = select(Data).where(Data.dataset_id == UUID(dataset_id)).order_by(Data.id)
        return list((await session.scalars(statement)).all())


async def _backup(db, folder: Path, name: str, dataset_id: str) -> dict:
    """Graph, ownership, document rows, files and every other row that names the dataset."""
    from sqlalchemy import inspect, select

    from cognee.infrastructure.databases.relational import Base

    graph = await _read_graph(dataset_id)
    node_refs, edge_refs = await _read_refs(dataset_id)
    documents = await _documents(db, dataset_id)
    files = []
    for document in documents:
        for field in ("raw_data_location", "original_data_location"):
            uri = getattr(document, field)
            if not uri:
                continue
            copy = folder / name / "files" / str(document.id) / field
            copy.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(_file(uri), copy)
            sha = _sha(copy)
            if sha != _sha(_file(uri)):
                raise RuntimeError("Original file backup checksum mismatch")
            files.append({"uri": uri, "backup": str(copy), "sha256": sha})
    tables = {}
    async with db.engine.connect() as connection:
        present = set(await connection.run_sync(lambda sync: inspect(sync).get_table_names()))
        for table in Base.metadata.sorted_tables:
            # dataset_database holds connection secrets; documents are stored above.
            if "dataset_id" not in table.c or table.name not in present:
                continue
            if table.name in ("dataset_database", "data"):
                continue
            rows = await connection.execute(
                select(table).where(table.c.dataset_id == UUID(dataset_id))
            )
            tables[table.name] = [dict(row._mapping) for row in rows]
    backup = {
        "name": name,
        "dataset_id": dataset_id,
        "graph": graph,
        "node_refs": node_refs,
        "edge_refs": [[*astuple(edge), keys] for edge, keys in edge_refs.items()],
        "documents": [_row(document) for document in documents],
        "files": files,
        "tables": tables,
    }
    _save(folder / name / "snapshot.json", backup)
    _say(
        f"backed up {name}: {len(graph['nodes'])} nodes, {len(graph['edges'])} edges, "
        f"{len(documents)} documents"
    )
    return {**backup, "edge_refs": edge_refs}


async def _append(source: dict, before: dict) -> dict:
    """Add the source graph to the target, with ownership and embeddings; return the result."""
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.vector import get_vector_engine_async
    from cognee.modules.migration.merge_graphs import verify_graph_snapshot
    from cognee.modules.migration.snapshot import rehydrate_node
    from cognee.tasks.storage.index_data_points import index_data_points
    from cognee.tasks.storage.index_graph_edges import _get_edge_text, index_graph_edges

    plan = plan_append(source["graph"], before)
    expected = {
        "nodes": [*before["nodes"], *plan["nodes"]],
        "edges": [*before["edges"], *plan["edges"]],
    }
    run_id = str(uuid5(UUID(TARGET_ID), MIGRATION_ID))
    node_groups, edge_groups = defaultdict(list), defaultdict(list)
    for node_id, keys in source["node_refs"].items():
        node_groups[tuple(sorted(rekey(key, TARGET_ID) for key in keys))].append(node_id)
    for edge, keys in source["edge_refs"].items():
        edge_groups[tuple(sorted(rekey(key, TARGET_ID) for key in keys))].append(edge)

    async with _context(TARGET_ID):
        engine = await get_graph_engine()
        for start in range(0, len(plan["nodes"]), WRITE_BATCH):
            batch = plan["nodes"][start : start + WRITE_BATCH]
            await engine.add_nodes([SimpleNamespace(**deepcopy(node)) for node in batch])
        for start in range(0, len(plan["edges"]), WRITE_BATCH):
            await engine.add_edges(plan["edges"][start : start + WRITE_BATCH])
        for keys, node_ids in node_groups.items():
            await engine.attach_node_source_refs(node_ids, list(keys), run_id)
        for keys, edges in edge_groups.items():
            await engine.attach_edge_source_refs(edges, list(keys), run_id)
    after = await _read_graph(TARGET_ID)
    verify_graph_snapshot(expected, after)
    node_refs, edge_refs = await _read_refs(TARGET_ID)
    for groups, actual in ((node_groups, node_refs), (edge_groups, edge_refs)):
        for keys, items in groups.items():
            if any(not set(keys) <= set(actual.get(item, ())) for item in items):
                raise RuntimeError("Document ownership was not carried over completely")
    _say(
        f"graph verified: {len(plan['nodes'])} nodes and {len(plan['edges'])} edges added, "
        f"{len(plan['shared'])} nodes already known; embedding"
    )

    # Everything the source contains is embedded, not just what this run added: a run that
    # stopped between graph and vectors would otherwise leave nodes nobody can search for.
    source_ids = {node["id"] for node in source["graph"]["nodes"]}
    points = [rehydrate_node(node) for node in after["nodes"] if node["id"] in source_ids]
    texts = {_get_edge_text(edge) for edge in source["graph"]["edges"]}
    async with _context(TARGET_ID):
        vector = await get_vector_engine_async()
        await index_data_points(points, vector_engine=vector)
        # Edge types carry a count, so they are rebuilt from all edges that share the text.
        await index_graph_edges(
            [edge for edge in after["edges"] if _get_edge_text(edge) in texts],
            vector_engine=vector,
        )
        wanted = defaultdict(set)
        for point in points:
            for field in (point.metadata or {}).get("index_fields", []):
                if getattr(point, field, None) is not None:
                    wanted[f"{type(point).__name__}_{field}"].add(str(point.id))
        for collection, ids in wanted.items():
            stored = await vector.retrieve(collection, sorted(ids))
            if {str(item.id) for item in stored} != ids:
                raise RuntimeError(f"Embeddings missing in {collection}")
    _say(f"embeddings verified: {sum(len(ids) for ids in wanted.values())}")
    return expected


async def _move_documents(db, source_id: str) -> None:
    """Hand the rows over. Ids and files stay, so every reference to a document stays valid."""
    from sqlalchemy import select, update

    from cognee.modules.data.models import Data
    from cognee.modules.provenance.edge_evidence.models import ProvenanceEdgeEvidence

    async with db.get_async_session() as session:
        rows = await session.scalars(select(Data).where(Data.dataset_id == UUID(source_id)))
        for document in rows.all():
            document.dataset_id = UUID(TARGET_ID)
            document.pipeline_status = move_pipeline_status(
                document.pipeline_status, source_id, TARGET_ID
            )
        await session.execute(
            update(ProvenanceEdgeEvidence)
            .where(ProvenanceEdgeEvidence.dataset_id == UUID(source_id))
            .values(dataset_id=UUID(TARGET_ID))
        )
        await session.commit()


async def run(check: bool = False) -> bool:
    from sqlalchemy import select
    from sqlalchemy.exc import OperationalError, ProgrammingError

    from cognee.base_config import get_base_config
    from cognee.infrastructure.databases.relational import get_relational_engine
    from cognee.modules.data.models import Dataset

    root = Path(get_base_config().system_root_directory) / "deployment-migrations" / MIGRATION_ID
    marker = root / "complete.json"
    db = get_relational_engine()

    async def dataset_rows() -> list[dict]:
        async with db.get_async_session() as session:
            result = await session.execute(select(Dataset.id, Dataset.name, Dataset.owner_id))
            return [dict(row._mapping) for row in result.all()]

    try:
        rows = await dataset_rows()
    except (OperationalError, ProgrammingError) as error:
        # Fresh databases have no datasets to migrate. Do not mask connection failures.
        message = str(error).lower()
        if check and (
            "no such table: datasets" in message
            or ("datasets" in message and "does not exist" in message)
        ):
            return False
        raise
    needed = choose_action(rows, marker.exists())
    if check or not needed:
        _say("pending" if needed else "not needed")
        return needed
    if os.getenv("BRAIN_MERGE_OFFLINE") != "1":
        raise RuntimeError("Migration requires stopped API/MCP writers")

    from cognee.api.v1.datasets.datasets import datasets
    from cognee.modules.migration.merge_graphs import verify_graph_snapshot
    from cognee.modules.users.models import User

    async with db.get_async_session() as session:
        user = await session.get(User, UUID(OWNER))
    if user is None:
        raise RuntimeError("Pinned owner not found")
    present = {str(row["id"]) for row in rows}
    merging = {name: i for name, i in MERGE_IDS.items() if i in present}
    dropping = {name: i for name, i in DROP_IDS.items() if i in present}
    await _require_graph_ownership([TARGET_ID, *merging.values(), *dropping.values()])

    # A fresh folder per run: a repeated run never overwrites the first, complete backup.
    folder = root / datetime.now(timezone.utc).strftime("backup-%Y%m%dT%H%M%S%fZ")
    target = await _backup(db, folder, TARGET_NAME, TARGET_ID)
    sources = {
        name: await _backup(db, folder, name, dataset_id)
        for name, dataset_id in {**merging, **dropping}.items()
    }

    expected = target["graph"]
    document_ids = {str(row["id"]) for row in target["documents"]}
    files = list(target["files"])
    for name, dataset_id in merging.items():
        expected = await _append(sources[name], expected)
        await _move_documents(db, dataset_id)
        document_ids |= {str(row["id"]) for row in sources[name]["documents"]}
        files += sources[name]["files"]

    async def verify_target() -> None:
        verify_graph_snapshot(expected, await _read_graph(TARGET_ID))
        if {str(document.id) for document in await _documents(db, TARGET_ID)} != document_ids:
            raise RuntimeError("Target document inventory mismatch")
        for info in files:
            if _sha(_file(info["uri"])) != info["sha256"]:
                raise RuntimeError("Target original file missing or changed")

    # Check the target and every source before deleting any of them.
    await verify_target()
    for name, dataset_id in {**merging, **dropping}.items():
        verify_graph_snapshot(sources[name]["graph"], await _read_graph(dataset_id))
        current = _json([_row(document) for document in await _documents(db, dataset_id)])
        if current != ([] if name in merging else _json(sources[name]["documents"])):
            raise RuntimeError(f"Documents of {name} changed during the migration")
    for name, dataset_id in {**merging, **dropping}.items():
        await datasets.empty_dataset(UUID(dataset_id), user)
        _say(f"removed {name}")
    await verify_target()
    left = {str(row["id"]) for row in await dataset_rows()}
    if left != present - set(merging.values()) - set(dropping.values()):
        raise RuntimeError("Unexpected dataset inventory after cleanup")
    _save(
        marker,
        {
            "completed_at": datetime.now(timezone.utc),
            "backup": str(folder),
            "nodes": len(expected["nodes"]),
            "edges": len(expected["edges"]),
            "documents": len(document_ids),
        },
    )
    _say(
        f"complete: {TARGET_NAME} has {len(expected['nodes'])} nodes, "
        f"{len(expected['edges'])} edges, {len(document_ids)} documents; backup in {folder}"
    )
    return True


async def _main(check: bool) -> int:
    if check:
        return 10 if await run(True) else 0
    from cognee.modules.migrations.runner import migration_lock

    async with migration_lock():
        await run()
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="Read-only probe: exit 10 when pending"
    )
    raise SystemExit(asyncio.run(_main(parser.parse_args().check)))
