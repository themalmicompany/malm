"""Run the existing reviewer adapter in its already granted Kubernetes pod."""

import asyncio
import hashlib
import importlib.util
import json
import os
import re
import shlex
import sys
import time
import traceback
import uuid
from pathlib import Path
from threading import Event

from harbor.models.task.config import EnvironmentConfig
from harbor.models.trial.paths import TrialPaths
from kubernetes import client


def load_adapter(filename, name):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).parents[2] / "harbor" / filename
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def review_invocation(request, environment_module):
    """The shell line the reviewer pod runs; a plan credential is read only inside the pod."""
    environment = dict(request["model_environment"])
    plan_auth = request["kubernetes"].get("plan_auth")
    plan = plan_auth is not None
    assert plan == ("plan_grant" in request)
    plans = plan_auth["plans"] if plan else []
    assert not plan or len(plans) == 1
    agents = load_adapter("harbor-agents.py", "malm_agents") if plan else None
    if plan and plans[0] == "claude-plan":
        # A plan reviewer sends the user's token plus the grant header, never a provider key.
        assert "ANTHROPIC_API_KEY" not in environment
        environment["ANTHROPIC_CUSTOM_HEADERS"] = agents.plan_grant_header(
            request["plan_grant"]
        )
        # The gateway grants one model; every Claude Code tier must use it.
        for name in agents.PLAN_MODEL_ALIAS_ENV_NAMES:
            environment[name] = request["request"]["model"]
    elif plan and plans[0] == "chatgpt-plan":
        # The reviewer pod links the mounted login and sends only the grant header.
        assert not {"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"} & set(environment)
        assert request["request"]["agent"] == "codex"
        environment["MALM_MODEL_GRANT"] = request["plan_grant"]
        environment["REWARDKIT_FORCE_SUBSCRIPTION"] = "1"
        environment["CODEX_AUTH_JSON"] = "{}"
        environment["MALM_CODEX_AUTH_PATH"] = (
            f"{environment_module.PLAN_CODEX_MOUNT_PATH}/{environment_module.PLAN_CODEX_AUTH_FILE}"
        )
    elif plan:
        raise AssertionError("Unknown plan")
    command = (
        shlex.join(
            [
                "env",
                *[f"{name}={value}" for name, value in environment.items()],
                "python",
                "/opt/malm/review-adapter.py",
            ]
        )
        + " > /review/result.pending && mv /review/result.pending /review/result.json && cat /review/result.json\n"
    )
    if not plan or plans[0] != "claude-plan":
        return command
    return agents.with_mounted_oauth_token(
        f"{environment_module.PLAN_CLAUDE_MOUNT_PATH}/{environment_module.PLAN_CLAUDE_TOKEN_FILE}",
        command,
    )


