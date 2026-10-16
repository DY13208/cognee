"""One-time, offline deployment migration for the approved production brains.

Invoked by scripts/compose-up.sh while API/MCP writers are stopped. No HTTP
login or production credentials are needed: this operates on the deployment's
configured databases. Exact source identities prevent touching other workspaces.
"""

import argparse
import asyncio
import hashlib
import json
import os
import shutil
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote, urlparse
from uuid import UUID, uuid5

OWNER = "418fe831-2c54-489d-af03-4727f52c29be"
SOURCE_IDS = {
    "yiran": "a6730829-09a9-5de8-94a5-e72ed53b547b",
    "liangce": "eb595e6c-1863-5680-9c9b-bab3cfa05218",
}
MIGRATION_ID = "production-yiran-liangce-ontology-v1"


def choose_action(rows: list[dict], journal: dict) -> bool:
    """Decide without side effects; reject identity mismatches and unsafe retries."""
    found = {str(r["id"]): r for r in rows if str(r["id"]) in SOURCE_IDS.values()}
    for name, sid in SOURCE_IDS.items():
        if sid in found and (found[sid]["name"] != name or str(found[sid]["owner_id"]) != OWNER):
            raise ValueError("Pinned production source identity changed")
    phase = journal.get("phase")
    if phase == "complete":
        if found:
            raise ValueError("Completed migration source IDs unexpectedly reappeared")
        return False
    if not found:
        if phase == "verified":
            return True  # crash after cleanup but before writing completion
        if journal:
            raise ValueError("Sources disappeared before verified migration")
        return False
    if len(found) != len(SOURCE_IDS) and phase != "verified":
        raise ValueError("Both sources are required before verified cleanup")
    return True


def _save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, default=str), encoding="utf-8"
    )
    temporary.replace(path)


def _load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _file(uri):
    parsed = urlparse(uri)
    if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
        raise ValueError("Automatic merge requires locally stored original files")
    return Path(unquote(parsed.path))


def _sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _row(item):
    return {column.name: deepcopy(getattr(item, column.name)) for column in item.__table__.columns}


def _json(value):
    return json.loads(json.dumps(value, default=str))


def verify_import_subset(expected: dict, actual: dict) -> None:
    """Resume only an unchanged partial import; never overwrite user edits."""
    from cognee.modules.migration.merge_graphs import verify_graph_snapshot

    node_ids = {n["id"] for n in actual["nodes"]}
    edge_ids = {(s, t, r) for s, t, r, _ in actual["edges"]}
    subset = {
        "nodes": [n for n in expected["nodes"] if n["id"] in node_ids],
        "edges": [e for e in expected["edges"] if tuple(e[:3]) in edge_ids],
    }
    verify_graph_snapshot(subset, actual)


def _replace(value, mapping):
    if isinstance(value, str):
        return mapping.get(value, value)
    if isinstance(value, list):
        return [_replace(v, mapping) for v in value]
    if isinstance(value, dict):
        return {k: v if k == "merge_sources" else _replace(v, mapping) for k, v in value.items()}
    return value


