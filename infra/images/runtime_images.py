"""Verify trusted CI image archives, load exact identities and reclaim unused images."""

import contextlib
import fcntl
import gzip
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path


def require_compute_profile(config, runtime_manifest):
    """A compute image carries the sealed release label and the fixed worker profile."""
    runtime = config.get("config") if isinstance(config, dict) else None
    labels = runtime.get("Labels") if isinstance(runtime, dict) else None
    if (
        not isinstance(labels, dict)
        or runtime.get("User") != "2000:2000"
        or labels.get("org.malm.eval.release") != runtime_manifest
        or runtime.get("Cmd")
        != ["/usr/bin/tini", "-g", "--", "/usr/bin/sleep", "infinity"]
    ):
        raise ValueError(
            "Compute image differs from its sealed runtime or process profile."
        )


def verified_compute_config(raw, runtime_manifest):
    """Check a compute config blob's exact bytes before any registry image is reused."""
    try:
        config = json.loads(raw)
    except (TypeError, ValueError) as error:
        raise ValueError("Compute image configuration is invalid.") from error
    if not isinstance(config, dict) or not re.fullmatch(
        "[a-f0-9]{64}", str(runtime_manifest)
    ):
        raise ValueError("Compute image configuration is invalid.")
    require_compute_profile(config, runtime_manifest)
    return config


def archive_details(path, platform, *, runtime_manifest=None):
    """Verify an OCI export and return the identity a pinned Docker load restores."""
    metadata, blobs, seen = {}, {}, set()
    total = metadata_bytes = 0
    with tarfile.open(path, "r|gz") as archive:
        for member in archive:
            if member.isdir():
                continue
            total += member.size
            if (
                not member.isfile()
                or member.name in seen
                or len(seen) >= 4096
                or total > 16 * 1024**3
            ):
                raise ValueError(
                    "Runtime OCI archive has invalid or oversized entries."
                )
            seen.add(member.name)
            keep = member.size <= 1024**2 and (
                member.name in {"index.json", "oci-layout"}
                or member.name.startswith("blobs/sha256/")
            )
            digest, chunks = hashlib.sha256(), []
            with archive.extractfile(member) as body:
                while chunk := body.read(1024**2):
                    digest.update(chunk)
                    if keep:
                        chunks.append(chunk)
            if member.name.startswith("blobs/"):
                if member.name != "blobs/sha256/" + digest.hexdigest():
                    raise ValueError("Runtime OCI blob digest differs.")
                blobs["sha256:" + digest.hexdigest()] = member.size
            if keep:
                metadata_bytes += member.size
                if metadata_bytes > 8 * 1024**2:
                    raise ValueError("Runtime OCI metadata exceeds its allowance.")
                metadata[member.name] = b"".join(chunks)

    def blob(descriptor):
        if (
            not isinstance(descriptor, dict)
            or not isinstance(descriptor.get("digest"), str)
            or not re.fullmatch("sha256:[a-f0-9]{64}", descriptor["digest"])
            or type(descriptor.get("size")) is not int
            or blobs.get(descriptor["digest"]) != descriptor["size"]
        ):
            raise ValueError("Runtime OCI descriptor differs from its content.")
        return "blobs/sha256/" + descriptor["digest"].split(":")[1]

    try:
        if json.loads(metadata["oci-layout"])["imageLayoutVersion"] != "1.0.0":
            raise ValueError("Runtime OCI layout version is unsupported.")
        index = json.loads(metadata["index.json"])
        if index["schemaVersion"] != 2 or len(index["manifests"]) != 1:
            raise ValueError("Runtime export must contain one platform manifest.")
        descriptor = index["manifests"][0]
        if descriptor["mediaType"] != "application/vnd.oci.image.manifest.v1+json":
            raise ValueError("Runtime export must contain a direct OCI manifest.")
        manifest = json.loads(metadata[blob(descriptor)])
        if manifest["schemaVersion"] != 2 or len(manifest["layers"]) > 128:
            raise ValueError("Runtime OCI manifest is invalid.")
        config = json.loads(metadata[blob(manifest["config"])])
        if config["os"] + "/" + config["architecture"] != platform:
            raise ValueError("Runtime OCI configuration has a different platform.")
        if runtime_manifest is not None:
            require_compute_profile(config, runtime_manifest)
        for layer in manifest["layers"]:
            blob(layer)
        annotations = descriptor.get("annotations") or {}
        if not isinstance(annotations, dict):
            raise ValueError("Runtime OCI metadata is incomplete or invalid.")
        return {
            "root_digest": descriptor["digest"],
            "config_digest": manifest["config"]["digest"],
            "annotations": annotations,
        }
    except (KeyError, TypeError) as error:
        raise ValueError("Runtime OCI metadata is incomplete or invalid.") from error


