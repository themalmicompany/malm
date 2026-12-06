"""Publish and read back a bounded owned OCI archive over the registry HTTP API."""

import contextlib
import gzip
import hashlib
import io
import json
import os
import pathlib
import re
import signal
import ssl
import stat
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid

DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
MANIFESTS = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}
INDEXES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}


class ExportCapExceeded(ValueError):
    """The staged base export crossed its byte ceiling mid-write."""


class CappedWriter:
    """A write-only file wrapper that fails closed once a byte cap is crossed.

    The base export preflight counts layers plus a fixed allowance, but the
    writer can also add up to five manifest/index documents and a config, each
    allowed up to 1 MiB. Counting every byte as it reaches the file enforces
    the ceiling during the write instead of checking the finished archive only.
    """

    def __init__(self, sink, limit):
        self.sink = sink
        self.limit = limit
        self.count = 0

    def write(self, data):
        self.count += len(data)
        if self.count > self.limit:
            raise ExportCapExceeded(
                f"staged base export exceeded its {self.limit}-byte ceiling"
            )
        return self.sink.write(data)

    def tell(self):
        return self.count

    def flush(self):
        return self.sink.flush()

    def close(self):
        return self.sink.close()


METADATA_READ_LIMIT = 1024 * 1024
"""Small independent bound on any single archive metadata read.

`tarfile` reads each 512-byte header block and each extended-header record
(PAX `x`/`g`, GNU long name `L`/link `K`) as one contiguous `read()` sized to
the record's declared length, before the per-member policy below runs. Real
extended headers are a few kilobytes; a hostile archive can declare gigabytes
and force tarfile to read and allocate that much as metadata ahead of any
member check. Regular file data instead streams through `extractfile` in
fixed-size chunks (at most hashlib's 256 KiB `file_digest` block), so capping
any single read here refuses oversized metadata up front while leaving valid
OCI layer streaming — and therefore multi-gigabyte archives — intact.
"""

METADATA_BUDGET = 4 * 1024 * 1024
"""Aggregate bound on metadata bytes read before tarfile yields one entry.

A single read is already capped by `METADATA_READ_LIMIT`, but tarfile resolves
each member by chaining extended-header records (`x`/`g`/`L`/`K`) with
recursive `fromtarfile` calls, holding every record's buffer alive until the
real member is returned. Each record is an independent read, so a hostile
archive can nest many records — each under the single-read cap — and force
cumulative allocation ahead of any member check. Real supported metadata is a
few kilobytes per entry; this budget bounds the sum across one entry's records
while `MAX_METADATA_RECORDS` bounds the nesting itself.
"""

MAX_METADATA_RECORDS = 64
"""Bound on the number of metadata reads tarfile may issue for one entry.

Each chained extended header costs two reads (its 512-byte header block plus
its record data), so this also caps how deeply the `x`/`g`/`L`/`K` records may
nest before a member is yielded — well below Python's recursion limit — without
limiting how many ordinary members an archive may hold.
"""

ARCHIVE_METADATA_BUDGET = 16 * 1024 * 1024
"""Archive-wide cap on metadata bytes the parser reads.

The per-entry budget resets each time `next` resolves a member, so it cannot
bound what the parser retains across the whole archive: `TarFile` keeps every
`TarInfo` in `self.members`, and each carries a copy of the (possibly global)
PAX metadata map. This cumulative budget never resets and caps the total
metadata the parser may read, so a hostile archive cannot turn many small,
individually-accepted records into unbounded retained state. `BoundedTarFile`
also drops each entry's consumed metadata map once it is resolved.

The parser shares the publication memory envelope (up to 256 MiB in practice),
so 256 MiB of raw metadata would leave no headroom for the object allocation
that turns each record into a `TarInfo`. 16 MiB still admits over 30,000
ordinary headers and a normal single-platform BuildKit layout (the candidate
allows up to 1,024 layers) while staying well within that envelope.
"""


class ArchiveReadExceeded(ValueError):
    """tarfile read past the archive's verified byte bound mid-parse."""


class ArchiveMetadataExceeded(ValueError):
    """Archive metadata crossed a single-read, aggregate or nesting bound."""


