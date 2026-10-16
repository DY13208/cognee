"""Merge local yiran/liangce into ontology, with separate backup/apply/verify/cleanup.

Run inside the local Cognee container. Never accepts a remote API address.
No production credential is required. Backup and target files live on a persistent volume.
"""

import argparse
import asyncio
import hashlib
import json
import os
from collections import Counter
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import NAMESPACE_URL, UUID, uuid5

ROOT = Path("/cognee-storage/data/ontology-merge-20261016")
TARGET = "ontology"
SOURCES = ("yiran", "liangce")
BASE = "http://127.0.0.1:8000"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str), encoding="utf-8")


def digest(content):
    return hashlib.sha256(content).hexdigest()


@asynccontextmanager
async def client():
    import httpx

    from cognee.base_config import get_base_config

    config = get_base_config()
    async with httpx.AsyncClient(base_url=BASE, timeout=180) as result:
        response = await result.post(
            "/api/v1/auth/login",
            data={"username": config.default_user_email, "password": config.default_user_password},
        )
        response.raise_for_status()
        if response.content and response.json().get("access_token"):
            result.headers["Authorization"] = "Bearer " + response.json()["access_token"]
        yield result


async def get_json(http, path):
    response = await http.get(path)
    response.raise_for_status()
    return response.json()


async def backup():
    if (ROOT / "backup.json").exists():
        raise RuntimeError("Backup already exists; refusing to overwrite the recovery copy")
    async with client() as http:
        datasets = await get_json(http, "/api/v1/datasets")
        if any(d["name"] == TARGET for d in datasets):
            raise RuntimeError("Target already exists; refusing to overwrite it")
        manifest = {
            "sources": {},
            "other_datasets": sorted(d["id"] for d in datasets if d["name"] not in SOURCES),
        }
        for name in SOURCES:
            matches = [d for d in datasets if d["name"] == name]
            if len(matches) != 1:
                raise RuntimeError(f"Expected exactly one local {name}")
            ds = matches[0]
            folder = ROOT / "backup" / name
            graph = await get_json(http, f"/api/v1/datasets/{ds['id']}/graph")
            visual = await get_json(
                http, f"/api/v1/visualize/json?dataset_id={ds['id']}&full=true&max_nodes=5000"
            )
            records = await get_json(http, f"/api/v1/datasets/{ds['id']}/data")
            save(folder / "graph.json", graph)
            save(folder / "visualization.json", visual)
            save(folder / "data.json", records)
            files = {}
            for record in records:
                response = await http.get(f"/api/v1/datasets/{ds['id']}/data/{record['id']}/raw")
                response.raise_for_status()
                path = folder / "originals" / record["id"]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(response.content)
                files[record["id"]] = digest(response.content)
            manifest["sources"][name] = {
                "dataset": ds,
                "nodes": len(graph["nodes"]),
                "edges": len(graph["edges"]),
                "files": files,
            }
            print(
                name,
                "backed up:",
                len(graph["nodes"]),
                "nodes,",
                len(graph["edges"]),
                "edges,",
                len(files),
                "files",
                flush=True,
            )
        save(ROOT / "backup.json", manifest)


def build():
    from cognee.modules.migration.merge_graphs import merge_graphs

    manifest = load(ROOT / "backup.json")
    sources = []
    for name in SOURCES:
        folder = ROOT / "backup" / name
        graph, visual = load(folder / "graph.json"), load(folder / "visualization.json")
        nodes = []
        for n in graph["nodes"]:
            fallback = f"{n['type']}_{n['id']}"
            nodes.append(
                {
                    **n["properties"],
                    "id": n["id"],
                    "name": "" if n["label"] == fallback else n["label"],
                    "type": n["type"],
                }
            )
        edges = [(e["source"], e["target"], e["relation"], e["edge_info"]) for e in visual["links"]]
        if Counter((s, t, r) for s, t, r, _ in edges) != Counter(
            (e["source"], e["target"], e["label"]) for e in graph["edges"]
        ):
            raise RuntimeError("Rich visualization omitted source relationships")
        for old_id, sha in manifest["sources"][name]["files"].items():
            if digest((folder / "originals" / old_id).read_bytes()) != sha:
                raise RuntimeError("Backup file checksum mismatch")
        source = {"source": name, "nodes": nodes, "edges": edges}
        save(folder / "snapshot.json", source)
        sources.append(source)
    result = merge_graphs(sources, TARGET)
    save(ROOT / "merged.json", result)
    print(
        "merge:",
        result["input_nodes"],
        "->",
        len(result["nodes"]),
        "nodes;",
        result["input_edges"],
        "->",
        len(result["edges"]),
        "edges",
        flush=True,
    )
    return result


