"""Build normalized archives exclusively from regular files on the release list."""
import gzip
import io
import sys
import tarfile
import zipfile
from pathlib import Path

name, *files = sys.argv[1:]
dest = Path("dist")
if dest.is_symlink():
    raise ValueError("Expected local dist directory")
with (dest / (name + ".tar.gz")).open("wb") as raw, \
     gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as gz, \
     tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar, \
     zipfile.ZipFile(dest / (name + "-plugin.zip"), "w") as plugin:
    for file in sorted(files):
        path = Path(file)
        if not path.is_file() or path.absolute() != path.resolve():
            raise ValueError("Expected regular file " + file)
        data = path.read_bytes()
        entry = tarfile.TarInfo(file)
        entry.size = len(data)
        tar.addfile(entry, io.BytesIO(data))
        if file.startswith("plugin/"):
            member = zipfile.ZipInfo(file[len("plugin/"):])
            member.external_attr = 0o100644 << 16
            plugin.writestr(member, data)
