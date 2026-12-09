"""Adapt a local runtime bundle to the existing verified runtime publisher."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

REGISTRY = Path(__file__).resolve().parents[2] / (
    "apps/api/src/evals/executions/controller/preparation/registry.py"
)
CATALOG_ROOT = Path("/opt/malm/runtime-images")
SHA256 = re.compile(r"[a-f0-9]{64}")


def publish_bundle(bundle, endpoint, expected_catalog_sha):
    catalog_path = bundle / "runtime-images.json"
    if catalog_path.is_symlink() or not 0 < catalog_path.stat().st_size <= 1024**2:
        raise ValueError("Invalid local runtime catalog file.")
    raw = catalog_path.read_bytes()
    catalog_sha = hashlib.sha256(raw).hexdigest()
    if catalog_sha != expected_catalog_sha:
        raise ValueError("Local runtime catalog digest does not match the CLI catalog.")
    catalog = json.loads(raw)
    images = catalog.get("images", [])
    # One agent image per kind, an all-agents image and one reviewer per kind.
    if catalog.get("schema_version") != 1 or not 1 <= len(images) <= 7:
        raise ValueError("Expected a local runtime catalog of one to seven images.")
    sources = []
    for image in images:
        identity = image["image_id"]
        archive = image["archive"]
        archive_sha = archive["sha256"]
        if (
            image["kind"] not in ("agent", "judge")
            or not identity.startswith("sha256:")
            or not SHA256.fullmatch(identity[7:])
            or not SHA256.fullmatch(archive_sha)
            or archive["key"] != f"runtime-images/objects/{archive_sha}.tar.gz"
            or type(archive["bytes"]) is not int
            or not 0 < archive["bytes"] <= 4 * 1024**3
        ):
            raise ValueError("Invalid local runtime image descriptor.")
        source = bundle / "runtime-images" / f"{archive_sha}.tar.gz"
        if (
            source.is_symlink()
            or not source.is_file()
            or source.stat().st_size != archive["bytes"]
        ):
            raise ValueError("Local runtime archive size does not match the catalog.")
        sources.append(source)

    stage = CATALOG_ROOT / catalog_sha
    stage.mkdir(mode=0o700, parents=True)
    normalized_catalog = stage / "runtime-images.json"
    normalized_catalog.write_bytes(raw)
    normalized_catalog.chmod(0o400)
    for source in sources:
        normalized_archive = stage / source.name
        shutil.copyfile(source, normalized_archive)
        normalized_archive.chmod(0o400)

    for image in images:
        ensure_image(catalog, catalog_sha, endpoint, image)


def ensure_image(catalog, catalog_sha, endpoint, image):
    identity = image["image_id"]
    archive_sha = image["archive"]["sha256"]

    # The owning publisher rechecks archive hashes and reads back the manifest
    # and blobs from the registry before it emits a receipt.
    result = subprocess.run(
        [sys.executable, str(REGISTRY)],
        input=json.dumps(
            {
                "operation": "ensure",
                "protocol": "runtime_registry_image_v1",
                "endpoint": endpoint,
                "catalog_sha256": catalog_sha,
                "image_id": identity,
                "ca_file": "/etc/malm-push/ca.crt",
                "cert_file": "/etc/malm-push/client.cert",
                "key_file": "/etc/malm-push/client.key",
            }
        ),
        text=True,
        stdout=subprocess.PIPE,
        check=True,
        timeout=610,
    )
    receipt = json.loads(result.stdout)
    expected_image = (
        f"{endpoint.removeprefix('https://')}/malm/runtime/{identity[7:]}@{identity}"
    )
    if (
        receipt.get("protocol") != "runtime_registry_image_v1"
        or receipt.get("image") != expected_image
        or receipt.get("digest") != identity
        or receipt.get("image_id") != identity
        or receipt.get("platform") != catalog.get("platform")
        or receipt.get("archive_sha256") != archive_sha
        or receipt.get("verified_bytes", 0) <= 0
        or receipt.get("verified_files", 0) <= 0
    ):
        raise ValueError("Local runtime registry did not verify the catalog image.")


if __name__ == "__main__":
    publish_bundle(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