async def apply():
    from sqlalchemy import select

    from cognee.context_global_variables import set_database_global_context_variables
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.relational import get_relational_engine
    from cognee.infrastructure.databases.vector import get_vector_engine_async
    from cognee.modules.data.methods.create_authorized_dataset import create_authorized_dataset
    from cognee.modules.data.models import Data, Dataset, GraphMetrics
    from cognee.modules.migration.snapshot import rehydrate_node
    from cognee.modules.pipelines.models import PipelineRun, PipelineRunStatus
    from cognee.modules.users.models import User
    from cognee.tasks.storage.index_data_points import index_data_points
    from cognee.tasks.storage.index_graph_edges import index_graph_edges

    result = build()
    manifest = load(ROOT / "backup.json")
    owners = {v["dataset"]["ownerId"] for v in manifest["sources"].values()}
    if len(owners) != 1:
        raise RuntimeError("Source owners differ")
    db = get_relational_engine()
    async with db.get_async_session() as session:
        if await session.scalar(select(Dataset).where(Dataset.name == TARGET)):
            raise RuntimeError("Target already exists; refusing to overwrite it")
        user = await session.get(User, UUID(owners.pop()))
        if user is None:
            raise RuntimeError("Local source owner not found")
    dataset = await create_authorized_dataset(TARGET, user)
    report = {
        "target_id": str(dataset.id),
        "nodes": len(result["nodes"]),
        "edges": len(result["edges"]),
        "files": [],
        "verified": False,
    }
    save(ROOT / "report.json", report)
    path_maps, data_maps = {}, {}
    for name in SOURCES:
        path_maps[name], data_maps[name] = {}, {}
        for record in load(ROOT / "backup" / name / "data.json"):
            data_id = uuid5(dataset.id, name + ":" + record["id"])
            content = (ROOT / "backup" / name / "originals" / record["id"]).read_bytes()
            target = ROOT / "ontology-originals" / (str(data_id) + "." + record["extension"])
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            path_maps[name][record["rawDataLocation"]] = target.as_uri()
            data_maps[name][record["id"]] = str(data_id)
            item = Data(
                id=data_id,
                name=record["name"],
                extension=record["extension"],
                mime_type=record["mimeType"],
                raw_data_location=target.as_uri(),
                original_data_location=target.as_uri(),
                dataset_id=dataset.id,
                owner_id=user.id,
                tenant_id=user.tenant_id,
                content_hash=hashlib.md5(content).hexdigest(),
                raw_content_hash=hashlib.md5(content).hexdigest(),
                data_size=len(content),
                loader_engine="TextLoader",
                label=record.get("label"),
                external_metadata={
                    **(record.get("externalMetadata") or {}),
                    "merge_source": name,
                    "source_data_id": record["id"],
                },
                created_at=datetime.fromisoformat(record["createdAt"].replace("Z", "+00:00")),
                pipeline_status={
                    "add_pipeline": "DATASET_PROCESSING_COMPLETED",
                    "cognify_pipeline": "DATASET_PROCESSING_COMPLETED",
                },
            )
            async with db.get_async_session() as session:
                session.add(item)
                await session.commit()
            report["files"].append(
                {
                    "id": str(data_id),
                    "source": name,
                    "source_id": record["id"],
                    "sha256": digest(content),
                }
            )

    def replace(value, mapping):
        if isinstance(value, str):
            return mapping.get(value, value)
        if isinstance(value, list):
            return [replace(v, mapping) for v in value]
        if isinstance(value, dict):
            return {k: v if k == "merge_sources" else replace(v, mapping) for k, v in value.items()}
        return value

    result["nodes"] = [
        replace(
            n,
            {
                **path_maps[n["metadata"]["merge_sources"][0]["source"]],
                **data_maps[n["metadata"]["merge_sources"][0]["source"]],
            },
        )
        for n in result["nodes"]
    ]
    save(ROOT / "merged.json", result)
    async with set_database_global_context_variables(dataset.id, user.id):
        engine = await get_graph_engine()
        for offset in range(0, len(result["nodes"]), 200):
            await engine.add_nodes(
                [SimpleNamespace(**n) for n in result["nodes"][offset : offset + 200]]
            )
        for offset in range(0, len(result["edges"]), 200):
            await engine.add_edges(result["edges"][offset : offset + 200])
        actual_nodes, actual_edges = await engine.get_graph_data()
        actual = {str(i): p for i, p in actual_nodes}
        if set(actual) != {n["id"] for n in result["nodes"]}:
            raise RuntimeError("Node ID coverage mismatch")
        for node in result["nodes"]:
            for key, value in node.items():
                if (
                    key not in ("id", "created_at", "updated_at")
                    and actual[node["id"]].get(key) != value
                ):
                    raise RuntimeError(f"Node property mismatch: {key}")
        if Counter((str(s), str(t), r) for s, t, r, p in actual_edges) != Counter(
            (s, t, r) for s, t, r, p in result["edges"]
        ):
            raise RuntimeError("Edge coverage mismatch")
        actual_edge_map = {(str(s), str(t), r): p for s, t, r, p in actual_edges}
        for s, t, r, props in result["edges"]:
            for key, value in props.items():
                if (
                    key not in ("created_at", "updated_at")
                    and actual_edge_map[(s, t, r)].get(key) != value
                ):
                    raise RuntimeError(f"Edge property mismatch: {key}")
        print("graph verified; rebuilding indexes", flush=True)
        vector = await get_vector_engine_async()
        await index_data_points([rehydrate_node(n) for n in result["nodes"]], vector_engine=vector)
        await index_graph_edges(result["edges"], vector_engine=vector)
    run_id = uuid5(dataset.id, "snapshot-merge")
    async with db.get_async_session() as session:
        session.add(
            PipelineRun(
                pipeline_run_id=run_id,
                pipeline_name="cognify_pipeline",
                pipeline_id=uuid5(NAMESPACE_URL, "snapshot-merge"),
                dataset_id=dataset.id,
                user_id=user.id,
                tenant_id=user.tenant_id,
                status=PipelineRunStatus.DATASET_PROCESSING_COMPLETED,
                operation_name="merge_local_graph_snapshots",
                outcome="succeeded",
                origin="cli",
                run_info={
                    "sources": list(SOURCES),
                    "method": "preserve_graph_without_llm_extraction",
                },
            )
        )
        session.add(
            GraphMetrics(
                id=run_id,
                num_nodes=len(result["nodes"]),
                num_edges=len(result["edges"]),
                has_full_metrics=False,
            )
        )
        await session.commit()
    report["graph_properties_verified"] = True
    report["vector_indexes_rebuilt"] = True
    save(ROOT / "report.json", report)
    print("ontology imported; source brains retained until HTTP verification", flush=True)


