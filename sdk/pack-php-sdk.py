"""Build a reproducible PHP SDK archive from the distribution sources."""

import argparse
import gzip
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory


def pack(sdk):
    root = Path(__file__).resolve().parents[1]
    source = root / "sdk" / sdk
    name = "bailing-connect-" + sdk
    output = root / "web" / "connect" / (name + ".tgz")
    files = [source / item for item in ("LICENSE", "NOTICE", "README.md", "composer.json")]
    for folder in ("src", "examples", "tests"):
        files.extend((source / folder).rglob("*.php"))

    with TemporaryDirectory(dir=output.parent) as temp:
        archive = Path(temp) / output.name
        with archive.open("wb") as dest, gzip.GzipFile(filename="", mode="wb", fileobj=dest, mtime=0) as zipped:
            with tarfile.open(fileobj=zipped, mode="w", format=tarfile.USTAR_FORMAT) as tar:
                for file in sorted(files):
                    if not file.is_file() or file.is_symlink() or source.resolve() not in file.resolve().parents:
                        raise ValueError("Expected a regular file inside the SDK: " + str(file.relative_to(source)))
                    entry = tarfile.TarInfo(name + "/" + file.relative_to(source).as_posix())
                    entry.mode = 0o644
                    entry.size = file.stat().st_size
                    with file.open("rb") as stream:
                        tar.addfile(entry, stream)
        archive.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sdk", choices=("php", "php7"))
    pack(parser.parse_args().sdk)
