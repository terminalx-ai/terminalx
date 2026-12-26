"""The machine compatibility matrix (scripts/machine-compat) reads what a
released runtime offers out of its source. This reads the source of this tree
the same way, so that an addition it cannot follow shows here and not in the
first run after a release."""

import importlib.util
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "machine-compat" / "fetch_releases.py"
spec = importlib.util.spec_from_file_location("fetch_releases", SCRIPT)
fetch_releases = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch_releases)

SERVED = """
pub const AUTOMATIONS: &str = "automations/1";
pub fn served(machine: bool) -> Vec<&'static str> {
    if !machine {
        return CAPABILITIES.to_vec();
    }
    CAPABILITIES.iter().copied().chain([super::machine::MACHINE, super::machine::MACHINE_2, AUTOMATIONS]).collect()
}
"""
MACHINE = """
pub const MACHINE: &str = "machine/1";
pub const MACHINE_2: &str = "machine/2";
"""


class MachineOnly(unittest.TestCase):
    def test_every_capability_of_this_tree_s_calls_is_read(self) -> None:
        protocol = (ROOT / "src-tauri/src/remote/protocol.rs").read_text()
        machine = (ROOT / "src-tauri/src/remote/machine.rs").read_text()
        offered = set(fetch_releases.string_array(protocol, "CAPABILITIES")) | set(fetch_releases.machine_only(protocol, machine))
        called = set(re.findall(r'^\s*method\("[^"]+", "([^"]+)"', protocol, re.M))
        self.assertGreater(len(called), 20)
        self.assertEqual(called - offered, set())

    def test_an_addition_counts_whatever_it_is_called(self) -> None:
        self.assertEqual(fetch_releases.machine_only(SERVED, MACHINE), ["machine/1", "machine/2", "automations/1"])

    def test_one_that_cannot_be_read_stops_the_matrix(self) -> None:
        with self.assertRaises(SystemExit):
            fetch_releases.machine_only(SERVED.replace("AUTOMATIONS]", "LATER]"), MACHINE)

    def test_before_the_list_there_were_the_machine_constants(self) -> None:
        self.assertEqual(fetch_releases.machine_only('pub const PROTOCOL: &str = "x";', MACHINE), ["machine/1", "machine/2"])


if __name__ == "__main__":
    unittest.main()
