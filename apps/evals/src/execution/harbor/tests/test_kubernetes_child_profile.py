"""The environment's `child` profile and the helper's child operations; no cluster access."""

import copy
import io
import json
import unittest
import uuid
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from harbor.environments.base import ExecResult
from kubernetes.client.exceptions import ApiException

helper_spec = spec_from_file_location(
    "kubernetes_control",
    Path(__file__).parent.parent.parent / "kubernetes" / "kubernetes-control.py",
)
control = module_from_spec(helper_spec)
helper_spec.loader.exec_module(control)

IMAGE = "registry.example/malm-compute@sha256:" + "c" * 64
NAME = "child-" + "a" * 32
INTENT = str(uuid.uuid4())
DIRECTORY = "/var/lib/malm/children/unit"


def pod_request(profile="offline", **pod):
    return {
        "protocol": "controller_child_v1",
        "operation": "place",
        "kubeconfig": "/var/run/secrets/kubernetes.io/serviceaccount/token",
        "pod": {
            "namespace": "malm-compute",
            "name": NAME,
            "intent_id": INTENT,
            "image": IMAGE,
            "profile": profile,
            "directory": DIRECTORY,
            **({"address": "203.0.113.7"} if profile == "inspector" else {}),
            **pod,
        },
    }


roots = []


def tearDownModule():
    for root in roots:
        root.cleanup()


def environment(profile="offline", **pod):
    roots.append(TemporaryDirectory())
    return control.child_environment(pod_request(profile, **pod), Path(roots[-1].name))


class Connection:
    def __enter__(self):
        return object()

    def __exit__(self, *_arguments):
        return False


class Raw:
    def __init__(self, document):
        self.data = json.dumps(document).encode()

    def release_conn(self):
        pass


def meta(uid, labels):
    return SimpleNamespace(uid=uid, labels=labels, name=NAME, deletion_timestamp=None)


class FakeCluster:
    """Records create, read and delete calls in order across both API groups."""

    def __init__(self, env, observed_policy=None, pids=192):
        self.env, self.calls = env, []
        self.policy = None
        self.pod = None
        self.observed_policy = observed_policy
        self.pids = pids

    # NetworkingV1Api
    def create_namespaced_network_policy(self, namespace, body, _request_timeout=None):
        self.calls.append(("create", "policy", copy.deepcopy(body)))
        self.policy = {"uid": "policy-uid", "body": body}
        return SimpleNamespace(metadata=meta("policy-uid", body["metadata"]["labels"]))

    def read_namespaced_network_policy(self, name, namespace, _request_timeout=None, _preload_content=True):
        self.calls.append(("read", "policy"))
        if self.policy is None:
            raise ApiException(status=404)
        if not _preload_content:
            document = self.observed_policy or {
                "metadata": {"uid": self.policy["uid"], "labels": self.policy["body"]["metadata"]["labels"]},
                "spec": self.policy["body"]["spec"],
            }
            return Raw(document)
        return SimpleNamespace(metadata=meta(self.policy["uid"], self.policy["body"]["metadata"]["labels"]))

    def delete_namespaced_network_policy(self, name, namespace, body=None, _request_timeout=None):
        self.calls.append(("delete", "policy", body.preconditions.uid))
        self.policy = None

    # CoreV1Api
    def create_namespaced_pod(self, namespace, body, _request_timeout=None):
        self.calls.append(("create", "pod", copy.deepcopy(body)))
        spec = body["spec"]
        self.pod = SimpleNamespace(
            metadata=meta("pod-uid", body["metadata"]["labels"]),
            spec=SimpleNamespace(
                node_name="child-node",
                containers=[SimpleNamespace(image=spec["containers"][0]["image"])],
                volumes=[SimpleNamespace(name=v["name"], empty_dir={}) for v in spec["volumes"]],
                node_selector=spec["nodeSelector"],
                automount_service_account_token=spec["automountServiceAccountToken"],
            ),
            status=SimpleNamespace(
                container_statuses=[SimpleNamespace(ready=True, restart_count=0)], conditions=[]
            ),
        )
        return SimpleNamespace(metadata=self.pod.metadata)

    def read_namespaced_pod(self, name, namespace, _request_timeout=None):
        self.calls.append(("read", "pod"))
        if self.pod is None:
            raise ApiException(status=404)
        return self.pod

    def delete_namespaced_pod(self, name, namespace, body=None, _request_timeout=None):
        self.calls.append(("delete", "pod", body.preconditions.uid))
        self.pod = None

    def read_node(self, name, _request_timeout=None):
        return SimpleNamespace(
            metadata=SimpleNamespace(name=name, uid="node-uid"),
            status=SimpleNamespace(conditions=[SimpleNamespace(type="Ready", status="True")]),
        )

    def connect_get_node_proxy_with_path(self, name, path, _preload_content=True, _request_timeout=None):
        self.calls.append(("configz", name, path))
        return Raw({"kubeletconfig": {"podPidsLimit": self.pids}})