def archive_identity(path, platform, *, runtime_manifest=None):
    """Return the loader (OCI root) identity of a verified export."""
    details = archive_details(path, platform, runtime_manifest=runtime_manifest)
    return details["root_digest"]


def private_file(path, maximum):
    """Hash one operator-owned regular file without following a symlink."""
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as source:
        info = os.fstat(source.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or not 0 < info.st_size <= maximum
        ):
            raise ValueError("Runtime archive identity or ownership differs.")
        return info.st_size, hashlib.file_digest(source, "sha256").hexdigest()


def verified_file(path, metadata, maximum):
    size, digest = private_file(path, maximum)
    if metadata != {"bytes": size, "sha256": digest}:
        raise ValueError("Runtime archive identity or ownership differs.")


def read_catalog(directory, reference):
    if (
        not isinstance(reference, dict)
        or set(reference) != {"key", "bytes", "sha256"}
        or not re.fullmatch("[a-f0-9]{64}", reference["sha256"])
        or reference["key"]
        != "runtime-images/manifests/" + reference["sha256"] + ".json"
    ):
        raise ValueError("Runtime catalog reference is invalid.")
    path = directory / "runtime-images.json"
    verified_file(path, {key: reference[key] for key in ("bytes", "sha256")}, 1024**2)
    catalog = json.loads(path.read_text())
    if (
        set(catalog) != {"schema_version", "platform", "recipe_sha256", "images"}
        or catalog["schema_version"] != 1
        or catalog["platform"] not in {"linux/amd64", "linux/arm64"}
        or not re.fullmatch("[a-f0-9]{64}", catalog["recipe_sha256"])
        or not isinstance(catalog["images"], list)
        or not 1 <= len(catalog["images"]) <= 7
    ):
        raise ValueError("Runtime catalog is invalid.")
    references = set()
    for image in catalog["images"]:
        if not isinstance(image, dict) or not isinstance(image.get("archive"), dict):
            raise ValueError("Runtime image descriptor is invalid.")
        archive = image["archive"]
        if (
            set(image)
            != {
                "kind",
                "installations",
                "reference",
                "image_id",
                "unpacked_bytes",
                "image_bytes",
                "archive",
            }
            or image["kind"] not in {"agent", "judge"}
            or not isinstance(image["installations"], list)
            or not 1 <= len(image["installations"]) <= 3
            or any(
                not isinstance(item, str)
                or not re.fullmatch(r"(opencode|codex|claude)@\d+\.\d+\.\d+", item)
                for item in image["installations"]
            )
            or len(set(image["installations"])) != len(image["installations"])
            or (image["kind"] == "judge" and len(image["installations"]) != 1)
            or not re.fullmatch(
                "malm-(eval-runtime|judge):[a-f0-9]{64}", image["reference"]
            )
            or not image["reference"].startswith(
                "malm-eval-runtime:" if image["kind"] == "agent" else "malm-judge:"
            )
            or image["reference"] in references
            or not re.fullmatch("sha256:[a-f0-9]{64}", image["image_id"])
            or type(image["unpacked_bytes"]) is not int
            or not 0 < image["unpacked_bytes"] <= 16 * 1024**3
            or type(image["image_bytes"]) is not int
            or not 0 < image["image_bytes"] <= 16 * 1024**3
            or set(archive) != {"key", "bytes", "sha256"}
            or not re.fullmatch("[a-f0-9]{64}", archive["sha256"])
            or archive["key"]
            != "runtime-images/objects/" + archive["sha256"] + ".tar.gz"
            or type(archive["bytes"]) is not int
            or not 0 < archive["bytes"] <= 4 * 1024**3
        ):
            raise ValueError("Runtime image descriptor is invalid.")
        references.add(image["reference"])
    return catalog


