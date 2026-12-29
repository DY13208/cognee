"""The one-time production merge, run against real embedded stores with mock embeddings."""

from __future__ import annotations

import json
from importlib import import_module
from types import SimpleNamespace
from uuid import UUID, uuid4, uuid5

import pytest

from cognee.modules.migration import deploy_brain_merge as merge

SOURCE = merge.MERGE_IDS["yiran"]
DROPPED = merge.DROP_IDS["liangce"]


def _dataset(name: str, dataset_id: str, owner: str = merge.OWNER) -> dict:
    return {"id": dataset_id, "name": name, "owner_id": owner}


ALL = [
    _dataset("yiran", SOURCE),
    _dataset("liangce", DROPPED),
    _dataset("yiran_cpd", merge.TARGET_ID),
]


def test_choose_action():
    assert merge.choose_action(ALL, completed=False) is True
    assert merge.choose_action([], completed=False) is False
    assert merge.choose_action([ALL[2]], completed=False) is False
    # A client that recreates a brain under its old name gets the old id back.
    assert merge.choose_action(ALL, completed=True) is False
    with pytest.raises(ValueError, match="missing"):
        merge.choose_action(ALL[:2], completed=False)
    with pytest.raises(ValueError, match="identity"):
        merge.choose_action([_dataset("yiran", SOURCE, str(uuid4())), ALL[2]], completed=False)


def test_plan_keeps_the_target_version_of_shared_nodes():
    source = {
        "nodes": [{"id": "a", "type": "Entity", "name": "new"}, {"id": "b", "type": "Entity"}],
        "edges": [("a", "b", "knows", {}), ("b", "a", "knows", {})],
    }
    target = {"nodes": [{"id": "a", "type": "Entity"}], "edges": [("a", "b", "knows", {"x": 1})]}
    plan = merge.plan_append(source, target)
    assert [node["id"] for node in plan["nodes"]] == ["b"]
    assert plan["shared"] == ["a"]
    assert [edge[:3] for edge in plan["edges"]] == [("b", "a", "knows")]
    target["nodes"][0]["type"] = "Goal"
    with pytest.raises(ValueError, match="different types"):
        merge.plan_append(source, target)


def test_pipeline_status_follows_the_document():
    status = {"cognify_pipeline": {SOURCE: "DONE", "other": "DONE"}, "legacy": "DONE"}
    assert merge.move_pipeline_status(status, SOURCE, merge.TARGET_ID) == {
        "cognify_pipeline": {merge.TARGET_ID: "DONE", "other": "DONE"},
        "legacy": "DONE",
    }
    assert SOURCE in status["cognify_pipeline"]


def _entity(name: str, **extra) -> dict:
    return {
        "id": str(uuid5(UUID(int=0), name)),
        "name": name,
        "type": "Entity",
        "description": f"about {name}",
        "metadata": {"index_fields": ["name"]},
        **extra,
    }


async def _seed(tmp_path, monkeypatch):
    monkeypatch.setenv("MOCK_EMBEDDING", "true")
    monkeypatch.setenv("BRAIN_MERGE_OFFLINE", "1")
    import cognee
    from cognee.infrastructure.databases.graph import get_graph_engine
    from cognee.infrastructure.databases.provenance import EdgeIdentity
    from cognee.infrastructure.databases.provenance.markers import mark_graph_provenance_if_empty
    from cognee.infrastructure.databases.provenance.source_refs import make_source_ref_key
    from cognee.infrastructure.databases.relational import get_relational_engine
    from cognee.infrastructure.databases.vector import get_vector_engine_async
    from cognee.modules.data.models import Data, Dataset
    from cognee.modules.engine.operations.setup import setup
    from cognee.modules.migration.snapshot import rehydrate_node
    from cognee.modules.users.methods import create_user, get_default_user
    from cognee.modules.users.permissions.methods import give_permission_on_dataset
    from cognee.tasks.storage.index_data_points import index_data_points

    cognee.config.data_root_directory(str(tmp_path / "data"))
    cognee.config.system_root_directory(str(tmp_path / "system"))
    await cognee.prune.prune_data()
    await cognee.prune.prune_system(metadata=True)
    await setup()
    user = await get_default_user()
    monkeypatch.setattr(merge, "OWNER", str(user.id))
    db = get_relational_engine()
    content = {
        "yiran_cpd": (merge.TARGET_ID, ["shared", "goal"]),
        "yiran": (SOURCE, ["shared", "department", "person"]),
        "liangce": (DROPPED, ["openclaw"]),
    }
    documents = {}
    for name, (dataset_id, names) in content.items():
        document_id = uuid4()
        documents[name] = document_id
        path = tmp_path / f"{name}.txt"
        path.write_text(f"original of {name}", encoding="utf-8")
        async with db.get_async_session() as session:
            session.add(Dataset(id=UUID(dataset_id), name=name, owner_id=user.id))
            session.add(
                Data(
                    id=document_id,
                    name=name,
                    extension="txt",
                    mime_type="text/plain",
                    raw_data_location=path.as_uri(),
                    original_data_location=path.as_uri(),
                    owner_id=user.id,
                    dataset_id=UUID(dataset_id),
                    content_hash=name,
                    pipeline_status={"cognify_pipeline": {dataset_id: "DONE"}},
                )
            )
            await session.commit()
        for permission in ("read", "write", "delete", "share"):
            await give_permission_on_dataset(user, UUID(dataset_id), permission)
        nodes = [_entity(item, brain=name) for item in names]
        edges = [
            (nodes[0]["id"], node["id"], "relates_to", {"relationship_name": "relates_to"})
            for node in nodes[1:]
        ]
        key = make_source_ref_key(UUID(dataset_id), document_id)
        async with merge._context(dataset_id):
            engine = await get_graph_engine()
            assert await mark_graph_provenance_if_empty(engine)
            await engine.add_nodes([SimpleNamespace(**dict(node)) for node in nodes])
            await engine.add_edges(edges)
            await engine.attach_node_source_refs([node["id"] for node in nodes], [key], None)
            await engine.attach_edge_source_refs(
                [EdgeIdentity(*edge[:3]) for edge in edges], [key], None
            )
            await index_data_points(
                [rehydrate_node(node) for node in nodes],
                vector_engine=await get_vector_engine_async(),
            )
    return SimpleNamespace(user=user, db=db, documents=documents, create_user=create_user)


