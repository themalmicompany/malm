# Malm Helm chart

Installs Malm's product plane: the API, the report publisher, PostgreSQL 18.7,
Redis 8.12.0 and SeaweedFS object storage. Each of the three services is bundled
by default and can be replaced with your own. A migration Job runs on install
and as a `pre-upgrade` hook. The API and report publisher wait until it records
their image.

The chart installs no ingress, TLS or DNS. Sign-in is built in, with email and
password. The trusted execution controller and the model gateway are off by
default, so evaluations can be set up and previewed but trials do not run on
this install.

For a local k3d server, use `malm server up` instead.

## Install

You need Kubernetes 1.27 or newer and, for the bundled services, a default
StorageClass that supports `ReadWriteOnce`. Build the API image from this
repository with `pnpm build` and `apps/api/Dockerfile`, push it, then install
with an explicit context:

```sh
helm --kube-context <context> install malm charts/malm \
  --namespace malm --create-namespace -f values.yaml
```

Values most installs set:

| Value                                        | Default                 | Notes                                                      |
| -------------------------------------------- | ----------------------- | ---------------------------------------------------------- |
| `image.repository`                           | `malm/api`              | Your pushed API image                                      |
| `image.tag` / `image.digest`                 | `development` / empty   | A digest takes precedence over the tag                     |
| `api.publicOrigin`                           | `http://localhost:3100` | The only trusted sign-in origin; set it to your ingress    |
| `secrets.existingSecret`                     | empty                   | Your own credentials Secret; empty generates one           |
| `connections.existingSecret`                 | empty                   | Connection key Secret; without it connections are disabled |
| `postgresql`/`redis`/`objectStore`.`enabled` | `true`                  | Set `false` and fill `external.*` to use your own          |

Every value and its default is in [values.yaml](values.yaml), and
[values.schema.json](values.schema.json) validates them.

## Rollback and Job cleanup

`helm rollback` does not run the `pre-upgrade` hook, so it neither applies nor
reverses migrations. Migrations only move forward; restore from a backup when an
older image cannot run on the newer schema. Redis 8.12.0 data cannot be read by
an older Redis image, so keep 8.12.0 or restore a pre-upgrade Redis snapshot. A
successful hook Job is deleted. The install Job stays; delete
`<fullname>-migrate` when you no longer need it.

## Security

Every default pod runs as non-root with a read-only root filesystem, dropped
capabilities, no privilege escalation and the `RuntimeDefault` seccomp profile.
Generated Secrets and bundled volumes carry `helm.sh/resource-policy: keep`, so
`helm uninstall` keeps credentials and data. Never commit `external` credentials
or a connection key file.

## Checks

```sh
helm lint charts/malm
helm template malm charts/malm -f charts/malm/ci/invalid.yaml   # must fail
pnpm vitest run tests/helm
```