class CappedReader:
    """A read-only file wrapper that fails closed on five independent bounds.

    The single-read bound (`metadata_limit`) is checked before any read reaches
    the source, so tarfile never reads or allocates an oversized PAX/GNU
    extended header. The whole-archive bound (`limit`) refuses a read whose
    requested span — the source's current position plus the requested size —
    would cross the archive's verified size, checked before the source is
    touched; it admits multi-gigabyte OCI archives because layers stream in
    small chunks and tarfile's seek-and-reread framing stays within the bound.
    The aggregate budget (`metadata_budget`) and read count
    (`max_metadata_records`) apply only while one member is being resolved —
    `BoundedTarFile.next` opens and closes that window — and bound the metadata
    a hostile archive may nest before yielding an entry. The archive-wide budget
    (`archive_metadata_budget`) never resets and caps the total metadata the
    parser reads across the whole archive.
    """

    def __init__(
        self,
        source,
        limit,
        metadata_limit=METADATA_READ_LIMIT,
        metadata_budget=METADATA_BUDGET,
        max_metadata_records=MAX_METADATA_RECORDS,
        archive_metadata_budget=ARCHIVE_METADATA_BUDGET,
    ):
        self.source = source
        self.limit = limit
        self.metadata_limit = metadata_limit
        self.metadata_budget = metadata_budget
        self.max_metadata_records = max_metadata_records
        self.archive_metadata_budget = archive_metadata_budget
        self._meta_bytes = 0
        self._meta_records = 0
        self._meta_total = 0
        self._counting = False

    def begin_entry(self):
        """Open the window that bounds metadata reads for one member resolution."""
        self._meta_bytes = 0
        self._meta_records = 0
        self._counting = True

    def end_entry(self):
        """Close the metadata window; member data then streams uncounted."""
        self._counting = False

    def read(self, size=-1):
        position = self.source.tell()
        remaining = self.limit - position
        if remaining < 0:
            raise ArchiveReadExceeded(
                f"archive read from offset {position} exceeds its "
                f"{self.limit}-byte bound"
            )
        if size is None or size < 0:
            size = remaining
        if size > self.metadata_limit:
            # Refuse before the source is touched: tarfile issues one large
            # read per extended header, so this stops the allocation itself.
            raise ArchiveMetadataExceeded(
                f"archive metadata read of {size} bytes exceeds the "
                f"{self.metadata_limit}-byte framing bound"
            )
        if self._counting:
            self._meta_records += 1
            if self._meta_records > self.max_metadata_records:
                raise ArchiveMetadataExceeded(
                    f"archive metadata nesting exceeded the "
                    f"{self.max_metadata_records}-read bound"
                )
            self._meta_bytes += size
            if self._meta_bytes > self.metadata_budget:
                raise ArchiveMetadataExceeded(
                    f"archive metadata exceeded the {self.metadata_budget}-byte "
                    f"per-entry budget"
                )
            self._meta_total += size
            if self._meta_total > self.archive_metadata_budget:
                raise ArchiveMetadataExceeded(
                    f"archive metadata exceeded the "
                    f"{self.archive_metadata_budget}-byte archive-wide budget"
                )
        if size > remaining:
            raise ArchiveReadExceeded(
                f"archive read of {size} bytes from offset {position} would "
                f"exceed its {self.limit}-byte bound"
            )
        return self.source.read(size)

    def readinto(self, buffer):
        data = self.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)

    def seek(self, offset, whence=0):
        return self.source.seek(offset, whence)

    def tell(self):
        return self.source.tell()

    def seekable(self):
        return self.source.seekable()


class BoundedTarFile(tarfile.TarFile):
    """A TarFile that scopes the metadata bounds to each member resolution.

    `CappedReader` counts metadata reads only while `next` is resolving a
    single member (its header and any nested extended-header records). Member
    data is streamed later through `extractfile`, outside that window, so
    multi-gigabyte layers stay uncounted and the bounds above govern only the
    metadata that precedes each yielded entry.

    `TarFile` also keeps every resolved `TarInfo` in `self.members`, and each
    carries a copy of the (possibly global) PAX metadata map. The resolved
    fields (`name`, `size`, `sparse`, offsets) are all that extraction needs,
    so `next` drops the map once it has been consumed, preventing the per-entry
    copies from accumulating archive-wide.
    """

    def next(self):
        reader = self.fileobj
        reader.begin_entry()
        try:
            member = super().next()
            if member is not None:
                member.pax_headers = {}
            return member
        finally:
            reader.end_entry()


def open_layout(source, limit):
    """Open an uncompressed OCI tar through the shared bounded reader.

    Both `validate_candidate` and `push` interpret the same archive layout, so
    they must share one framing policy: the single-read, aggregate, nesting and
    archive-wide bounds in `CappedReader`, plus tarfile's standard USTAR/PAX/GNU
    parsing. A structural tar error raised while parsing reaches the caller's
    stable refusal handler instead of a traceback.
    """
    return BoundedTarFile.open(fileobj=CappedReader(source, limit), mode="r:")


