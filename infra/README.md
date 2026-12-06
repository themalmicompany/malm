# Infrastructure

Container and cluster assets used by `malm server up` and the trial runtime.

- [`images/`](images/README.md): builds, exports and publishes the runtime
  images that a local server loads.
- `kubernetes/preparation/`: builds the image that prepares an agent for a trial.
- `kubernetes/trials/`: the trial runtime image, the AppArmor profile that
  confines trial pods, and the local K3s AppArmor image.
- [`../charts/malm`](../charts/malm/README.md): the Helm chart that owns the
  product plane, trial RBAC and isolation policy.

See the [infrastructure architecture](../docs/architecture/infrastructure.md).