async def verify():
    from cognee.context_global_variables import set_database_global_context_variables
    from cognee.infrastructure.databases.vector import get_vector_engine_async

    report, merged = load(ROOT / "report.json"), load(ROOT / "merged.json")
    manifest = load(ROOT / "backup.json")
    async with client() as http:
        graph = await get_json(http, f"/api/v1/datasets/{report['target_id']}/graph")
        if {n["id"] for n in graph["nodes"]} != {n["id"] for n in merged["nodes"]}:
            raise RuntimeError("HTTP graph mismatch")
        if Counter((e["source"], e["target"], e["label"]) for e in graph["edges"]) != Counter(
            (s, t, r) for s, t, r, p in merged["edges"]
        ):
            raise RuntimeError("HTTP relationship mismatch")
        records = await get_json(http, f"/api/v1/datasets/{report['target_id']}/data")
        if {r["id"] for r in records} != {r["id"] for r in report["files"]}:
            raise RuntimeError("Document inventory mismatch")
        for item in report["files"]:
            response = await http.get(
                f"/api/v1/datasets/{report['target_id']}/data/{item['id']}/raw"
            )
            response.raise_for_status()
            if digest(response.content) != item["sha256"]:
                raise RuntimeError("Original file download checksum mismatch")
        owner = next(iter(manifest["sources"].values()))["dataset"]["ownerId"]
        async with set_database_global_context_variables(UUID(report["target_id"]), UUID(owner)):
            vector = await get_vector_engine_async()
            for query in ("verish", "openclaw"):
                results = await vector.search(
                    collection_name="Entity_name", query_text=query, limit=5
                )
                if not results:
                    raise RuntimeError("Vector search returned no results")
        if not report.get("graph_properties_verified") or not report.get("vector_indexes_rebuilt"):
            raise RuntimeError("Incomplete import verification")
        report["verified"] = True
        save(ROOT / "report.json", report)
        print("HTTP graph, 20 file checksums, vector searches verified", flush=True)


