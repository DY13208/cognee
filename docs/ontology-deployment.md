# Automatic production ontology merge

The existing production update command remains:

```bash
git pull
bash scripts/compose-up.sh
```

After Compose has brought up dependencies, the deployment script runs a read-only
probe. Only the two approved production dataset IDs and their owner match:

- yiran: `a6730829-09a9-5de8-94a5-e72ed53b547b`
- liangce: `eb595e6c-1863-5680-9c9b-bab3cfa05218`
- owner: `418fe831-2c54-489d-af03-4727f52c29be`

Other installations and the already merged local workspace skip the migration.
The Docker entrypoint and ordinary API restarts do not run this destructive merge.
It runs specifically through `scripts/compose-up.sh`; a Git commit alone does not
execute remote commands.

## One-time deployment sequence

1. Stop currently running `cognee` and `cognee-mcp` writers, then verify they stopped.
2. Run a one-shot container with the same configured databases and persistent volumes.
3. Back up full graphs, document rows and raw/original file bytes. Merge same-name,
   same-type entities while retaining original properties and source IDs.
4. Import into a staging dataset with independent document IDs/files, rebuild vectors,
   verify node/edge properties, document inventories, file hashes and retrieval.
5. Rename the verified target to `ontology`. Recheck both the target and all remaining
   source snapshots before deleting the approved source datasets.
6. Recheck the target and write the completion marker. Restore the stopped services.

The production Linux deployment script uses `flock` to prevent two script invocations
from restarting writers during a migration. Do not run a separate Compose update or
SDK writer against the same stores during this deployment maintenance window.

## Backup, failure and recovery

Backups, mapping and state are stored under:

```text
${SYSTEM_ROOT_DIRECTORY}/deployment-migrations/production-yiran-liangce-ontology-v1/
  backup/{yiran,liangce}/snapshot.json
  backup/{yiran,liangce}/<document-id>/{raw_data_location,original_data_location}
  ontology-files/
  merged.json
  state.json
```

There are no saved authentication credentials. Backups and the new document files
remain on persistent storage, outside Git. Do not remove this directory: the active
ontology documents reference `ontology-files/`.

A failed probe aborts the deployment without stopping writers. An import or validation
failure aborts the deployment, restores the stopped services and retains the source
brains. A partial staging import is resumed only if its existing records/files/graph
still match the saved import; user edits cause a refusal rather than an overwrite.
If cleanup was interrupted after deleting one source, the saved verified result and
remaining source are checked before cleanup resumes. Completed migrations are skipped
on subsequent deployments.

An unrelated existing `ontology`, changed source identities, missing originals,
damaged backups, changed documents or failed indexing stop migration visibly. The
migration does not overwrite an unrelated brain. Reverting code does not restore
deleted source brains; recovery must use the retained source backups.
