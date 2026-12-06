"""Validate one bounded Buildx OCI result before any Engine image import."""

import hashlib
import os
import pathlib
import signal
import stat
import sys
import tarfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from oci_archive import DIGEST, MANIFEST, inspect_archive, require, strict_json


def private_file(path, maximum):
    require(path.resolve() == path, "noncanonical archive source")
    info = path.lstat()
    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == 0
        and info.st_nlink == 1
        and not info.st_mode & 0o022
        and 0 < info.st_size <= maximum,
        "unsafe or oversized archive source",
    )
    return info


def normalized_name(tag):
    if not tag:
        return None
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


def validate(directory, platform, tag, limit):
    info = directory.lstat()
    require(
        os.getuid() == 0
        and directory.resolve() == directory
        and stat.S_ISDIR(info.st_mode)
        and info.st_uid == 0
        and not info.st_mode & 0o077
        and platform in {"linux/arm64", "linux/amd64"}
        and limit > 0,
        "invalid archive validation scope",
    )
    archive = directory / "build-output.oci.tar"
    metadata = directory / "build-output.metadata.json"
    before = private_file(archive, limit)
    metadata_info = private_file(metadata, 65536)
    payload = metadata.read_bytes()
    value = strict_json(payload)
    require(
        isinstance(value, dict)
        and set(value)
        <= {
            "buildx.build.ref",
            "containerimage.config.digest",
            "containerimage.descriptor",
            "containerimage.digest",
            "image.name",
        },
        "unexpected or credential-bearing build metadata",
    )
    root = value.get("containerimage.digest", "")
    config = value.get("containerimage.config.digest", "")
    descriptor = value.get("containerimage.descriptor")
    require(
        isinstance(root, str)
        and DIGEST.fullmatch(root)
        and isinstance(config, str)
        and DIGEST.fullmatch(config)
        and isinstance(descriptor, dict)
        and descriptor.get("digest") == root
        and descriptor.get("mediaType") in MANIFEST,
        "build output must be one declared OCI image manifest",
    )
    expected_name = normalized_name(tag)
    require(
        value.get("image.name") in ({expected_name} if expected_name else {None, ""}),
        "unexpected output image name",
    )
    system, architecture = platform.split("/")
    members, _ = inspect_archive(archive, root, system, architecture, limit * 2)
    with tarfile.open(archive, "r:") as source:
        index = strict_json(source.extractfile(members["index.json"]).read())
        item = index["manifests"][0]
        annotations = item.get("annotations", {})
        require(isinstance(annotations, dict), "invalid root annotations")
        actual_names = {
            key: annotations[key]
            for key in ("io.containerd.image.name", "org.opencontainers.image.ref.name")
            if key in annotations
        }
        expected_names = (
            {
                "io.containerd.image.name": expected_name,
                "org.opencontainers.image.ref.name": expected_name.rsplit(":", 1)[-1],
            }
            if expected_name
            else {}
        )
        require(actual_names == expected_names, "archive would import unexpected tags")
        require(
            item.get("mediaType") in MANIFEST,
            "manifest lists unsupported for owned loads",
        )
        document = strict_json(
            source.extractfile(members["blobs/sha256/" + root[7:]]).read()
        )
        require(
            document["config"]["digest"] == config,
            "config metadata differs from archive",
        )
        if "manifest.json" in members:
            auxiliary = strict_json(source.extractfile(members["manifest.json"]).read())
            require(
                auxiliary[0]["RepoTags"] in (None, [], [expected_name]),
                "unexpected auxiliary tags",
            )
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        while chunk := source.read(1024**2):
            digest.update(chunk)
    after = archive.stat()
    require(
        (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        == (after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
        and metadata.stat().st_mtime_ns == metadata_info.st_mtime_ns,
        "archive changed while validating",
    )
    for path in (archive, metadata):
        with path.open("rb") as source:
            os.fsync(source.fileno())
        path.chmod(0o400)
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    return {
        "archive": str(archive),
        "archive_sha256": digest.hexdigest(),
        "bytes": before.st_size,
        "metadata_sha256": hashlib.sha256(payload).hexdigest(),
        "root_digest": root,
        "config_digest": config,
        "platform": platform,
        "tag": tag or None,
        "image_name": expected_name,
    }


if __name__ == "__main__":
    import json

    try:
        require(len(sys.argv) == 5, "invalid archive arguments")
        signal.alarm(60)
        print(
            json.dumps(
                validate(
                    pathlib.Path(sys.argv[1]),
                    sys.argv[2],
                    sys.argv[3],
                    int(sys.argv[4]),
                )
            )
        )
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError):
        print("Owned OCI archive rejected", file=sys.stderr)
        raise SystemExit(1) from None