def load_images(directory, reference):
    catalog = read_catalog(directory, reference)
    architecture = subprocess.check_output(["uname", "-m"], text=True).strip()
    if catalog["platform"] != {"x86_64": "linux/amd64", "aarch64": "linux/arm64"}.get(
        architecture
    ):
        raise ValueError("Runtime catalog architecture differs from the host.")
    for image in catalog["images"]:
        existing = subprocess.run(
            ["docker", "image", "inspect", "--format", "{{.Id}}", image["image_id"]],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if existing.returncode == 0 and existing.stdout.strip() == image["image_id"]:
            continue
        archive = image["archive"]
        path = directory / "runtime-images" / (archive["sha256"] + ".tar.gz")
        verified_file(
            path, {key: archive[key] for key in ("bytes", "sha256")}, 4 * 1024**3
        )
        expanded = 0
        with gzip.open(path, "rb") as source:
            while chunk := source.read(1024**2):
                expanded += len(chunk)
                if expanded > image["unpacked_bytes"]:
                    raise ValueError("Runtime archive exceeds its expansion allowance.")
        if expanded != image["unpacked_bytes"]:
            raise ValueError("Runtime archive expansion differs from its manifest.")
        if archive_identity(path, catalog["platform"]) != image["image_id"]:
            raise ValueError(
                "Runtime archive manifest differs from its pinned identity."
            )
        docker_root = Path(
            subprocess.check_output(
                ["docker", "info", "--format", "{{.DockerRootDir}}"],
                text=True,
                timeout=15,
            ).strip()
        )
        if (
            not docker_root.is_absolute()
            or shutil.disk_usage(docker_root).free
            < 2 * image["unpacked_bytes"] + image["image_bytes"] + 2 * 1024**3
        ):
            raise ValueError(
                "Insufficient Docker storage headroom to load the runtime image safely."
            )
        result = subprocess.run(
            ["docker", "image", "load", "--input", str(path)],
            capture_output=True,
            timeout=600,
            check=False,
        )
        if result.returncode:
            raise RuntimeError(
                "Runtime image load failed; worker activation is blocked."
            )
        checked = json.loads(
            subprocess.check_output(
                ["docker", "image", "inspect", image["image_id"]], text=True, timeout=15
            )
        )
        if (
            len(checked) != 1
            or checked[0]["Id"] != image["image_id"]
            or checked[0]["Os"] + "/" + checked[0]["Architecture"]
            != catalog["platform"]
        ):
            raise ValueError("Loaded runtime image identity differs.")
        path.unlink()
    return catalog


RUNTIME_CATALOG_ROOT = Path("/opt/malm/runtime-images")
EVAL_RELEASE_ROOT = Path("/opt/malm/evals")
CONTROLLER_STATE_ROOT = Path("/var/lib/malm-controller")
PROTECTED_REPOSITORIES = {
    "malm-api",
    "malm-eval-runtime",
    "malm-judge",
    "malm-postgres-backup",
}
RECLAIM_ROOTS = (
    RUNTIME_CATALOG_ROOT,
    EVAL_RELEASE_ROOT,
    CONTROLLER_STATE_ROOT,
)
DEPLOYMENT_LOCK = Path("/var/lock/malm-cloud-deploy.lock")
DOCKER_DIGEST = re.compile("sha256:[a-f0-9]{64}")
CONTENT_DIGEST = re.compile("[a-f0-9]{64}")
PREPARATION_NAME = re.compile("[a-f0-9]{32}")
MALM_LABEL_PREFIX = "org.malm."
MALM_CACHE_TAG = re.compile(r"malm-eval-[a-f0-9]{64}(?::latest)?")
DOCKER_REMOVAL_CONFLICT = re.compile("conflict: unable to ")
IMAGE_REFERENCE = re.compile(
    r"[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127})?"
)


def normalized_reference(tag):
    """Compare Docker's local tag names with the normalized names an OCI load restores."""
    if not isinstance(tag, str) or not IMAGE_REFERENCE.fullmatch(tag):
        raise ValueError("A Docker image reference is invalid; no image was removed.")
    parts = tag.split("/")
    if len(parts) == 1 or not (
        "." in parts[0] or ":" in parts[0] or parts[0] == "localhost"
    ):
        parts.insert(0, "docker.io")
    if parts[0] == "docker.io" and len(parts) == 2:
        parts.insert(1, "library")
    if ":" not in parts[-1]:
        parts[-1] += ":latest"
    return "/".join(parts)


def docker_text(arguments, *, timeout=60):
    result = subprocess.run(
        ["docker", *arguments],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if result.returncode:
        raise RuntimeError("Docker inventory failed; no image was removed.")
    return result.stdout


def docker_json(arguments, *, timeout=60):
    return json.loads(docker_text(arguments, timeout=timeout))


def image_inventory():
    """Every image identity the Docker store lists; a failure is not absence."""
    result = subprocess.run(
        ["docker", "image", "ls", "--all", "--quiet", "--no-trunc"],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(
            "Docker image inventory failed; the removal outcome is uncertain."
        )
    return {line.strip() for line in result.stdout.splitlines() if line.strip()}


def image_exists(image_id):
    """Prove presence exactly; absence needs a successful exact store inventory."""
    result = subprocess.run(
        ["docker", "image", "inspect", image_id],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if not result.returncode:
        return True
    return image_id in image_inventory()


def removal_detail(result):
    detail = " ".join((result.stderr or result.stdout or "").split())
    return f" Docker reported: {detail[:400]}" if detail else ""


def remove_image(image_id):
    """Remove one image once, then compare Docker's report with the actual store."""
    result = subprocess.run(
        ["docker", "image", "rm", "--no-prune", image_id],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    present = image_exists(image_id)
    if present:
        if result.returncode and DOCKER_REMOVAL_CONFLICT.search(result.stderr or ""):
            return "retained"
        if result.returncode:
            raise RuntimeError(
                f"Docker image removal failed and {image_id} is still present; "
                f"no retry was attempted.{removal_detail(result)}"
            )
        raise RuntimeError(
            f"Docker reported {image_id} removed but it is still present; "
            "inspect the Docker store before relying on reclamation."
        )
    if result.returncode:
        raise RuntimeError(
            f"Docker image removal reported failure but {image_id} is now absent; "
            "verify the Docker store before treating reclamation as complete."
            f"{removal_detail(result)}"
        )
    return "removed"


def container_references():
    """Every container, running or stopped, pins the image it was created from."""
    identifiers = [
        line.strip()
        for line in docker_text(["ps", "--all", "--quiet", "--no-trunc"]).splitlines()
        if line.strip()
    ]
    images, names = set(), set()
    for start in range(0, len(identifiers), 128):
        containers = docker_json(
            ["inspect", "--type", "container", *identifiers[start : start + 128]]
        )
        if not isinstance(containers, list):
            raise RuntimeError("Docker container inventory is invalid.")
        for container in containers:
            if not isinstance(container, dict) or not DOCKER_DIGEST.fullmatch(
                str(container.get("Image", ""))
            ):
                raise RuntimeError("A Docker container image reference is uncertain.")
            images.add(container["Image"])
            configured = container.get("Config", {}).get("Image")
            if isinstance(configured, str) and configured:
                names.add(configured)
    return images, names


def retained_catalog_references(root=RUNTIME_CATALOG_ROOT):
    """Content-addressed catalogs pin the exact runtime images the host can reload."""
    if not root.is_dir() or root.resolve() != root:
        raise ValueError("Retained runtime image catalogs are unavailable.")
    digests, names = set(), set()
    for directory in sorted(root.iterdir()):
        if not directory.is_dir() or not CONTENT_DIGEST.fullmatch(directory.name):
            raise ValueError(
                "Retained runtime image catalogs are not content-addressed."
            )
        path = directory / "runtime-images.json"
        try:
            size = path.stat().st_size
        except OSError as error:
            raise ValueError(
                "A retained runtime image catalog is unreadable."
            ) from error
        reference = {
            "key": "runtime-images/manifests/" + directory.name + ".json",
            "sha256": directory.name,
            "bytes": size,
        }
        for image in read_catalog(directory, reference)["images"]:
            digests.add(image["image_id"])
            names.add(image["reference"])
    return digests, names


def installed_eval_references(root=EVAL_RELEASE_ROOT):
    """An installed eval release embeds the catalog its preparation still requests."""
    if not root.is_dir() or root.resolve() != root:
        raise ValueError("Installed evaluation releases are unavailable.")
    digests, names = set(), set()
    for directory in sorted(root.iterdir()):
        if not directory.is_dir() or not CONTENT_DIGEST.fullmatch(directory.name):
            raise ValueError("Installed evaluation releases are not content-addressed.")
        path = directory / "dist/eval-runtime/preparation/runtime/runtime-images.json"
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024**2:
            raise ValueError(
                "An installed evaluation release lacks its runtime catalog."
            )
        catalog = json.loads(path.read_text())
        if (
            not isinstance(catalog, dict)
            or catalog.get("schema_version") != 1
            or not isinstance(catalog.get("images"), list)
            or not 1 <= len(catalog["images"]) <= 7
        ):
            raise ValueError("An installed evaluation runtime catalog is invalid.")
        for image in catalog["images"]:
            if (
                not isinstance(image, dict)
                or not DOCKER_DIGEST.fullmatch(str(image.get("image_id", "")))
                or not isinstance(image.get("reference"), str)
            ):
                raise ValueError("An installed evaluation runtime catalog is invalid.")
            digests.add(image["image_id"])
            names.add(image["reference"])
    return digests, names


def controller_fact(path, maximum=1024**2):
    """Read one optional controller fact without following a symlink."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("A controller preparation fact is unreadable.") from error
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 <= info.st_size <= maximum:
            raise ValueError("A controller preparation fact is unreadable.")
        raw = source.read(maximum + 1)
    try:
        value = json.loads(raw)
    except ValueError as error:
        raise ValueError("A controller preparation fact is invalid.") from error
    if not isinstance(value, dict):
        raise ValueError("A controller preparation fact is invalid.")
    return value


def preparation_image(prepared):
    try:
        image_id = prepared["preparation"]["image_export"]["image_id"]
    except (KeyError, TypeError) as error:
        raise ValueError("A controller preparation fact is invalid.") from error
    if not isinstance(image_id, str) or not DOCKER_DIGEST.fullmatch(image_id):
        raise ValueError("A controller preparation fact is invalid.")
    return image_id


def observed_image(observed):
    """A failed preparation needs no image; a prepared one does, even before publication."""
    outcome = observed.get("outcome")
    if outcome == "failed":
        return None
    if outcome != "prepared":
        raise ValueError("A controller preparation fact is invalid.")
    return preparation_image(observed)


def settled_scope(directory, settled):
    """True when the database proved this preparation's execution can never run again."""
    if not settled:
        return False
    issued = controller_fact(directory / "launch-requested.json")
    scope = issued.get("scope") if issued is not None else None
    if not isinstance(scope, dict):
        return False
    pair = (scope.get("org_id"), scope.get("execution_id"))
    return all(isinstance(value, str) for value in pair) and pair in settled


def controller_references(root=CONTROLLER_STATE_ROOT, settled=frozenset()):
    """Held, observed or pending preparation facts pin the images recovery may need.

    `settled` holds `(org_id, execution_id)` pairs whose execution and every action
    on it the database shows finished; only those may leave a launch unobserved.
    """
    if not os.path.lexists(root):
        return set(), set()
    if not root.is_dir() or root.resolve() != root:
        raise ValueError("Controller state is not canonical.")
    preparations = root / "preparations"
    if not os.path.lexists(preparations):
        return set(), set()
    if (
        not preparations.is_dir()
        or preparations.is_symlink()
        or preparations.resolve() != preparations
    ):
        raise ValueError("Controller preparation facts are not canonical.")
    digests = set()
    for directory in sorted(preparations.iterdir()):
        if (
            directory.is_symlink()
            or not directory.is_dir()
            or not PREPARATION_NAME.fullmatch(directory.name)
        ):
            raise ValueError("Controller preparation facts are not canonical.")
        prepared = controller_fact(directory / "prepared-image.json")
        observed = controller_fact(directory / "observed.json")
        if prepared is not None:
            digests.add(preparation_image(prepared))
            # The registry copy is pulled by its pushed digests, not the Docker ID.
            registry = prepared.get("registry")
            for field in ("digest", "config_digest"):
                value = registry.get(field) if isinstance(registry, dict) else None
                if isinstance(value, str) and DOCKER_DIGEST.fullmatch(value):
                    digests.add(value)
        if observed is not None:
            image_id = observed_image(observed)
            if image_id is not None:
                digests.add(image_id)
        if (
            prepared is None
            and observed is None
            and any(
                os.path.lexists(directory / name)
                for name in ("launch-requested.json", "prepare-exit.json")
            )
            and not settled_scope(directory, settled)
        ):
            # The builder records its imported archive root, but a cache image can be
            # reused before that fact exists. Only the coordinator can bound the image
            # set, so hold every removal until the preparation is observed or closed.
            raise ValueError(
                f"Controller preparation {directory.name} is pending or unknown; "
                "reconcile its launch facts before removing any image."
            )
    return digests, set()


def system_df():
    rows = []
    for line in docker_text(["system", "df", "--format", "{{json .}}"]).splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise RuntimeError("Docker storage inventory is invalid.")
        rows.append(
            {
                name: str(row.get(name, ""))
                for name in ("Type", "TotalCount", "Active", "Size", "Reclaimable")
            }
        )
    return rows


def repository(tag):
    return tag.rsplit(":", 1)[0] if ":" in tag.rsplit("/", 1)[-1] else tag


def protected_references(roots=RECLAIM_ROOTS, settled=frozenset()):
    """Every locally installed, catalogued, held or attached reference."""
    container_images, container_names = container_references()
    catalog_digests, catalog_names = retained_catalog_references(roots[0])
    eval_digests, eval_names = installed_eval_references(roots[1])
    controller_digests, _ = controller_references(roots[2], settled)
    images = catalog_digests | eval_digests | controller_digests | container_images
    names = catalog_names | eval_names | container_names
    return {"images": images, "names": names}


def candidate_record(image_id, protected):
    """Prove the selected image is one owned Malm cache or dangling image, still unreferenced."""
    result = subprocess.run(
        ["docker", "image", "inspect", image_id],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if result.returncode == 1:
        return None
    if result.returncode:
        raise RuntimeError("Docker image inventory failed; no image was removed.")
    records = json.loads(result.stdout)
    if (
        not isinstance(records, list)
        or len(records) != 1
        or not isinstance(records[0], dict)
        or records[0].get("Id") != image_id
        or type(records[0].get("Size")) is not int
        or records[0].get("Os") != "linux"
        or records[0].get("Architecture") not in {"amd64", "arm64"}
    ):
        raise ValueError(
            f"Docker image candidate {image_id} is unidentified; no image was removed."
        )
    record = records[0]
    for field in ("RepoTags", "RepoDigests"):
        value = record.get(field)
        if value is not None and (
            not isinstance(value, list)
            or any(not isinstance(name, str) or not name for name in value)
        ):
            raise ValueError(
                f"Docker image candidate {image_id} is unidentified; "
                "no image was removed."
            )
    tags, digests = record.get("RepoTags") or [], record.get("RepoDigests") or []
    config = record.get("Config")
    labels = config.get("Labels") if isinstance(config, dict) else None
    owned = isinstance(labels, dict) and any(
        isinstance(key, str) and key.startswith(MALM_LABEL_PREFIX) for key in labels
    )
    cache = len(tags) == 1 and MALM_CACHE_TAG.fullmatch(tags[0]) is not None
    if image_id in protected["images"]:
        raise ValueError(
            f"Docker image candidate {image_id} is still referenced by a container, "
            "catalog, release or held build; no image was removed."
        )
    cache_repositories = {repository(tag) for tag in tags} if cache else set()
    digest_references = [ref.rsplit("@", 1) for ref in digests]
    if any(
        len(ref) != 2
        or ref[0] not in cache_repositories
        or not DOCKER_DIGEST.fullmatch(ref[1])
        or ref[1] in protected["images"]
        for ref in digest_references
    ) or any(
        tag in protected["names"] or repository(tag) in PROTECTED_REPOSITORIES
        for tag in tags
    ):
        raise ValueError(
            f"Docker image candidate {image_id} carries another reference; "
            "no image was removed."
        )
    if not (cache or (owned and not tags)):
        raise ValueError(
            f"Docker image candidate {image_id} is not an owned Malm cache or "
            "dangling image; no image was removed."
        )
    return record


def archive_references(annotations):
    """The exact names a normal `docker image load` restores from this export."""
    name = annotations.get("io.containerd.image.name")
    reference = annotations.get("org.opencontainers.image.ref.name")
    if name is None:
        if reference is not None:
            raise ValueError(
                "Restore archive names a tag without its repository; "
                "no image was removed."
            )
        return set()
    normalized = normalized_reference(name)
    if reference is not None and (
        not isinstance(reference, str) or reference != normalized.rsplit(":", 1)[-1]
    ):
        raise ValueError("Restore archive tag records differ; no image was removed.")
    return {normalized}


def restore_archive(path, image_id, platform, tags):
    """Prove the pinned loader restores exactly the selected image and its tags."""
    path = Path(path)
    if path.is_symlink() or path.resolve() != path:
        raise ValueError(
            "Restore archive must be an absolute canonical path; no image was removed."
        )
    try:
        size, digest = private_file(path, 16 * 1024**3)
    except (OSError, ValueError) as error:
        raise ValueError(
            "Restore archive is unavailable or unsafe; no image was removed."
        ) from error
    details = archive_details(path, platform)
    if details["root_digest"] != image_id:
        raise ValueError(
            "Restore archive holds a different image; no image was removed."
        )
    restored = archive_references(details["annotations"])
    if restored != {normalized_reference(tag) for tag in tags}:
        raise ValueError(
            "Restore archive would restore different tags; no image was removed."
        )
    return {
        "path": str(path),
        "bytes": size,
        "sha256": digest,
        "image_id": image_id,
        "config_digest": details["config_digest"],
        "tags": sorted(restored),
    }


def image_platform(record):
    return record["Os"] + "/" + record["Architecture"]


@contextlib.contextmanager
def deployment_lock(path=None):
    """Serialize selection and removal with the host installer's deploy lock."""
    with open(path or DEPLOYMENT_LOCK, "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError(
                "A deployment holds the host lock; no image was removed."
            ) from error
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


@contextlib.contextmanager
def controller_hold(root=CONTROLLER_STATE_ROOT):
    """Hold the coordinator's own lock so no preparation can start during removal."""
    if not os.path.lexists(root):
        yield
        return
    if not root.is_dir() or root.resolve() != root:
        raise ValueError("Controller state is not canonical.")
    path = root / "controller.lock"
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        descriptor = os.open(path, flags)
    except FileNotFoundError:
        try:
            descriptor = os.open(path, flags | os.O_CREAT, 0o600)
        except OSError as error:
            raise ValueError(
                "The execution controller lock is unsafe; no image was removed."
            ) from error
    except OSError as error:
        raise ValueError(
            "The execution controller lock is unsafe; no image was removed."
        ) from error
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError(
                "The execution controller lock is unsafe; no image was removed."
            )
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError(
                "The execution controller is running; stop it before reclaiming so "
                "no preparation can load the image. No image was removed."
            ) from error
        yield
    finally:
        os.close(descriptor)


def require_image_id(image_id):
    if not isinstance(image_id, str) or not DOCKER_DIGEST.fullmatch(image_id):
        raise ValueError("Name one exact Docker image ID; no image was removed.")


def preview_reclaim(image_id, archive, roots=RECLAIM_ROOTS):
    """Check one operator-selected image and its restore archive without changing anything."""
    require_image_id(image_id)
    record = candidate_record(image_id, protected_references(roots))
    if record is None:
        raise ValueError("The selected image is absent; nothing to reclaim.")
    platform = image_platform(record)
    return {
        "schema_version": 1,
        "image_id": image_id,
        "bytes": record["Size"],
        "platform": platform,
        "archive": restore_archive(
            archive, image_id, platform, record.get("RepoTags") or []
        ),
        "system_df": system_df(),
    }


def removal_storage():
    """Best-effort Docker storage inventory for an already decided removal."""
    try:
        return system_df(), None
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        # The removal outcome is already proven; a storage query failure must not
        # discard that receipt or suggest the image was left in place.
        return None, "Docker storage inventory is unavailable."


def apply_reclaim(image_id, archive, roots=RECLAIM_ROOTS):
    """Recheck one exact selected image and its restore proof, then remove only it."""
    with deployment_lock():
        return _apply_reclaim(image_id, archive, roots)


def _apply_reclaim(image_id, archive, roots):
    require_image_id(image_id)
    record = candidate_record(image_id, protected_references(roots))
    if record is None:
        return {
            "schema_version": 1,
            "image_id": image_id,
            "removed": [],
            "skipped": [{"image_id": image_id, "reason": "absent"}],
            "system_df": system_df(),
        }
    proof = restore_archive(
        archive, image_id, image_platform(record), record.get("RepoTags") or []
    )
    # Hold the coordinator's lock so no preparation can start between this reference
    # recheck and removal. A preparation that already launched but has no observation
    # makes protected_references fail closed above.
    with controller_hold(roots[2]):
        if candidate_record(image_id, protected_references(roots)) != record:
            raise ValueError("Docker image changed during archive verification.")
        outcome = remove_image(image_id)
    storage, storage_error = removal_storage()
    result = {
        "schema_version": 1,
        "image_id": image_id,
        "archive": proof,
        "system_df": storage,
        "system_df_error": storage_error,
    }
    if outcome == "retained":
        return {
            **result,
            "removed": [],
            "skipped": [{"image_id": image_id, "reason": "retained"}],
        }
    return {
        **result,
        "removed": [{"image_id": image_id, "bytes": record["Size"]}],
        "skipped": [],
    }


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "load-installed":
        directory = Path(sys.argv[2])
        if (
            os.getuid() != 0
            or directory.resolve() != directory
            or directory.parent != Path("/opt/malm/runtime-images")
            or not re.fullmatch("[a-f0-9]{64}", directory.name)
        ):
            raise SystemExit(
                "Use the root-owned content-addressed runtime image installation."
            )
        reference = {
            "key": "runtime-images/manifests/" + directory.name + ".json",
            "sha256": directory.name,
            "bytes": (directory / "runtime-images.json").stat().st_size,
        }
        catalog = read_catalog(directory, reference)
        needed = (
            sum(image["archive"]["bytes"] for image in catalog["images"])
            + 2 * max(image["unpacked_bytes"] for image in catalog["images"])
            + max(image["image_bytes"] for image in catalog["images"])
            + 2 * 1024**3
        )
        if shutil.disk_usage(directory).free < needed:
            raise SystemExit(
                "Insufficient headroom for exact runtime image installation."
            )
        with tempfile.TemporaryDirectory(prefix=".load-", dir=directory) as temporary:
            stage = Path(temporary)
            shutil.copy(
                directory / "runtime-images.json", stage / "runtime-images.json"
            )
            (stage / "runtime-images").mkdir(mode=0o700)
            for image in catalog["images"]:
                name = image["archive"]["sha256"] + ".tar.gz"
                shutil.copy(directory / name, stage / "runtime-images" / name)
            load_images(stage, reference)
        print(
            json.dumps(
                {"catalog_sha256": directory.name, "images": len(catalog["images"])}
            )
        )
    elif len(sys.argv) == 4 and sys.argv[1] == "inspect-archive":
        print(json.dumps(archive_identity(Path(sys.argv[2]), sys.argv[3])))
    elif len(sys.argv) == 4 and sys.argv[1] in {"preview-reclaim", "apply-reclaim"}:
        if os.getuid() != 0:
            raise SystemExit(
                "Preview or apply Docker image reclamation as root on the host."
            )
        action = preview_reclaim if sys.argv[1] == "preview-reclaim" else apply_reclaim
        print(json.dumps(action(sys.argv[2], sys.argv[3]), sort_keys=True))
    else:
        raise SystemExit(
            "Use inspect-archive with an archive/platform, load-installed with a sealed catalog directory, "
            "or preview-reclaim/apply-reclaim with an image ID and saved OCI archive."
        )
