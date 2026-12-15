# Extract a GitHub tarball into a fresh directory. Never apply archive modes,
# ownership, links or device metadata. Bound decompression including tar headers.
import gzip
import os
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path

MAX_EXPANDED_BYTES = 128 * 1024 * 1024

def extract(archive, destination, bind_mount=None):
    # Bind mounts stay behind a private worker-owned parent. Writable directories
    # let a different host UID clean even a partially extracted tree.
    directory_mode = 0o777 if bind_mount == "--bind-mount" else 0o755
    root = Path(destination)
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise ValueError("input directory must be empty")
    with tempfile.TemporaryFile() as raw, gzip.open(archive, "rb") as compressed:
        while chunk := compressed.read(1024 * 1024):
            if raw.tell() + len(chunk) > MAX_EXPANDED_BYTES:
                raise ValueError("expanded archive exceeds 128 MiB")
            raw.write(chunk)
        raw.seek(0)
        with tarfile.open(fileobj=raw, mode="r:") as tar:
            prefix = None
            for index, member in enumerate(tar):
                parts = member.name.split("/")
                if (index >= 20000 or len(parts) > 100 or len(member.name) > 4096
                        or any(p in ("", ".", "..") or "\\" in p for p in parts)):
                    raise ValueError("unsupported archive path or entry count")
                if prefix is None:
                    prefix = parts[0]
                if parts[0] != prefix or not (member.isdir() or member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)) or member.sparse is not None:
                    raise ValueError("unsupported repository archive entry")
                target = root.joinpath(*parts[1:])
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True, mode=directory_mode)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True, mode=directory_mode)
                    with target.open("xb") as out, tar.extractfile(member) as source:
                        shutil.copyfileobj(source, out)
                    if bind_mount != "--bind-mount":
                        target.chmod(0o444)
            if prefix is None:
                raise ValueError("missing archive root")

if __name__ == "__main__":
    os.umask(0 if sys.argv[3:] == ["--bind-mount"] else 0o022)
    extract(*sys.argv[1:])