class TransferFailed(Exception):
    """The registry refused or dropped an upload; the archive stays untouched."""


def push(client, prefix, source, identity, limit):
    """Upload one image from an OCI layout tar, children before parents.

    Follows the OCI distribution push flow: a blob the registry already has is
    skipped, any other blob is sent in one monolithic upload.
    """
    host = urllib.parse.urlsplit(prefix).netloc
    with open_layout(source, limit) as layout:
        members = {}
        for count, member in enumerate(layout, 1):
            assert count <= 100000
            if member.name == "index.json" or (
                member.name.startswith("blobs/sha256/") and not member.isdir()
            ):
                assert member.isreg() and member.name not in members
                members[member.name] = member

        def blob(descriptor):
            assert DIGEST.fullmatch(descriptor["digest"])
            member = members.get("blobs/sha256/" + descriptor["digest"][7:])
            if member is None:
                raise TransferFailed(f"archive has no blob {descriptor['digest']}")
            assert type(descriptor["size"]) is int and member.size == descriptor["size"]
            return member

        def call(what, url, method, data=None, headers=None, expected=(201,)):
            try:
                response = client.open(
                    urllib.request.Request(
                        url, data=data, method=method, headers=headers or {}
                    ),
                    timeout=None,
                )
            except urllib.error.HTTPError as error:
                with error:
                    if method == "HEAD" and error.code == 404:
                        return None
                    # The distribution error code (e.g. DIGEST_INVALID) names the cause.
                    try:
                        codes = [
                            e["code"] for e in json.loads(error.read(65536))["errors"]
                        ]
                    except (ValueError, KeyError, TypeError):
                        codes = []
                raise TransferFailed(
                    f"{method} {what} returned HTTP {error.code} {','.join(codes)}".rstrip()
                ) from None
            except OSError as error:
                raise TransferFailed(
                    f"{method} {what} failed: {type(error).__name__}"
                ) from None
            with response:
                if response.status not in expected:
                    raise TransferFailed(
                        f"{method} {what} returned HTTP {response.status}"
                    )
                return response.headers

        sent, seen = 0, set()

        def upload(descriptor):
            nonlocal sent
            member = blob(descriptor)
            digest = descriptor["digest"]
            if digest in seen:
                return
            seen.add(digest)
            sent += member.size
            assert sent <= limit
            if (
                call(digest, prefix + "/blobs/" + digest, "HEAD", expected=(200,))
                is not None
            ):
                return
            started = call(
                digest, prefix + "/blobs/uploads/", "POST", b"", expected=(202,)
            )
            location = urllib.parse.urljoin(prefix + "/", started["Location"])
            target = urllib.parse.urlsplit(location)
            # The client identity never leaves the registry that issued the upload.
            assert target.scheme == "https" and target.netloc == host
            query = (
                target.query + "&" if target.query else ""
            ) + urllib.parse.urlencode({"digest": digest})
            with layout.extractfile(member) as body:
                call(
                    digest,
                    target._replace(query=query, fragment="").geturl(),
                    "PUT",
                    body,
                    {
                        "Content-Type": "application/octet-stream",
                        "Content-Length": str(member.size),
                    },
                )

        def manifest(descriptor, depth):
            assert depth <= 5
            if descriptor["digest"] in seen:
                return
            seen.add(descriptor["digest"])
            member = blob(descriptor)
            assert member.size <= 1024**2
            with layout.extractfile(member) as content:
                raw = content.read()
            assert "sha256:" + hashlib.sha256(raw).hexdigest() == descriptor["digest"]
            document = json.loads(raw)
            media = descriptor.get("mediaType") or document["mediaType"]
            if media in INDEXES:
                assert len(document["manifests"]) <= 256
                for child in document["manifests"]:
                    manifest(child, depth + 1)
            else:
                assert media in MANIFESTS and len(document["layers"]) <= 1024
                # Every blob comes from the archive; read-back below enforces the policy.
                for item in [document["config"], *document["layers"]]:
                    upload(item)
            call(
                "manifest " + descriptor["digest"],
                prefix + "/manifests/" + descriptor["digest"],
                "PUT",
                raw,
                {"Content-Type": media},
            )

        assert members["index.json"].size <= 1024**2
        with layout.extractfile(members["index.json"]) as content:
            index = json.loads(content.read())
        matches = [item for item in index["manifests"] if item["digest"] == identity]
        assert len(matches) >= 1
        manifest(matches[0], 0)


