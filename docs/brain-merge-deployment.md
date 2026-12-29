# One production brain: `yiran_cpd`

The production update command stays the same:

```bash
git pull
bash scripts/compose-up.sh
```

After Compose has brought up the dependencies, the script runs a read-only probe. It acts only
when these exact datasets, with this owner, are present:

| Brain | Id | What happens |
|---|---|---|
| `yiran_cpd` | `dd3aa689-ec26-5887-9730-310eec869d1c` | kept; `yiran` is appended to it |
| `yiran` | `a6730829-09a9-5de8-94a5-e72ed53b547b` | merged, then removed |
| `liangce` | `eb595e6c-1863-5680-9c9b-bab3cfa05218` | backed up, then removed (not merged) |

Owner: `418fe831-2c54-489d-af03-4727f52c29be`.

Every other installation skips the migration. Ordinary restarts, the Docker entrypoint and
`scripts/compose-up.ps1` never run it. This replaces the earlier migration that built a new
`ontology` brain out of `yiran` and `liangce`; do not deploy a version that still contains it.

## What a run does

1. Stops `cognee` and `cognee-mcp`, and checks that they stopped.
2. Backs up all three brains: graph, document ownership, document rows, original files, and every
   other relational row that names the dataset.
3. Adds the nodes and edges of `yiran` that `yiran_cpd` lacks. Ids do not change. Where both brains
   already share a node, the version in `yiran_cpd` is kept; the other one is in the backup.
4. Carries over which document owns which node, embeds what came from `yiran`, and moves its
   document rows. Document ids and files stay where they are, and documents are not extracted again.
5. Reads the target back and compares it: all earlier content unchanged, all of `yiran` present,
   embeddings present, file checksums equal.
6. Only then removes `yiran` and `liangce`, checks the target once more, writes the completion
   marker and starts the services again.

The API and MCP are unavailable during the run. Do not start another writer in that time.

## Failure and recovery

If anything does not match, the deployment stops, the services are started again and the brains
that have not been removed stay available. Before step 6 nothing has been deleted; `yiran_cpd` may
already contain part of `yiran`. Run the deployment again after fixing the reported cause: each
step can be repeated, and each run writes its own backup folder.

```text
${SYSTEM_ROOT_DIRECTORY}/deployment-migrations/production-yiran-into-yiran-cpd-v1/
  backup-<UTC time>/{yiran_cpd,yiran,liangce}/snapshot.json
  backup-<UTC time>/{yiran_cpd,yiran,liangce}/files/<document-id>/{raw,original}_data_location
  complete.json
```

After an interrupted run, the **oldest** folder holds the untouched originals. The backups contain
the full text of all documents, including anything confidential in them, so restrict access to the
folder. Reverting the code does not bring removed brains back. To restore one, add the files from
its backup to a new dataset and process them again, which costs LLM calls and yields a similar
graph, not an identical one. `snapshot.json` holds the exact graph, but there is no import command
for it.

`complete.json` makes every later deployment skip the migration. A dataset id follows from its
name and owner, so a client that still writes to `yiran` or `liangce` recreates that brain under
the same id. It is then treated as new data and is not removed. Point such clients at `yiran_cpd`,
or stop them, before deploying.
