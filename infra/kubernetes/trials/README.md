# Trial runtime

`runtime/Dockerfile` builds the image trial pods run. `malm-kubernetes-trial-v1`
is the AppArmor profile for Kubernetes: it blocks IPv6 sockets, raw sockets,
mounts, protected kernel paths and writes to Kubernetes' host-backed
termination-message file. Network policy must separately restrict IPv4 egress.
`local-k3s-apparmor.Dockerfile` and `cri-containerd.apparmor.d` load the profile
into the local K3s node.

Trial images include Debian Tini. Kubernetes keepalives explicitly run
`/usr/bin/tini -g -- /usr/bin/sleep infinity`, because Kubernetes `command`
overrides image entrypoints. Trial pods receive no ingestion credentials and no
collector permissions.

Stopping or losing a trial pod never authorizes disk deletion. Capture, stop
proof and acknowledged release are independent gates.
