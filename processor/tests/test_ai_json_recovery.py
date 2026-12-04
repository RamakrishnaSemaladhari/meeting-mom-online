import unittest
from unittest.mock import patch

from processor.scripts.pipeline import ai_understanding as ai
from processor.scripts.pipeline.errors import MomError


class JsonRecoveryTests(unittest.TestCase):
    def test_extracts_json_from_fenced_response(self):
        self.assertEqual(ai._decode_json_object(' ```json\n{"ok":true}\n``` '), {"ok": True})

    def test_extracts_json_after_short_preamble(self):
        self.assertEqual(ai._decode_json_object('Result follows: {"items":[]}'), {"items": []})

    def test_strips_bom_and_real_markdown_fence(self):
        self.assertEqual(ai._decode_json_object("\\ufeff\\n```json\\n{\"ok\":true}\\n```"), {"ok": True})

    def test_retries_with_json_mode_after_schema_response_is_invalid(self):
        calls = []

        def fake_post(model, messages, as_json, temperature, timeout=900, schema=None, num_predict=None):
            calls.append((schema, num_predict))
            return "not-json" if len(calls) == 1 else '{"decisions":[]}'

        with patch.object(ai, "_post", side_effect=fake_post):
            json_fn, _ = ai.make_ollama_fns("qwen3:1.7b-q4_K_M")
            self.assertEqual(json_fn("extract", schema=ai.CHUNK_SCHEMA), {"decisions": []})

        self.assertEqual(calls[0][0], ai.CHUNK_SCHEMA)
        self.assertEqual(calls[1][0], "json")

    def test_raises_clear_error_after_three_distinct_attempts(self):
        calls = []

        def fake_post(model, messages, as_json, temperature, timeout=900, schema=None, num_predict=None):
            calls.append((schema, num_predict))
            return ""

        with patch.object(ai, "_post", side_effect=fake_post):
            json_fn, _ = ai.make_ollama_fns("qwen3:1.7b-q4_K_M")
            with self.assertRaises(MomError) as caught:
                json_fn("extract", schema=ai.CHUNK_SCHEMA)

        self.assertEqual(caught.exception.code, "MOM-010")
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[1][0], "json")
        self.assertGreaterEqual(calls[2][1], 3000)


if __name__ == "__main__":
    unittest.main()
