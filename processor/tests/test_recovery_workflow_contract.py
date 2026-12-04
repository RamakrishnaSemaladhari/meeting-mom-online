from pathlib import Path
import unittest


WORKFLOW = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "recover-queued-meeting.yml"


class RecoveryWorkflowContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8")

    def test_workflow_is_not_bound_to_one_meeting(self):
        self.assertNotIn("20261202T160928Z_f8ca6156", self.text)
        self.assertIn("'.github/retry-queue/*.json'", self.text)

    def test_dispatch_requires_exact_source_identity(self):
        for key in ("meeting_id", "audio_object", "verified_bytes", "processing_mode"):
            self.assertIn(f"      {key}:", self.text)

    def test_queue_request_is_validated_before_r2_access(self):
        for check in (
            "Invalid meeting_id",
            "audio_object must be inside this meeting AUDIO folder",
            "verified_bytes must be a positive integer",
            "Unsupported processing_mode",
            "VERIFIED_AUDIO_BYTES",
        ):
            self.assertIn(check, self.text)

    def test_all_processing_jobs_use_prepare_outputs(self):
        self.assertIn("MEETING_ID: ${{ needs.prepare.outputs.meeting_id }}", self.text)
        self.assertIn("AUDIO_FILE_ID: ${{ needs.prepare.outputs.audio_file_id }}", self.text)
        self.assertIn("BATCH_TOTAL: ${{ needs.prepare.outputs.batch_total }}", self.text)

    def test_recovery_writers_are_serialized(self):
        self.assertIn("group: meeting-mom-recovery-global", self.text)
        self.assertIn("cancel-in-progress: false", self.text)

    def test_manual_inputs_are_passed_through_environment_not_shell_interpolation(self):
        self.assertIn("DISPATCH_MEETING_ID: ${{ inputs.meeting_id }}", self.text)
        self.assertIn('meeting_id="$DISPATCH_MEETING_ID"', self.text)
        self.assertNotIn('meeting_id="${{ inputs.meeting_id }}"', self.text)


if __name__ == "__main__":
    unittest.main()
