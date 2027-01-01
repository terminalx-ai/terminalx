from functools import cache
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

SOURCE = Path(__file__).with_name("workspace-openssh.py")
spec = importlib.util.spec_from_file_location("workspace_openssh", SOURCE)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)


@cache
def bash():
    """The bash to run the local runner with. On Windows a bare `bash` resolves to System32's WSL
    launcher before PATH is searched, so Git for Windows' own is used; its bin/bash.exe puts
    Git's POSIX tools on PATH."""
    if os.name != "nt":
        return "bash"
    found = subprocess.run(["git", "--exec-path"], capture_output=True, encoding="utf-8")
    for folder in Path(found.stdout.strip()).parents if found.returncode == 0 else ():
        if (folder / "bin/bash.exe").is_file() and (folder / "usr/bin").is_dir():
            return str(folder / "bin/bash.exe")
    raise unittest.SkipTest("the local runner needs a POSIX bash; on Windows that is Git for Windows' bash, which was not found")


class PayloadTest(unittest.TestCase):
    def test_tracking_uses_numeric_portable_versions(self):
        self.assertEqual(tool.discover("openssh-9.6p1.tar.gz openssh-9.9p9.tar.gz "
                                      "openssh-9.10p1.tar.gz openssh-09.99p1.tar.gz"), "9.10p1")
        with self.assertRaises(ValueError):
            tool.discover("openssh-9.6p1.tar.gz openssh-9.9p1.tar.gz")
        for invalid in ("9.6p1", "9.9p1", "9.9p2-terminalx.00", "9.9p2/../bad"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                tool.version_order(invalid)

    @unittest.skipIf(os.name == "nt", "pack requires an executable usr/sbin/sshd, and Windows reports no executable bit for an extensionless file")
    def test_deterministic_package_and_locally_signed_manifest(self):
        with tempfile.TemporaryDirectory() as scratch:
            directory = Path(scratch)
            tree = directory / "tree"
            out = directory / "out"
            out.mkdir()
            sshd = tree / "usr/sbin/sshd"
            sshd.parent.mkdir(parents=True)
            sshd.write_bytes(b"fixture")
            sshd.chmod(0o755)
            version = "10.2p1-terminalx.1"
            x64 = out / tool.artifact_name(version, "x86_64")
            arm = out / tool.artifact_name(version, "aarch64")
            tool.pack(tree, x64)
            tool.pack(tree, arm)
            self.assertEqual(x64.read_bytes(), arm.read_bytes())
            with tarfile.open(x64, "r:gz") as archive:
                daemon = archive.getmember("usr/sbin/sshd")
                self.assertEqual((daemon.uid, daemon.gid, daemon.mode), (0, 0, 0o755))
            key = directory / "throwaway"
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
            subprocess.run([
                "python3", SOURCE, "manifest", "--version", version, "--arch", "x86_64",
                "--arch", "aarch64", "--output", out, "--signing-key", key,
            ], check=True)
            manifest = out / "manifest.json"
            content = manifest.read_bytes()
            self.assertEqual(json.loads(content), {
                "v": 1, "version": version, "artifacts": [
                    {"arch": arch, "locator": artifact.name, "sha256": tool.sha256(artifact)}
                    for arch, artifact in [("aarch64", arm), ("x86_64", x64)]
                ],
            })
            signer = directory / "allowed_signers"
            signer.write_text(f"release@terminalx {key.with_suffix('.pub').read_text()}")
            subprocess.run([
                "ssh-keygen", "-Y", "verify", "-f", signer, "-I", "release@terminalx",
                "-n", tool.SIGNATURE_NAMESPACE, "-s", out / "manifest.json.sig",
            ], input=content, check=True, capture_output=True)
            (tree / "external").symlink_to("/outside")
            with self.assertRaises(ValueError):
                tool.pack(tree, out / "unsafe.tar.gz")
            self.assertFalse((out / "unsafe.tar.gz").exists())


    def test_build_jobs_defaults_to_bounded_cpu_count_and_honors_explicit_value(self):
        base = [
            "build", "--version", "10.2p1", "--arch", "x86_64",
            "--source", "/tmp/openssh-10.2p1.tar.gz",
            "--source-sha256", "0" * 64,
            "--output", "/tmp/out",
        ]
        for cpus, expected in ((None, 1), (1, 1), (8, 8), (64, 32)):
            with self.subTest(cpus=cpus), mock.patch.object(tool.os, "cpu_count", return_value=cpus):
                parsed = tool.build_parser().parse_args(base)
                self.assertEqual(parsed.jobs, expected)
        parsed = tool.build_parser().parse_args([*base, "--jobs", "6"])
        self.assertEqual(parsed.jobs, 6)
        parsed_large = tool.build_parser().parse_args([*base, "--jobs", "64"])
        self.assertEqual(parsed_large.jobs, 64)
        with self.assertRaises(SystemExit):
            tool.build_parser().parse_args([*base, "--jobs", "0"])

    def test_local_runner_streams_two_offline_builds_in_parallel(self):
        with tempfile.TemporaryDirectory() as scratch:
            directory = Path(scratch)
            source = directory / "openssh-10.2p1.tar.gz"
            source.write_bytes(b"local fixture")
            out = directory / "out"
            out.mkdir()
            trace = directory / "trace"
            barrier = directory / "barrier"
            barrier.mkdir()
            docker = directory / "docker"
            docker.write_text("""#!/usr/bin/env python3
import os
import sys
import tarfile
import time
from pathlib import Path

args = sys.argv[1:]
assert args[:2] == ["run", "--rm"]
assert args[args.index("--pull") + 1] == "never"
assert args[args.index("--network") + 1] == "none"
assert "--mount" not in args
script = args[args.index("-c") + 1]
assert '--jobs "$(nproc)"' in script, f"missing --jobs in container script: {script}"
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
    assert sorted(member.name for member in archive) == [
        "openssh-10.2p1.tar.gz", "workspace-openssh.py"
    ]
platform = args[args.index("--platform") + 1]
# Rendezvous proves both architecture builds overlap concurrently rather than running serially.
barrier = Path(os.environ["DOCKER_BARRIER"])
(barrier / platform.replace("/", "_")).write_text("started")
other = "linux_arm64" if platform == "linux/amd64" else "linux_amd64"
deadline = time.monotonic() + 3.0
while not (barrier / other).exists() and time.monotonic() < deadline:
    time.sleep(0.02)
assert (barrier / other).exists(), f"{platform} did not observe {other} running concurrently"
fd = os.open(os.environ["DOCKER_TRACE"], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
try:
    os.write(fd, f"{platform}\\n".encode())
finally:
    os.close(fd)
sys.stdout.write(platform)
""")
            docker.chmod(0o700)
            env = dict(
                os.environ,
                PATH=f"{directory}{os.pathsep}{os.environ['PATH']}",
                DOCKER_TRACE=str(trace),
                DOCKER_BARRIER=str(barrier),
            )
            runner = SOURCE.with_name("build-workspace-openssh-local.sh")
            subprocess.run([
                bash(), runner, "10.2p1", source, tool.sha256(source), out,
                "local-amd64-builder", "local-arm64-builder",
            ], env=env, check=True)
            self.assertEqual(sorted(trace.read_text().splitlines()), ["linux/amd64", "linux/arm64"])
            manifest = json.loads((out / "manifest.json").read_bytes())
            self.assertEqual({row["arch"] for row in manifest["artifacts"]}, {"x86_64", "aarch64"})
            for artifact in manifest["artifacts"]:
                self.assertEqual(artifact["sha256"], tool.sha256(out / artifact["locator"]))
            self.assertFalse((out / "manifest.json.sig").exists())

    def test_local_runner_rejects_existing_output_before_invoking_docker(self):
        with tempfile.TemporaryDirectory() as scratch:
            directory = Path(scratch)
            source = directory / "openssh-10.2p1.tar.gz"
            source.write_bytes(b"local fixture")
            out = directory / "out"
            out.mkdir()
            (out / "openssh-10.2p1-linux-x86_64.tar.gz").write_bytes(b"existing")
            trace = directory / "trace"
            docker = directory / "docker"
            docker.write_text("""#!/usr/bin/env python3
import os, sys
with open(os.environ["DOCKER_TRACE"], "a") as log:
    log.write("invoked\\n")
sys.exit(0)
""")
            docker.chmod(0o700)
            env = dict(os.environ, PATH=f"{directory}{os.pathsep}{os.environ['PATH']}", DOCKER_TRACE=str(trace))
            runner = SOURCE.with_name("build-workspace-openssh-local.sh")
            result = subprocess.run([
                bash(), runner, "10.2p1", source, tool.sha256(source), out,
                "local-amd64-builder", "local-arm64-builder",
            ], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Output already exists", result.stderr)
            self.assertFalse(trace.exists(), "docker should not run when output already exists")

    def test_local_runner_fails_and_publishes_nothing_when_one_parallel_build_fails(self):
        with tempfile.TemporaryDirectory() as scratch:
            directory = Path(scratch)
            source = directory / "openssh-10.2p1.tar.gz"
            source.write_bytes(b"local fixture")
            out = directory / "out"
            out.mkdir()
            docker = directory / "docker"
            docker.write_text("""#!/usr/bin/env python3
import sys
args = sys.argv[1:]
platform = args[args.index("--platform") + 1]
sys.stdin.buffer.read()
if platform == "linux/arm64":
    sys.stderr.write("arm64 build failed\\n")
    sys.exit(1)
sys.stdout.write(platform)
""")
            docker.chmod(0o700)
            env = dict(os.environ, PATH=f"{directory}{os.pathsep}{os.environ['PATH']}")
            runner = SOURCE.with_name("build-workspace-openssh-local.sh")
            result = subprocess.run([
                bash(), runner, "10.2p1", source, tool.sha256(source), out,
                "local-amd64-builder", "local-arm64-builder",
            ], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(list(out.iterdir()), [], "failed parallel build must leave output directory empty")


if __name__ == "__main__":
    unittest.main()