def wired(env, cluster):
    return (
        patch.object(env, "_connection", lambda: Connection()),
        patch("kubernetes.client.CoreV1Api", lambda _connection: cluster),
        patch("kubernetes.client.NetworkingV1Api", lambda _connection: cluster),
    )


def run_wired(env, cluster, action):
    a, b, c = wired(env, cluster)
    with a, b, c:
        return action()


class ChildProfileSpecTest(unittest.TestCase):
    def test_offline_pod_is_the_hardened_tokenless_child_on_the_192_pool(self):
        env = environment()
        self.assertEqual(env.name, NAME)
        labels = {
            "malm.io/runtime-intent": INTENT,
            "malm.io/runtime-name": NAME,
            "malm-runtime": "child",
        }
        metrics = {"cpu": "500m", "memory": "768Mi"}
        self.assertEqual(
            env.child_pod_definition(),
            {
                "apiVersion": "v1",
                "kind": "Pod",
                "metadata": {"namespace": "malm-compute", "name": NAME, "labels": labels},
                "spec": {
                    "nodeSelector": {"malm.io/child-pids": "192"},
                    "tolerations": [
                        {
                            "key": "malm.io/child-pids",
                            "operator": "Equal",
                            "value": "192",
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
                            "name": "main",
                            "image": IMAGE,
                            "command": ["/usr/bin/tini", "-g", "--", "/usr/bin/sleep", "infinity"],
                            "resources": {"requests": metrics, "limits": metrics},
                            "securityContext": {
                                "allowPrivilegeEscalation": False,
                                "readOnlyRootFilesystem": True,
                                "capabilities": {"drop": ["ALL"]},
                            },
                            "env": [
                                {"name": "MALM_CHILD_POD", "value": "1"},
                                {
                                    "name": "MALM_RUNTIME_POD_UID",
                                    "valueFrom": {"fieldRef": {"fieldPath": "metadata.uid"}},
                                },
                                {
                                    "name": "MALM_RUNTIME_NODE_NAME",
                                    "valueFrom": {"fieldRef": {"fieldPath": "spec.nodeName"}},
                                },
                                {
                                    "name": "MALM_RUNTIME_NAMESPACE",
                                    "valueFrom": {"fieldRef": {"fieldPath": "metadata.namespace"}},
                                },
                                {"name": "MALM_HOME", "value": DIRECTORY},
                                {"name": "HOME", "value": DIRECTORY},
                                {"name": "PATH", "value": "/usr/local/bin:/usr/bin:/bin"},
                            ],
                            "volumeMounts": [
                                {"name": "workspace", "mountPath": DIRECTORY},
                                {"name": "scratch", "mountPath": "/tmp"},
                            ],
                        }
                    ],
                    "volumes": [
                        {"name": "workspace", "emptyDir": {}},
                        {"name": "scratch", "emptyDir": {}},
                    ],
                },
            },
        )

    def test_inspector_pod_uses_the_128_pool_and_its_own_memory(self):
        spec = environment("inspector").child_pod_definition()["spec"]
        self.assertEqual(spec["nodeSelector"], {"malm.io/child-pids": "128"})
        self.assertEqual(spec["tolerations"][0]["value"], "128")
        self.assertEqual(
            spec["containers"][0]["resources"]["limits"], {"cpu": "500m", "memory": "256Mi"}
        )

    def test_offline_policy_denies_all_traffic_for_its_exact_pod(self):
        self.assertEqual(
            environment().child_policy()["spec"],
            {
                "podSelector": {"matchLabels": {"malm.io/runtime-name": NAME, "malm-runtime": "child"}},
                "policyTypes": ["Ingress", "Egress"],
                "ingress": [],
                "egress": [],
            },
        )

    def test_inspector_policy_allows_only_its_pinned_ipv4_on_tcp_443(self):
        self.assertEqual(
            environment("inspector").child_policy()["spec"]["egress"],
            [{"to": [{"ipBlock": {"cidr": "203.0.113.7/32"}}], "ports": [{"protocol": "TCP", "port": 443}]}],
        )

    def test_the_profile_refuses_anything_outside_its_bounds(self):
        refusals = [
            ("inspector", {"address": "2001:db8::1"}),
            ("inspector", {"address": "not-an-address"}),
            ("offline", {"address": "203.0.113.7"}),
            ("online", {}),
            ("offline", {"directory": "relative"}),
            ("offline", {"directory": "/tmp"}),
            ("offline", {"directory": "/var/lib/../etc"}),
            ("offline", {"intent_id": "not-a-uuid"}),
            ("offline", {"image": "registry.example/malm:latest"}),
            ("offline", {"namespace": "default"}),
        ]
        for profile, pod in refusals:
            with self.subTest(profile=profile, pod=pod), self.assertRaises(ValueError):
                environment(profile, **pod)

    def test_a_child_takes_no_trial_settings(self):
        module = control.load_environment_adapter()
        with TemporaryDirectory() as root, self.assertRaises(ValueError):
            module.KubernetesEnvironment(
                environment_dir=Path(root),
                environment_name="child",
                session_id=NAME,
                trial_paths=SimpleNamespace(),
                task_env_config=SimpleNamespace(),
                malm_kubernetes={
                    "kubeconfig": "/k",
                    "namespace": "malm-compute",
                    "image": IMAGE,
                    "controller_managed": True,
                    "purpose": "child",
                    "child": {"profile": "offline", "directory": DIRECTORY, "intent_id": INTENT},
                    "egress": [{"address": "203.0.113.7", "port": 443}],
                },
            )


