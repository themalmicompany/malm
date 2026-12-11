"""Kubernetes operations for the trusted controller; no SQL or target credentials."""

import hashlib
import importlib.util
import json
import os
import re
import sys
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

from kubernetes import client, config
from kubernetes.client.exceptions import ApiException

IN_CLUSTER_TOKEN = "/var/run/secrets/kubernetes.io/serviceaccount/token"


def kubernetes_client(kubeconfig):
    """A mounted ServiceAccount token is not a kubeconfig file."""
    if kubeconfig == IN_CLUSTER_TOKEN:
        configuration = client.Configuration()
        config.load_incluster_config(client_configuration=configuration)
        return client.ApiClient(configuration)
    return config.new_client_from_config(config_file=kubeconfig)


def node_running_pod_uids(api, identity):
    """Kubelet's running pods on the recorded node; Go marshals an empty list as null."""
    response = api.connect_get_node_proxy_with_path(
        identity["node_name"],
        "runningpods/",
        _preload_content=False,
        _request_timeout=15,
    )
    try:
        document = json.loads(response.data)
    finally:
        response.release_conn()
    if not isinstance(document, dict) or "items" not in document:
        raise RuntimeError(
            "Kubelet running pods response has no items list; retain uncertain work."
        )
    if document["items"] is None:
        return []
    if not isinstance(document["items"], list):
        raise RuntimeError(
            "Kubelet running pods items is not a list; retain uncertain work."
        )
    uids = []
    for pod in document["items"]:
        metadata = pod.get("metadata") if isinstance(pod, dict) else None
        uid = metadata.get("uid") if isinstance(metadata, dict) else None
        if not isinstance(uid, str):
            raise RuntimeError(
                "Kubelet running pod entry has no uid; retain uncertain work."
            )
        uids.append(uid)
    return uids


def node_runtime_absent(api, identity):
    node = api.read_node(identity["node_name"], _request_timeout=15)
    if node.metadata.uid != identity["node_uid"] or not any(
        c.type == "Ready" and c.status == "True" for c in node.status.conditions
    ):
        raise RuntimeError("Recorded node is unavailable; retain uncertain work.")
    return identity["uid"] not in node_running_pod_uids(api, identity)


def stop_runtime(api, identity):
    """Require live node evidence beyond API deletion and the pinned three-second cache."""
    node_runtime_absent(api, identity)
    try:
        pod = api.read_namespaced_pod(
            identity["name"], identity["namespace"], _request_timeout=15
        )
    except ApiException as error:
        if error.status != 404:
            raise
    else:
        if (
            pod.metadata.uid != identity["uid"]
            or pod.spec.node_name != identity["node_name"]
        ):
            raise RuntimeError("Recorded runtime identity changed.")
        api.delete_namespaced_pod(
            identity["name"],
            identity["namespace"],
            body=client.V1DeleteOptions(
                preconditions=client.V1Preconditions(
                    uid=identity["uid"], resource_version=pod.metadata.resource_version
                )
            ),
            _request_timeout=30,
        )
    absent_since = None
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        if node_runtime_absent(api, identity):
            try:
                pod = api.read_namespaced_pod(
                    identity["name"], identity["namespace"], _request_timeout=15
                )
            except ApiException as error:
                if error.status != 404:
                    raise
                if absent_since is None:
                    absent_since = time.monotonic()
                if time.monotonic() - absent_since >= 4:
                    return {
                        "identity": identity,
                        "node_runtime_absent": True,
                        "observed_at": datetime.now(UTC)
                        .isoformat()
                        .replace("+00:00", "Z"),
                    }
            else:
                if (
                    pod.metadata.uid != identity["uid"]
                    or pod.spec.node_name != identity["node_name"]
                ):
                    raise RuntimeError("Recorded runtime identity changed.")
                if absent_since is None:
                    absent_since = time.monotonic()
                if (
                    pod.metadata.deletion_timestamp
                    and not pod.metadata.finalizers
                    and time.monotonic() - absent_since >= 4
                ):
                    # A returned kubelet proved absence; finish only the stale API deletion.
                    api.delete_namespaced_pod(
                        identity["name"],
                        identity["namespace"],
                        body=client.V1DeleteOptions(
                            grace_period_seconds=0,
                            preconditions=client.V1Preconditions(
                                uid=identity["uid"],
                                resource_version=pod.metadata.resource_version,
                            ),
                        ),
                        _request_timeout=15,
                    )
        else:
            absent_since = None
        time.sleep(1)
    raise RuntimeError("Runtime stop is unconfirmed; retain workspace and ownership.")


