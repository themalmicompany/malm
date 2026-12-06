"""Interrupt only the recorded local reviewer node and its trusted coordinator."""

import hashlib
import json
import re
import sys
import time
import uuid
from pathlib import Path

from infra.local.kubernetes.__main__ import (
    LOCAL,
    LIMA_HOME,
    OWNER,
    NODES,
    guest,
    kubectl,
    load,
    records,
    run,
)


def worker_guest(receipt, *args, data=None):
    identity = str(uuid.UUID(receipt["identity"]))
    node = receipt["node"]
    assert node == "malm-k3s-portable-" + identity[:8] and node not in NODES
    memory = receipt["resources"]["memory_mib"]
    assert memory in (2048, 4096)
    assert receipt["cloud_resources"] is False and receipt["resources"] == {
        "memory_mib": memory,
        "cpus": 2,
        "disk_gib": 32,
    }
    row = records()[node]
    assert row["dir"] == receipt["vm_directory"] == str(LIMA_HOME / node)
    assert {key: row[key] for key in ["arch", "vmType", "memory", "cpus"]} == {
        "arch": "aarch64",
        "vmType": "vz",
        "memory": memory * 1024**2,
        "cpus": 2,
    }
    return run(
        ["limactl", "shell", "--workdir=/tmp", node, "sudo", "-H", "--", *args], data
    )


def validate_worker(receipt, state):
    assert worker_guest(receipt, "cat", OWNER).decode() == state["owner"]
    worker_guest(
        receipt,
        "python3",
        "-c",
        """import os,pathlib,stat
assert stat.S_ISCHR(pathlib.Path('/dev/kmsg').stat().st_mode)
assert not pathlib.Path('/Users').exists() and not pathlib.Path('/mnt/mac').exists()
assert not os.environ.get('SSH_AUTH_SOCK')
assert not any('virtiofs' in line or '9p' in line for line in pathlib.Path('/proc/mounts').read_text().splitlines())
""",
    )