class ChildPlacementTest(unittest.TestCase):
    def test_place_reads_the_policy_back_before_creating_the_pod(self):
        env = environment("inspector")
        cluster = FakeCluster(env, pids=128)
        placed = run_wired(env, cluster, env.place_child)
        self.assertEqual(
            placed,
            {
                "namespace": "malm-compute",
                "name": NAME,
                "uid": "pod-uid",
                "policy_uid": "policy-uid",
                "node_name": "child-node",
                "node_uid": "node-uid",
                "observed_pod_pids_limit": 128,
            },
        )
        order = [call[:2] for call in cluster.calls if call[0] in ("create", "read")]
        self.assertEqual(order[:3], [("create", "policy"), ("read", "policy"), ("create", "pod")])

    def test_a_widened_policy_refuses_and_no_pod_is_created(self):
        env = environment("inspector")
        widened = env.child_policy()
        widened["spec"]["egress"].append({"to": [{"ipBlock": {"cidr": "0.0.0.0/0"}}]})
        variants = {
            "egress": widened["spec"],
            "ingress": {**env.child_policy()["spec"], "ingress": [{}]},
            "types": {**env.child_policy()["spec"], "policyTypes": ["Egress"]},
            "selector": {**env.child_policy()["spec"], "podSelector": {}},
        }
        for case, spec in variants.items():
            with self.subTest(case=case):
                cluster = FakeCluster(
                    env,
                    observed_policy={
                        "metadata": {"uid": "policy-uid", "labels": env.child_policy()["metadata"]["labels"]},
                        "spec": spec,
                    },
                )
                with self.assertRaisesRegex(RuntimeError, "CHILD_POD_POLICY_OPEN"):
                    run_wired(env, cluster, env.place_child)
                self.assertNotIn("pod", [call[1] for call in cluster.calls if call[0] == "create"])

    def test_a_replaced_policy_refuses_and_no_pod_is_created(self):
        env = environment()
        cluster = FakeCluster(
            env,
            observed_policy={
                "metadata": {"uid": "another-uid", "labels": env.child_policy()["metadata"]["labels"]},
                "spec": env.child_policy()["spec"],
            },
        )
        with self.assertRaisesRegex(RuntimeError, "CHILD_POD_POLICY_CHANGED"):
            run_wired(env, cluster, env.place_child)
        self.assertNotIn("pod", [call[1] for call in cluster.calls if call[0] == "create"])

    def test_a_pod_that_drifted_from_its_intent_refuses(self):
        env = environment()
        cluster = FakeCluster(env)

        def place():
            env.uid = "pod-uid"
            cluster.create_namespaced_pod("malm-compute", env.child_pod_definition())
            cluster.pod.spec.automount_service_account_token = True
            return env._child_owned(cluster)

        with self.assertRaisesRegex(RuntimeError, "spec.automountServiceAccountToken"):
            run_wired(env, cluster, place)

    def test_discard_deletes_only_this_intents_objects_by_uid(self):
        env = environment()
        cluster = FakeCluster(env)
        cluster.policy = {"uid": "policy-uid", "body": env.child_policy()}
        cluster.create_namespaced_pod("malm-compute", {
            **env.child_pod_definition(),
            "metadata": {"labels": {"malm.io/runtime-intent": str(uuid.uuid4())}},
        })
        cluster.calls.clear()
        removed = run_wired(env, cluster, env.discard_child)
        self.assertEqual(removed, {"policy_uid": "policy-uid", "foreign_uids": ["pod-uid"]})
        self.assertEqual(
            [call for call in cluster.calls if call[0] == "delete"], [("delete", "policy", "policy-uid")]
        )


