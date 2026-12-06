"""Verify the catalog's compressed base and stage its content-addressed OCI layout."""

import gzip
import hashlib
import os
import pathlib
import re
import resource
import shutil
import stat
import sys
import tarfile
import zlib

from oci_archive import (
    DIGEST,
    MANIFEST,
    extract_validated,
    finite_headers,
    inspect_archive,
    require,
    strict_json,
)


class BoundedArchive:
    def __init__(self, source, size):
        self.source = source
        self.remaining = size
        self.checksum = hashlib.sha256()

    def read(self, length):
        chunk = self.source.read(min(length, self.remaining))
        self.remaining -= len(chunk)
        self.checksum.update(chunk)
        return chunk


def stage(archive, sha256, size, expanded_size, digest, platform, target, budget):
    """Claim a fresh target under a trusted parent; consume target/layout on success."""
    require(
        re.fullmatch(r"[a-f0-9]{64}", sha256)
        and DIGEST.fullmatch(digest)
        and platform in {"linux/amd64", "linux/arm64"}
        and 0 < size <= 4 * 1024**3
        and 0 < expanded_size <= 16 * 1024**3
        and expanded_size <= budget,
        "invalid runtime base or staging budget",
    )
    require(
        archive.is_absolute()
        and archive.resolve() == archive
        and target.is_absolute()
        and target.resolve() == target,
        "invalid runtime base staging paths",
    )
    target.mkdir(mode=0o700)
    layout = target / "layout"
    try:
        expanded = target / "base.tar"
        fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb", buffering=0) as source:
            before = os.fstat(source.fileno())
            require(
                stat.S_ISREG(before.st_mode)
                and not before.st_mode & 0o022
                and before.st_size == size,
                "unsafe runtime base archive",
            )
            verified = BoundedArchive(source, size)
            with (
                gzip.GzipFile(fileobj=verified) as compressed,
                expanded.open("xb") as out,
            ):
                written = 0
                while chunk := compressed.read(
                    min(1024**2, expanded_size - written + 1)
                ):
                    written += len(chunk)
                    require(
                        written <= expanded_size,
                        "runtime base expansion exceeds catalog",
                    )
                    out.write(chunk)
            require(
                not verified.remaining and verified.checksum.hexdigest() == sha256,
                "runtime base archive differs from catalog",
            )
            after = os.fstat(source.fileno())
            require(
                written == expanded_size
                and (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
                == (after.st_size, after.st_mtime_ns, after.st_ctime_ns),
                "runtime base archive changed or expansion differs from catalog",
            )
        system, architecture = platform.split("/")
        members, extracted = inspect_archive(
            expanded, digest, system, architecture, budget
        )
        extract_validated(expanded, layout, members)
        expanded.unlink()
        for path in (target, target.parent):
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        return extracted
    except BaseException:
        for directory in (layout, layout / "blobs", layout / "blobs/sha256"):
            if directory.exists():
                directory.chmod(0o700)
        shutil.rmtree(target)
        raise


def stage_candidate(archive, metadata, platform, target, budget):
    """Pin the probe solve to the OCI export and account for archive plus layout."""
    require(
        platform in {"linux/amd64", "linux/arm64"} and budget > 0,
        "invalid candidate staging budget",
    )
    for path, limit in ((archive, budget), (metadata, 64 * 1024)):
        info = path.lstat()
        require(
            path.is_absolute()
            and path.resolve() == path
            and stat.S_ISREG(info.st_mode)
            and info.st_uid == os.getuid()
            and info.st_nlink == 1
            and not info.st_mode & 0o022
            and 0 < info.st_size <= limit,
            "unsafe candidate output",
        )
    payload = strict_json(metadata.read_bytes())
    digest = payload.get("containerimage.digest", "")
    require(
        isinstance(digest, str) and DIGEST.fullmatch(digest),
        "missing candidate exporter digest",
    )
    system, architecture = platform.split("/")
    members, extracted = inspect_archive(archive, digest, system, architecture, budget)
    config = payload.get("containerimage.config.digest", "")
    with tarfile.open(archive, "r:") as source:
        idx = strict_json(source.extractfile(members["index.json"]).read())
        require(
            idx["manifests"][0]["mediaType"] in MANIFEST,
            "candidate must export one image manifest",
        )
        manifest = strict_json(
            source.extractfile(members["blobs/sha256/" + digest[7:]]).read()
        )
        require(
            manifest["config"]["digest"] == config,
            "candidate config differs from the exporter digest",
        )
    target.mkdir(mode=0o700)
    extract_validated(archive, target / "layout", members)
    archive.chmod(0o400)
    return digest, config, budget - archive.stat().st_size - extracted


def stage_probes(archive, target, candidate, budget, files):
    remaining = budget - candidate.stat().st_size - archive.stat().st_size
    require(remaining > 0 and 0 <= files <= 15, "invalid probe export budget")
    finite_headers(archive, allow_pax=True)
    expected = {"verified", *(f"file-{index}" for index in range(files))}
    with tarfile.open(archive, "r:") as source:
        members = {}
        for member in source:
            require(
                member.name in expected
                and member.name not in members
                and member.type in {tarfile.REGTYPE, tarfile.AREGTYPE}
                and set(member.pax_headers) <= {"mtime"}
                and 0 < member.size <= min(remaining, 128 * 1024**2),
                "invalid probe evidence path or size",
            )
            remaining -= member.size
            members[member.name] = member
        require(members.keys() == expected, "incomplete probe evidence")
        target.mkdir(mode=0o700)
        for name, member in members.items():
            with (target / name).open("xb") as output:
                shutil.copyfileobj(source.extractfile(member), output)
            (target / name).chmod(0o400)


def run(argv):
    if argv[0] == "build":
        limit = int(argv[1])
        require(limit > 0, "preparation build has no remaining output budget")
        resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
        os.execvpe("buildctl", ["buildctl", *argv[2:]], os.environ)
    if argv[0] == "probes":
        archive, target, candidate, budget, files = argv[1:]
        stage_probes(
            pathlib.Path(archive),
            pathlib.Path(target),
            pathlib.Path(candidate),
            int(budget),
            int(files),
        )
        return
    if argv[0] == "candidate":
        archive, metadata, platform, target, budget = argv[1:]
        print(
            *stage_candidate(
                pathlib.Path(archive),
                pathlib.Path(metadata),
                platform,
                pathlib.Path(target),
                int(budget),
            )
        )
        return
    archive, sha256, size, expanded, digest, platform, target, budget = argv
    print(
        stage(
            pathlib.Path(archive),
            sha256,
            int(size),
            int(expanded),
            digest,
            platform,
            pathlib.Path(target),
            int(budget),
        )
    )


if __name__ == "__main__":
    try:
        run(sys.argv[1:])
    except (
        OSError,
        EOFError,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        tarfile.TarError,
        zlib.error,
    ):
        if len(sys.argv) > 1 and sys.argv[1] in {"build", "candidate", "probes"}:
            sys.exit(
                "Preparation candidate staging rejected the archive or disk budget."
            )
        sys.exit(
            "Preparation runtime base staging rejected the archive or disk budget."
        )