def operate(source, operation, scope):
    path = Path(source).resolve()
    assert path.parent == LOCAL and re.fullmatch(
        r"downloads-[a-f0-9-]{36}-saved-fault.json", path.name
    )
    control = json.loads(path.read_text())
    identity = str(uuid.UUID(control["identity"]))
    assert scope["controller_id"] == identity
    assert control["root"] == "/var/lib/malm-k3s/prep/" + identity
    assert control["unit"] == "malm-controller-portable-" + identity + "-saved"
    assert (
        control["backend"]
        == "/opt/malm/controller-rehearsal/releases/" + control["backend_sha256"]
    )
    assert set(scope) == {
        "org_id",
        "evaluation_id",
        "execution_id",
        "request_id",
        "controller_id",
        "action_revision",
    }
    for key in ["org_id", "evaluation_id", "execution_id", "request_id"]:
        uuid.UUID(scope[key])
    assert type(scope["action_revision"]) is int and scope["action_revision"] > 1
    worker_path = Path(control["worker_receipt"]).resolve()
    assert worker_path.parent == LOCAL and worker_path.name.startswith(
        "portable-worker-"
    )
    worker = json.loads(worker_path.read_text())
    assert (
        worker["accepted"]
        and not worker.get("removed")
        and worker["resources"]["memory_mib"] == 4096
    )
    assert records()[worker["node"]]["dir"] == worker["vm_directory"]
    node = json.loads(kubectl("get", "node", worker["node"], "-o", "json"))
    assert node["metadata"]["uid"] == worker["node_uid"]
    gateway = control["gateway"]
    assert gateway["root"] == control["root"] + "/gateway" and gateway["ready"]
    digest = hashlib.sha256(
        json.dumps(scope, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()[:32]
    saved = control["root"] + "/saved/" + digest
    facts = path.with_name(path.stem + "-reviewer-recovery.json")

    def counter():
        return json.loads(
            guest(
                NODES[0],
                "python3",
                "-c",
                "import pathlib,json,sys;r=pathlib.Path(sys.argv[1]);p=r/'provider-evidence/model-requests.jsonl';print(json.dumps({'ready':(r/'provider-evidence/recovery-ready').exists(),'requests':len(p.read_bytes().splitlines())}))",
                gateway["root"],
            )
        )

    def coordinator(action):
        return json.loads(
            guest(
                NODES[0],
                "python3",
                "-c",
                r"""import json,pathlib,subprocess,sys,time
c=json.load(sys.stdin);root=pathlib.Path(c['root']);unit=c['unit'];action=sys.argv[1]
assert json.loads((root/'owner.json').read_text())=={'protocol':'malm_controller_state_v1','controller_id':c['identity']}
def show(prop):return subprocess.check_output(['systemctl','show',unit,'--property='+prop,'--value'],text=True).strip()
def pid():
 p=int(show('MainPID'));assert p>1
 assert (pathlib.Path('/proc')/str(p)/'cmdline').read_bytes().split(b'\0')[:2]==[b'/usr/local/bin/node',(c['backend']+'/dist/evals/executions/controller/main.js').encode()]
 return p
if action=='kill':
 original=pid();subprocess.run(['systemctl','kill','--kill-whom=main','--signal=SIGKILL',unit],check=True,capture_output=True)
 deadline=time.monotonic()+15
 while show('MainPID')!='0':
  assert time.monotonic()<deadline;time.sleep(.1)
 assert show('ActiveState')=='failed' and not pathlib.Path('/proc',str(original)).exists()
 print(json.dumps({'killed_pid':original}))
elif action=='restart':
 assert show('ActiveState')=='failed' and show('MainPID')=='0'
 subprocess.run(['systemctl','start',unit],check=True,capture_output=True)
 print(json.dumps({'restarted_pid':pid()}))
else:raise ValueError('Unknown coordinator operation.')
""",
                action,
                data=json.dumps(control).encode(),
            )
        )

    if operation == "interrupt":
        assert not facts.exists() and not worker.get("temporarily_stopped")
        validate_worker(worker, load())
        deadline = time.monotonic() + 180
        while not counter()["ready"]:
            assert time.monotonic() < deadline, (
                "Preserve the original reviewer if its first partial result was not published."
            )
            time.sleep(0.5)
        plans = json.loads(
            guest(
                NODES[0],
                "python3",
                "-c",
                "import pathlib,json,sys;print(json.dumps([json.loads(p.read_text()) for p in pathlib.Path(sys.argv[1]).glob('*/reviewer-plan.json')]))",
                saved,
            )
        )
        assert len(plans) == 1
        plan = plans[0]
        assert plan["operation"]["scope"]["request_id"] == scope["request_id"]
        pod = json.loads(
            kubectl(
                "-n",
                "malm-rehearsal",
                "get",
                "pod",
                plan["intent"]["pod_name"],
                "-o",
                "json",
            )
        )
        assert pod["metadata"]["labels"]["malm.io/controller"] == identity
        assert pod["metadata"]["labels"]["malm-runtime"] == "reviewer"
        assert pod["spec"]["nodeName"] == worker["node"]
        workload = json.loads(
            kubectl(
                "get",
                "pods",
                "-A",
                "--field-selector",
                "spec.nodeName=" + worker["node"],
                "-o",
                "json",
            )
        )["items"]
        assert all(
            p["metadata"]["uid"] == pod["metadata"]["uid"]
            or any(
                o["kind"] == "DaemonSet"
                for o in p["metadata"].get("ownerReferences", [])
            )
            or p["status"]["phase"] in ("Succeeded", "Failed")
            for p in workload
        )
        partial = kubectl(
            "-n",
            "malm-rehearsal",
            "exec",
            pod["metadata"]["name"],
            "--",
            "cat",
            "/review/submission-0.json",
        )
        assert json.loads(partial)["expectation_id"] == "value-review"
        claim = json.loads(
            kubectl(
                "-n",
                "malm-rehearsal",
                "get",
                "pvc",
                pod["metadata"]["name"],
                "-o",
                "json",
            )
        )
        volume = json.loads(
            kubectl("get", "pv", claim["spec"]["volumeName"], "-o", "json")
        )
        original = {
            "namespace": "malm-rehearsal",
            "name": pod["metadata"]["name"],
            "uid": pod["metadata"]["uid"],
            "disk_uid": claim["metadata"]["uid"],
            "node_name": worker["node"],
            "node_uid": worker["node_uid"],
            "volume_name": volume["metadata"]["name"],
            "volume_uid": volume["metadata"]["uid"],
        }
        proof = {
            "scope": scope,
            "identity": original,
            "requests": counter()["requests"],
            "partial_sha256": hashlib.sha256(partial).hexdigest(),
        }
        facts.write_text(json.dumps(proof, indent=2) + "\n")
        run(["limactl", "stop", worker["node"]])
        assert records()[worker["node"]]["status"] == "Stopped"
        worker.update(
            temporarily_stopped=True,
            stop_reason="Owned reviewer recovery fault; preserve Node identity, PVCs and VM disks.",
        )
        worker_path.write_text(json.dumps(worker, indent=2) + "\n")
        proof.update(coordinator("kill"))
        deadline = time.monotonic() + 90
        while True:
            current = json.loads(kubectl("get", "node", worker["node"], "-o", "json"))
            assert current["metadata"]["uid"] == worker["node_uid"]
            if not any(
                c["type"] == "Ready" and c["status"] == "True"
                for c in current["status"]["conditions"]
            ):
                break
            assert time.monotonic() < deadline
            time.sleep(1)
        proof.update(coordinator("restart"))
        assert (
            proof["killed_pid"] != proof["restarted_pid"]
            and counter()["requests"] == proof["requests"]
        )
        proof["node_unavailable"] = True
        facts.write_text(json.dumps(proof, indent=2) + "\n")
        return proof
    proof = json.loads(facts.read_text())
    assert proof["scope"] == scope
    if operation == "held":
        status = records()[worker["node"]]["status"]
        if status == "Stopped":
            assert worker.get("temporarily_stopped")
        else:
            assert status == "Running" and not worker.get("temporarily_stopped")
            validate_worker(worker, load())
            proof["worker_resumed"] = True
        assert counter()["requests"] == proof["requests"]
        return proof
    if operation == "resume":
        assert (
            worker.get("temporarily_stopped")
            and records()[worker["node"]]["status"] == "Stopped"
        )
        run(["limactl", "start", "--tty=false", worker["node"]])
        validate_worker(worker, load())
        kubectl(
            "wait", "--for=condition=Ready", "node/" + worker["node"], "--timeout=180s"
        )
        current = json.loads(kubectl("get", "node", worker["node"], "-o", "json"))
        assert current["metadata"]["uid"] == proof["identity"]["node_uid"]
        worker["temporarily_stopped"] = False
        worker_path.write_text(json.dumps(worker, indent=2) + "\n")
        return {"same_node_uid": True, "requests": counter()["requests"]}
    assert operation == "inspect"
    capture = json.loads(
        guest(
            NODES[0],
            "python3",
            "-c",
            "import pathlib,json,sys;p=list(pathlib.Path(sys.argv[1]).glob('*/reviewer-captured.json'));assert len(p)==1;print(p[0].read_text())",
            saved,
        )
    )
    assert capture["identity"] == proof["identity"] and capture["reader_stopped"]
    assert (
        next(f["sha256"] for f in capture["files"] if f["path"] == "submission-0.json")
        == proof["partial_sha256"]
    )
    assert counter()["requests"] == proof["requests"]
    return {
        "identity": capture["identity"],
        "reader_stopped": True,
        "partial_sha256": proof["partial_sha256"],
        "requests": proof["requests"],
        "files": capture["files"],
    }


if __name__ == "__main__":
    print(json.dumps(operate(sys.argv[1], sys.argv[2], json.loads(sys.stdin.read()))))
