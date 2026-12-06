"""Export only a resolved Engine image into a bounded, private OCI layout."""

import fcntl
import http.client
import json
import os
import pathlib
import socket
import stat
import sys
import tempfile
import urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from oci_archive import DIGEST, extract_validated, inspect_archive, require


class EngineConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect("/var/run/docker.sock")


def private_directory(path):
    info = path.lstat()
    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == os.getuid()
        and not info.st_mode & 0o077
        and path.resolve() == path,
        "unsafe export directory",
    )


def usage(directory):
    total, count = 0, 0
    for root, directories, files in os.walk(directory, followlinks=False):
        for name in directories + files:
            count += 1
            require(count <= 100000, "preparation inventory exceeds limit")
            item = pathlib.Path(root, name).lstat()
            require(
                item.st_uid == os.getuid()
                and not item.st_mode & 0o022
                and (stat.S_ISREG(item.st_mode) or stat.S_ISDIR(item.st_mode)),
                "unsafe preparation file",
            )
            if stat.S_ISREG(item.st_mode):
                require(item.st_nlink == 1, "shared preparation inode")
                total += item.st_size
    return total


def export(directory, image_id, system, architecture, budget, cgroup, output_format):
    require(
        os.getuid() == 0
        and DIGEST.fullmatch(image_id)
        and system == "linux"
        and architecture in {"arm64", "amd64"}
        and budget > 0,
        "invalid OCI export input",
    )
    private_directory(directory)
    require(
        pathlib.Path("/proc/self/cgroup")
        .read_text()
        .strip()
        .startswith("0::" + cgroup + "/"),
        "OCI export outside preparation slice",
    )
    lock = directory / ".oci-export.lock"
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        require(
            stat.S_ISREG(info.st_mode)
            and info.st_nlink == 1
            and info.st_uid == 0
            and stat.S_IMODE(info.st_mode) == 0o600,
            "invalid OCI export lock",
        )
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        base = directory / (".oci-build-contexts" if output_format == "layout" else ".oci-exports")
        base.mkdir(mode=0o700, exist_ok=True)
        private_directory(base)
        before = usage(directory)
        reserve = 65536
        require(before + reserve < budget, "preparation disk budget exhausted")
        target = pathlib.Path(tempfile.mkdtemp(prefix="image-", dir=base))
        archive = target / "image.tar"
        connection = EngineConnection("localhost", timeout=15)
        try:
            connection.request(
                "GET", "/v1.56/images/" + urllib.parse.quote(image_id, safe="") + "/get"
            )
            response = connection.getresponse()
            require(response.status == 200, "Engine image export failed")
            length = response.getheader("Content-Length")
            if length is not None:
                require(
                    length.isdecimal() and int(length) <= budget - before - reserve,
                    "Engine export content length exceeds limit",
                )
            written = 0
            output_fd = os.open(
                archive, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
            )
            with os.fdopen(output_fd, "wb") as output:
                while chunk := response.read(
                    min(1024**2, budget - before - reserve - written + 1)
                ):
                    written += len(chunk)
                    require(
                        written + before + reserve <= budget,
                        "Engine export stream exceeds disk budget",
                    )
                    output.write(chunk)
                output.flush()
                os.fsync(output.fileno())
            archive.chmod(0o400)
        finally:
            connection.close()
        allowance = budget - usage(directory) + archive.stat().st_size - reserve
        members, _ = inspect_archive(
            archive, image_id, system, architecture, allowance,
            layout=output_format == "layout",
        )
        layout = target / "layout"
        if output_format == "layout":
            extract_validated(archive, layout, members)
        result = {
            "archive": str(archive),
            **({"directory": str(layout)} if output_format == "layout" else {}),
            "digest": image_id,
            "image_id": image_id,
            "bytes": usage(target),
        }
        receipt = target / "export.json"
        retained = result["bytes"]
        for _ in range(4):
            payload = json.dumps(result, separators=(",", ":")).encode()
            result["bytes"] = retained + len(payload)
        payload = json.dumps(result, separators=(",", ":")).encode()
        require(
            retained + len(payload) == result["bytes"],
            "export receipt size did not stabilize",
        )
        require(
            usage(directory) + len(payload) <= budget, "preparation disk budget changed"
        )
        with receipt.open("xb") as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
        receipt.chmod(0o400)
        target.chmod(0o500)
        for path in [target, base]:
            sync = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(sync)
            finally:
                os.close(sync)
        return result
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        require(
            len(sys.argv) == 8 and sys.argv[7] in {"archive", "layout"},
            "invalid OCI export arguments",
        )
        print(
            json.dumps(
                export(
                    pathlib.Path(sys.argv[1]),
                    sys.argv[2],
                    sys.argv[3],
                    sys.argv[4],
                    int(sys.argv[5]),
                    sys.argv[6],
                    sys.argv[7],
                )
            )
        )
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        http.client.HTTPException,
    ) as error:
        print("OCI export rejected: " + type(error).__name__, file=sys.stderr)
        raise SystemExit(1) from None
