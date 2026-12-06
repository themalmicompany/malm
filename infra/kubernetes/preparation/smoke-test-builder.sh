#!/usr/bin/env bash
# Exercise the sealed entrypoint and both solves using an ephemeral CI container.
set -euo pipefail

image=${1:?pass the sealed preparation builder image}

# Back /builder with a disk-backed Docker volume instead of a 1 GiB RAM tmpfs:
# the node:22 base, its native-snapshotter full copies, the OCI export and the
# probe solve exceed 1 GiB and fail with copy_file_range ENOSPC. The volume keeps
# the same 0700 private socket directory and exec semantics, and the daemon
# removes it on exit so no uid-1000 scratch is left on the runner.
builder_volume="$(docker volume create)"
docker run --rm --platform linux/amd64 --user 0:0 \
  -v "$builder_volume":/builder --entrypoint /bin/sh "$image" \
  -ec 'chown 1000:1000 /builder && chmod 0700 /builder'
trap 'docker volume rm -f "$builder_volume" >/dev/null 2>&1 || true' EXIT

# BuildKit documents these Docker security options for nested rootless workers.
docker run --rm --platform linux/amd64 \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  --mount type=volume,src="$builder_volume",dst=/builder \
  --entrypoint /bin/sh "$image" -ec "$(cat <<'BUILDER'
entry=/opt/malm/eval/dist/preparation-builder.js
test "$(id -u):$(id -g)" = 1000:1000
test -r "$entry" || { echo "Missing sealed preparation builder entrypoint" >&2; exit 1; }

# A private 0700 socket directory owned by the builder user keeps the
# unauthenticated daemon listener out of reach of network-enabled RUN steps.
mkdir -p /builder/run && chmod 0700 /builder/run
address=unix:///builder/run/buildkitd.sock
rootlesskit buildkitd --addr "$address" --root /builder/buildkit \
  --oci-worker-snapshotter=native </dev/null >/builder/buildkit.log 2>&1 &
daemon=$!
cleanup() {
  status=$?
  kill "$daemon" 2>/dev/null || true
  if [ "$status" -ne 0 ]; then
    tail -n 40 /builder/buildkit.log >&2
  fi
}
trap cleanup EXIT
for _ in $(seq 1 30); do
  if timeout 1 buildctl --addr "$address" debug workers >/dev/null 2>&1; then
    break
  fi
  kill -0 "$daemon"
  sleep 1
done
timeout 2 buildctl --addr "$address" debug workers >/dev/null

# Assemble a small approved base in the same private worker before staging it.
mkdir /builder/base-recipe
cat > /builder/base-recipe/Dockerfile <<'DOCKERFILE'
FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
RUN groupadd --gid 2000 malm \
    && useradd --uid 2000 --gid malm --create-home malm \
    && mkdir -p /workspace /opt/malm /etc/profile.d \
    && chown malm:malm /workspace
DOCKERFILE
timeout 120 buildctl --addr "$address" build --frontend dockerfile.v0 \
  --local context=/builder/base-recipe --local dockerfile=/builder/base-recipe \
  --opt platform=linux/amd64 --output type=oci,oci-mediatypes=true,dest=/builder/base.tar
gzip -n -c /builder/base.tar >/builder/base.tar.gz
chmod 0400 /builder/base.tar.gz
python3 - >/builder/request.json <<'PY'
import hashlib
import json
import tarfile
from pathlib import Path

base = Path("/builder/base.tar")
compressed = base.with_suffix(".tar.gz")
with tarfile.open(base, "r:") as archive:
    manifests = json.load(archive.extractfile("index.json"))["manifests"]
    assert len(manifests) == 1
with compressed.open("rb") as stream:
    sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
print(json.dumps({
    "source": {"kind": "npm-package", "package": "semver", "version": "7.8.6"},
    "interface": {"kind": "cli", "command": "semver", "readiness_args": ["1.2.3"]},
    "record_cli": True,
    "runtime_base": {
        "archive": str(compressed), "digest": manifests[0]["digest"], "sha256": sha256,
        "bytes": compressed.stat().st_size, "unpacked_bytes": base.stat().st_size,
        "platform": "linux/amd64", "installations": ["ci-synthetic-1"],
    },
    "disk_bytes": 1073741824,
    "timeout_ms": 180000,
}))
PY
rm /builder/base.tar
MALM_PREPARATION_BUILDER_ADDRESS="$address" node "$entry" \
  </builder/request.json >/builder/fact.json

python3 - <<'PY'
import copy
import hashlib
import json
import re
import shutil
import tarfile
from pathlib import Path


