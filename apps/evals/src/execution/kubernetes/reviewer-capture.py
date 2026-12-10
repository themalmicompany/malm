"""Read the original stopped reviewer disk through a credential-free, read-only pod."""

import base64
import hashlib
import json
import os
import shlex
import textwrap
import time
import uuid
from pathlib import Path

from kubernetes.client.exceptions import ApiException


def capture(
    api,
    environment,
    request,
    ownership,
    node_runtime_absent,
    stop_runtime,
    *,
    local_install=False,
):
    original = request["identity"]
    if not environment.reviewer or not node_runtime_absent(api, original):
        raise RuntimeError("Reviewer capture needs its original live-node stop proof.")
    disk = api.read_namespaced_persistent_volume_claim(
        original["name"], original["namespace"], _request_timeout=15
    )
    volume = api.read_persistent_volume(original["volume_name"], _request_timeout=15)
    if (
        disk.metadata.uid != original["disk_uid"]
        or disk.spec.volume_name != original["volume_name"]
        or volume.metadata.uid != original["volume_uid"]
        or volume.spec.claim_ref.uid != original["disk_uid"]
    ):
        raise RuntimeError("Retained reviewer disk identity changed.")
    environment.context_id = uuid.uuid5(
        uuid.UUID(request["context_id"]), "readonly-reviewer-capture"
    )
    # The reader mounts only the disk, never the Claude plan Secret the reviewer had.
    environment.plan_auth = None
    definition = environment.pod_definition(ownership, local_install=local_install)
    definition["metadata"]["name"] = environment.name
    definition["metadata"]["labels"]["malm-runtime"] = "reviewer-capture"
    pod = definition["spec"]
    pod.pop("initContainers")
    pod["nodeSelector"]["kubernetes.io/hostname"] = original["node_name"]
    pod["containers"][0]["command"] = ["/usr/bin/sleep", "infinity"]
    pod["containers"][0]["volumeMounts"] = [
        {"name": "disk", "mountPath": "/disk", "readOnly": True}
    ]
    pod["containers"][0]["resources"] = {
        "requests": {"cpu": "100m", "memory": "128Mi"},
        "limits": {"cpu": "500m", "memory": "256Mi"},
    }
    pod["volumes"] = [
        {
            "name": "disk",
            "persistentVolumeClaim": {"claimName": original["name"], "readOnly": True},
        }
    ]
    try:
        observed = api.read_namespaced_pod(
            environment.name, environment.namespace, _request_timeout=15
        )
    except ApiException as error:
        if error.status != 404:
            raise
        # Retrying this reader cannot execute a task or modify its evidence disk.
        observed = api.create_namespaced_pod(
            environment.namespace, definition, _request_timeout=30
        )
    if (
        (observed.metadata.annotations or {}).get("malm.io/scope-sha256")
        != ownership["annotations"]["malm.io/scope-sha256"]
        or observed.spec.containers[0].image != environment.image
        or not observed.spec.volumes[0].persistent_volume_claim.read_only
        or not observed.spec.containers[0].volume_mounts[0].read_only
    ):
        raise RuntimeError("Readonly reviewer capture identity changed.")
    environment.uid = observed.metadata.uid
    environment.node_identity = (original["node_name"], original["node_uid"])
    capture_identity = {**original, "name": environment.name, "uid": environment.uid}
    try:
        deadline = time.monotonic() + 90
        while True:
            observed = environment._owned(api)
            if observed.spec.node_name and observed.spec.node_name != original["node_name"]:
                raise RuntimeError("Reviewer capture moved away from the original disk.")
            if any(
                item.name == "main" and item.ready
                for item in observed.status.container_statuses or []
            ):
                break
            if (
                observed.status.phase in ("Failed", "Succeeded")
                or time.monotonic() > deadline
            ):
                raise RuntimeError(
                    "Reviewer capture did not become available; retain its disk."
                )
            time.sleep(0.2)
        denied = environment._execute(
            "python -c "
            + shlex.quote(
                "import errno,pathlib; p=pathlib.Path('/disk/.capture-write-probe');\ntry: p.write_text('invalid');raise RuntimeError('Reviewer disk is writable')\nexcept OSError as e: assert e.errno==errno.EROFS"
            )
        )
        if denied.return_code:
            raise RuntimeError("Reviewer capture did not enforce a read-only mount.")
        root = Path(request["directory"]) / "reviewer-capture"
        root.mkdir(mode=0o700, exist_ok=True)
        listing = environment._execute(
            "python -c "
            + shlex.quote(
                textwrap.dedent("""\
                    import json,os,pathlib,stat
                    r=pathlib.Path('/disk/review');files=[]
                    if r.exists():
                     for p in sorted(r.iterdir()):
                      if p.name=='result.json' or (p.name.startswith('submission-') and p.suffix=='.json'):
                       s=p.lstat();assert stat.S_ISREG(s.st_mode) and s.st_size<=1024**2;files.append(p.relative_to(r).as_posix())
                     logs=r/'logs'
                     if logs.exists():
                      assert stat.S_ISDIR(logs.lstat().st_mode)
                      for p in sorted(logs.iterdir()):
                       s=p.lstat();assert stat.S_ISREG(s.st_mode) and s.st_size<=16*1024**2;files.append(p.relative_to(r).as_posix())
                    assert len(files)<=194
                    print(json.dumps(files))
                    """)
            ),
            limit=65536,
        )
        if listing.return_code:
            raise RuntimeError("Retained reviewer evidence inventory is unsafe.")
        names = json.loads(listing.stdout)
        inventory = []
        total = 0
        for name in names:
            if name.startswith("/") or ".." in Path(name).parts or "\\" in name:
                raise ValueError("Unsafe reviewer evidence path.")
            result = environment._execute(
                "python -c "
                + shlex.quote(
                    "import os,stat,sys;fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK);f=os.fdopen(fd,'rb');s=os.fstat(f.fileno());assert stat.S_ISREG(s.st_mode) and s.st_size<=16*1024**2;b=f.read(s.st_size+1);assert len(b)==s.st_size;sys.stdout.buffer.write(b)"
                )
                + " "
                + shlex.quote("/disk/review/" + name),
                binary=True,
                limit=16 * 1024**2,
            )
            if result.return_code:
                raise RuntimeError("Retained reviewer evidence read failed.")
            body = base64.b64decode(result.stdout)
            total += len(body)
            if total > 32 * 1024**2:
                raise ValueError("Retained reviewer evidence exceeds its allowance.")
            path = root / name
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if path.exists():
                if path.is_symlink() or path.read_bytes() != body:
                    raise RuntimeError("Interrupted reviewer capture bytes changed.")
            else:
                with path.open("xb") as output:
                    output.write(body)
                    output.flush()
                    os.fsync(output.fileno())
            inventory.append(
                {
                    "path": name,
                    "bytes": len(body),
                    "sha256": hashlib.sha256(body).hexdigest(),
                }
            )
    except Exception:
        # A left-behind reader pins the disk, so its exhausted review could never discard it.
        stop_runtime(api, capture_identity)
        raise
    stop_runtime(api, capture_identity)
    if not node_runtime_absent(api, original):
        raise RuntimeError("Original reviewer runtime returned during capture.")
    return {
        "protocol": "controller_reviewer_capture_v1",
        "identity": original,
        "directory": str(root),
        "files": inventory,
        "reader_stopped": True,
    }