def file_hash(path):
    before = path.lstat()
    assert stat.S_ISREG(before.st_mode) and before.st_uid == 0
    assert before.st_nlink == 1 and stat.S_IMODE(before.st_mode) == 0o400
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024**2):
            digest.update(chunk)
    after = path.stat()
    assert (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) == (
        after.st_ino,
        after.st_size,
        after.st_mtime_ns,
        after.st_ctime_ns,
    )
    return digest.hexdigest(), before.st_size


def runtime_source(request):
    """Release publication consumes only a content-addressed, root-owned CI catalog."""
    digest = request["catalog_sha256"]
    assert re.fullmatch(r"[a-f0-9]{64}", digest)
    root = pathlib.Path("/opt/malm/runtime-images") / digest
    assert root.resolve() == root
    for directory in (root, root.parent):
        info = directory.lstat()
        assert (
            stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
        )
    catalog_path = root / "runtime-images.json"
    actual, size = file_hash(catalog_path)
    assert actual == digest and size <= 1024**2
    catalog = json.loads(catalog_path.read_bytes())
    assert catalog["schema_version"] == 1 and catalog["platform"] in (
        "linux/arm64",
        "linux/amd64",
    )
    assert 1 <= len(catalog["images"]) <= 7
    matches = [
        image for image in catalog["images"] if image["image_id"] == request["image_id"]
    ]
    assert len(matches) == 1
    image = matches[0]
    assert image["kind"] in ("agent", "judge") and DIGEST.fullmatch(image["image_id"])
    archive = image["archive"]
    assert re.fullmatch(r"[a-f0-9]{64}", archive["sha256"])
    assert archive["key"] == "runtime-images/objects/" + archive["sha256"] + ".tar.gz"
    assert type(archive["bytes"]) is int and 0 < archive["bytes"] <= 4 * 1024**3
    assert (
        type(image["unpacked_bytes"]) is int
        and 0 < image["unpacked_bytes"] <= 16 * 1024**3
    )
    return (
        {
            "archive": str(root / (archive["sha256"] + ".tar.gz")),
            "archive_sha256": archive["sha256"],
            "archive_bytes": archive["bytes"],
            "digest": image["image_id"],
            "image_id": image["image_id"],
            "platform": catalog["platform"],
        },
        "malm/runtime/" + image["image_id"].split(":")[1],
        image["unpacked_bytes"],
    )


def pinned_source(request, archive, repository):
    """Read one locally built OCI archive and bind it to its recorded digest.

    The caller names the repository and archive; the request still carries the
    archive checksum and the exact image digest the archive must contain.
    """
    digest = request["digest"]
    checksum = request["archive_sha256"]
    expansion = request["unpacked_bytes"]
    assert DIGEST.fullmatch(digest) and re.fullmatch(r"[a-f0-9]{64}", checksum)
    assert type(expansion) is int and 0 < expansion <= 2 * 1024**3
    actual, size = file_hash(archive)
    assert actual == checksum and 0 < size <= 512 * 1024**2
    return (
        {
            "archive": str(archive),
            "archive_sha256": checksum,
            "archive_bytes": size,
            "digest": digest,
            "image_id": digest,
            "platform": "linux/amd64",
        },
        repository,
        expansion,
    )


# The pinned rootless BuildKit image, the same digest as
# apps/evals/src/preparation/docker/build/builder/profile.ts and the chart value.
BUILDKIT_REPOSITORY = "malm/buildkit"
BUILDKIT_DIGEST = (
    "sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1"
)
# The resolved linux/amd64 manifest inside that index, looked up on 2026-12-03:
#   docker buildx imagetools inspect moby/buildkit:v0.34.2-rootless@sha256:c825...
# The deploy derives this digest from the saved archive; only this platform
# manifest is mirrored and it is the digest B2b-2 pulls.
BUILDKIT_PLATFORM_DIGEST = (
    "sha256:b2eef63fa76615a59fdab47309743d3018219574b8fcece77d38296704154f44"
)


def buildkit_source(request):
    """Publish the pinned BuildKit platform manifest, not its multi-platform index."""
    # `source_digest` only labels the request: the deploy sends the same value.
    # `digest` is the resolved linux/amd64 manifest the archive must carry.
    assert request["source_digest"] == BUILDKIT_DIGEST
    assert request["digest"] == BUILDKIT_PLATFORM_DIGEST
    archive = release_trials(request) / "buildkit-image.tar.gz"
    return pinned_source(request, archive, BUILDKIT_REPOSITORY)


