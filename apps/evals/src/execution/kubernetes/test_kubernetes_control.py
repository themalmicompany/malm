"""Offline confirm-absent checks; no Kubernetes client or cluster access."""

import json
import sys
import types
import unittest
import uuid
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch


class ApiException(Exception):
    def __init__(self, status):
        super().__init__(str(status))
        self.status = status


client_module = types.ModuleType("kubernetes.client")
client_module.CoreV1Api = object
client_module.Configuration = object
client_module.ApiClient = object
client_module.NetworkingV1Api = object
client_module.V1DeleteOptions = lambda **kw: types.SimpleNamespace(**kw)
client_module.V1Preconditions = lambda **kw: types.SimpleNamespace(**kw)
exceptions_module = types.ModuleType("kubernetes.client.exceptions")
exceptions_module.ApiException = ApiException
client_module.exceptions = exceptions_module
config_module = types.ModuleType("kubernetes.config")
config_module.new_client_from_config = None
config_module.load_incluster_config = None
sys.modules.update(
    {
        "kubernetes": types.ModuleType("kubernetes"),
        "kubernetes.client": client_module,
        "kubernetes.client.exceptions": exceptions_module,
        "kubernetes.config": config_module,
    }
)
sys.modules["kubernetes"].client = client_module
sys.modules["kubernetes"].config = config_module

spec = spec_from_file_location(
    "kubernetes_control", Path(__file__).with_name("kubernetes-control.py")
)
control = module_from_spec(spec)
spec.loader.exec_module(control)


class Connection:
    def __enter__(self):
        return object()

    def __exit__(self, *_arguments):
        return False


def claim_ref(name, namespace, uid):
    return types.SimpleNamespace(name=name, namespace=namespace, uid=uid)


class FakeCore:
    def __init__(
        self, pod=None, claim=None, pods=(), claims=(), volumes=(), failure=None
    ):
        self.pod, self.claim, self.pods, self.claims, self.volumes, self.failure = (
            pod,
            claim,
            pods,
            claims,
            volumes,
            failure,
        )
        self.reads = []

    def read_namespaced_pod(self, name, namespace, _request_timeout=None):
        self.reads.append(("pod", name, namespace, _request_timeout))
        if self.failure:
            raise ApiException(self.failure)
        if self.pod is None:
            raise ApiException(404)
        return self.pod

    def read_namespaced_persistent_volume_claim(
        self, name, namespace, _request_timeout=None
    ):
        self.reads.append(("claim", name, namespace, _request_timeout))
        if self.failure:
            raise ApiException(self.failure)
        if self.claim is None:
            raise ApiException(404)
        return self.claim

    def list_namespaced_pod(
        self, namespace, label_selector=None, _request_timeout=None
    ):
        self.reads.append(("pods", namespace, label_selector, _request_timeout))
        return types.SimpleNamespace(items=list(self.pods))

    def list_namespaced_persistent_volume_claim(
        self, namespace, label_selector=None, _request_timeout=None
    ):
        self.reads.append(("claims", namespace, label_selector, _request_timeout))
        return types.SimpleNamespace(items=list(self.claims))

    def list_persistent_volume(self, _request_timeout=None):
        self.reads.append(("volumes", _request_timeout))
        return types.SimpleNamespace(items=list(self.volumes))


