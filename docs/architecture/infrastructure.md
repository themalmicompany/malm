# Infrastructure

Malm ships as one Helm chart, `charts/malm` (Kubernetes 1.27 or later).
`malm server up` installs the same chart into a local k3d cluster. Malm Cloud
runs this same code; its hosts and deploy pipeline live in a private repo.

## Helm chart

| Templates | Installs |
| --- | --- |
| `product/` | API (public and private Services), model gateway, report publisher |
| `stateful/` | Postgres and SeaweedFS object storage, each replaceable through `external.*` |
| `controller/` | Execution controller Deployment, state volume, RBAC, NetworkPolicy (off by default) |
| `trials/` | The trials namespace: restricted pod security, default-deny network, `malm-trial-disk` StorageClass |
| `preparation/` | Builder namespace, admission policies, BuildKit service account, NetworkPolicies |
| `jobs/` | The pre-upgrade migration Job |
| `validate.yaml` | Install-time checks: distinct buckets, a separate trials namespace, a pinned runtime and compute image when the controller is on |

## Images

- `apps/api/Dockerfile`: API, model gateway, report publisher and migrations.
- `apps/api/controller.Dockerfile`: the execution controller.
- `infra/kubernetes/trials/runtime/Dockerfile`: the compute image trials run in.
- `infra/kubernetes/preparation/Dockerfile`: the preparation builder.

## `malm server up`

Code: `apps/cli/src/server/`. It needs only Docker with at least 6 GiB of
memory; k3d, k3s, Helm, kubectl and skopeo run as pinned containers.

1. Check Docker, the checkout and ports.
2. Create the k3d cluster `malm` (one server, two agents, one for preparation).
3. Build the four images and push them to a local registry on port 5001.
4. Install the chart with `controller.localInstall` and serve the API on
   `127.0.0.1:3100`.
5. Create the first admin and save a CLI profile.

The controller and model gateway start only when `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY` or `DEEPSEEK_API_KEY` is set. Related commands: `malm server
down|status|logs|reset`.

## Execution boundaries

The controller starts a child pod per attempt. The child starts the trial pod
in the trials namespace through Harbor
(`apps/evals/src/execution/harbor/harbor-kubernetes-environment.py`). The trial
pod runs as non-root on a read-only root filesystem with all capabilities
dropped and no service account token. Its NetworkPolicy allows only DNS, the
model gateway and the interface's allowed endpoints. A child pod gets a
Kubernetes token only when its profile needs one, and then only for an hour.

Offline children (report, grading, analysis preparation, and recovering review
and analysis) and the Linear inspector run in pods that the same Harbor
environment builds with its `child` profile. The controller drives it through
`kubernetes-control.py` (`controller/sandbox/kubernetes-child.ts`). Each pod is
tokenless, runs on the child node pool and gets a deny-all NetworkPolicy; the
inspector may reach only its pinned IPv4 on TCP 443. The invocation reaches the
helper on stdin and the pod as an uploaded file. The environment publishes an
output only after its byte count and declared SHA-256 match. The controller
still checks the node's pid limit and the greeting, and stops the pod by UID.

## Cancellation and recovery

`POST /v1/orgs/:orgId/executions/:id/cancel` records the request on the
execution; the controller reads it and stops that execution's work. After a restart,
`recoverControllerAttempt` (`controller/recovery.ts`) recovers only the recorded
resource and never restarts the agent's work. A trial's resources are released
only after its capture is verified and acknowledged in Postgres.

## Other folders

`infra/kubernetes` holds the trial runtime and builder images. `infra/images`
builds the runtime image bundle that `malm server up` loads.