class ChildExportTest(unittest.TestCase):
    def sink(self, chunks, max_bytes=8, optional=False, code=0):
        body = io.BytesIO()
        sink = control.load_environment_adapter().ChildOutputSink(body, max_bytes, optional)
        for chunk in chunks:
            sink.write(chunk)
        return sink.result(code), body.getvalue()

    def test_a_bounded_output_is_counted_and_hashed(self):
        result, body = self.sink([b"5\nhel", b"lo"])
        self.assertEqual(
            result,
            {
                "state": "present",
                "bytes": 5,
                "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
            },
        )
        self.assertEqual(body, b"hello")

    def test_hostile_outputs_are_refused(self):
        cases = {
            "header over the bound": [b"9\n"],
            "body longer than its header": [b"2\nabc"],
            "no header": [b"x" * 65],
            "missing a required output": [b"missing\n"],
        }
        for case, chunks in cases.items():
            with self.subTest(case=case), self.assertRaisesRegex(RuntimeError, "CHILD_OUTPUT_RETAINED"):
                self.sink(chunks)
        with self.assertRaisesRegex(RuntimeError, "declared byte count"):
            self.sink([b"5\nhi"])
        with self.assertRaisesRegex(RuntimeError, "export failed"):
            self.sink([b"0\n"], code=3)

    def test_bytes_past_the_declared_count_are_never_written(self):
        body = io.BytesIO()
        sink = control.load_environment_adapter().ChildOutputSink(body, 1024, False)
        with self.assertRaisesRegex(RuntimeError, "exceeds its declared byte bound"):
            sink.write(b"2\nab" + b"x" * 512)
        self.assertEqual(body.getvalue(), b"")

    def test_an_absent_optional_output_is_reported_missing(self):
        self.assertEqual(self.sink([b"missing\n"], optional=True), ({"state": "missing"}, b""))

    def test_export_streams_into_a_new_file_and_removes_a_refused_one(self):
        with TemporaryDirectory() as directory:
            env = environment(directory=directory)
            env.uid = str(uuid.uuid4())
            target = directory + "/out.json"

            def execute(command, stdout_file=None, limit=None):
                self.assertIn(env.uid, command)
                stdout_file.write(b"3\nabc")
                return ExecResult(stdout="", stderr="", return_code=0)

            with patch.object(env, "_execute", execute):
                exported = env.export_child("out.json", 8, False, target)
            self.assertEqual(exported["bytes"], 3)
            self.assertEqual(Path(target).read_bytes(), b"abc")
            with patch.object(env, "_execute", execute), self.assertRaises(RuntimeError):
                env.export_child("big.json", 2, False, directory + "/big.json")
            self.assertFalse(Path(directory, "big.json").exists())
            for path in ("../x", "/etc/passwd", ""):
                with self.subTest(path=path), self.assertRaises(ValueError):
                    env.export_child(path, 8, False, directory + "/x")
            with self.assertRaises(ValueError):
                env.export_child("x", 8, False, "/elsewhere/x")


class ChildHelperRequestTest(unittest.TestCase):
    def test_unknown_operations_and_extra_fields_refuse(self):
        for request in (
            {**pod_request(), "operation": "exec"},
            {**pod_request(), "uid": str(uuid.uuid4())},
            {**pod_request(), "operation": "invoke", "uid": str(uuid.uuid4())},
            {**pod_request(), "kubeconfig": "relative"},
        ):
            with self.subTest(request=request), self.assertRaises(ValueError):
                control.operate(request)

    def test_only_a_child_name_is_accepted(self):
        with self.assertRaisesRegex(ValueError, "Invalid child pod scope"):
            control.operate(pod_request(name="trial-" + "a" * 32))

    def test_invoke_refuses_an_unsealed_entry(self):
        env = environment()
        env.uid = str(uuid.uuid4())
        with self.assertRaisesRegex(ValueError, "Unsupported child entry"):
            env.invoke_child("../../bin/sh", "/dev/null")


if __name__ == "__main__":
    unittest.main()