class ConfirmAbsentTests(unittest.TestCase):
    def setUp(self):
        self.context = uuid.uuid4()
        self.name = "trial-" + self.context.hex
        self.namespace = "malm-trials"
        self.api = FakeCore()
        client_module.CoreV1Api = lambda _connection: self.api
        config_module.new_client_from_config = lambda **_options: Connection()

    def request(self, identity=None):
        request = {
            "protocol": "controller_kubernetes_v1",
            "operation": "confirm-absent",
            "directory": "/var/lib/malm-controller/reviewers/fixture",
            "context_id": str(self.context),
            "environment": {
                "kubeconfig": "/var/run/malm/kubeconfig",
                "namespace": self.namespace,
                "purpose": "reviewer",
                "controller_managed": True,
                "image": "fixture@sha256:" + "f" * 64,
                "disk_mib": 1024,
                "resources": {"cpu_millis": 1000, "memory_mib": 1024, "pids": 64},
                "allow_fixture": False,
            },
            "scope": {"controller_id": "fixture"},
            "intent_id": str(uuid.uuid4()),
        }
        if identity is not None:
            request["identity"] = identity
        return request

    def selector(self, request):
        return (
            "malm.io/intent="
            + request["intent_id"]
            + ",malm.io/controller="
            + request["scope"]["controller_id"]
        )

    def identity(self, **overrides):
        return {
            "namespace": self.namespace,
            "name": self.name,
            "uid": "pod",
            "disk_uid": "disk",
            **overrides,
        }

    def test_absent_reviewer_returns_a_read_only_proof(self):
        request = self.request(self.identity())
        selector = self.selector(request)
        self.assertEqual(
            control.operate(request),
            {"state": "absent", "workspace_absent": True},
        )
        self.assertEqual(
            self.api.reads,
            [
                ("pod", self.name, self.namespace, 15),
                ("claim", self.name, self.namespace, 15),
                ("pods", self.namespace, selector, 15),
                ("claims", self.namespace, selector, 15),
                ("volumes", 15),
            ],
        )

    def test_absent_reviewer_without_an_identity_returns_the_proof(self):
        request = self.request()
        selector = self.selector(request)
        self.assertEqual(
            control.operate(request),
            {"state": "absent", "workspace_absent": True},
        )
        self.assertEqual(
            self.api.reads,
            [
                ("pod", self.name, self.namespace, 15),
                ("claim", self.name, self.namespace, 15),
                ("pods", self.namespace, selector, 15),
                ("claims", self.namespace, selector, 15),
                ("volumes", 15),
            ],
        )

    def test_a_pod_labelled_with_the_intent_under_another_name_refuses(self):
        self.api.pods = [object()]
        with self.assertRaisesRegex(RuntimeError, "Reviewer resources remain"):
            control.operate(self.request())

    def test_remaining_pod_refuses(self):
        self.api.pod = object()
        with self.assertRaisesRegex(RuntimeError, "Reviewer resources remain"):
            control.operate(self.request())

    def test_remaining_claim_refuses(self):
        self.api.claim = object()
        with self.assertRaisesRegex(RuntimeError, "Reviewer resources remain"):
            control.operate(self.request())

    def test_volume_claiming_the_workspace_refuses(self):
        self.api.volumes = [
            types.SimpleNamespace(
                spec=types.SimpleNamespace(
                    claim_ref=claim_ref(self.name, self.namespace, "other")
                )
            )
        ]
        with self.assertRaisesRegex(RuntimeError, "Reviewer resources remain"):
            control.operate(self.request())

    def test_volume_with_the_recorded_disk_uid_refuses(self):
        self.api.volumes = [
            types.SimpleNamespace(
                spec=types.SimpleNamespace(
                    claim_ref=claim_ref("changed", "malm-trials", "disk")
                )
            )
        ]
        with self.assertRaisesRegex(RuntimeError, "Reviewer resources remain"):
            control.operate(self.request(self.identity()))

    def test_unrelated_volume_is_ignored(self):
        self.api.volumes = [
            types.SimpleNamespace(
                spec=types.SimpleNamespace(
                    claim_ref=claim_ref("other", "malm-trials", "other")
                )
            )
        ]
        self.assertEqual(
            control.operate(self.request(self.identity())),
            {"state": "absent", "workspace_absent": True},
        )

    def test_read_failure_propagates(self):
        self.api.failure = 500
        with self.assertRaises(ApiException):
            control.operate(self.request())
        self.assertEqual(self.api.reads, [("pod", self.name, self.namespace, 15)])

    def test_changed_identity_refuses(self):
        with self.assertRaisesRegex(ValueError, "original allocation"):
            control.operate(self.request(self.identity(name="trial-" + "a" * 32)))

    def test_in_cluster_token_uses_the_pod_service_account(self):
        loaded = []
        file_configs = []
        client_module.Configuration = lambda: types.SimpleNamespace()
        client_module.ApiClient = lambda configuration: Connection()

        def load_incluster_config(client_configuration=None):
            loaded.append(client_configuration)

        config_module.load_incluster_config = load_incluster_config
        config_module.new_client_from_config = lambda **options: (
            file_configs.append(options) or Connection()
        )
        request = self.request()
        request["environment"]["kubeconfig"] = control.IN_CLUSTER_TOKEN
        self.assertEqual(
            control.operate(request),
            {"state": "absent", "workspace_absent": True},
        )
        self.assertEqual(len(loaded), 1)
        self.assertEqual(file_configs, [])

    def test_kubeconfig_file_still_loads_its_own_configuration(self):
        loaded = []
        file_configs = []
        client_module.Configuration = lambda: types.SimpleNamespace()
        client_module.ApiClient = lambda configuration: Connection()
        config_module.load_incluster_config = lambda **_options: loaded.append(True)
        config_module.new_client_from_config = lambda **options: (
            file_configs.append(options) or Connection()
        )
        self.assertEqual(
            control.operate(self.request(self.identity())),
            {"state": "absent", "workspace_absent": True},
        )
        self.assertEqual(loaded, [])
        self.assertEqual(file_configs, [{"config_file": "/var/run/malm/kubeconfig"}])


