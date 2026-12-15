import importlib.util
import io
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

spec = importlib.util.spec_from_file_location("extract", Path(__file__).resolve().parents[1] / "assets/extract.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class ExtractionTests(unittest.TestCase):
    def unpack(self, entries):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            with tarfile.open(root / "fixture", "w:gz") as tar:
                for name, kind in entries:
                    entry = tarfile.TarInfo(name)
                    entry.type = kind
                    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                        entry.linkname = "../outside"
                    entry.size = int(kind == tarfile.REGTYPE)
                    tar.addfile(entry, io.BytesIO(b"x"))
            module.extract(root / "fixture", root / "input")
            return sorted(f.relative_to(root / "input").as_posix() for f in (root / "input").rglob("*"))

    def test_regular_files_including_dotfiles(self):
        self.assertEqual(self.unpack([("repo-sha/src/a.ts", tarfile.REGTYPE), ("repo-sha/.env", tarfile.REGTYPE)]),
                         [".env", "src", "src/a.ts"])

    def test_bind_mount_skips_read_only_file_chmod(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            with tarfile.open(root / "fixture", "w:gz") as tar:
                entry = tarfile.TarInfo("repo-sha/nested/app.ts")
                entry.type = tarfile.REGTYPE
                entry.size = 1
                tar.addfile(entry, io.BytesIO(b"x"))
            with patch.object(Path, "chmod", side_effect=AssertionError("chmod should be skipped on bind mounts")):
                module.extract(root / "fixture", root / "input", "--bind-mount")
            self.assertTrue((root / "input/nested/app.ts").is_file())

    def test_expanded_budget_counts_tar_headers(self):
        with patch.object(module, "MAX_EXPANDED_BYTES", 512), self.assertRaisesRegex(ValueError, "expanded archive"):
            self.unpack([("repo/x", tarfile.REGTYPE)])

    def test_paths_types_and_collisions(self):
        for name in ("/tmp/x", "repo/../x", "../x", "repo/./x", "repo//x", "repo/a\\b"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.unpack([(name, tarfile.REGTYPE)])
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE, tarfile.CHRTYPE):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                self.unpack([("repo/link", kind)])
        with self.assertRaises(FileExistsError):
            self.unpack([("repo/file", tarfile.REGTYPE)] * 2)
        with self.assertRaises(ValueError):
            self.unpack([("repo/file", tarfile.REGTYPE), ("other/file", tarfile.REGTYPE)])

if __name__ == "__main__":
    unittest.main()