def release_trials(request):
    """Use the exact trial staging directory selected by the deploy."""
    assert re.fullmatch(r"[a-f0-9]{40}", request["release"])
    root = pathlib.Path(request["trial_root"])
    assert root.is_absolute() and root == root.resolve()
    return root


def compute_source(request):
    release = request["release"]
    root = release_trials(request)
    receipt_path = root / "release-receipt.json"
    _, size = file_hash(receipt_path)
    assert size <= 16384
    receipt = json.loads(receipt_path.read_bytes())
    assert receipt["release"] == release
    if "published_compute" in receipt:
        assert request["operation"] == "verify"
        published = receipt["published_compute"]
        assert published["digest"] == request["digest"]
        assert published["unpacked_bytes"] == request["unpacked_bytes"]
        assert DIGEST.fullmatch(request["digest"])
        assert type(request["unpacked_bytes"]) is int
        assert 0 < request["unpacked_bytes"] <= 2 * 1024**3
        return (
            {
                "digest": request["digest"],
                "image_id": request["digest"],
                "platform": "linux/amd64",
            },
            "malm/eval/compute",
            request["unpacked_bytes"],
        )
    metadata = receipt["compute_image"]
    expansion = request["unpacked_bytes"]
    assert type(expansion) is int and 0 < expansion <= 2 * 1024**3
    assert DIGEST.fullmatch(request["digest"])
    return (
        {
            "archive": str(root / "compute-image.tar.gz"),
            "archive_sha256": metadata["sha256"],
            "archive_bytes": metadata["bytes"],
            "digest": request["digest"],
            "image_id": request["digest"],
            "platform": "linux/amd64",
        },
        "malm/eval/compute",
        expansion,
    )


def registry_client(request):
    endpoint = urllib.parse.urlsplit(request["endpoint"])
    assert endpoint.scheme == "https" and endpoint.hostname
    assert not endpoint.username and not endpoint.password and not endpoint.query
    assert not endpoint.fragment and endpoint.path in ("", "/")
    context = ssl.create_default_context(cafile=request["ca_file"])
    context.load_cert_chain(request["cert_file"], request["key_file"])

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    return endpoint, urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        NoRedirect(),
        urllib.request.HTTPSHandler(context=context),
    )


