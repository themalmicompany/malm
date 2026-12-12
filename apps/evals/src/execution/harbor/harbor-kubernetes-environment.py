"""Harbor's concrete Kubernetes adapter. Management credentials stay on the host."""

import asyncio
import base64
import hashlib
import importlib.util
import ipaddress
import json
import os
import posixpath
import re
import shlex
import ssl
import stat
import tarfile
import tempfile
import time
import uuid
from threading import Event
from contextlib import closing
from functools import partial
from pathlib import Path

from harbor.environments.base import BaseEnvironment, ExecResult
from harbor.environments.capabilities import EnvironmentResourceCapabilities
from kubernetes import client, config
from kubernetes.client.exceptions import ApiException
from kubernetes.stream.stream import _websocket_request
from kubernetes.stream.ws_client import STDIN_CHANNEL, WSClient, get_websocket_url
from websocket import WebSocketConnectionClosedException, setdefaulttimeout

placements = {}

PLAN_CLAUDE_VOLUME = "plan-claude"
PLAN_CLAUDE_MOUNT_PATH = "/run/malm-plan/claude"
PLAN_CLAUDE_TOKEN_FILE = "oauth-token"
PLAN_SECRET_WAIT_SECONDS = 60
PLAN_SECRET_MANAGED_BY = "malm-cli"
# Staging is a few exec uploads and one touch once the init container runs, so it
# takes seconds to minutes. 30 minutes covers a slow upload and still frees the
# pod's memory when a stranded execution never stages.
REVIEWER_STAGING_TIMEOUT_SECONDS = 1800
# Offline controller children (report, grading, analysis preparation, recovering
# review and analysis) and the inspector: each runs on the child node pool whose
# kubelet enforces exactly this pod pid limit.
CHILD_PROFILES = {
    "offline": {"pids": 192, "memory": "768Mi"},
    "inspector": {"pids": 128, "memory": "256Mi"},
}
CHILD_ENTRIES = (
    "controller-report.js",
    "controller-grade.js",
    "controller-analysis-prepare.js",
    "controller-judge.js",
    "controller-analysis.js",
    "linear-inspector.js",
)
CHILD_INVOCATION = "/tmp/malm-invocation.json"
CHILD_PENDING = re.compile(r"\..+\.[0-9a-f-]{36}\.pending")
# A child directory is mounted over this path in the pod: never over the image's own files.
CHILD_IMAGE_ROOTS = (
    "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64", "/opt", "/proc",
    "/root", "/run", "/sbin", "/sys", "/usr", "/var/run",
)
CHILD_OUTPUT_LIMIT = 16 * 1024**2
CHILD_PLACEMENT_SECONDS = 120
UUID_PATTERN = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


class TransferSocket(WSClient):
    # The pinned client otherwise accumulates all available frames before returning.
    def _frames_immediately_available(self):
        return False


def transfer_socket(configuration, _method, url, *, headers, binary, **_):
    return TransferSocket(
        configuration, get_websocket_url(url), headers, capture_all=False, binary=binary
    )


transfer_stream = partial(_websocket_request, transfer_socket, None)


class ReadinessFailure(RuntimeError):
    """A pre-agent check failed; the trial never reached the task or a model call.

    Harbor retains only the exception type and message, so the specific reason
    lives in the message rather than in unused class attributes.
    """


EGRESS_HOST = re.compile(
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+"
)


gateway_spec = importlib.util.spec_from_file_location(
    "malm_model_gateway", Path(__file__).with_name("harbor-model-gateway.py")
)
model_gateway = importlib.util.module_from_spec(gateway_spec)
gateway_spec.loader.exec_module(model_gateway)


def require_egress_host(value):
    """Return a lowercase DNS hostname or reject it; an IP literal needs no pin."""
    if not isinstance(value, str) or len(value) > 253:
        raise ValueError("Invalid target egress hostname.")
    if not EGRESS_HOST.fullmatch(value):
        raise ValueError("Invalid target egress hostname.")
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return value
    raise ValueError("Invalid target egress hostname.")


def release_retained_disk(api, ownership, acknowledgement):
    """Trusted caller supplies capture acknowledgement, never an agent message."""
    if not re.fullmatch(r"[a-f0-9]{64}", acknowledgement):
        raise ValueError("A verified capture acknowledgement is required.")
    delete_retained_disk(api, ownership)


def delete_retained_disk(api, ownership):
    """Trusted callers establish acknowledged capture or a checked absence of a task grant."""
    namespace, name = ownership["namespace"], ownership["name"]
    disk = api.read_namespaced_persistent_volume_claim(
        name, namespace, _request_timeout=15
    )
    if disk.metadata.uid != ownership["disk_uid"] or not disk.spec.volume_name:
        raise RuntimeError("Retained disk identity changed.")
    volume = api.read_persistent_volume(disk.spec.volume_name, _request_timeout=15)
    if (
        volume.metadata.uid != ownership["volume_uid"]
        or volume.spec.claim_ref.uid != disk.metadata.uid
    ):
        raise RuntimeError("Retained volume identity changed.")
    pods = api.list_namespaced_pod(namespace, _request_timeout=15).items
    if any(
        v.persistent_volume_claim and v.persistent_volume_claim.claim_name == name
        for pod in pods
        for v in pod.spec.volumes or []
    ):
        raise RuntimeError("A runtime still references this retained disk.")
    api.patch_persistent_volume(
        volume.metadata.name,
        [
            {"op": "test", "path": "/metadata/uid", "value": ownership["volume_uid"]},
            {
                "op": "test",
                "path": "/metadata/resourceVersion",
                "value": volume.metadata.resource_version,
            },
            {
                "op": "test",
                "path": "/spec/claimRef/uid",
                "value": ownership["disk_uid"],
            },
            {
                "op": "replace",
                "path": "/spec/persistentVolumeReclaimPolicy",
                "value": "Delete",
            },
        ],
        _request_timeout=15,
    )
    api.delete_namespaced_persistent_volume_claim(
        name,
        namespace,
        body=client.V1DeleteOptions(
            preconditions=client.V1Preconditions(
                uid=disk.metadata.uid, resource_version=disk.metadata.resource_version
            )
        ),
        _request_timeout=15,
    )


# Prints the declared output's byte count, then its bytes, from the recorded pod only.
CHILD_EXPORT_SCRIPT = """set -eu
test "$MALM_RUNTIME_POD_UID" = "$1"
base="$2"
path="$3"
case "$path" in /*|..|../*|*/..|*/../*) exit 4;; esac
target="$base/$path"
[ ! -L "$target" ] || exit 4
if [ -f "$target" ]; then
  [ "$(realpath -- "$target")" = "$target" ] || exit 4
  stat -c %s -- "$target"
  exec cat -- "$target"
fi
if [ "$4" = optional ]; then printf 'missing\\n'; exit 0; fi
exit 3"""


class ChildOutputSink:
    """Strips the export's length header, then counts and hashes a bounded body.

    The child is untrusted: a header over the bound, a body longer than its header,
    or a missing header refuses the export before more bytes are written.
    """

    def __init__(self, body, max_bytes, optional):
        self.body, self.max_bytes, self.optional = body, max_bytes, optional
        self.header, self.declared, self.observed = b"", None, 0
        self.digest = hashlib.sha256()

    def write(self, data):
        if self.declared is None:
            self.header += data
            newline = self.header.find(b"\n")
            if newline < 0:
                if len(self.header) > 64:
                    raise RuntimeError(
                        "CHILD_OUTPUT_RETAINED: the child output export has no length header."
                    )
                return
            value = self.header[:newline].decode("ascii", "replace")
            data = self.header[newline + 1 :]
            if value == "missing" and self.optional:
                self.declared = "missing"
            elif re.fullmatch(r"[0-9]{1,20}", value) and int(value) <= self.max_bytes:
                self.declared = int(value)
            else:
                raise RuntimeError(
                    "CHILD_OUTPUT_RETAINED: the child output differs from its declared byte bound."
                )
        if data:
            self.observed += len(data)
            if self.declared == "missing" or self.observed > self.declared:
                raise RuntimeError(
                    "CHILD_OUTPUT_RETAINED: the child output exceeds its declared byte bound."
                )
            self.digest.update(data)
            self.body.write(data)

    def result(self, code):
        if code != 0:
            raise RuntimeError("CHILD_OUTPUT_RETAINED: the child output export failed.")
        if self.declared is None:
            raise RuntimeError(
                "CHILD_OUTPUT_RETAINED: the child output export has no length header."
            )
        if self.declared == "missing":
            return {"state": "missing"}
        if self.observed != self.declared:
            raise RuntimeError(
                "CHILD_OUTPUT_RETAINED: the child output differs from its declared byte count."
            )
        return {
            "state": "present",
            "bytes": self.observed,
            "sha256": self.digest.hexdigest(),
        }