class ChildStopTests(unittest.TestCase):
    def setUp(self):
        self.identity = {
            "namespace": "malm-trials",
            "name": "child-" + "a" * 32,
            "uid": "60000000-0000-4000-8000-000000000001",
            "node_name": "node-a",
            "node_uid": "70000000-0000-4000-8000-000000000001",
            "policy_uid": "80000000-0000-4000-8000-000000000001",
            "pod_pids_limit": 192,
        }
        self.deleted = []
        self.policy_present = True
        identity = self.identity
        policy_uid = self.identity["policy_uid"]

        class Core:
            def read_node(self, name, _request_timeout=None):
                return types.SimpleNamespace(
                    metadata=types.SimpleNamespace(uid=identity["node_uid"]),
                    status=types.SimpleNamespace(
                        conditions=[
                            types.SimpleNamespace(type="Ready", status="True")
                        ]
                    ),
                )

            def connect_get_node_proxy_with_path(
                self, name, path, _preload_content=None, _request_timeout=None
            ):
                return types.SimpleNamespace(
                    data=b'{"items": []}', release_conn=lambda: None
                )

            def read_namespaced_pod(self, name, namespace, _request_timeout=None):
                raise ApiException(404)

            def delete_namespaced_pod(self, *_arguments, **_options):
                raise AssertionError("The pod was already absent.")

        outer = self

        class Networking:
            def read_namespaced_network_policy(
                self, name, namespace, _request_timeout=None
            ):
                if not outer.policy_present:
                    raise ApiException(404)
                return types.SimpleNamespace(
                    metadata=types.SimpleNamespace(
                        uid=policy_uid, resource_version="1"
                    )
                )

            def delete_namespaced_network_policy(
                self, name, namespace, body=None, _request_timeout=None
            ):
                outer.policy_present = False
                outer.deleted.append(
                    body.preconditions.uid if hasattr(body, "preconditions") else None
                )

        self.core = Core()
        self.networking = Networking()
        client_module.CoreV1Api = lambda _connection: self.core
        client_module.NetworkingV1Api = lambda _connection: self.networking
        config_module.new_client_from_config = lambda **_options: Connection()

    def request(self):
        return {
            "protocol": "controller_child_v1",
            "operation": "stop",
            "kubeconfig": "/var/run/malm/kubeconfig",
            "identity": self.identity,
        }

    def test_stop_deletes_the_policy_by_uid_and_records_it_absent(self):
        with patch.object(control.time, "monotonic", side_effect=range(100)), patch.object(
            control.time, "sleep", lambda _seconds: None
        ):
            proof = control.operate(self.request())
        self.assertTrue(proof["node_runtime_absent"])
        self.assertTrue(proof["policy_absent"])
        self.assertEqual(proof["identity"], self.identity)
        self.assertEqual(self.deleted, [self.identity["policy_uid"]])

    def test_changed_policy_identity_refuses(self):
        self.identity["policy_uid"] = "90000000-0000-4000-8000-000000000001"
        with patch.object(control.time, "monotonic", side_effect=range(100)), patch.object(
            control.time, "sleep", lambda _seconds: None
        ):
            with self.assertRaisesRegex(RuntimeError, "network policy identity changed"):
                control.operate(self.request())

    def test_child_stop_requires_the_full_identity(self):
        del self.identity["policy_uid"]
        with self.assertRaisesRegex(ValueError, "original pod identity"):
            control.operate(self.request())

    def test_inspector_stop_accepts_its_128_pid_profile(self):
        self.identity["pod_pids_limit"] = 128
        with patch.object(control.time, "monotonic", side_effect=range(100)), patch.object(
            control.time, "sleep", lambda _seconds: None
        ):
            proof = control.operate(self.request())
        self.assertEqual(proof["identity"]["pod_pids_limit"], 128)

    def test_child_stop_refuses_an_unadmitted_pid_limit(self):
        self.identity["pod_pids_limit"] = 64
        with self.assertRaisesRegex(ValueError, "Invalid child pod scope"):
            control.operate(self.request())


