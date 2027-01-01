import unittest
from timings import build_parser, percentile90, runs_endpoint, summarize


class Timings(unittest.TestCase):
    def test_nearest_rank(self):
        self.assertEqual(percentile90(list(range(1, 11))), 9)

    def test_queue_time_is_in_total_but_not_job(self):
        run = dict(id=1, html_url="example", head_sha="abc", event="pull_request",
                   run_attempt=1, run_started_at="2026-01-01T00:00:00Z")
        jobs = [dict(name="check", conclusion="success", started_at="2026-01-01T00:10:00Z",
                     completed_at="2026-01-01T00:30:00Z"),
                dict(name="macos-rust", conclusion="skipped", started_at=None, completed_at=None)]
        self.assertEqual(summarize(run, jobs)["minutes"], {"Whole run": 30, "check": 20})

    def test_rerun_rejected(self):
        with self.assertRaises(ValueError):
            summarize({"run_attempt": 2}, [])

    def test_workflow_option_defaults_to_ci_and_supports_other_workflows(self):
        parser = build_parser()
        default_args = parser.parse_args(["--label", "baseline"])
        self.assertEqual(default_args.workflow, "ci.yml")
        self.assertEqual(
            runs_endpoint(default_args.repo, default_args.workflow, {"status": "success", "page": 1}),
            "repos/terminalx-ai/terminalx/actions/workflows/ci.yml/runs?status=success&page=1",
        )
        for workflow in ("pr-ci.yml", "release-serve.yml", "release-desktop.yml"):
            with self.subTest(workflow=workflow):
                args = parser.parse_args(["--workflow", workflow, "--label", workflow])
                self.assertEqual(args.workflow, workflow)
                self.assertEqual(
                    runs_endpoint(args.repo, args.workflow, {"status": "success"}),
                    f"repos/terminalx-ai/terminalx/actions/workflows/{workflow}/runs?status=success",
                )

    def test_invalid_workflow_filename_is_rejected(self):
        for bad in ("../ci.yml", "ci.yml?foo=1", "not-a-workflow.txt", ""):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    runs_endpoint("terminalx-ai/terminalx", bad, {"status": "success"})


if __name__ == "__main__":
    unittest.main()