class KubernetesEnvironment(BaseEnvironment):
    # Set only by the `child` profile; trial and reviewer pods keep their own shape.
    child = None
    # Malm's Kubernetes trials run a digest-pinned prepared image with the agent installed.
    prepared_agent_image = True

    def __init__(self, *args, malm_kubernetes, **kwargs):
        if set(malm_kubernetes) - {
            "kubeconfig",
            "namespace",
            "node_name",
            "image",
            "disk_mib",
            "egress",
            "allow_fixture",
            "resources",
            "candidate_env",
            "stdio_probe",
            "controller_managed",
            "purpose",
            "model_gateway",
            "model_ca",
            "apparmor",
            "plan_auth",
            "network",
            "child",
        }:
            raise ValueError("Unsupported Kubernetes configuration.")
        self.runtime = malm_kubernetes
        if self.runtime.get("purpose") == "child":
            self._configure_child()
            super().__init__(*args, **kwargs)
            return
        self._apparmor_mode()
        if bool(self.runtime.get("model_gateway")) != bool(
            self.runtime.get("model_ca")
        ):
            raise ValueError(
                "Private model egress requires its public TLS trust certificate."
            )
        if self.runtime.get("model_ca"):
            certificate = self.runtime["model_ca"]
            if len(certificate) > 16384 or "PRIVATE KEY" in certificate:
                raise ValueError("Invalid model trust certificate.")
            ssl.PEM_cert_to_DER_cert(certificate)
        if self.runtime.get("purpose") not in (None, "reviewer") or "child" in self.runtime:
            raise ValueError("Unsupported pod purpose.")
        # The client does not apply _request_timeout to an unpreloaded websocket handshake.
        setdefaulttimeout(15)
        self.candidate_environment = {}
        for name in self.runtime.get("candidate_env", []):
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) or not os.environ.get(
                name
            ):
                raise ValueError(
                    "An approved candidate environment reference is unavailable."
                )
            self.candidate_environment[name] = os.environ[name]
        self.namespace = self.runtime["namespace"]
        self.image = self.runtime["image"]
        self.plan_auth = None
        plan_auth = self.runtime.get("plan_auth")
        if plan_auth is not None:
            if (
                not isinstance(plan_auth, dict)
                or set(plan_auth) - {"analysis_id"} != {"execution_id", "org_id"}
                or any(
                    not isinstance(value, str)
                    or not re.fullmatch(
                        r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
                        value,
                    )
                    for value in plan_auth.values()
                )
                or not self.runtime.get("controller_managed")
            ):
                raise ValueError("Invalid Claude plan Secret reference.")
            self.plan_auth = plan_auth
        self.enforcement = self.runtime.get("resources")
        self.reviewer = self.runtime.get("purpose") == "reviewer"
        self.stdio_probe = self.runtime.get("stdio_probe")
        if self.stdio_probe is not None and (
            not isinstance(self.stdio_probe, dict)
            or set(self.stdio_probe) != {"command", "args"}
            or not isinstance(self.stdio_probe.get("command"), str)
            or not self.stdio_probe["command"]
            or not isinstance(self.stdio_probe.get("args"), list)
            or any(not isinstance(value, str) for value in self.stdio_probe["args"])
        ):
            raise ValueError("Invalid stdio readiness probe.")
        if self.reviewer and self.stdio_probe is not None:
            raise ValueError("Reviewers cannot run a candidate stdio probe.")
        expected = {
            "cpu_millis": 2000 if self.reviewer else 500,
            "memory_mib": 2048 if self.reviewer else 1024,
            "pids": 64,
        }
        if self.reviewer:
            expected["cpu_request_millis"] = 1000
        if self.reviewer and (
            not self.enforcement
            or self.candidate_environment
            or self.runtime.get("egress")
        ):
            raise ValueError(
                "Reviewers require their bounded profile without candidate credentials."
            )
        for peer in self.runtime.get("egress") or []:
            if (
                not isinstance(peer, dict)
                or set(peer) - {"address", "port", "hosts"}
                or "address" not in peer
                or "port" not in peer
                or (
                    "hosts" in peer
                    and (
                        not isinstance(peer["hosts"], list)
                        or not 1 <= len(peer["hosts"]) <= 8
                    )
                )
            ):
                raise ValueError("Invalid target egress entry.")
            for host in peer.get("hosts", []):
                require_egress_host(host)
        if self.enforcement is not None and self.enforcement != expected:
            raise ValueError("Kubernetes requires its fixed pod resource profile.")
        if self.namespace != "malm-rehearsal" and not self.runtime.get(
            "controller_managed"
        ):
            raise ValueError(
                "Kubernetes execution requires trusted controller ownership."
            )
        if self.enforcement is None and self.namespace != "malm-rehearsal":
            raise ValueError(
                "The trial resource profile is required outside rehearsal."
            )
        if self.runtime.get("allow_fixture") and self.namespace != "malm-rehearsal":
            raise ValueError(
                "The fixture network exception is restricted to local rehearsal."
            )
        if not re.fullmatch(r"malm-[a-z0-9-]{1,40}", self.namespace):
            raise ValueError("A dedicated Malm namespace is required.")
        if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", self.image):
            raise ValueError("Kubernetes requires a prepared digest-pinned image.")
        super().__init__(*args, **kwargs)
        self.uid = None
        self.disk_uid = None
        self.node_identity = None
        self._stopped = False
        self.default_user = "1000"

    @property
    def name(self):
        if self.context_id is None:
            raise RuntimeError(
                "Kubernetes requires Harbor's durable trial context identity."
            )
        return ("child-" if self.child else "trial-") + self.context_id.hex

    @staticmethod
    def type():
        return "malm-kubernetes"

    @classmethod
    def resource_capabilities(cls):
        return EnvironmentResourceCapabilities(
            cpu_limit=True, cpu_request=True, memory_limit=True, memory_request=True
        )

    def _validate_definition(self):
        if any(self.environment_dir.glob("*compose*")) or any(
            self.environment_dir.glob("Dockerfile*")
        ):
            raise ValueError(
                "Kubernetes accepts prepared images, not Compose or builds."
            )
        if self._startup_env():
            raise ValueError(
                "Startup environment must not persist credentials in pod specs."
            )

    def _reset_dirs_user(self):
        return "1000"

    def _empty_dirs_command(self, dirs, *, chmod=True):
        command = super()._empty_dirs_command(dirs, chmod=chmod)
        # Harbor empties the agent log directory before each step. Grading needs
        # the CLI recorder directory even when the task never ran the CLI.
        if any(str(path) == "/logs/agent" for path in dirs):
            command += " && mkdir -p /logs/agent/cli-invocations"
        return command

    def _connection(self):
        # Build a client per operation: it reads a kubeconfig tokenFile once, so a
        # cached client would hit 401s after the projected token rotates.
        kubeconfig = self.runtime["kubeconfig"]
        if kubeconfig == "/var/run/secrets/kubernetes.io/serviceaccount/token":
            if not self.runtime.get("controller_managed"):
                raise RuntimeError("Pod credentials require a managed runtime.")
            configuration = client.Configuration()
            config.load_incluster_config(client_configuration=configuration)
            return client.ApiClient(configuration)
        return config.new_client_from_config(config_file=kubeconfig)

    def plan_secret_name(self):
        if self.plan_auth is None:
            raise RuntimeError("This trial does not use a Claude plan Secret.")
        if "analysis_id" in self.plan_auth:
            return "malm-analysis-plan-" + self.plan_auth["analysis_id"]
        return "malm-plan-" + self.plan_auth["execution_id"]

    def _plan_secret_labels(self):
        if "analysis_id" in self.plan_auth:
            # The controller's per-analysis copy of the server plan token.
            return {
                "app.kubernetes.io/managed-by": "malm-controller",
                "malm.dev/analysis-id": self.plan_auth["analysis_id"],
                "malm.dev/org-id": self.plan_auth["org_id"],
            }
        return {
            "app.kubernetes.io/managed-by": PLAN_SECRET_MANAGED_BY,
            "malm.dev/execution-id": self.plan_auth["execution_id"],
            "malm.dev/org-id": self.plan_auth["org_id"],
        }

    def verify_plan_secret(self):
        """Read the one plan Secret before planning any pod that mounts it.

        A labelled Secret created by `malm eval execute` may arrive moments after
        submission, so poll a bounded window and fail closed on any identity or
        data mismatch. An analyst's Secret is the controller's own copy.
        """
        name = self.plan_secret_name()
        expected_labels = self._plan_secret_labels()
        deadline = time.monotonic() + PLAN_SECRET_WAIT_SECONDS
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            while True:
                try:
                    secret = api.read_namespaced_secret(
                        name, self.namespace, _request_timeout=15
                    )
                except ApiException as error:
                    if error.status != 404:
                        raise RuntimeError(
                            "TRIAL_PLAN_SECRET_READ_FAILED: the Claude plan Secret could not be read."
                        ) from error
                    if time.monotonic() >= deadline:
                        raise RuntimeError(
                            "TRIAL_PLAN_SECRET_MISSING: the CLI did not create the Claude plan Secret in time."
                        )
                    time.sleep(1)
                    continue
                except Exception as error:
                    # A timeout or transport failure is not an ApiException; fail
                    # closed with the same stable code instead of a bare traceback.
                    raise RuntimeError(
                        "TRIAL_PLAN_SECRET_READ_FAILED: the Claude plan Secret could not be read."
                    ) from error
                break
        labels = dict(secret.metadata.labels or {})
        data = secret.data or {}
        if labels != expected_labels or set(data) != {PLAN_CLAUDE_TOKEN_FILE} or not data[PLAN_CLAUDE_TOKEN_FILE]:
            raise RuntimeError(
                "TRIAL_PLAN_SECRET_INVALID: the Claude plan Secret must carry the exact CLI labels and one oauth-token key."
            )

    def _owned(self, api):
        if self.child:
            return self._child_owned(api)
        pod = api.read_namespaced_pod(self.name, self.namespace, _request_timeout=15)
        expected_volumes = {"disk"} | (
            {PLAN_CLAUDE_VOLUME} if self.plan_auth is not None else set()
        )
        volumes = {volume.name: volume for volume in pod.spec.volumes or []}
        plan_volume_ok = True
        if self.plan_auth is not None:
            # Only a plan pod carries the extra mount, so only it reads volume_mounts.
            mounts = (
                [
                    mount
                    for mount in pod.spec.containers[0].volume_mounts or []
                    if mount.name == PLAN_CLAUDE_VOLUME
                ]
                if len(pod.spec.containers) == 1
                else []
            )
            secret = volumes.get(PLAN_CLAUDE_VOLUME)
            secret = getattr(secret, "secret", None) if secret is not None else None
            plan_volume_ok = (
                secret is not None
                and secret.secret_name == self.plan_secret_name()
                and secret.default_mode == 0o400
                and len(mounts) == 1
                and mounts[0].read_only is True
            )
        if (
            self.uid is None
            or pod.metadata.uid != self.uid
            or len(pod.spec.containers) != 1
            or pod.spec.containers[0].image != self.image
            or set(volumes) != expected_volumes
            or not plan_volume_ok
        ):
            raise RuntimeError("Pod identity changed; refusing runtime operations.")
        return pod

    async def start(self, force_build):
        if force_build:
            raise ValueError("Kubernetes execution cannot build images.")
        cancelled = Event()
        try:
            started = await asyncio.to_thread(self._start, cancelled)
        finally:
            cancelled.set()
        if started:
            await self._check_stdio_readiness()

    def _start(self, cancelled):
        if self.runtime.get("controller_managed"):
            self._attach()
        else:
            self._place()
            self._wait_ready(cancelled)
        if cancelled.is_set():
            return False
        if self.runtime.get("model_ca"):
            result = self._execute(
                "umask 077; set -C; cat > /tmp/malm-model-ca.crt",
                self.runtime["model_ca"],
            )
            if result.return_code != 0:
                raise RuntimeError("Model TLS trust installation failed.")
        return True

    async def _check_stdio_readiness(self):
        # The existing stdio client proves initialize/tools-list with the trial's
        # delivered environment. Secrets stay in exported shell values and the
        # bounded receipt stores only the tool count.
        if self.stdio_probe is None:
            return
        probe = self.stdio_probe
        command = shlex.join(
            [
                "node",
                "/opt/malm/mcp-readiness-check/inspect-stdio.mjs",
                probe["command"],
                *probe["args"],
            ]
        )
        result = await self.exec(command, timeout_sec=30)
        if result.return_code != 0:
            raise ReadinessFailure(
                "Authenticated stdio MCP discovery failed before model calls. "
                "Replace or authorize the pinned connection, refresh the pin, "
                "and start a new evaluation."
            )
        try:
            discovery = json.loads(result.stdout)
            tools = discovery["tools"]
            if set(discovery) != {"tools"} or not isinstance(tools, list):
                raise ValueError
            for tool in tools:
                if (
                    not isinstance(tool, dict)
                    or not isinstance(tool.get("name"), str)
                    or not tool["name"]
                ):
                    raise ValueError
        except (ValueError, TypeError, KeyError):
            raise ReadinessFailure(
                "Authenticated stdio MCP discovery returned no usable tool list"
            ) from None
        with (self.trial_paths.trial_dir / "stdio-readiness.json").open("x") as output:
            json.dump({"version": 1, "checked": True, "tools": len(tools)}, output)

    def _attach(self):
        grant = placements.pop(str(self.context_id), None)
        if not grant:
            raise RuntimeError(
                "Controller placement grant is required before trial execution."
            )
        identity, intent = grant["identity"], grant["intent"]
        if (
            identity["name"] != self.name
            or identity["namespace"] != self.namespace
            or intent["image"] != self.image
            or intent["pod_name"] != self.name
            or intent["namespace"] != self.namespace
        ):
            raise RuntimeError("Controller placement differs from this trial.")
        self.uid, self.disk_uid = identity["uid"], identity["disk_uid"]
        self.node_identity = (identity["node_name"], identity["node_uid"])
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            pod = self._owned(api)
            disk = api.read_namespaced_persistent_volume_claim(
                self.name, self.namespace, _request_timeout=15
            )
            node = api.read_node(identity["node_name"], _request_timeout=15)
            if (
                disk.metadata.uid != self.disk_uid
                or node.metadata.uid != identity["node_uid"]
                or pod.spec.node_name != identity["node_name"]
                or (pod.metadata.labels or {}).get("malm.io/intent")
                != intent["intent_id"]
                or not any(c.ready for c in pod.status.container_statuses or [])
                or not any(
                    c.type == "Ready" and c.status == "True"
                    for c in node.status.conditions
                )
            ):
                raise RuntimeError("Controller runtime identity or readiness changed.")
        with (self.trial_paths.trial_dir / "kubernetes-launch.json").open(
            "x"
        ) as output:
            json.dump({**grant, "apparmor_profile": self._apparmor_profile()}, output)
        with (self.trial_paths.trial_dir / "kubernetes-runtime.json").open(
            "x"
        ) as output:
            json.dump({**identity, "image": self.image}, output)

    def _apparmor_mode(self):
        mode = self.runtime.get("apparmor", "required")
        if mode not in ("required", "local-unavailable"):
            raise ValueError("Unsupported AppArmor mode.")
        return mode

    def pod_definition(self, ownership=None, *, local_install=False):
        resources = {
            "cpu": f"{self.enforcement['cpu_millis']}m"
            if self.enforcement
            else str(self.task_env_config.cpus),
            "memory": f"{self.enforcement['memory_mib'] if self.enforcement else self.task_env_config.memory_mb}Mi",
        }
        requests = {**resources, "cpu": "1000m"} if self.reviewer else resources
        scheduling = {"requests": requests}
        if self.reviewer:
            scheduling["limits"] = resources
        writable = ["/workspace", "/tmp", "/logs", "/home/malm", "/tests", "/solution"]
        plan_mounts = (
            [
                {
                    "name": PLAN_CLAUDE_VOLUME,
                    "mountPath": PLAN_CLAUDE_MOUNT_PATH,
                    "readOnly": True,
                }
            ]
            if self.plan_auth is not None
            else []
        )
        plan_volumes = (
            [
                {
                    "name": PLAN_CLAUDE_VOLUME,
                    "secret": {
                        "secretName": self.plan_secret_name(),
                        "defaultMode": 0o400,
                        "items": [
                            {"key": PLAN_CLAUDE_TOKEN_FILE, "path": PLAN_CLAUDE_TOKEN_FILE}
                        ],
                    },
                }
            ]
            if self.plan_auth is not None
            else []
        )
        pod = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "name": self.name,
                "labels": {"malm-runtime": "trial", "malm-trial": self.name},
            },
            "spec": {
                "restartPolicy": "Never",
                "automountServiceAccountToken": False,
                "enableServiceLinks": False,
                "nodeSelector": {"malm.io/trial-profile": "split-v1"},
                **(
                    {
                        "tolerations": [
                            {
                                "key": "malm.io/child-pids",
                                "operator": "Equal",
                                "value": "192",
                                "effect": "NoSchedule",
                            }
                        ]
                    }
                    if local_install
                    else {}
                ),
                "securityContext": {
                    "runAsNonRoot": True,
                    "runAsUser": 1000,
                    "runAsGroup": 1000,
                    "fsGroup": 1000,
                    "seccompProfile": {"type": "RuntimeDefault"},
                    **(
                        {
                            "appArmorProfile": {
                                "type": "Localhost",
                                "localhostProfile": "malm-kubernetes-trial-v1",
                            }
                        }
                        if self._apparmor_mode() == "required"
                        else {}
                    ),
                },
                "initContainers": [
                    {
                        "name": "workspace",
                        "image": self.image,
                        "command": [
                            "sh",
                            "-c",
                            "mkdir -p /disk/workspace /disk/tmp /disk/logs/agent /disk/logs/agent/cli-invocations /disk/logs/verifier /disk/logs/artifacts /disk/home /disk/tests /disk/solution",
                        ],
                        "securityContext": {
                            "readOnlyRootFilesystem": True,
                            "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"]},
                        },
                        "resources": scheduling,
                        "volumeMounts": [{"name": "disk", "mountPath": "/disk"}],
                    }
                ],
                "containers": [
                    {
                        "name": "main",
                        "image": self.image,
                        "command": [
                            "/usr/bin/tini",
                            "-g",
                            "--",
                            "/usr/bin/sleep",
                            "infinity",
                        ],
                        "securityContext": {
                            "readOnlyRootFilesystem": True,
                            "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"]},
                        },
                        "resources": scheduling,
                        "volumeMounts": [
                            {"name": "disk", "mountPath": path, "subPath": directory}
                            for path, directory in zip(
                                writable,
                                [
                                    "workspace",
                                    "tmp",
                                    "logs",
                                    "home",
                                    "tests",
                                    "solution",
                                ],
                            )
                        ]
                        + plan_mounts,
                    }
                ],
                "volumes": [
                    {"name": "disk", "persistentVolumeClaim": {"claimName": self.name}}
                ]
                + plan_volumes,
            },
        }
        if self.runtime.get("node_name"):
            pod["spec"]["nodeSelector"]["kubernetes.io/hostname"] = self.runtime[
                "node_name"
            ]
        aliases = {}
        for peer in self.runtime.get("egress") or []:
            for host in peer.get("hosts", []):
                aliases.setdefault(peer["address"], set()).add(host)
        if aliases:
            # Pin the pod's own resolution to the addresses the allowlist permits.
            pod["spec"]["hostAliases"] = [
                {"ip": address, "hostnames": sorted(hosts)}
                for address, hosts in sorted(aliases.items())
            ]
        if not self.reviewer and self.runtime.get("network") != "sealed":
            # Selected by the chart's trial public-internet NetworkPolicy.
            pod["metadata"]["labels"]["malm.io/trial-network"] = "public"
        if self.reviewer:
            pod["metadata"]["labels"]["malm-runtime"] = "reviewer"
            pod["spec"]["initContainers"][0]["command"] = [
                "sh",
                "-c",
                "mkdir -p /disk/evidence /disk/request /disk/review/home /disk/tmp && "
                f"ticks={REVIEWER_STAGING_TIMEOUT_SECONDS * 5}; "
                "while [ ! -f /disk/staged ]; do "
                'if [ "$ticks" -le 0 ]; then '
                f'echo "Reviewer evidence was not staged within {REVIEWER_STAGING_TIMEOUT_SECONDS} seconds." >&2; exit 1; fi; '
                "ticks=$((ticks - 1)); sleep 0.2; done",
            ]
            pod["spec"]["containers"][0]["volumeMounts"] = [
                {
                    "name": "disk",
                    "mountPath": path,
                    "subPath": directory,
                    "readOnly": readonly,
                }
                for path, directory, readonly in [
                    ("/evidence", "evidence", True),
                    ("/request", "request", True),
                    ("/review", "review", False),
                    ("/tmp", "tmp", False),
                ]
            ] + plan_mounts
        if ownership:
            pod["metadata"]["labels"].update(ownership["labels"])
            pod["metadata"]["annotations"] = ownership["annotations"]
        pod["metadata"].setdefault("annotations", {})[
            "cluster-autoscaler.kubernetes.io/safe-to-evict"
        ] = "false"
        return pod

    def _apparmor_profile(self):
        return (
            "malm-kubernetes-trial-v1"
            if self._apparmor_mode() == "required"
            else "none-local"
        )

    def _launch_record(self):
        return {
            "namespace": self.namespace,
            "name": self.name,
            "image": self.image,
            "apparmor_profile": self._apparmor_profile(),
        }

    def _place(self, ownership=None, *, local_install=False):
        disk_mib = self.runtime.get("disk_mib", 128)
        if type(disk_mib) is not int or not 64 <= disk_mib <= 16384:
            raise ValueError("Invalid fixed trial disk size.")
        intent = self.trial_paths.trial_dir / "kubernetes-launch.json"
        with intent.open("x") as output:
            json.dump(self._launch_record(), output)
        pod = self.pod_definition(ownership, local_install=local_install)
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            namespace = api.read_namespace(self.namespace, _request_timeout=15)
            if (namespace.metadata.labels or {}).get(
                "pod-security.kubernetes.io/enforce"
            ) != "restricted":
                raise RuntimeError(
                    "Trial namespace must enforce restricted pod security."
                )
            networking = client.NetworkingV1Api(connection)
            boundary = networking.read_namespaced_network_policy(
                "default-deny", self.namespace, _request_timeout=15
            )
            if (
                boundary.spec.pod_selector.match_labels
                or boundary.spec.pod_selector.match_expressions
                or boundary.spec.egress
                or boundary.spec.ingress
                or set(boundary.spec.policy_types) != {"Ingress", "Egress"}
            ):
                raise RuntimeError(
                    "Trial namespace must have a complete default-deny policy."
                )
            egress = [
                {
                    "to": [
                        {
                            "namespaceSelector": {
                                "matchLabels": {
                                    "kubernetes.io/metadata.name": "kube-system"
                                }
                            },
                            "podSelector": {"matchLabels": {"k8s-app": "kube-dns"}},
                        }
                    ],
                    "ports": [
                        {"protocol": protocol, "port": 53}
                        for protocol in ["UDP", "TCP"]
                    ],
                }
            ]
            nodes = api.list_node(_request_timeout=15).items
            protected = {
                address.address for node in nodes for address in node.status.addresses
            }
            control_addresses = {
                address.address
                for node in nodes
                if (node.metadata.labels or {}).get(
                    "node-role.kubernetes.io/control-plane"
                )
                and (node.metadata.labels or {}).get("malm.io/trial-profile")
                != "split-v1"
                and (node.metadata.labels or {}).get("malm.io/compute") != "true"
                and any(
                    taint.key == "node-role.kubernetes.io/control-plane"
                    and taint.effect == "NoSchedule"
                    for taint in node.spec.taints or []
                )
                for address in node.status.addresses
            }
            model_peer = self.runtime.get("model_gateway")
            if model_peer:
                egress.append(
                    model_gateway.model_gateway_egress(
                        model_peer, protected, control_addresses
                    )
                )
            for peer in self.runtime.get("egress", []):
                address = ipaddress.ip_address(peer["address"])
                if (
                    address.version != 4
                    or not address.is_global
                    or str(address) in protected
                    or type(peer["port"]) is not int
                    or not 1 <= peer["port"] <= 65535
                ):
                    raise ValueError(
                        "Target egress must be an authorized public IPv4 endpoint."
                    )
                egress.append(
                    {
                        "to": [{"ipBlock": {"cidr": f"{address}/32"}}],
                        "ports": [{"protocol": "TCP", "port": peer["port"]}],
                    }
                )
            if self.runtime.get("allow_fixture") is True:
                egress.append(
                    {
                        "to": [
                            {
                                "namespaceSelector": {
                                    "matchLabels": {
                                        "kubernetes.io/metadata.name": "malm-fixtures"
                                    }
                                },
                                "podSelector": {
                                    "matchLabels": {"malm-fixture": "target"}
                                },
                            }
                        ],
                        "ports": [{"protocol": "TCP", "port": 8080}],
                    }
                )
            networking.create_namespaced_network_policy(
                self.namespace,
                {
                    "apiVersion": "networking.k8s.io/v1",
                    "kind": "NetworkPolicy",
                    "metadata": {"name": self.name, **(ownership or {})},
                    "spec": {
                        "podSelector": {"matchLabels": {"malm-trial": self.name}},
                        "policyTypes": ["Egress"],
                        "egress": egress,
                    },
                },
                _request_timeout=15,
            )
            disk = api.create_namespaced_persistent_volume_claim(
                self.namespace,
                {
                    "apiVersion": "v1",
                    "kind": "PersistentVolumeClaim",
                    "metadata": {
                        "name": self.name,
                        "labels": {
                            "malm-runtime": "trial",
                            **((ownership or {}).get("labels", {})),
                        },
                        "annotations": (ownership or {}).get("annotations", {}),
                    },
                    "spec": {
                        "accessModes": ["ReadWriteOnce"],
                        "storageClassName": "malm-trial-disk",
                        "resources": {"requests": {"storage": f"{disk_mib}Mi"}},
                    },
                },
                _request_timeout=30,
            )
            self.disk_uid = disk.metadata.uid
            # A conflict or lost create acknowledgement is never permission to adopt or replay.
            created = api.create_namespaced_pod(
                self.namespace, pod, _request_timeout=30
            )
            self.uid = created.metadata.uid
            receipt = self.trial_paths.trial_dir / "kubernetes-runtime.json"
            ownership = {
                "namespace": self.namespace,
                "name": self.name,
                "uid": self.uid,
                "image": self.image,
                "disk_uid": self.disk_uid,
            }
            with receipt.open("x") as output:
                json.dump(ownership, output)
            networking.patch_namespaced_network_policy(
                self.name,
                self.namespace,
                {
                    "metadata": {
                        "ownerReferences": [
                            {
                                "apiVersion": "v1",
                                "kind": "Pod",
                                "name": self.name,
                                "uid": self.uid,
                            }
                        ]
                    }
                },
                _request_timeout=15,
            )

    def _wait_ready(self, cancelled):
        receipt = self.trial_paths.trial_dir / "kubernetes-runtime.json"
        ownership = json.loads(receipt.read_text())
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            while not cancelled.is_set():
                observed = self._owned(api)
                if any(c.ready for c in observed.status.container_statuses or []):
                    node = api.read_node(observed.spec.node_name, _request_timeout=15)
                    self.node_identity = (node.metadata.name, node.metadata.uid)
                    temporary = receipt.with_suffix(".pending")
                    temporary.write_text(
                        json.dumps(
                            {
                                **ownership,
                                "node_name": node.metadata.name,
                                "node_uid": node.metadata.uid,
                            }
                        )
                    )
                    temporary.replace(receipt)
                    return
                if (
                    observed.status.phase == "Failed"
                    and observed.status.reason == "AppArmor"
                ):
                    # The kernel drops loaded profiles when the Docker VM restarts; kubelet then rejects the pod.
                    raise ReadinessFailure(
                        "TRIAL_APPARMOR_PROFILE_NOT_LOADED: the node kernel does not enforce "
                        "malm-kubernetes-trial-v1, so the trial never started. "
                        "Run malm server up to load the profiles again."
                    )
                if observed.status.phase in ("Failed", "Succeeded"):
                    raise RuntimeError(
                        "Trial pod exited before execution; retained for inspection."
                    )
                cancelled.wait(1)

    def _execute(
        self,
        command,
        stdin="",
        limit=None,
        binary=False,
        container="main",
        stdin_file=None,
        stdout_file=None,
    ):
        if self.child:
            # The child's one container keeps the controller's name for it.
            container = "runtime"
        elif container != "main" and not (self.reviewer and container == "workspace"):
            raise ValueError(
                "Only the reviewer staging init container is available before execution."
            )
        file_transfer = stdin_file is not None or stdout_file is not None
        binary = binary or file_transfer
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            self._owned(api)
            with closing(
                transfer_stream(
                    api.connect_get_namespaced_pod_exec,
                    self.name,
                    self.namespace,
                    command=["/bin/sh", "-c", command],
                    container=container,
                    stdin=bool(stdin) or stdin_file is not None,
                    stdout=True,
                    stderr=True,
                    tty=False,
                    _preload_content=False,
                    binary=binary,
                )
            ) as channel:
                if stdin or stdin_file is not None:
                    chunks = (
                        iter(lambda: stdin_file.read(16384), b"")
                        if stdin_file is not None
                        else (stdin[i : i + 16384] for i in range(0, len(stdin), 16384))
                    )
                    for chunk in chunks:
                        channel.write_stdin(chunk)
                    channel.close_channel(STDIN_CHANNEL)
                outputs = [[], []]
                count = 0

                def receive(operation):
                    try:
                        return operation()
                    except WebSocketConnectionClosedException:
                        # A failed close acknowledgement cannot erase a buffered Kubernetes exit status.
                        channel.close()
                        try:
                            if channel.returncode is None:
                                raise ValueError("Missing Kubernetes exit status.")
                        except (KeyError, TypeError, ValueError) as error:
                            raise RuntimeError(
                                "Runtime transport closed without an exit status; retain the original attempt."
                            ) from error
                        return operation()

                while (
                    channel.is_open()
                    or channel.peek_stdout(timeout=0)
                    or channel.peek_stderr(timeout=0)
                ):
                    receive(lambda: channel.update(timeout=1))
                    for index, read in enumerate(
                        [channel.read_stdout, channel.read_stderr]
                    ):
                        value = receive(lambda read=read: read(timeout=0))
                        if limit is not None:
                            count += len(value) if binary else len(value.encode())
                            if count > limit:
                                raise RuntimeError("Runtime response differs from its expected frame size.")
                        if index == 0 and stdout_file is not None:
                            if value:
                                stdout_file.write(value)
                        else:
                            outputs[index].append(value)
                result = ExecResult(
                    stdout=base64.b64encode(b"".join(outputs[0])).decode()
                    if binary
                    else "".join(outputs[0]),
                    stderr=b"".join(outputs[1]).decode("utf-8", "replace")
                    if binary
                    else "".join(outputs[1]),
                    return_code=channel.returncode,
                )
        return result

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        if self._resolve_user(user) not in (None, 1000, "1000", "1000:1000", "malm"):
            raise ValueError("Trial commands cannot switch users.")
        values = {**self.candidate_environment, **(self._merge_env(env) or {})}
        if self.runtime.get("model_ca"):
            values.update(
                {
                    name: "/tmp/malm-model-ca.crt"
                    for name in (
                        "NODE_EXTRA_CA_CERTS",
                        "SSL_CERT_FILE",
                        "REQUESTS_CA_BUNDLE",
                    )
                }
            )
        if any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) for key in values):
            raise ValueError("Invalid command environment name.")
        if timeout_sec is not None and not 0 < timeout_sec <= 86400:
            raise ValueError("Command timeout is out of range.")
        # Shell builtins keep ephemeral credential values out of the Kubernetes
        # exec request and every launcher process argument. The outer timeout
        # resolves against the original PATH, while the exported values apply
        # only when the inner shell resolves bash.
        script = f"cd {shlex.quote(cwd)} || exit\n" if cwd else ""
        script += "".join(
            f"export {key}={shlex.quote(value)}\n" for key, value in values.items()
        )
        script += f"exec bash -c {shlex.quote(command)}\n"
        launcher = f"head -c {len(script.encode())} | "
        launcher += (
            f"timeout -s KILL {timeout_sec} sh" if timeout_sec is not None else "sh"
        )
        result = await asyncio.to_thread(self._execute, launcher, script)
        callback = self._output_callback()
        if callback:
            for value, kind in [(result.stdout, "stdout"), (result.stderr, "stderr")]:
                if value:
                    await callback(value, kind)
        return result

    async def upload_file(self, source_path, target_path, *, staging=False):
        await asyncio.to_thread(self._upload_file, source_path, target_path, staging)

    def _upload_file(self, source_path, target_path, staging):
        if staging and (
            not self.reviewer
            or ".." in Path(target_path).parts
            or not target_path.startswith(("/disk/evidence/", "/disk/request/"))
        ):
            raise ValueError(
                "Reviewer staging is restricted to its private evidence and request directories."
            )
        fd = os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as body:
            info = os.fstat(body.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("Upload requires a regular file.")
            size = info.st_size
            target = shlex.quote(target_path)
            command = (
                f'head -c {size} > {target} && test "$(wc -c < {target})" -eq {size}'
            )
            if staging:
                command = (
                    f"mkdir -p {shlex.quote(str(Path(target_path).parent))} && set -C && "
                    + command
                )
            result = self._execute(
                command,
                stdin_file=body if size else None,
                container="workspace" if staging else "main",
            )
        if result.return_code:
            raise RuntimeError("Trial file upload failed.")

    async def download_file(self, source_path, target_path):
        await asyncio.to_thread(self._download_file, source_path, target_path)

    def _download_file(self, source_path, target_path):
        target = Path(target_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as body:
            temporary = Path(body.name)
            try:
                result = self._execute(
                    f"cat {shlex.quote(source_path)}",
                    stdout_file=body,
                )
                if result.return_code:
                    raise RuntimeError("Trial file download failed.")
                body.flush()
                temporary.replace(target)
            finally:
                temporary.unlink(missing_ok=True)

    async def upload_dir(self, source_dir, target_dir):
        await asyncio.to_thread(self._upload_dir, source_dir, target_dir)

    def _upload_dir(self, source_dir, target_dir):
        source = Path(source_dir)
        if source.is_symlink() or not source.is_dir():
            raise ValueError("Upload source must be a regular directory.")
        paths = sorted(source.rglob("*"))
        if any(
            p.is_symlink() or not (p.is_file() or p.is_dir()) for p in paths
        ):
            raise ValueError("Upload requires a tree of regular files.")
        with tempfile.TemporaryFile() as body:
            with tarfile.open(fileobj=body, mode="w") as archive:
                for path in paths:
                    archive.add(
                        path, arcname=str(path.relative_to(source)), recursive=False
                    )
            size = body.tell()
            body.seek(0)
            target = shlex.quote(target_dir)
            command = f"mkdir -p {target} && head -c {size} | tar -xmf - -C {target}"
            result = self._execute(command, stdin_file=body)
        if result.return_code:
            raise RuntimeError("Trial directory upload failed.")

    async def download_dir(self, source_dir, target_dir):
        await asyncio.to_thread(self._download_dir, source_dir, target_dir)

    def _download_dir(self, source_dir, target_dir):
        target = Path(target_dir)
        with tempfile.TemporaryFile() as body:
            result = self._execute(
                f"tar -cf - -C {shlex.quote(source_dir)} .",
                stdout_file=body,
            )
            if result.return_code:
                raise RuntimeError("Trial directory download failed.")
            body.seek(0)
            with tarfile.open(fileobj=body, mode="r:") as archive:
                # Symlinks and special files carry no file content; skip them
                # so they are never followed. Hard links still fail the
                # download because skipping one would drop a real file.
                members, skipped = [], []
                for m in archive.getmembers():
                    special = m.issym() or m.ischr() or m.isblk() or m.isfifo()
                    (skipped if special else members).append(m)
                if any(m.issparse() or not (m.isfile() or m.isdir()) for m in members):
                    raise ValueError("Download requires a tree of regular files.")
                target.mkdir(parents=True, exist_ok=True)
                archive.extractall(target, members=members, filter="data")
        # Grading reads this beside the copy: a path at or under a skipped
        # entry may exist in the pod, so its absence from the copy is unknown.
        sidecar = target.with_name(f"{target.name}.skipped.json")
        sidecar.unlink(missing_ok=True)
        if skipped:
            sidecar.write_text(
                json.dumps(sorted(posixpath.normpath(m.name) for m in skipped))
            )

    async def stop(self, delete):
        # The trusted controller stops managed pods after the host runner exits.
        if not self.runtime.get("controller_managed"):
            await asyncio.to_thread(self._stop)

    def _stop(self):
        if self._stopped:
            return
        if self.uid is None or self.node_identity is None:
            raise RuntimeError(
                "Runtime start was not acknowledged; retain uncertain launch and storage."
            )
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            self._owned(api)
            node = api.read_node(self.node_identity[0], _request_timeout=15)
            if node.metadata.uid != self.node_identity[1] or not any(
                c.type == "Ready" and c.status == "True" for c in node.status.conditions
            ):
                raise RuntimeError(
                    "Runtime node is uncertain; retain ownership and disk."
                )
            api.delete_namespaced_pod(
                self.name,
                self.namespace,
                body=client.V1DeleteOptions(
                    preconditions=client.V1Preconditions(uid=self.uid)
                ),
                _request_timeout=30,
            )
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                try:
                    self._owned(api)
                except ApiException as error:
                    if error.status == 404:
                        node = api.read_node(self.node_identity[0], _request_timeout=15)
                        if node.metadata.uid != self.node_identity[1] or not any(
                            c.type == "Ready" and c.status == "True"
                            for c in node.status.conditions
                        ):
                            raise RuntimeError(
                                "Runtime node is uncertain; retain ownership and disk."
                            )
                        self._stopped = True
                        return
                    raise
                time.sleep(1)
            raise TimeoutError(
                "Pod stop remains unconfirmed; do not release resources."
            )

    # Offline controller children: report, grading, analysis preparation,
    # recovering review and analysis, and the inspector. The controller journals
    # the intent before `place_child`, proves the node pid limit before
    # `invoke_child`, and stops an invoked child by UID with its stop proof.

    def _configure_child(self):
        runtime, child = self.runtime, self.runtime.get("child")
        if (
            set(runtime)
            != {"kubeconfig", "namespace", "image", "controller_managed", "purpose", "child"}
            or runtime["controller_managed"] is not True
            or not isinstance(child, dict)
            or child.get("profile") not in CHILD_PROFILES
        ):
            raise ValueError("A child pod takes only its own bounded profile.")
        inspector = child["profile"] == "inspector"
        if set(child) != {"profile", "directory", "intent_id"} | (
            {"address"} if inspector else set()
        ):
            raise ValueError("A child pod takes only its own bounded profile.")
        directory = child["directory"]
        if (
            not isinstance(directory, str)
            or not directory.startswith("/")
            or posixpath.normpath(directory) != directory
            or directory in ("/", "/tmp")
            or any(
                directory == root or directory.startswith(root + "/")
                for root in CHILD_IMAGE_ROOTS
            )
        ):
            raise ValueError("A child pod requires its absolute private directory.")
        if not isinstance(child["intent_id"], str) or not re.fullmatch(
            UUID_PATTERN, child["intent_id"]
        ):
            raise ValueError("A child pod requires its journaled intent.")
        if inspector:
            try:
                if not isinstance(child["address"], str):
                    raise ipaddress.AddressValueError
                ipaddress.IPv4Address(child["address"])
            except ipaddress.AddressValueError:
                raise ValueError(
                    "Child inspector policy requires its pinned IPv4 destination."
                ) from None
        if not re.fullmatch(r"malm-[a-z0-9-]{1,40}", runtime["namespace"]):
            raise ValueError("A dedicated Malm namespace is required.")
        if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", runtime["image"]):
            raise ValueError("Kubernetes requires a prepared digest-pinned image.")
        setdefaulttimeout(15)
        self.child = child
        self.namespace, self.image = runtime["namespace"], runtime["image"]
        self.reviewer = False
        self.plan_auth = None
        self.enforcement = None
        self.stdio_probe = None
        self.candidate_environment = {}
        self.uid = None
        self.node_identity = None
        self._stopped = False
        self.default_user = "2000"

    def _child_labels(self):
        return {
            "malm.io/runtime-intent": self.child["intent_id"],
            "malm.io/runtime-name": self.name,
            "malm-runtime": "child",
        }

    def child_pod_definition(self):
        """Tokenless, UID 2000, read-only root and emptyDir only, on the child pool."""
        profile = CHILD_PROFILES[self.child["profile"]]
        pids = str(profile["pids"])
        metrics = {"cpu": "500m", "memory": profile["memory"]}
        directory = self.child["directory"]

        def field(name, path):
            return {"name": name, "valueFrom": {"fieldRef": {"fieldPath": path}}}

        return {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "namespace": self.namespace,
                "name": self.name,
                "labels": self._child_labels(),
            },
            "spec": {
                "nodeSelector": {"malm.io/child-pids": pids},
                "tolerations": [
                    {
                        "key": "malm.io/child-pids",
                        "operator": "Equal",
                        "value": pids,
                        "effect": "NoSchedule",
                    }
                ],
                "restartPolicy": "Never",
                "automountServiceAccountToken": False,
                "enableServiceLinks": False,
                "serviceAccountName": "default",
                "securityContext": {
                    "runAsNonRoot": True,
                    "runAsUser": 2000,
                    "runAsGroup": 2000,
                    "fsGroup": 2000,
                    "fsGroupChangePolicy": "OnRootMismatch",
                    "seccompProfile": {"type": "RuntimeDefault"},
                },
                "containers": [
                    {
                        "name": "runtime",
                        "image": self.image,
                        "command": ["/usr/bin/tini", "-g", "--", "/usr/bin/sleep", "infinity"],
                        "resources": {"requests": metrics, "limits": metrics},
                        "securityContext": {
                            "allowPrivilegeEscalation": False,
                            "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]},
                        },
                        "env": [
                            {"name": "MALM_CHILD_POD", "value": "1"},
                            field("MALM_RUNTIME_POD_UID", "metadata.uid"),
                            field("MALM_RUNTIME_NODE_NAME", "spec.nodeName"),
                            field("MALM_RUNTIME_NAMESPACE", "metadata.namespace"),
                            {"name": "MALM_HOME", "value": directory},
                            {"name": "HOME", "value": directory},
                            {"name": "PATH", "value": "/usr/local/bin:/usr/bin:/bin"},
                        ],
                        "volumeMounts": [
                            {"name": "workspace", "mountPath": directory},
                            {"name": "scratch", "mountPath": "/tmp"},
                        ],
                    }
                ],
                "volumes": [
                    {"name": "workspace", "emptyDir": {}},
                    {"name": "scratch", "emptyDir": {}},
                ],
            },
        }

    def child_policy(self):
        """Deny all, except the inspector's pinned IPv4 on TCP 443; ingress always denied."""
        egress = (
            [
                {
                    "to": [{"ipBlock": {"cidr": self.child["address"] + "/32"}}],
                    "ports": [{"protocol": "TCP", "port": 443}],
                }
            ]
            if self.child["profile"] == "inspector"
            else []
        )
        return {
            "apiVersion": "networking.k8s.io/v1",
            "kind": "NetworkPolicy",
            "metadata": {
                "namespace": self.namespace,
                "name": self.name,
                "labels": self._child_labels(),
            },
            "spec": {
                "podSelector": {
                    "matchLabels": {"malm.io/runtime-name": self.name, "malm-runtime": "child"}
                },
                "policyTypes": ["Ingress", "Egress"],
                "ingress": [],
                "egress": egress,
            },
        }

    def _verify_child_policy(self, networking, uid):
        """The created policy, read back by UID, bounds exactly this pod before the pod exists."""
        response = networking.read_namespaced_network_policy(
            self.name, self.namespace, _request_timeout=15, _preload_content=False
        )
        try:
            observed = json.loads(response.data)
        finally:
            response.release_conn()
        metadata = observed.get("metadata") or {}
        spec = observed.get("spec") or {}
        expected = self.child_policy()["spec"]
        if metadata.get("uid") != uid or (metadata.get("labels") or {}).get(
            "malm.io/runtime-intent"
        ) != self.child["intent_id"]:
            raise RuntimeError(
                "CHILD_POD_POLICY_CHANGED: the child network policy changed before the pod was created."
            )
        if (
            sorted(spec.get("policyTypes") or []) != ["Egress", "Ingress"]
            or spec.get("podSelector") != expected["podSelector"]
            or spec.get("ingress")
            or (spec.get("egress") or []) != expected["egress"]
        ):
            raise RuntimeError(
                "CHILD_POD_POLICY_OPEN: the child network policy does not bound traffic for its exact pod."
            )

    def _child_owned(self, api):
        """The live pod is the recorded UID with this intent's exact bounded shape."""
        pod = api.read_namespaced_pod(self.name, self.namespace, _request_timeout=15)
        expected = self.child_pod_definition()["spec"]
        labels = pod.metadata.labels or {}
        containers = pod.spec.containers or []
        volumes = pod.spec.volumes or []
        checks = {
            "metadata.uid": self.uid is not None and pod.metadata.uid == self.uid,
            "metadata.labels": all(
                labels.get(key) == value for key, value in self._child_labels().items()
            ),
            "metadata.deletionTimestamp": pod.metadata.deletion_timestamp is None,
            "spec.containers": len(containers) == 1
            and containers[0].name == "runtime"
            and containers[0].image == self.image,
            "spec.nodeSelector": (pod.spec.node_selector or {}).get("malm.io/child-pids")
            == expected["nodeSelector"]["malm.io/child-pids"],
            "spec.tolerations": any(
                t.key == "malm.io/child-pids"
                and t.operator == "Equal"
                and t.value == expected["nodeSelector"]["malm.io/child-pids"]
                and t.effect == "NoSchedule"
                for t in pod.spec.tolerations or []
            ),
            "spec.serviceAccountName": pod.spec.service_account_name == "default",
            "spec.automountServiceAccountToken": pod.spec.automount_service_account_token
            is False,
            "spec.volumes": {volume.name for volume in volumes} == {"workspace", "scratch"}
            and all(volume.empty_dir is not None for volume in volumes),
        }
        drift = [field for field, matches in checks.items() if not matches]
        if drift:
            # Field paths only: a value could carry a credential.
            raise RuntimeError(
                "CHILD_POD_IDENTITY_CHANGED: the child pod differs from its intent at: "
                + ", ".join(drift)
                + "."
            )
        return pod

    def _child_object(self, read):
        """The UID holding the child's name and whether this intent created it."""
        try:
            observed = read(self.name, self.namespace, _request_timeout=15)
        except ApiException as error:
            if error.status != 404:
                raise
            return None
        labels = observed.metadata.labels or {}
        return {
            "uid": observed.metadata.uid,
            "owned": labels.get("malm.io/runtime-intent") == self.child["intent_id"]
            and labels.get("malm.io/runtime-name") == self.name,
        }

    def observe_child(self):
        """This intent's pod and policy at the name; a foreign UID is reported, never adopted."""
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            networking = client.NetworkingV1Api(connection)
            return {
                "pod": self._child_object(api.read_namespaced_pod),
                "policy": self._child_object(networking.read_namespaced_network_policy),
            }

    def _wait_child_ready(self, api):
        deadline = time.monotonic() + CHILD_PLACEMENT_SECONDS
        while True:
            pod = self._child_owned(api)
            status = (pod.status.container_statuses or [None])[0]
            if pod.spec.node_name and status and status.ready and status.restart_count == 0:
                node = api.read_node(pod.spec.node_name, _request_timeout=15)
                if any(
                    c.type == "Ready" and c.status == "True"
                    for c in node.status.conditions or []
                ):
                    return node
            if time.monotonic() >= deadline:
                # A full cluster is not broken: callers wait and retry instead of counting a failure.
                unschedulable = any(
                    c.type == "PodScheduled"
                    and c.status == "False"
                    and c.reason == "Unschedulable"
                    for c in pod.status.conditions or []
                )
                raise RuntimeError(
                    ("CHILD_POD_UNSCHEDULABLE" if unschedulable else "CHILD_POD_PLACEMENT_UNCONFIRMED")
                    + ": child pod placement is unconfirmed; the pod never received its invocation."
                )
            time.sleep(1)

    def _node_pod_pids_limit(self, api, node_name):
        response = api.connect_get_node_proxy_with_path(
            node_name, "configz", _preload_content=False, _request_timeout=15
        )
        try:
            document = json.loads(response.data)
        finally:
            response.release_conn()
        kubelet = document.get("kubeletconfig") if isinstance(document, dict) else None
        limit = kubelet.get("podPidsLimit") if isinstance(kubelet, dict) else None
        return limit if type(limit) is int else None

    def place_child(self):
        """Create the policy and read it back, then the pod; return its placement once ready.

        A conflict or lost acknowledgement is never adopted here: the caller
        discards by this intent, and a foreign object at the name is never touched.
        """
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            networking = client.NetworkingV1Api(connection)
            policy = networking.create_namespaced_network_policy(
                self.namespace, self.child_policy(), _request_timeout=15
            )
            self._verify_child_policy(networking, policy.metadata.uid)
            self.uid = api.create_namespaced_pod(
                self.namespace, self.child_pod_definition(), _request_timeout=30
            ).metadata.uid
            node = self._wait_child_ready(api)
            return {
                "namespace": self.namespace,
                "name": self.name,
                "uid": self.uid,
                "policy_uid": policy.metadata.uid,
                "node_name": node.metadata.name,
                "node_uid": node.metadata.uid,
                # The controller refuses any node whose kubelet does not enforce the profile's limit.
                "observed_pod_pids_limit": self._node_pod_pids_limit(api, node.metadata.name),
            }

    def _wait_child_absent(self, read, uid):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            observed = self._child_object(read)
            # Names are unique, so another UID at the name proves the recorded one gone.
            if observed is None or observed["uid"] != uid:
                return
            time.sleep(1)
        raise RuntimeError(
            "CHILD_POD_CLEANUP_UNCONFIRMED: the child deletion is unconfirmed; retain its journal."
        )

    def discard_child(self):
        """Delete this intent's never-invoked pod, then its policy, by UID."""
        removed, foreign = {}, []
        with self._connection() as connection:
            api = client.CoreV1Api(connection)
            networking = client.NetworkingV1Api(connection)
            for kind, read, delete in (
                ("pod", api.read_namespaced_pod, api.delete_namespaced_pod),
                (
                    "policy",
                    networking.read_namespaced_network_policy,
                    networking.delete_namespaced_network_policy,
                ),
            ):
                observed = self._child_object(read)
                if observed is None:
                    continue
                if not observed["owned"]:
                    foreign.append(observed["uid"])
                    continue
                try:
                    delete(
                        self.name,
                        self.namespace,
                        body=client.V1DeleteOptions(
                            preconditions=client.V1Preconditions(uid=observed["uid"])
                        ),
                        _request_timeout=30,
                    )
                except ApiException as error:
                    # Gone, or a replacement now answers the precondition: neither is touched.
                    if error.status not in (404, 409):
                        raise
                self._wait_child_absent(read, observed["uid"])
                removed[kind + "_uid"] = observed["uid"]
        return {**removed, "foreign_uids": foreign}

    def stage_child(self):
        """Copy the controller's unit directory to the same path in the recorded pod."""
        source = Path(self.child["directory"])
        if source.is_symlink() or not source.is_dir():
            raise ValueError("Child staging requires its regular unit directory.")
        # A helper killed mid-export leaves its pending file; it is never the next pod's input.
        paths = sorted(p for p in source.rglob("*") if not CHILD_PENDING.fullmatch(p.name))
        if any(p.is_symlink() or not (p.is_file() or p.is_dir()) for p in paths):
            raise ValueError("Child staging requires a tree of regular files.")
        expected = sum(p.stat().st_size for p in paths if p.is_file())
        directory = shlex.quote(self.child["directory"])
        with tempfile.TemporaryFile() as body:
            # No `.` member: the emptyDir root stays kubelet's, which uid 2000 cannot chmod.
            with tarfile.open(fileobj=body, mode="w") as archive:
                for path in paths:
                    archive.add(path, arcname=str(path.relative_to(source)), recursive=False)
            size = body.tell()
            body.seek(0)
            result = self._execute(
                f'set -eu; test "$MALM_RUNTIME_POD_UID" = {shlex.quote(self.uid)}; umask 077; '
                f"mkdir -p -- {directory}; "
                f"head -c {size} | tar --no-same-owner -xf - -C {directory}; "
                f"actual=\"$(find {directory} -type f -printf '%s\\n' | awk '{{ total += $1 }} END {{ print total + 0 }}')\"; "
                f'test "$actual" = {expected}',
                stdin_file=body,
            )
        if result.return_code:
            raise RuntimeError(
                "CHILD_STAGING_FAILED: child input staging failed; the pod never received its invocation."
            )
        return {"staged_bytes": expected}

    def invoke_child(self, entry, invocation):
        """Upload the invocation as a file, then run the sealed entry once with it as input.

        The invocation arrives on the helper's stdin and only touches an unlinked
        temporary file here, so a read token never rests on the controller's disk.
        """
        inspector = self.child["profile"] == "inspector"
        if entry not in CHILD_ENTRIES or (entry == "linear-inspector.js") != inspector:
            raise ValueError("Unsupported child entry for this pod profile.")
        if not isinstance(invocation, str):
            raise ValueError("The invocation must be its JSON text.")
        uid = shlex.quote(self.uid)
        with tempfile.TemporaryFile() as body:
            size = body.write(invocation.encode())
            body.seek(0)
            uploaded = self._execute(
                f'set -eu; test "$MALM_RUNTIME_POD_UID" = {uid}; umask 077; set -C; '
                f"head -c {size} > {CHILD_INVOCATION}; "
                f'test "$(wc -c < {CHILD_INVOCATION})" -eq {size}',
                stdin_file=body if size else None,
            )
        if uploaded.return_code:
            raise RuntimeError(
                "CHILD_INVOCATION_UPLOAD_FAILED: the invocation did not reach the recorded pod."
            )
        result = self._execute(
            f'test "$MALM_RUNTIME_POD_UID" = {uid} || exit 126; '
            f"exec /usr/local/bin/node /opt/malm/eval/dist/{entry} < {CHILD_INVOCATION}",
            limit=CHILD_OUTPUT_LIMIT,
        )
        return {"code": result.return_code, "stdout": result.stdout, "stderr": result.stderr}

    def export_child(self, path, max_bytes, optional, expected_bytes=None, expected_sha256=None):
        """Stream one declared output into the unit directory within its byte bound.

        Bytes land in a pending file that is renamed only after the count and any
        declared size and SHA-256 are proven, so an unproven output never reaches
        its final name.
        """
        if (
            not isinstance(path, str)
            or not path
            or path.startswith("/")
            or "\0" in path
            or any(part in ("", ".", "..") for part in path.split("/"))
        ):
            raise ValueError("Child output path escapes its private directory.")
        if type(max_bytes) is not int or max_bytes < 0 or type(optional) is not bool:
            raise ValueError("Child output requires its byte bound.")
        if not (expected_bytes is None or type(expected_bytes) is int) or not (
            expected_sha256 is None
            or (isinstance(expected_sha256, str) and re.fullmatch(r"[a-f0-9]{64}", expected_sha256))
        ):
            raise ValueError("Child output declares an invalid size or SHA-256.")
        root = Path(os.path.realpath(self.child["directory"]))
        target = root / path
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if Path(os.path.realpath(target.parent)) != target.parent:
            raise ValueError("Child output escapes its private directory.")
        command = shlex.join(
            [
                "/bin/sh",
                "-c",
                CHILD_EXPORT_SCRIPT,
                "export",
                self.uid,
                self.child["directory"],
                path,
                "optional" if optional else "required",
            ]
        )
        pending = target.with_name(f".{target.name}.{uuid.uuid4()}.pending")
        fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "wb") as body:
                sink = ChildOutputSink(body, max_bytes, optional)
                result = self._execute(command, stdout_file=sink, limit=max_bytes + 4096)
                exported = sink.result(result.return_code)
                if exported["state"] == "present" and (
                    expected_bytes not in (None, exported["bytes"])
                    or expected_sha256 not in (None, exported["sha256"])
                ):
                    raise RuntimeError(
                        "CHILD_OUTPUT_RETAINED: the child output differs from its declared"
                        " byte count or SHA-256."
                    )
                body.flush()
                os.fsync(body.fileno())
            if exported["state"] == "present":
                pending.replace(target)
        finally:
            pending.unlink(missing_ok=True)
        return exported