async def delete_offline():
    """Run only while both local API and MCP writers are stopped by the operator."""
    from urllib.parse import unquote, urlparse

    from sqlalchemy import select

    from cognee.api.v1.datasets.datasets import datasets
    from cognee.context_global_variables import set_database_global_context_variables
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.relational import get_relational_engine
    from cognee.modules.data.models import Data, Dataset
    from cognee.modules.graph.methods import get_formatted_graph_data
    from cognee.modules.migration.merge_graphs import verify_graph_snapshot
    from cognee.modules.users.models import User

    if os.getenv("ONTOLOGY_MERGE_OFFLINE") != "1":
        raise RuntimeError("Stop local API/MCP writers and set ONTOLOGY_MERGE_OFFLINE=1")
    report, manifest = load(ROOT / "report.json"), load(ROOT / "backup.json")
    if not report.get("verified"):
        raise RuntimeError("Independent HTTP verification must pass before cleanup")
    db = get_relational_engine()
    owner = UUID(next(iter(manifest["sources"].values()))["dataset"]["ownerId"])
    async with db.get_async_session() as session:
        user = await session.get(User, owner)
        target = await session.get(Dataset, UUID(report["target_id"]))
        if target is None or target.name != TARGET or target.owner_id != owner:
            raise RuntimeError("Local target identity mismatch")

    async def read_graph(dsid):
        async with set_database_global_context_variables(dsid, owner):
            engine = await get_graph_engine()
            nodes, edges = await engine.get_graph_data()
        return {
            "nodes": [{**props, "id": str(node_id)} for node_id, props in nodes],
            "edges": [(str(s), str(t), r, p) for s, t, r, p in edges],
        }

    verify_graph_snapshot(load(ROOT / "merged.json"), await read_graph(target.id))
    # Revalidate BOTH sources, including unprocessed documents, before deleting either.
    for name, entry in manifest["sources"].items():
        dsid = UUID(entry["dataset"]["id"])
        verify_graph_snapshot(
            load(ROOT / "backup" / name / "snapshot.json"), await read_graph(dsid)
        )
        current = await get_formatted_graph_data(dsid, user)
        expected = load(ROOT / "backup" / name / "graph.json")
        if {n["id"]: n for n in current["nodes"]} != {
            n["id"]: n for n in expected["nodes"]
        } or Counter((e["source"], e["target"], e["label"]) for e in current["edges"]) != Counter(
            (e["source"], e["target"], e["label"]) for e in expected["edges"]
        ):
            raise RuntimeError("Source graph changed since backup; refusing deletion")
        async with db.get_async_session() as session:
            rows = list((await session.scalars(select(Data).where(Data.dataset_id == dsid))).all())
        expected_records = {r["id"]: r for r in load(ROOT / "backup" / name / "data.json")}
        if {str(r.id) for r in rows} != set(expected_records):
            raise RuntimeError("Source document inventory changed; refusing deletion")
        for row in rows:
            old_id = str(row.id)
            previous = expected_records[old_id]
            if (row.name, row.label, row.external_metadata, row.raw_data_location) != (
                previous["name"],
                previous.get("label"),
                previous.get("externalMetadata"),
                previous["rawDataLocation"],
            ):
                raise RuntimeError("Source document metadata changed; refusing deletion")
            uri = urlparse(row.raw_data_location)
            if (
                uri.scheme != "file"
                or digest(Path(unquote(uri.path)).read_bytes()) != entry["files"][old_id]
            ):
                raise RuntimeError("Source document bytes changed; refusing deletion")
            if (
                digest((ROOT / "backup" / name / "originals" / old_id).read_bytes())
                != entry["files"][old_id]
            ):
                raise RuntimeError("Recovery backup checksum mismatch")
    for item in report["files"]:
        async with db.get_async_session() as session:
            row = await session.get(Data, UUID(item["id"]))
        if (
            row is None
            or row.dataset_id != target.id
            or digest(Path(unquote(urlparse(row.raw_data_location).path)).read_bytes())
            != item["sha256"]
        ):
            raise RuntimeError("Target file is missing or corrupt; refusing deletion")
    for name, entry in manifest["sources"].items():
        await datasets.empty_dataset(UUID(entry["dataset"]["id"]), user)
        report.setdefault("removed_sources", []).append(name)
        save(ROOT / "report.json", report)
        print("removed local source:", name, flush=True)
    async with db.get_async_session() as session:
        remaining = list((await session.scalars(select(Dataset))).all())
    if any(d.name in SOURCES for d in remaining) or not set(manifest["other_datasets"]).issubset(
        {str(d.id) for d in remaining}
    ):
        raise RuntimeError("Unexpected dataset inventory after cleanup")
    report["sources_removed"] = True
    save(ROOT / "report.json", report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["backup", "preview", "apply", "verify", "delete-offline"])
    args = parser.parse_args()
    if args.phase == "preview":
        build()
    else:
        asyncio.run(
            {"backup": backup, "apply": apply, "verify": verify, "delete-offline": delete_offline}[
                args.phase
            ]()
        )