async def _names(dataset_id: str) -> dict:
    return {node["name"]: node for node in (await merge._read_graph(dataset_id))["nodes"]}


async def _dataset_names(db) -> set:
    from sqlalchemy import select

    from cognee.modules.data.models import Dataset

    async with db.get_async_session() as session:
        return set((await session.scalars(select(Dataset.name))).all())


@pytest.mark.asyncio
async def test_merges_removes_and_never_runs_twice(tmp_path, monkeypatch):
    world = await _seed(tmp_path, monkeypatch)
    from cognee.api.v1.datasets.datasets import datasets
    from cognee.infrastructure.databases.vector import get_vector_engine_async

    assert await merge.run(check=True) is True
    assert await _dataset_names(world.db) == {"yiran", "liangce", "yiran_cpd"}
    assert await merge.run() is True

    assert await _dataset_names(world.db) == {"yiran_cpd"}
    nodes = await _names(merge.TARGET_ID)
    assert set(nodes) == {"shared", "goal", "department", "person"}
    assert nodes["shared"]["brain"] == "yiran_cpd"
    async with merge._context(merge.TARGET_ID):
        vector = await get_vector_engine_async()
        found = await vector.retrieve("Entity_name", [nodes["person"]["id"]])
        assert len(found) == 1

    rows = {row.name: row for row in await merge._documents(world.db, merge.TARGET_ID)}
    assert set(rows) == {"yiran", "yiran_cpd"}
    assert rows["yiran"].id == world.documents["yiran"]
    assert rows["yiran"].pipeline_status == {"cognify_pipeline": {merge.TARGET_ID: "DONE"}}
    assert (tmp_path / "yiran.txt").read_text(encoding="utf-8") == "original of yiran"

    backups = list(tmp_path.glob("system/deployment-migrations/*/backup-*"))
    assert len(backups) == 1
    dropped = json.loads((backups[0] / "liangce" / "snapshot.json").read_text(encoding="utf-8"))
    assert [node["name"] for node in dropped["graph"]["nodes"]] == ["openclaw"]
    assert (backups[0] / "liangce" / "files" / str(world.documents["liangce"])).is_dir()

    assert await merge.run(check=True) is False
    assert await merge.run() is False

    # Ownership moved along: deleting the document removes exactly what only it contributed.
    await datasets.delete_data(UUID(merge.TARGET_ID), world.documents["yiran"], world.user)
    assert set(await _names(merge.TARGET_ID)) == {"shared", "goal"}


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["embedding", "deletion"])
async def test_an_interrupted_run_loses_nothing_and_can_be_repeated(tmp_path, monkeypatch, stage):
    world = await _seed(tmp_path, monkeypatch)
    from cognee.api.v1.datasets.datasets import datasets
    from cognee.infrastructure.databases.vector import get_vector_engine_async

    # The package re-exports the function under the module's own name.
    index_module = import_module("cognee.tasks.storage.index_data_points")

    async def fail(*_args, **_kwargs):
        raise RuntimeError("injected")

    with monkeypatch.context() as patch:
        if stage == "embedding":
            patch.setattr(index_module, "index_data_points", fail)
        else:
            patch.setattr(datasets, "empty_dataset", fail)
        with pytest.raises(RuntimeError, match="injected"):
            await merge.run()
    assert await _dataset_names(world.db) == {"yiran", "liangce", "yiran_cpd"}
    assert set(await _names(SOURCE)) == {"shared", "department", "person"}

    assert await merge.run() is True
    assert await _dataset_names(world.db) == {"yiran_cpd"}
    nodes = await _names(merge.TARGET_ID)
    assert set(nodes) == {"shared", "goal", "department", "person"}
    async with merge._context(merge.TARGET_ID):
        vector = await get_vector_engine_async()
        assert len(await vector.retrieve("Entity_name", [nodes["person"]["id"]])) == 1