def release_workspace(api, module, identity, acknowledgement=None):
    if not identity.get("volume_name") or not identity.get("volume_uid"):
        raise RuntimeError(
            "Workspace release requires its recorded volume name and UID."
        )
    if not node_runtime_absent(api, identity):
        raise RuntimeError("Recorded trial runtime remains active.")
    try:
        disk = api.read_namespaced_persistent_volume_claim(
            identity["name"], identity["namespace"], _request_timeout=15
        )
    except ApiException as error:
        if error.status != 404:
            raise
    else:
        if (
            disk.metadata.uid != identity["disk_uid"]
            or disk.spec.volume_name != identity["volume_name"]
        ):
            raise RuntimeError("Workspace release identity changed.")
        if acknowledgement is None:
            module.delete_retained_disk(api, identity)
        else:
            module.release_retained_disk(api, identity, acknowledgement)
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        absent = 0
        for kind in ("disk", "volume"):
            try:
                if kind == "disk":
                    observed = api.read_namespaced_persistent_volume_claim(
                        identity["name"], identity["namespace"], _request_timeout=15
                    )
                    expected = identity["disk_uid"]
                else:
                    observed = api.read_persistent_volume(
                        identity["volume_name"], _request_timeout=15
                    )
                    expected = identity["volume_uid"]
            except ApiException as error:
                if error.status != 404:
                    raise
                absent += 1
            else:
                if observed.metadata.uid != expected:
                    raise RuntimeError(
                        "Workspace name now belongs to another resource."
                    )
        if absent == 2:
            proof = {
                "identity": identity,
                "workspace_absent": True,
                "observed_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            }
            if acknowledgement is not None:
                proof["acknowledgement_sha256"] = acknowledgement
            return proof
        time.sleep(1)
    raise RuntimeError("Workspace release is unconfirmed; retain its ownership.")


def confirm_absent(api, name, namespace, selector, identity=None):
    """Prove read-only that no reviewer pod, claim or volume remains, by name and ownership."""
    for read in (
        api.read_namespaced_pod,
        api.read_namespaced_persistent_volume_claim,
    ):
        try:
            read(name, namespace, _request_timeout=15)
        except ApiException as error:
            if error.status != 404:
                raise
        else:
            raise RuntimeError(
                "Reviewer resources remain; inspect its original workspace."
            )
    # Placement may have created the objects under another name with the frozen labels.
    for list_items in (
        api.list_namespaced_pod,
        api.list_namespaced_persistent_volume_claim,
    ):
        if list_items(namespace, label_selector=selector, _request_timeout=15).items:
            raise RuntimeError(
                "Reviewer resources remain; inspect its original workspace."
            )
    disk_uid = identity.get("disk_uid") if identity else None
    for volume in api.list_persistent_volume(_request_timeout=15).items:
        claim = volume.spec.claim_ref
        if claim and (
            (claim.namespace == namespace and claim.name == name)
            or (disk_uid and claim.uid == disk_uid)
        ):
            raise RuntimeError(
                "Reviewer resources remain; inspect its original workspace."
            )
    return {"state": "absent", "workspace_absent": True}


def load_environment_adapter():
    adapter = Path(__file__).parent.parent / "harbor/harbor-kubernetes-environment.py"
    spec = importlib.util.spec_from_file_location("malm_kubernetes", adapter)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def operate_compute(request):
    operation = request.get("operation")
    expected = {"protocol", "operation", "kubeconfig", "identity"}
    if operation == "release":
        expected.add("acknowledgement_sha256")
    if set(request) != expected or operation not in ("stop", "release"):
        raise ValueError("Unsupported compute lifecycle operation.")
    identity = request["identity"]
    if set(identity) != {
        "namespace", "name", "uid", "disk_uid", "volume_uid",
        "volume_name", "node_name", "node_uid",
    }:
        raise ValueError("Compute lifecycle requires its original resource identities.")
    if (
        not re.fullmatch(r"(runtime|capture)-[a-f0-9]{32}", identity["name"])
        or not re.fullmatch(r"malm-[a-z0-9-]{1,40}", identity["namespace"])
        or not Path(request["kubeconfig"]).is_absolute()
    ):
        raise ValueError("Invalid compute resource scope.")
    for name in ("uid", "disk_uid", "volume_uid", "node_uid"):
        uuid.UUID(identity[name])
    with kubernetes_client(request["kubeconfig"]) as connection:
        api = client.CoreV1Api(connection)
        if operation == "stop":
            return stop_runtime(api, identity)
        acknowledgement = request["acknowledgement_sha256"]
        if not identity["name"].startswith("runtime-") or not re.fullmatch(r"[a-f0-9]{64}", acknowledgement):
            raise ValueError("Workspace release requires its verified capture acknowledgement.")
        return release_workspace(api, load_environment_adapter(), identity, acknowledgement)


def stop_networkpolicy(api, identity):
    """Delete only the recorded policy and prove it absent by UID."""
    try:
        policy = api.read_namespaced_network_policy(
            identity["name"], identity["namespace"], _request_timeout=15
        )
    except ApiException as error:
        if error.status != 404:
            raise
        return
    if policy.metadata.uid != identity["policy_uid"]:
        raise RuntimeError("Recorded network policy identity changed.")
    api.delete_namespaced_network_policy(
        identity["name"],
        identity["namespace"],
        body=client.V1DeleteOptions(
            preconditions=client.V1Preconditions(
                uid=policy.metadata.uid, resource_version=policy.metadata.resource_version
            )
        ),
        _request_timeout=30,
    )
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        try:
            observed = api.read_namespaced_network_policy(
                identity["name"], identity["namespace"], _request_timeout=15
            )
        except ApiException as error:
            if error.status != 404:
                raise
            return
        if observed.metadata.uid != identity["policy_uid"]:
            raise RuntimeError("Recorded network policy identity changed.")
        time.sleep(1)
    raise RuntimeError(
        "Child network policy stop is unconfirmed; retain its journal."
    )


# Each operation's request fields beyond the protocol, operation, kubeconfig and pod.
CHILD_OPERATIONS = {
    "place": set(),
    "observe": set(),
    "discard": set(),
    "stage": {"uid"},
    "invoke": {"uid", "entry", "invocation_file"},
    "export": {"uid", "output"},
}


def child_environment(request, root):
    """Malm's Kubernetes environment with the child profile for this one pod."""
    from harbor.models.task.config import EnvironmentConfig
    from harbor.models.trial.paths import TrialPaths

    pod = request["pod"]
    if (
        not isinstance(pod, dict)
        or set(pod) - {"address"}
        != {"namespace", "name", "intent_id", "image", "profile", "directory"}
        or not isinstance(pod["name"], str)
        or not re.fullmatch(r"child-[a-f0-9]{32}", pod["name"])
    ):
        raise ValueError("Invalid child pod scope.")
    definition = root / "definition"
    definition.mkdir()
    paths = TrialPaths(root / "harbor")
    paths.mkdir()
    environment = load_environment_adapter().KubernetesEnvironment(
        environment_dir=definition,
        environment_name="child",
        session_id=pod["name"],
        trial_paths=paths,
        task_env_config=EnvironmentConfig(docker_image=pod["image"]),
        malm_kubernetes={
            "kubeconfig": request["kubeconfig"],
            "namespace": pod["namespace"],
            "image": pod["image"],
            "controller_managed": True,
            "purpose": "child",
            "child": {
                key: pod[key]
                for key in ("profile", "directory", "intent_id", "address")
                if key in pod
            },
        },
    )
    environment.context_id = uuid.UUID(hex=pod["name"][len("child-") :])
    return environment


def operate_child_pod(request):
    """Place, stage, invoke, export or discard one offline child through the environment."""
    extra = CHILD_OPERATIONS.get(request.get("operation"))
    if (
        extra is None
        or set(request) != {"protocol", "operation", "kubeconfig", "pod"} | extra
        or not Path(request["kubeconfig"]).is_absolute()
    ):
        raise ValueError("Unsupported child lifecycle operation.")
    with tempfile.TemporaryDirectory() as root:
        environment = child_environment(request, Path(root))
        operation = request["operation"]
        if operation == "place":
            return environment.place_child()
        if operation == "observe":
            return environment.observe_child()
        if operation == "discard":
            return environment.discard_child()
        environment.uid = str(uuid.UUID(request["uid"]))
        if operation == "stage":
            return environment.stage_child()
        if operation == "invoke":
            if not Path(request["invocation_file"]).is_absolute():
                raise ValueError("Child invocation requires its absolute controller file.")
            return environment.invoke_child(request["entry"], request["invocation_file"])
        output = request["output"]
        if not isinstance(output, dict) or set(output) != {
            "path",
            "max_bytes",
            "optional",
            "target",
        }:
            raise ValueError("Child output requires its declared path, bound and target.")
        return environment.export_child(**output)


def operate_child(request):
    if request.get("operation") != "stop":
        return operate_child_pod(request)
    expected = {"protocol", "operation", "kubeconfig", "identity"}
    if set(request) != expected:
        raise ValueError("Unsupported child lifecycle operation.")
    identity = request["identity"]
    if set(identity) != {
        "namespace", "name", "uid", "node_name", "node_uid", "policy_uid",
        "pod_pids_limit",
    }:
        raise ValueError("Child lifecycle requires its original pod identity.")
    if (
        not re.fullmatch(r"child-[a-f0-9]{32}", identity["name"])
        or not re.fullmatch(r"malm-[a-z0-9-]{1,40}", identity["namespace"])
        or not Path(request["kubeconfig"]).is_absolute()
        or identity["pod_pids_limit"] not in (128, 192)
    ):
        raise ValueError("Invalid child pod scope.")
    for name in ("uid", "node_uid", "policy_uid"):
        uuid.UUID(identity[name])
    with kubernetes_client(request["kubeconfig"]) as connection:
        api = client.CoreV1Api(connection)
        networking = client.NetworkingV1Api(connection)
        proof = stop_runtime(api, identity)
        stop_networkpolicy(networking, identity)
        proof["policy_absent"] = True
        return proof


def operate(request):
    if request.get("protocol") == "controller_child_v1":
        return operate_child(request)
    if request.get("protocol") == "controller_compute_v1":
        return operate_compute(request)
    if request.get("protocol") != "controller_kubernetes_v1" or set(request) - {
        "protocol",
        "operation",
        "directory",
        "context_id",
        "environment",
        "scope",
        "intent_id",
        "identity",
        "acknowledgement_sha256",
    }:
        raise ValueError("Unsupported controller operation.")
    operation = request["operation"]
    if operation not in (
        "plan",
        "place",
        "observe",
        "stop",
        "release",
        "discard-unstarted",
        "capture-reviewer",
        "confirm-absent",
    ):
        raise ValueError("Unsupported controller operation.")
    root = Path(request["directory"])
    if not root.is_absolute() or root.is_symlink():
        raise ValueError("Controller work requires an owned absolute directory.")
    runtime = request["environment"]
    local_install = os.environ.get("CONTROLLER_LOCAL_INSTALL") == "1"
    if (
        not runtime.get("controller_managed")
        or not runtime.get("resources")
        or runtime.get("candidate_env")
    ):
        raise ValueError(
            "Coordination requires a bounded managed runtime without target credentials."
        )
    context = uuid.UUID(request["context_id"])
    uuid.UUID(request["intent_id"])
    scope = request["scope"]
    digest = hashlib.sha256(
        json.dumps(scope, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    ownership = {
        "labels": {
            "malm.io/intent": request["intent_id"],
            "malm.io/controller": scope["controller_id"],
        },
        "annotations": {"malm.io/scope-sha256": digest},
    }
    name = "trial-" + context.hex
    namespace = runtime["namespace"]
    if operation not in ("observe", "stop", "confirm-absent"):
        from harbor.models.task.config import EnvironmentConfig
        from harbor.models.trial.paths import TrialPaths

        module = load_environment_adapter()
        root.mkdir(parents=True, exist_ok=True)
        definition = root / "definition"
        definition.mkdir(exist_ok=True)
        paths = TrialPaths(root / "harbor")
        paths.mkdir()
        environment = module.KubernetesEnvironment(
            environment_dir=definition,
            environment_name="controlled",
            session_id=str(context),
            trial_paths=paths,
            task_env_config=EnvironmentConfig(
                docker_image=runtime["image"], cpus=1, memory_mb=1024
            ),
            malm_kubernetes=runtime,
        )
        environment.context_id = context
        if operation == "plan":
            if environment.plan_auth is not None:
                environment.verify_plan_secret()
            return {
                "pod": environment.pod_definition(
                    ownership, local_install=local_install
                ),
                "disk_mib": runtime["disk_mib"],
                "egress": runtime.get("egress", []),
                "allow_fixture": runtime.get("allow_fixture", False),
                **(
                    {"model_gateway": runtime["model_gateway"]}
                    if runtime.get("model_gateway")
                    else {}
                ),
            }
        if operation == "place":
            # Re-verify immediately before the first create: the plan token is
            # mounted by this call, not only by the earlier plan read.
            if environment.plan_auth is not None:
                environment.verify_plan_secret()
            environment._place(ownership, local_install=local_install)
    with kubernetes_client(runtime["kubeconfig"]) as connection:
        api = client.CoreV1Api(connection)
        identity = request.get("identity")
        if operation == "confirm-absent":
            if identity and (
                identity["name"] != name or identity["namespace"] != namespace
            ):
                raise ValueError(
                    "Absent confirmation requires its original allocation."
                )
            selector = ",".join(
                f"{key}={value}" for key, value in ownership["labels"].items()
            )
            return confirm_absent(api, name, namespace, selector, identity)
        if operation == "capture-reviewer":
            reader = Path(__file__).with_name("reviewer-capture.py")
            spec = importlib.util.spec_from_file_location("reviewer_capture", reader)
            capture_module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(capture_module)
            if (
                not identity
                or identity["name"] != name
                or identity["namespace"] != runtime["namespace"]
            ):
                raise ValueError("Reviewer capture requires its original allocation.")
            return capture_module.capture(
                api,
                environment,
                request,
                ownership,
                node_runtime_absent,
                stop_runtime,
                local_install=local_install,
            )
        if operation in ("stop", "release", "discard-unstarted"):
            if (
                not identity
                or identity["name"] != name
                or identity["namespace"] != runtime["namespace"]
            ):
                raise ValueError("Stop requires the recorded attempt identity.")
            if operation == "release":
                acknowledgement = request.get("acknowledgement_sha256", "")
                if not re.fullmatch(r"[a-f0-9]{64}", acknowledgement):
                    raise ValueError(
                        "Workspace release requires its capture acknowledgement."
                    )
                return release_workspace(api, module, identity, acknowledgement)
            if operation == "discard-unstarted":
                if identity.get("node_name") and identity.get("node_uid"):
                    stop_runtime(api, identity)
                    return release_workspace(api, module, identity)
                pod = api.read_namespaced_pod(
                    identity["name"], identity["namespace"], _request_timeout=15
                )
                if pod.metadata.uid != identity["uid"] or pod.spec.node_name:
                    raise RuntimeError(
                        "Unscheduled placement changed; observe its node before cleanup."
                    )
                api.delete_namespaced_pod(
                    identity["name"],
                    identity["namespace"],
                    body=client.V1DeleteOptions(
                        preconditions=client.V1Preconditions(
                            uid=pod.metadata.uid,
                            resource_version=pod.metadata.resource_version,
                        )
                    ),
                    _request_timeout=15,
                )
                deadline = time.monotonic() + 90
                while time.monotonic() < deadline:
                    try:
                        api.read_namespaced_pod(
                            identity["name"], identity["namespace"], _request_timeout=15
                        )
                    except ApiException as error:
                        if error.status != 404:
                            raise
                        break
                    time.sleep(1)
                else:
                    raise RuntimeError("Unscheduled pod deletion remains unconfirmed.")
                disk = api.read_namespaced_persistent_volume_claim(
                    identity["name"], identity["namespace"], _request_timeout=15
                )
                if disk.metadata.uid != identity["disk_uid"]:
                    raise RuntimeError("Unstarted workspace identity changed.")
                if disk.spec.volume_name:
                    raise RuntimeError(
                        "A provisioned workspace needs its original live-node stop proof."
                    )
                api.delete_namespaced_persistent_volume_claim(
                    identity["name"],
                    identity["namespace"],
                    body=client.V1DeleteOptions(
                        preconditions=client.V1Preconditions(
                            uid=disk.metadata.uid,
                            resource_version=disk.metadata.resource_version,
                        )
                    ),
                    _request_timeout=15,
                )
                deadline = time.monotonic() + 90
                while time.monotonic() < deadline:
                    volumes = api.list_persistent_volume(_request_timeout=15).items
                    if any(
                        v.spec.claim_ref
                        and v.spec.claim_ref.uid == identity["disk_uid"]
                        for v in volumes
                    ):
                        raise RuntimeError(
                            "Provisioning raced cancellation; retain the original disk identity."
                        )
                    try:
                        api.read_namespaced_persistent_volume_claim(
                            identity["name"], identity["namespace"], _request_timeout=15
                        )
                    except ApiException as error:
                        if error.status != 404:
                            raise
                        return {"workspace_absent": True}
                    time.sleep(1)
                raise RuntimeError("Unstarted workspace deletion remains unconfirmed.")
            return stop_runtime(api, identity)
        try:
            pod = api.read_namespaced_pod(name, namespace, _request_timeout=15)
        except ApiException as error:
            if error.status == 404:
                return {"state": "absent"}
            raise
        if (identity and pod.metadata.uid != identity["uid"]) or (
            any(
                (pod.metadata.labels or {}).get(key) != value
                for key, value in ownership["labels"].items()
            )
            or (pod.metadata.annotations or {}).get("malm.io/scope-sha256") != digest
            or len(pod.spec.containers) != 1
            or pod.spec.containers[0].image != runtime["image"]
        ):
            raise RuntimeError("Observed pod differs from its frozen launch intent.")
        disk = api.read_namespaced_persistent_volume_claim(
            name, namespace, _request_timeout=15
        )
        if identity and disk.metadata.uid != identity["disk_uid"]:
            raise RuntimeError("Observed workspace identity changed.")
        observed = {
            "namespace": namespace,
            "name": name,
            "uid": pod.metadata.uid,
            "disk_uid": disk.metadata.uid,
        }
        ready = (
            any(c.ready for c in pod.status.container_statuses or [])
            and not pod.metadata.deletion_timestamp
        )
        if pod.spec.node_name:
            node = api.read_node(pod.spec.node_name, _request_timeout=15)
            observed.update(node_name=node.metadata.name, node_uid=node.metadata.uid)
            ready = ready and any(
                c.type == "Ready" and c.status == "True" for c in node.status.conditions
            )
        else:
            ready = False
        if disk.spec.volume_name:
            volume = api.read_persistent_volume(
                disk.spec.volume_name, _request_timeout=15
            )
            if (
                volume.spec.claim_ref.uid != disk.metadata.uid
                or volume.spec.persistent_volume_reclaim_policy != "Retain"
            ):
                raise RuntimeError("Workspace retention or claim identity changed.")
            observed["volume_uid"] = volume.metadata.uid
            observed["volume_name"] = volume.metadata.name
        else:
            ready = False
        return {
            "state": "ready" if ready else "pending",
            "identity": observed,
            "phase": pod.status.phase,
            "image_ids": [c.image_id for c in pod.status.container_statuses or []],
        }


if __name__ == "__main__":
    body = sys.stdin.buffer.read(1024 * 1024 + 1)
    if len(body) > 1024 * 1024:
        raise ValueError("Controller operation exceeds its input allowance.")
    print(json.dumps(operate(json.loads(body))))