class NodeRuntimeAbsentTests(unittest.TestCase):
    """Kubelet's running pods list decides the stop proof, including Go's null empty list."""

    def setUp(self):
        self.identity = {
            "namespace": "malm-trials",
            "name": "child-" + "a" * 32,
            "uid": "60000000-0000-4000-8000-000000000001",
            "node_name": "node-a",
            "node_uid": "70000000-0000-4000-8000-000000000001",
        }

    def api(self, payload):
        identity = self.identity
        released = []

        class Node:
            def read_node(self, name, _request_timeout=None):
                if (name, _request_timeout) != (identity["node_name"], 15):
                    raise AssertionError("Unexpected node read.")
                return types.SimpleNamespace(
                    metadata=types.SimpleNamespace(uid=identity["node_uid"]),
                    status=types.SimpleNamespace(
                        conditions=[types.SimpleNamespace(type="Ready", status="True")]
                    ),
                )

            def connect_get_node_proxy_with_path(
                self, name, path, _preload_content=None, _request_timeout=None
            ):
                if (name, path, _preload_content, _request_timeout) != (
                    identity["node_name"],
                    "runningpods/",
                    False,
                    15,
                ):
                    raise AssertionError("Unexpected running pods read.")
                return types.SimpleNamespace(
                    data=payload, release_conn=lambda: released.append(True)
                )

        return Node(), released

    def payload(self, document):
        return json.dumps(document).encode()

    def test_null_items_means_no_running_pods(self):
        api, released = self.api(self.payload({"items": None}))
        self.assertTrue(control.node_runtime_absent(api, self.identity))
        self.assertEqual(released, [True])

    def test_empty_items_means_no_running_pods(self):
        api, _released = self.api(self.payload({"items": []}))
        self.assertTrue(control.node_runtime_absent(api, self.identity))

    def test_the_recorded_pod_still_running_is_not_absent(self):
        api, _released = self.api(
            self.payload({"items": [{"metadata": {"uid": self.identity["uid"]}}]})
        )
        self.assertFalse(control.node_runtime_absent(api, self.identity))

    def test_another_running_pod_leaves_the_recorded_pod_absent(self):
        api, _released = self.api(
            self.payload(
                {"items": [{"metadata": {"uid": "60000000-0000-4000-8000-000000000002"}}]}
            )
        )
        self.assertTrue(control.node_runtime_absent(api, self.identity))

    def test_missing_items_refuses_the_stop_proof(self):
        api, released = self.api(self.payload({}))
        with self.assertRaisesRegex(RuntimeError, "no items list"):
            control.node_runtime_absent(api, self.identity)
        self.assertEqual(released, [True])

    def test_a_non_list_items_refuses_the_stop_proof(self):
        api, _released = self.api(self.payload({"items": {}}))
        with self.assertRaisesRegex(RuntimeError, "not a list"):
            control.node_runtime_absent(api, self.identity)

    def test_an_entry_without_a_uid_refuses_the_stop_proof(self):
        api, _released = self.api(self.payload({"items": [{"metadata": {"name": "pod"}}]}))
        with self.assertRaisesRegex(RuntimeError, "no uid"):
            control.node_runtime_absent(api, self.identity)


if __name__ == "__main__":
    unittest.main()