class Refused(Exception):
    """A verifier refusal carrying the reason code the negative check asserts."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def check(condition, code):
    if not condition:
        raise Refused(code)


def read_oci_blob(archive, descriptor, media_type, digest):
    check(
        re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
        and descriptor["digest"] == digest
        and descriptor["mediaType"] == media_type,
        "oci-blob",
    )
    try:
        member = archive.getmember("blobs/sha256/" + digest[7:])
    except KeyError:
        raise Refused("oci-blob")
    check(member.isfile() and member.size == descriptor["size"], "oci-blob")
    blob = archive.extractfile(member).read()
    check("sha256:" + hashlib.sha256(blob).hexdigest() == digest, "oci-blob")
    return json.loads(blob)


def verify(root, fact):
    archive = root / fact["archive"]["path"]
    check(archive.parent.parent == root and archive.name == "candidate.tar", "archive-layout")
    probe_dir = archive.parent / "probes"
    probe_names = {"verified", "file-0", "file-1"}
    check(len(fact["probes"]) == len(probe_names), "probe-set")
    check(
        {root / probe["path"] for probe in fact["probes"]}
        == {probe_dir / name for name in probe_names},
        "probe-set",
    )
    check({path.name for path in probe_dir.iterdir()} == probe_names, "probe-set")
    for evidence in [fact["archive"], *fact["probes"]]:
        path = root / evidence["path"]
        check(path.resolve(strict=True) == path and path.is_file(), "evidence")
        check(path.stat().st_size == evidence["bytes"] > 0, "evidence")
        with path.open("rb") as stream:
            check(
                hashlib.file_digest(stream, "sha256").hexdigest() == evidence["sha256"],
                "evidence",
            )
    check((probe_dir / "verified").read_bytes() == b"verified\n", "probe-verified")
    runtime = fact["candidate"]["runtime"]
    check(runtime["image"] == "malm-candidate@" + fact["digest"], "runtime")
    check(runtime["image_id"] == fact["config_digest"], "runtime")
    with tarfile.open(archive, "r:") as candidate:
        try:
            manifests = json.load(candidate.extractfile("index.json"))["manifests"]
        except KeyError:
            raise Refused("oci-blob")
        check(len(manifests) == 1, "oci-manifest")
        manifest = read_oci_blob(
            candidate, manifests[0], "application/vnd.oci.image.manifest.v1+json", fact["digest"]
        )
        config = read_oci_blob(
            candidate, manifest["config"], "application/vnd.oci.image.config.v1+json",
            fact["config_digest"],
        )
        check((config["os"], config["architecture"]) == ("linux", "amd64"), "oci-config")
    identity = fact["candidate"]["identity"]
    check((identity["name"], identity["version"]) == ("semver", "7.8.6"), "identity")


root = Path("/builder/outputs")
fact = json.loads(Path("/builder/fact.json").read_bytes())
verify(root, fact)


def assert_refused(label, mutate, code):
    bad = copy.deepcopy(fact)
    mutate(bad)
    try:
        verify(root, bad)
    except Refused as refused:
        if refused.code != code:
            raise SystemExit(
                f"verifier refused {label!r} as {refused.code!r}, expected {code!r}"
            )
        return
    except Exception as error:
        raise SystemExit(
            f"verifier refused {label!r} with unexpected {type(error).__name__}: {error}"
        )
    raise SystemExit("verifier accepted a doctored result: " + label)


# An empty probe inventory must never read as a prepared candidate.
assert_refused("empty probe set", lambda f: f.update(probes=[]), "probe-set")

# A candidate archive holding only index.json (and no blobs) must be refused by
# the OCI blob check. Copy the probes so only the archive differs.
doctored_dir = root / "doctored"
(doctored_dir / "probes").mkdir(parents=True)
for probe in fact["probes"]:
    shutil.copyfile(root / probe["path"], doctored_dir / "probes" / Path(probe["path"]).name)
doctored = doctored_dir / "candidate.tar"
with (
    tarfile.open(root / fact["archive"]["path"], "r:") as source,
    tarfile.open(doctored, "w") as out,
):
    index = source.getmember("index.json")
    out.addfile(index, source.extractfile(index))


def doctored_archive(f):
    f["archive"] = {
        **f["archive"],
        "path": "doctored/candidate.tar",
        "sha256": hashlib.sha256(doctored.read_bytes()).hexdigest(),
        "bytes": doctored.stat().st_size,
    }
    f["probes"] = [
        {**probe, "path": f"doctored/probes/{Path(probe['path']).name}"}
        for probe in f["probes"]
    ]
    return f


assert_refused("archive holding only index.json", doctored_archive, "oci-blob")

print(f"Verified candidate OCI {fact['digest']} and three offline probes in builder-local scratch.")
PY
BUILDER
)"
