"""Validate a Docker containerd-store OCI export before copying regular blobs."""

import hashlib
import json
import os
import re
import tarfile

BLOB = re.compile(r"blobs/sha256/[a-f0-9]{64}\Z")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
INDEX = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}
MANIFEST = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}
CONFIG = {
    "application/vnd.oci.image.config.v1+json",
    "application/vnd.docker.container.image.v1+json",
}
LAYERS = {
    "application/vnd.oci.image.layer.v1.tar",
    "application/vnd.oci.image.layer.v1.tar+gzip",
    "application/vnd.oci.image.layer.v1.tar+zstd",
    "application/vnd.docker.image.rootfs.diff.tar.gzip",
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def strict_json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            require(key not in result, "duplicate JSON key")
            result[key] = value
        return result

    try:
        return json.loads(
            data,
            object_pairs_hook=pairs,
            parse_constant=lambda _: require(False, "invalid JSON number"),
        )
    except RecursionError:
        raise ValueError("OCI metadata nesting exceeds limit") from None


def finite_headers(archive, *, allow_pax=False):
    with archive.open("rb") as source:
        count = 0
        while header := source.read(512):
            require(len(header) == 512, "truncated tar header")
            if header == bytes(512):
                while chunk := source.read(1024**2):
                    require(not chunk.strip(b"\0"), "trailing nonzero tar content")
                return
            count += 1
            kind = header[156:157]
            pax = allow_pax and kind == b"x"
            require(
                count <= 2048 and (kind in {b"0", b"\0", b"5"} or pax),
                "extended or unsupported tar header",
            )
            field = header[124:136].strip(b"\0 ")
            require(
                field and all(char in b"01234567" for char in field),
                "unsupported tar size encoding",
            )
            size = int(field, 8)
            require(
                size <= (65536 if pax else archive.stat().st_size),
                "tar member exceeds archive allowance",
            )
            source.seek(((size + 511) // 512) * 512, os.SEEK_CUR)
        raise ValueError("missing tar end marker")


def inspect_archive(archive, image_id, system, architecture, allowance, *, layout=True):
    archive_bytes = archive.stat().st_size
    require(archive_bytes <= allowance, "archive exceeds disk budget")
    finite_headers(archive)
    members = {}
    extracted = 0
    with tarfile.open(archive, "r:") as source:
        for member in source:
            name = member.name
            require(
                len(members) < 2048 and len(name) <= 256, "OCI inventory exceeds limit"
            )
            require(
                name not in members and not member.pax_headers,
                "duplicate or extended tar member",
            )
            require(
                name
                in {
                    "blobs",
                    "blobs/sha256",
                    "index.json",
                    "oci-layout",
                    "manifest.json",
                }
                or BLOB.fullmatch(name),
                "unsupported tar path",
            )
            if member.isdir():
                require(
                    name in {"blobs", "blobs/sha256"} and member.size == 0,
                    "unsupported tar directory",
                )
            else:
                require(
                    name not in {"blobs", "blobs/sha256"},
                    "OCI directory encoded as file",
                )
                require(
                    member.isreg()
                    and member.type in {tarfile.REGTYPE, tarfile.AREGTYPE},
                    "non-regular OCI file",
                )
                require(member.size >= 0, "negative file size")
                extracted += member.size
                require(
                    not layout or archive_bytes + extracted <= allowance,
                    "archive and layout exceed disk budget",
                )
                if not BLOB.fullmatch(name):
                    require(member.size <= 1024**2, "OCI metadata exceeds limit")
                digest = hashlib.sha256()
                stream = source.extractfile(member)
                while chunk := stream.read(1024**2):
                    digest.update(chunk)
                if BLOB.fullmatch(name):
                    require(
                        digest.hexdigest() == name.split("/")[-1],
                        "OCI blob digest mismatch",
                    )
            members[name] = member

        def metadata(name):
            item = members.get(name)
            require(
                item is not None and item.isreg() and item.size <= 1024**2,
                "missing or oversized OCI metadata",
            )
            return strict_json(source.extractfile(item).read())

        def descriptor(value, media):
            require(
                isinstance(value, dict) and value.get("mediaType") in media,
                "unsupported OCI media type",
            )
            identity = value.get("digest", "")
            require(
                isinstance(identity, str) and DIGEST.fullmatch(identity),
                "unsupported OCI digest",
            )
            item = members.get("blobs/sha256/" + identity[7:])
            require(
                item is not None
                and item.isreg()
                and type(value.get("size")) is int
                and item.size == value["size"],
                "missing or wrong-size OCI blob",
            )
            require(
                not value.get("urls") and not value.get("data"),
                "external OCI content unsupported",
            )
            return "blobs/sha256/" + identity[7:]

        def matches_platform(value):
            return (
                isinstance(value, dict)
                and value.get("os") == system
                and value.get("architecture") == architecture
            )

        require(
            metadata("oci-layout") == {"imageLayoutVersion": "1.0.0"},
            "unsupported OCI layout",
        )
        index = metadata("index.json")
        require(
            isinstance(index, dict) and index.get("schemaVersion") == 2,
            "invalid OCI index",
        )
        roots = index.get("manifests")
        require(
            isinstance(roots, list)
            and len(roots) == 1
            and isinstance(roots[0], dict)
            and roots[0].get("digest") == image_id,
            "Engine image ID does not bind OCI root",
        )
        root = roots[0]
        if "platform" in root:
            require(matches_platform(root["platform"]), "OCI root platform mismatch")
        seen = set()
        for _ in range(5):
            path = descriptor(root, INDEX | MANIFEST)
            require(path not in seen, "cyclic OCI index")
            seen.add(path)
            document = metadata(path)
            require(
                isinstance(document, dict) and document.get("schemaVersion") == 2,
                "invalid OCI document",
            )
            if root["mediaType"] in MANIFEST:
                break
            children = document.get("manifests")
            require(
                isinstance(children, list) and len(children) <= 256,
                "invalid OCI index children",
            )
            matching = [
                item
                for item in children
                if isinstance(item, dict) and matches_platform(item.get("platform"))
            ]
            require(len(matching) == 1, "missing or ambiguous OCI platform")
            root = matching[0]
        else:
            raise ValueError("OCI index nesting exceeds limit")
        config_path = descriptor(document.get("config"), CONFIG)
        config = metadata(config_path)
        require(
            matches_platform(config),
            "OCI config platform mismatch",
        )
        layers = document.get("layers")
        require(isinstance(layers, list) and len(layers) <= 1024, "invalid OCI layers")
        layer_paths = [descriptor(item, LAYERS) for item in layers]
        require(
            isinstance(config.get("rootfs"), dict)
            and config["rootfs"].get("type") == "layers",
            "invalid OCI rootfs type",
        )
        diff_ids = config["rootfs"].get("diff_ids")
        require(
            isinstance(diff_ids, list)
            and len(diff_ids) == len(layers)
            and all(
                isinstance(item, str) and DIGEST.fullmatch(item) for item in diff_ids
            ),
            "invalid OCI rootfs",
        )
        if "manifest.json" in members:
            legacy = metadata("manifest.json")
            require(
                isinstance(legacy, list)
                and len(legacy) == 1
                and isinstance(legacy[0], dict),
                "invalid Docker auxiliary manifest",
            )
            require(
                set(legacy[0]) == {"Config", "RepoTags", "Layers"}
                and legacy[0]["Config"] == config_path
                and legacy[0]["Layers"] == layer_paths,
                "Docker auxiliary manifest disagrees with OCI",
            )
            tags = legacy[0]["RepoTags"]
            require(
                tags is None
                or isinstance(tags, list)
                and all(isinstance(tag, str) and len(tag) <= 256 for tag in tags),
                "invalid Docker auxiliary tags",
            )
        return members, extracted


def extract_validated(archive, destination, members):
    destination.mkdir(mode=0o700)
    (destination / "blobs").mkdir(mode=0o700)
    (destination / "blobs/sha256").mkdir(mode=0o700)
    with tarfile.open(archive, "r:") as source:
        for name, member in members.items():
            if member.isdir() or name == "manifest.json":
                continue
            target = destination / name
            fd = os.open(
                target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400
            )
            with os.fdopen(fd, "wb") as output:
                stream = source.extractfile(member)
                while chunk := stream.read(1024**2):
                    output.write(chunk)
                output.flush()
                os.fsync(output.fileno())
    for directory in [destination / "blobs/sha256", destination / "blobs", destination]:
        directory.chmod(0o500)
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