async def execute(request):
    runtime = request["kubernetes"]
    assert runtime["purpose"] == "reviewer" and runtime["controller_managed"]
    assert not runtime.get("candidate_env")
    scratch, snapshot = (Path(request[name]) for name in ("directory", "snapshot"))
    for path in (scratch, snapshot):
        assert path.is_absolute() and path.resolve() == path and path.is_dir()
    assert not any(
        re.search(
            r"^CONTROLLER_|DATABASE|S3_|HCLOUD|KUBECONFIG|LINEAR_|CONNECTION_KEYS_FILE",
            name,
        )
        for name in request["model_environment"]
    )
    assert all(
        re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and isinstance(value, str)
        for name, value in request["model_environment"].items()
    )
    manifest = snapshot / "manifest.json"
    assert (
        hashlib.sha256(manifest.read_bytes()).hexdigest() == request["snapshot_sha256"]
    )
    sources = json.loads(manifest.read_bytes())
    inventory = []
    total = 0
    for path in sorted(snapshot.rglob("*")):
        assert not path.is_symlink() and (path.is_dir() or path.is_file())
        if path.is_dir():
            continue
        size = path.stat().st_size
        total += size
        assert size <= 64 * 1024**2 and total <= 128 * 1024**2 and len(inventory) < 512
        inventory.append((path, hashlib.sha256(path.read_bytes()).hexdigest(), size))
    for source in sources["sources"]:
        if source["status"] == "available":
            path = snapshot / source["path"]
            assert (
                path.resolve().is_relative_to(snapshot)
                and (path, source["sha256"], source["bytes"]) in inventory
            )
    module = load_adapter("harbor-kubernetes-environment.py", "malm_kubernetes")
    definition = scratch / "definition"
    definition.mkdir(mode=0o700)
    paths = TrialPaths(scratch / "harbor")
    paths.mkdir()
    environment = module.KubernetesEnvironment(
        environment_dir=definition,
        environment_name="reviewer",
        session_id=request["context_id"],
        trial_paths=paths,
        task_env_config=EnvironmentConfig(
            docker_image=runtime["image"], cpus=2, memory_mb=2048
        ),
        malm_kubernetes=runtime,
    )
    environment.context_id = uuid.UUID(request["context_id"])
    identity, intent = request["identity"], request["intent"]
    assert (
        identity["name"] == environment.name == intent["pod_name"]
        and identity["namespace"] == runtime["namespace"] == intent["namespace"]
        and intent["image"] == runtime["image"]
    )
    environment.uid, environment.disk_uid = identity["uid"], identity["disk_uid"]
    environment.node_identity = (identity["node_name"], identity["node_uid"])
    expected_scope = hashlib.sha256(
        json.dumps(request["scope"], sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    with environment._connection() as connection:
        api = client.CoreV1Api(connection)
        while True:
            pod = environment._owned(api)
            assert (
                pod.spec.node_name == identity["node_name"]
                and pod.metadata.labels["malm.io/intent"] == intent["intent_id"]
                and pod.metadata.labels["malm-runtime"] == "reviewer"
                and pod.metadata.annotations["malm.io/scope-sha256"] == expected_scope
            )
            node = api.read_node(identity["node_name"], _request_timeout=15)
            disk = api.read_namespaced_persistent_volume_claim(
                environment.name, environment.namespace, _request_timeout=15
            )
            assert (
                node.metadata.uid == identity["node_uid"]
                and disk.metadata.uid == identity["disk_uid"]
                and disk.spec.volume_name == identity["volume_name"]
            )
            assert any(
                condition.type == "Ready" and condition.status == "True"
                for condition in node.status.conditions
            )
            if any(
                status.name == "workspace" and status.state.running
                for status in pod.status.init_container_statuses or []
            ):
                break
            assert pod.status.phase not in ("Failed", "Succeeded")
            await asyncio.sleep(0.2)
    for path, digest, size in inventory:
        assert (
            path.stat().st_size == size
            and hashlib.sha256(path.read_bytes()).hexdigest() == digest
        )
        await environment.upload_file(
            path, "/disk/evidence/" + str(path.relative_to(snapshot)), staging=True
        )
    for name, value in [
        ("request.json", request["request"]),
        ("judgment-schema.json", request.get("submissions", {}).get("schema")),
    ]:
        if value is None:
            continue
        file = scratch / name
        with file.open("x") as output:
            json.dump(value, output)
        file.chmod(0o600)
        await environment.upload_file(file, "/disk/request/" + name, staging=True)
    if runtime.get("model_ca"):
        certificate = scratch / "model-ca.crt"
        with certificate.open("x") as output:
            output.write(runtime["model_ca"])
        await environment.upload_file(
            certificate, "/disk/request/model-ca.crt", staging=True
        )
        request["model_environment"].update(
            {
                name: "/request/model-ca.crt"
                for name in (
                    "NODE_EXTRA_CA_CERTS",
                    "SSL_CERT_FILE",
                    "REQUESTS_CA_BUNDLE",
                )
            }
        )
    result = await asyncio.to_thread(
        environment._execute, "touch /disk/staged", container="workspace"
    )
    assert result.return_code == 0
    receipt = paths.trial_dir / "kubernetes-runtime.json"
    with receipt.open("x") as output:
        json.dump(identity, output)
    readiness = Event()
    try:
        await asyncio.to_thread(environment._wait_ready, readiness)
    finally:
        readiness.set()
    # A real kernel denial proves that evidence is read-only in the reviewer container.
    checked = await asyncio.to_thread(
        environment._execute,
        'python -c \'import errno,pathlib; p=pathlib.Path("/evidence/.write-probe");\ntry: p.write_text("invalid");raise RuntimeError("Evidence is writable")\nexcept OSError as e: assert e.errno==errno.EROFS\' && test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token',
    )
    assert checked.return_code == 0
    invocation = review_invocation(request, module)
    running = asyncio.create_task(
        asyncio.to_thread(
            environment._execute,
            f"head -c {len(invocation.encode())} | sh",
            invocation,
        )
    )
    count = request.get("submissions", {}).get("count", 0)
    assert type(count) is int and 0 <= count <= 64
    seen = set()

    async def scan():
        for index in range(count):
            if index in seen:
                continue
            script = (
                "import os,pathlib,stat,sys;p=pathlib.Path('/review/submission-"
                + str(index)
                + ".json');\ntry: fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)\nexcept FileNotFoundError: sys.exit(2)\nwith os.fdopen(fd,'rb') as f:\n s=os.fstat(f.fileno());assert stat.S_ISREG(s.st_mode) and s.st_size<=1024**2;b=f.read(s.st_size+1);assert len(b)==s.st_size;sys.stdout.buffer.write(b)"
            )
            observed = await asyncio.to_thread(
                environment._execute, "python -c " + shlex.quote(script), limit=1024**2
            )
            if observed.return_code == 2:
                continue
            assert observed.return_code == 0
            path = scratch / f"submission-{index}.json"
            pending = path.with_suffix(".pending")
            with pending.open("xb") as output:
                output.write(observed.stdout.encode())
                output.flush()
                os.fsync(output.fileno())
            os.link(pending, path)
            pending.unlink()
            seen.add(index)

    while not running.done():
        await scan()
        await asyncio.sleep(0.2)
    await scan()
    result = await running
    assert result.return_code == 0
    reply = json.loads(result.stdout)
    await environment.download_dir("/review/logs", scratch / "logs")
    for path, digest, size in inventory:
        assert (
            path.stat().st_size == size
            and hashlib.sha256(path.read_bytes()).hexdigest() == digest
        )
    reply["logs"] = []
    print(json.dumps(reply))


if __name__ == "__main__":
    request = None
    try:
        raw = sys.stdin.buffer.read(1024**2 + 1)
        assert len(raw) <= 1024**2
        request = json.loads(raw)
        asyncio.run(execute(request))
    except Exception:  # noqa: BLE001 - protocol boundary retains diagnostics for every runtime failure.
        if isinstance(request, dict) and isinstance(request.get("directory"), str):
            directory = Path(request["directory"])
            if (
                directory.is_dir()
                and not directory.is_symlink()
                and directory.stat().st_uid == os.getuid()
            ):
                with (directory / "capture-error.txt").open("x") as diagnostic:
                    diagnostic.write(traceback.format_exc()[:65536])
                (directory / "capture-error.txt").chmod(0o600)
        print(
            json.dumps(
                {
                    "status": "error",
                    "output": "",
                    "usage": {},
                    "logs": [],
                    "error": "Kubernetes reviewer failed; preserve its original pod, workspace and runtime diagnostics.",
                    "retryable": False,
                }
            )
        )