def export_runtime_base(request):
    """Recreate a sealed OCI input using the exact catalog manifest and its verified blobs."""
    digest, platform, limit = (
        request["digest"],
        request["platform"],
        request["limit_bytes"],
    )
    assert DIGEST.fullmatch(digest) and platform in ("linux/amd64", "linux/arm64")
    assert type(limit) is int and 0 < limit <= 16 * 1024**3
    target = pathlib.Path(request["archive"])
    assert target.is_absolute() and target.resolve() == target
    endpoint, client = registry_client(request)
    prefix = f"https://{endpoint.netloc}/v2/malm/runtime/{digest[7:]}"

    def get(kind, identity):
        assert DIGEST.fullmatch(identity)
        return client.open(
            urllib.request.Request(
                f"{prefix}/{kind}/{identity}",
                headers={"Accept": ", ".join(sorted(MANIFESTS | INDEXES))},
            ),
            timeout=30,
        )

    def metadata(kind, identity):
        with get(kind, identity) as response:
            data = response.read(1024**2 + 1)
        assert len(data) <= 1024**2
        assert "sha256:" + hashlib.sha256(data).hexdigest() == identity
        return data, json.loads(data)

    identity = digest
    documents = {}
    for _ in range(5):
        manifest_raw, manifest = metadata("manifests", identity)
        assert manifest["schemaVersion"] == 2 and identity not in documents
        documents[identity] = manifest_raw
        if manifest["mediaType"] in MANIFESTS:
            break
        assert manifest["mediaType"] in INDEXES and len(manifest["manifests"]) <= 256
        matching = [
            item
            for item in manifest["manifests"]
            if item.get("platform", {}).get("os", "")
            + "/"
            + item.get("platform", {}).get("architecture", "")
            == platform
        ]
        assert len(matching) == 1
        assert not matching[0].get("urls") and not matching[0].get("data")
        identity = matching[0]["digest"]
    else:
        raise ValueError("OCI index nesting exceeds limit")
    config = manifest["config"]
    config_raw, settings = metadata("blobs", config["digest"])
    assert (
        len(config_raw) == config["size"]
        and not config.get("urls")
        and not config.get("data")
    )
    assert settings["os"] + "/" + settings["architecture"] == platform
    layers = manifest["layers"]
    assert len(layers) <= 1024
    assert all(
        type(layer["size"]) is int
        and layer["size"] >= 0
        and not layer.get("urls")
        and not layer.get("data")
        for layer in layers
    )
    assert sum(layer["size"] + 1024 for layer in layers) + 2 * 1024**2 <= limit

    def add(layout, name, size, source):
        member = tarfile.TarInfo(name)
        member.size = size
        layout.addfile(member, source)

    class HashReader:
        def __init__(self, source):
            self.source = source
            self.digest = hashlib.sha256()

        def read(self, size):
            data = self.source.read(size)
            self.digest.update(data)
            return data

    def add_bytes(layout, name, data):
        add(layout, name, len(data), io.BytesIO(data))

    index = {
        "schemaVersion": 2,
        "manifests": [
            {
                "mediaType": json.loads(documents[digest])["mediaType"],
                "digest": digest,
                "size": len(documents[digest]),
                "platform": {"os": "linux", "architecture": platform.split("/")[1]},
            }
        ],
    }
    with target.open("xb") as output:
        try:
            capped_output = CappedWriter(output, limit)
            with gzip.GzipFile(fileobj=capped_output, mode="wb", mtime=0) as compressed:
                capped_tar = CappedWriter(compressed, limit)
                with tarfile.open(fileobj=capped_tar, mode="w") as layout:
                    add_bytes(layout, "oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
                    add_bytes(layout, "index.json", json.dumps(index).encode())
                    for identity, data in documents.items():
                        add_bytes(layout, "blobs/sha256/" + identity[7:], data)
                    add_bytes(
                        layout, "blobs/sha256/" + config["digest"][7:], config_raw
                    )
                    seen = set(documents) | {config["digest"]}
                    for layer in layers:
                        identity = layer["digest"]
                        if identity in seen:
                            continue
                        seen.add(identity)
                        with get("blobs", identity) as response:
                            checked = HashReader(response)
                            add(
                                layout,
                                "blobs/sha256/" + identity[7:],
                                layer["size"],
                                checked,
                            )
                            assert not response.read(1)
                            assert "sha256:" + checked.digest.hexdigest() == identity
                unpacked_bytes = capped_tar.count
        except ExportCapExceeded:
            # Fail closed: remove the partial archive before reporting the ceiling.
            target.unlink(missing_ok=True)
            raise
        assert unpacked_bytes <= limit and output.tell() <= limit
        os.fchmod(output.fileno(), 0o400)
        output.flush()
        os.fsync(output.fileno())
    sha256, size = file_hash(target)
    print(
        json.dumps({"sha256": sha256, "bytes": size, "unpacked_bytes": unpacked_bytes})
    )


def candidate_source(exported):
    assert exported["protocol"] == "preparation_image_export_v1"
    owner = exported["owner"]
    for name in ("org_id", "evaluation_id", "execution_id", "request_id"):
        assert str(uuid.UUID(owner[name])) == owner[name]
    assert type(owner["owner_epoch"]) is int and owner["owner_epoch"] > 0
    root = pathlib.Path(
        f"/var/lib/malm/work/orgs/{owner['org_id']}/evaluations/{owner['evaluation_id']}"
        f"/executions/{owner['execution_id']}/supervisor/preparations/"
        f"{owner['owner_epoch']}-{owner['request_id']}"
    )
    archive = pathlib.Path(exported["archive"])
    assert archive.resolve() == archive and archive.is_relative_to(
        root / ".oci-exports"
    )
    assert (
        archive.name == "image.tar" and archive.parent.parent == root / ".oci-exports"
    )
    return archive, f"malm/prepared/{owner['org_id']}/{owner['evaluation_id']}"


def validate_candidate(request):
    exported = request["image_export"]
    source, _ = candidate_source(exported)
    assert file_hash(source) == (exported["archive_sha256"], exported["archive_bytes"])
    with (
        source.open("rb") as raw,
        open_layout(raw, exported["archive_bytes"]) as layout,
    ):
        members = {}
        for index, member in enumerate(layout):
            assert index < 100000
            if member.name == "index.json" or member.name.startswith("blobs/sha256/"):
                if member.isdir():
                    continue
                assert (
                    member.isreg()
                    and not member.issparse()
                    and member.name not in members
                )
                members[member.name] = member

        def metadata(member):
            assert member.size <= 1024**2
            with layout.extractfile(member) as content:
                data = content.read()
            return data, json.loads(data)

        def blob(descriptor):
            digest = descriptor["digest"]
            assert DIGEST.fullmatch(digest)
            assert type(descriptor["size"]) is int
            member = members["blobs/sha256/" + digest[7:]]
            assert member.size == descriptor["size"]
            assert not descriptor.get("urls") and not descriptor.get("data")
            return member

        def read(descriptor):
            raw, value = metadata(blob(descriptor))
            assert "sha256:" + hashlib.sha256(raw).hexdigest() == descriptor["digest"]
            return value

        _, index = metadata(members["index.json"])
        assert index["schemaVersion"] == 2 and len(index["manifests"]) == 1
        descriptor = index["manifests"][0]
        assert descriptor["digest"] == exported["digest"]
        manifest = read(descriptor)
        assert manifest["schemaVersion"] == 2 and manifest["mediaType"] in MANIFESTS
        # Publication prefers the index descriptor's mediaType while this
        # check reads the hashed manifest document's; a mismatch would pass
        # here and then consume the single publish grant. Require the two to
        # agree (and both be a supported manifest type) before publication.
        assert (
            descriptor.get("mediaType", manifest["mediaType"]) == manifest["mediaType"]
        )
        config = manifest["config"]
        assert config["digest"] == exported["image_id"]
        settings = read(config)
        assert settings["os"] + "/" + settings["architecture"] == exported["platform"]
        assert settings["config"]["WorkingDir"] == request["working_directory"]
        assert len(manifest["layers"]) <= 1024
        # Deduplicate repeated layer digests and bound the unique layers' total
        # size before hashing. A hostile manifest may list the same layer many
        # times or claim sizes that exceed the archive; both are rejected here,
        # cheaply, instead of re-reading one blob over and over.
        unique_layers = {}
        for layer in manifest["layers"]:
            blob(layer)
            unique_layers.setdefault(layer["digest"], layer)
        assert (
            sum(layer["size"] for layer in unique_layers.values())
            <= exported["archive_bytes"]
        )
        for layer in unique_layers.values():
            member = members["blobs/sha256/" + layer["digest"][7:]]
            with layout.extractfile(member) as content:
                assert (
                    "sha256:" + hashlib.file_digest(content, "sha256").hexdigest()
                    == layer["digest"]
                )
    print(json.dumps({"config_digest": config["digest"]}))


def registry_image(request):
    assert os.getuid() == 0
    mirrored = request.get("protocol") in (
        "runtime_registry_image_v1",
        "compute_registry_image_v1",
        "buildkit_registry_image_v1",
    )
    if request.get("protocol") == "compute_registry_image_v1":
        exported, repository, expansion = compute_source(request)
        archive = pathlib.Path(exported["archive"]) if "archive" in exported else None
    elif request.get("protocol") == "buildkit_registry_image_v1":
        exported, repository, expansion = buildkit_source(request)
        archive = pathlib.Path(exported["archive"])
    elif mirrored:
        exported, repository, expansion = runtime_source(request)
        archive = pathlib.Path(exported["archive"])
        assert archive.resolve() == archive
    else:
        exported = request["image_export"]
        archive, repository = candidate_source(exported)
        expansion = exported["archive_bytes"]
    assert DIGEST.fullmatch(exported["digest"]) and DIGEST.fullmatch(
        exported["image_id"]
    )
    assert exported["platform"] in ("linux/arm64", "linux/amd64")
    endpoint, client = registry_client(request)
    name = endpoint.netloc + "/" + repository
    image = name + "@" + exported["digest"]
    prefix = endpoint.scheme + "://" + endpoint.netloc + "/v2/" + repository
    verified_bytes, verified_files = 0, 0

    def read(kind, identity, limit, expected_size=None, metadata=False):
        nonlocal verified_bytes, verified_files
        assert DIGEST.fullmatch(identity)
        response = client.open(
            urllib.request.Request(
                prefix + "/" + kind + "/" + identity,
                headers={"Accept": ",".join(sorted(MANIFESTS | INDEXES))},
            ),
            timeout=None,
        )
        content, count, digest = [], 0, hashlib.sha256()
        with response:
            assert response.status == 200
            while chunk := response.read(min(1024**2, limit - count + 1)):
                count += len(chunk)
                assert count <= limit
                digest.update(chunk)
                if metadata:
                    content.append(chunk)
        assert "sha256:" + digest.hexdigest() == identity
        assert expected_size is None or count == expected_size
        verified_bytes += count
        verified_files += 1
        return json.loads(b"".join(content)) if metadata else None

    if request["operation"] == "publish":
        assert archive is not None
        size = exported["archive_bytes"]
        assert type(size) is int and size > 0
        digest, actual_size = file_hash(archive)
        assert digest == exported["archive_sha256"] and actual_size == size
        with contextlib.ExitStack() as stack:
            if mirrored:
                # Mirrored archives are gzip; a tar index needs random access.
                available = os.statvfs(archive.parent)
                assert (
                    available.f_bavail * available.f_frsize >= expansion + 2 * 1024**3
                )
                expanded = stack.enter_context(
                    tempfile.TemporaryFile(dir=archive.parent)
                )
                total = 0
                with gzip.open(archive, "rb") as source:
                    while chunk := source.read(1024**2):
                        total += len(chunk)
                        assert total <= expansion
                        expanded.write(chunk)
                assert total == expansion
                expanded.seek(0)
            else:
                expanded = stack.enter_context(archive.open("rb"))
            push(client, prefix, expanded, exported["digest"], expansion)
    else:
        assert request["operation"] == "verify"
    identity = exported["digest"]
    for _ in range(5):
        document = read("manifests", identity, 1024**2, metadata=True)
        assert document["schemaVersion"] == 2
        if document["mediaType"] in MANIFESTS:
            break
        assert document["mediaType"] in INDEXES and len(document["manifests"]) <= 256
        matches = [
            item
            for item in document["manifests"]
            if item.get("platform", {}).get("os", "")
            + "/"
            + item.get("platform", {}).get("architecture", "")
            == exported["platform"]
        ]
        assert len(matches) == 1
        identity = matches[0]["digest"]
    else:
        raise ValueError("OCI index nesting exceeds limit")
    config = document["config"]
    assert not config.get("urls") and not config.get("data")
    settings = read("blobs", config["digest"], 1024**2, config["size"], True)
    assert settings["os"] + "/" + settings["architecture"] == exported["platform"]
    if request.get("runtime_manifest") is not None:
        profile = settings["config"]
        assert profile["User"] == "2000:2000"
        assert profile["Labels"]["org.malm.eval.release"] == request["runtime_manifest"]
        assert profile["Cmd"] == [
            "/usr/bin/tini",
            "-g",
            "--",
            "/usr/bin/sleep",
            "infinity",
        ]
    assert len(document["layers"]) <= 1024
    remaining = expansion
    seen = set()
    for layer in document["layers"]:
        assert not layer.get("urls") and not layer.get("data")
        if layer["digest"] in seen:
            continue
        seen.add(layer["digest"])
        assert type(layer["size"]) is int and 0 <= layer["size"] <= remaining
        read("blobs", layer["digest"], layer["size"], layer["size"])
        remaining -= layer["size"]
    print(
        json.dumps(
            {
                "protocol": request["protocol"]
                if mirrored
                else "prepared_registry_image_v1",
                "image": image,
                "digest": exported["digest"],
                "config_digest": config["digest"],
                "platform": exported["platform"],
                "image_id": exported["image_id"],
                "archive_sha256": exported.get("archive_sha256"),
                "verified_bytes": verified_bytes,
                "verified_files": verified_files,
            }
        )
    )


def main(request):
    if request["operation"] == "export_runtime_base":
        return export_runtime_base(request)
    if request["operation"] == "validate_candidate":
        return validate_candidate(request)
    if request["operation"] != "ensure":
        return registry_image(request)
    assert request["protocol"] in (
        "runtime_registry_image_v1",
        "compute_registry_image_v1",
        "buildkit_registry_image_v1",
    )
    try:
        return registry_image({**request, "operation": "verify"})
    except urllib.error.HTTPError as error:
        error.close()
        if error.code != 404:
            raise
    return registry_image({**request, "operation": "publish"})


def failure_message(error):
    """Name the unreadable file; network errors are also OSError but name no file."""
    if (
        isinstance(error, OSError)
        and not isinstance(error, urllib.error.URLError)
        and error.filename
    ):
        return (
            f"REGISTRY_IMAGE_SOURCE_UNREADABLE: cannot read {error.filename}"
            f" ({error.strerror}). Check the release's trial staging; retain the original archive."
        )
    return "Owned registry publication or verification failed; retain the original archive."


if __name__ == "__main__":
    try:
        signal.alarm(600)
        raw = sys.stdin.buffer.read(65537)
        assert len(raw) <= 65536
        main(json.loads(raw))
    except TransferFailed as error:
        print(
            f"REGISTRY_IMAGE_TRANSFER_FAILED: registry push {error}. "
            "Check private registry availability, TLS and registry storage; retain the original archive.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
    except (
        AssertionError,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        tarfile.TarError,
    ) as error:
        print(failure_message(error), file=sys.stderr)
        raise SystemExit(1) from None