async def run(check=False):
    from sqlalchemy import select
    from sqlalchemy.exc import OperationalError, ProgrammingError

    from cognee.base_config import get_base_config
    from cognee.infrastructure.databases.relational import get_relational_engine
    from cognee.modules.data.models import Data, Dataset

    root = Path(get_base_config().system_root_directory) / "deployment-migrations" / MIGRATION_ID
    state_path = root / "state.json"
    journal = _load(state_path) if state_path.exists() else {}
    db = get_relational_engine()
    try:
        async with db.get_async_session() as session:
            records = (
                await session.execute(select(Dataset.id, Dataset.name, Dataset.owner_id))
            ).all()
    except (OperationalError, ProgrammingError) as exc:
        # Fresh databases have no datasets to migrate. Do not mask connection failures.
        message = str(exc).lower()
        if check and (
            "no such table: datasets" in message
            or ("datasets" in message and "does not exist" in message)
        ):
            return False
        raise
    rows = [dict(r._mapping) for r in records]
    needed = choose_action(rows, journal)
    if check or not needed:
        print(f"[{MIGRATION_ID}] " + ("pending" if needed else "not needed"), flush=True)
        return needed
    if os.getenv("ONTOLOGY_MERGE_OFFLINE") != "1":
        raise RuntimeError("Migration requires stopped API/MCP writers")

    from cognee.context_global_variables import set_database_global_context_variables
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.vector import get_vector_engine_async
    from cognee.modules.data.methods.create_authorized_dataset import create_authorized_dataset
    from cognee.modules.migration.merge_graphs import merge_graphs, verify_graph_snapshot
    from cognee.modules.migration.snapshot import rehydrate_node
    from cognee.modules.users.models import User
    from cognee.tasks.storage.index_data_points import index_data_points
    from cognee.tasks.storage.index_graph_edges import index_graph_edges

    async def graph(dsid):
        async with set_database_global_context_variables(UUID(str(dsid)), UUID(OWNER)):
            engine = await get_graph_engine()
            nodes, edges = await engine.get_graph_data()
        return {
            "nodes": [{**props, "id": str(i)} for i, props in nodes],
            "edges": [(str(s), str(t), str(r), props) for s, t, r, props in edges],
        }

    async def data(dsid):
        async with db.get_async_session() as session:
            return list(
                (
                    await session.scalars(
                        select(Data).where(Data.dataset_id == UUID(str(dsid))).order_by(Data.id)
                    )
                ).all()
            )

    if not journal:
        async with db.get_async_session() as session:
            if await session.scalar(
                select(Dataset.id).where(
                    Dataset.owner_id == UUID(OWNER), Dataset.name == "ontology"
                )
            ):
                raise RuntimeError(
                    "Unrelated production ontology already exists; refusing overwrite"
                )
        backups = []
        for name, dsid in SOURCE_IDS.items():
            snapshot = await graph(dsid)
            snapshot["source"] = name
            files, documents = [], []
            for item in await data(dsid):
                documents.append(_row(item))
                for field in ("raw_data_location", "original_data_location"):
                    uri = getattr(item, field)
                    if not uri:
                        continue
                    source = _file(uri)
                    target = root / "backup" / name / str(item.id) / field
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, target)
                    sha = _sha(target)
                    if sha != _sha(source):
                        raise RuntimeError("Original file backup checksum mismatch")
                    files.append(
                        {
                            "data_id": str(item.id),
                            "field": field,
                            "source_uri": uri,
                            "backup": str(target),
                            "sha256": sha,
                        }
                    )
            backup = {"graph": snapshot, "documents": documents, "files": files, "dataset_id": dsid}
            _save(root / "backup" / name / "snapshot.json", backup)
            backups.append(name)
        journal = {"phase": "backed_up", "sources": backups, "owner_id": OWNER}
        _save(state_path, journal)
        print(f"[{MIGRATION_ID}] complete source backups saved to {root / 'backup'}", flush=True)

    backups = {name: _load(root / "backup" / name / "snapshot.json") for name in SOURCE_IDS}
    for backup in backups.values():
        for item in backup["files"]:
            if _sha(Path(item["backup"])) != item["sha256"]:
                raise RuntimeError("Recovery backup damaged; refusing migration")
    async with db.get_async_session() as session:
        user = await session.get(User, UUID(OWNER))
        if user is None:
            raise RuntimeError("Pinned source owner not found")

    if journal["phase"] != "verified":
        result = merge_graphs([b["graph"] for b in backups.values()], "ontology")
        if "target_id" not in journal:
            stage_name = "__ontology_merge_" + MIGRATION_ID
            async with db.get_async_session() as session:
                if await session.scalar(
                    select(Dataset.id).where(
                        Dataset.name == stage_name, Dataset.owner_id == user.id
                    )
                ):
                    raise RuntimeError("Unowned staging dataset exists; refusing overwrite")
            # Persist intent before creating the deterministic staging identity.
            from cognee.modules.data.methods.get_unique_dataset_id import get_unique_dataset_id

            journal["target_id"] = str(await get_unique_dataset_id(stage_name, user))
            journal["phase"] = "importing"
            _save(state_path, journal)
            target = await create_authorized_dataset(stage_name, user)
        else:
            async with db.get_async_session() as session:
                target = await session.get(Dataset, UUID(journal["target_id"]))
            if target is None:
                target = await create_authorized_dataset("__ontology_merge_" + MIGRATION_ID, user)
        if str(target.id) != journal["target_id"] or target.owner_id != user.id:
            raise RuntimeError("Staging dataset identity mismatch")
        file_maps, target_files, target_ids = {}, [], []
        for name, backup in backups.items():
            mapping = file_maps[name] = {}
            for record in backup["documents"]:
                old_id = record["id"]
                new_id = uuid5(target.id, name + ":" + old_id)
                mapping[old_id] = str(new_id)
                values = deepcopy(record)
                values.update(
                    id=new_id, dataset_id=target.id, owner_id=user.id, tenant_id=user.tenant_id
                )
                values["external_metadata"] = {
                    **(record.get("external_metadata") or {}),
                    "merge_source": name,
                    "source_data_id": old_id,
                }
                for info in [f for f in backup["files"] if f["data_id"] == old_id]:
                    destination = root / "ontology-files" / str(new_id) / info["field"]
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    if destination.exists():
                        if _sha(destination) != info["sha256"]:
                            raise RuntimeError(
                                "Imported target file was edited; refusing overwrite"
                            )
                    else:
                        shutil.copyfile(info["backup"], destination)
                    values[info["field"]] = destination.as_uri()
                    # Graph raw locations always map to the raw copy when paths coincide.
                    if info["source_uri"] not in mapping:
                        mapping[info["source_uri"]] = destination.as_uri()
                    target_files.append({"path": str(destination), "sha256": info["sha256"]})
                for field in ("id", "owner_id", "tenant_id", "dataset_id", "legacy_id"):
                    if values.get(field) is not None:
                        values[field] = UUID(str(values[field]))
                for field in ("created_at", "updated_at", "last_accessed"):
                    if values.get(field):
                        values[field] = datetime.fromisoformat(values[field])
                async with db.get_async_session() as session:
                    existing = await session.get(Data, new_id)
                    if existing is not None and existing.dataset_id != target.id:
                        raise RuntimeError("Target document identity collision")
                    if existing is not None:
                        if _json(_row(existing)) != _json(values):
                            raise RuntimeError(
                                "Imported target document was edited; refusing overwrite"
                            )
                    else:
                        session.add(Data(**values))
                    await session.commit()
                target_ids.append(str(new_id))
        result["nodes"] = [
            _replace(n, file_maps[n["metadata"]["merge_sources"][0]["source"]])
            for n in result["nodes"]
        ]
        _save(root / "merged.json", result)
        verify_import_subset(result, await graph(target.id))
        async with set_database_global_context_variables(target.id, user.id):
            engine = await get_graph_engine()
            for offset in range(0, len(result["nodes"]), 200):
                await engine.add_nodes(
                    [SimpleNamespace(**n) for n in result["nodes"][offset : offset + 200]]
                )
            for offset in range(0, len(result["edges"]), 200):
                await engine.add_edges(result["edges"][offset : offset + 200])
            vector = await get_vector_engine_async()
            await index_data_points(
                [rehydrate_node(n) for n in result["nodes"]], vector_engine=vector
            )
            await index_graph_edges(result["edges"], vector_engine=vector)
            for query in ("verish", "openclaw"):
                if not await vector.search(
                    collection_name="Entity_name", query_text=query, limit=5
                ):
                    raise RuntimeError("Merged vector retrieval verification failed")
        verify_graph_snapshot(result, await graph(target.id))
        if {str(d.id) for d in await data(target.id)} != set(target_ids):
            raise RuntimeError("Target document inventory mismatch")
        for info in target_files:
            if _sha(Path(info["path"])) != info["sha256"]:
                raise RuntimeError("Target original checksum mismatch")
        # Rename and graph-count metadata are committed together only after verification.
        from cognee.modules.data.models import GraphMetrics
        from cognee.modules.pipelines.models import PipelineRun, PipelineRunStatus

        run_id = uuid5(target.id, MIGRATION_ID)
        async with db.get_async_session() as session:
            dataset = await session.get(Dataset, target.id)
            collision = await session.scalar(
                select(Dataset.id).where(
                    Dataset.owner_id == user.id, Dataset.name == "ontology", Dataset.id != target.id
                )
            )
            if collision:
                raise RuntimeError("Ontology name collision")
            dataset.name = "ontology"
            await session.merge(
                GraphMetrics(
                    id=run_id,
                    num_nodes=len(result["nodes"]),
                    num_edges=len(result["edges"]),
                    has_full_metrics=False,
                )
            )
            if not await session.scalar(
                select(PipelineRun.id).where(PipelineRun.pipeline_run_id == run_id)
            ):
                session.add(
                    PipelineRun(
                        pipeline_run_id=run_id,
                        pipeline_name="cognify_pipeline",
                        pipeline_id=run_id,
                        dataset_id=target.id,
                        user_id=user.id,
                        tenant_id=user.tenant_id,
                        status=PipelineRunStatus.DATASET_PROCESSING_COMPLETED,
                        operation_name=MIGRATION_ID,
                        outcome="succeeded",
                        origin="deployment",
                        run_info={"method": "preserve_graph_merge", "sources": SOURCE_IDS},
                    )
                )
            await session.commit()
        journal.update(
            phase="verified",
            target_files=target_files,
            target_data_ids=target_ids,
            target_documents=_json([_row(d) for d in await data(target.id)]),
            nodes=len(result["nodes"]),
            edges=len(result["edges"]),
        )
        _save(state_path, journal)

    # Also used on crash recovery: NEVER trust an old verified flag alone.
    verify_graph_snapshot(_load(root / "merged.json"), await graph(journal["target_id"]))
    target_documents = await data(journal["target_id"])
    if _json([_row(d) for d in target_documents]) != journal["target_documents"]:
        raise RuntimeError("Target document catalog changed before source cleanup")
    expected_paths = {info["path"]: info["sha256"] for info in journal["target_files"]}
    for document in target_documents:
        for field in ("raw_data_location", "original_data_location"):
            uri = getattr(document, field)
            if uri:
                path = _file(uri)
                if expected_paths.get(str(path)) != _sha(path):
                    raise RuntimeError("Target current document location/hash mismatch")
    for info in journal["target_files"]:
        if _sha(Path(info["path"])) != info["sha256"]:
            raise RuntimeError("Target file changed before cleanup")
    async with db.get_async_session() as session:
        remaining = {
            str(i)
            for i in (
                await session.scalars(
                    select(Dataset.id).where(Dataset.id.in_([UUID(v) for v in SOURCE_IDS.values()]))
                )
            ).all()
        }
    # Validate every remaining source before deleting ANY of them.
    for backup in backups.values():
        if backup["dataset_id"] not in remaining:
            continue
        verify_graph_snapshot(backup["graph"], await graph(backup["dataset_id"]))
        current = json.loads(
            json.dumps([_row(d) for d in await data(backup["dataset_id"])], default=str)
        )
        if current != backup["documents"]:
            raise RuntimeError("Source document catalog changed since backup")
        for info in backup["files"]:
            if _sha(_file(info["source_uri"])) != info["sha256"]:
                raise RuntimeError("Source original changed since backup")
    from cognee.api.v1.datasets.datasets import datasets

    for sid in SOURCE_IDS.values():
        if sid in remaining:
            await datasets.empty_dataset(UUID(sid), user)
            print(f"[{MIGRATION_ID}] removed verified source {sid}", flush=True)
    verify_graph_snapshot(_load(root / "merged.json"), await graph(journal["target_id"]))
    for info in journal["target_files"]:
        if _sha(Path(info["path"])) != info["sha256"]:
            raise RuntimeError("Target original unavailable after cleanup")
    journal["phase"] = "complete"
    _save(state_path, journal)
    print(
        f"[{MIGRATION_ID}] complete: ontology {journal['nodes']} nodes, {journal['edges']} edges",
        flush=True,
    )
    return True


async def _main(check):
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
