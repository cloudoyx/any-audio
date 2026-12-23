# -*- coding: utf-8 -*-
"""Regression checks for Chinese FunASR scratch isolation in ears_worker.

Run: python -X utf8 -B test/ears_zh_temp.py
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ENGINE = ROOT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import numpy as np  # noqa: E402
import ears_common as common  # noqa: E402
import ears_worker  # noqa: E402

ZH_FILES = ("words16k.wav", "funasr_request.json", "zh_result.json", "zh_engine.log", "words_zh.json")

OK_ADAPTER = """
import json, sys
req_path = sys.argv[sys.argv.index("--request") + 1]
req = json.load(open(req_path, encoding="utf-8"))
json.dump({"zh": req}, open(__import__("os").path.join(__import__("os").path.dirname(req_path), "seen.json"), "w", encoding="utf-8"))
json.dump({"ok": True, "engine": "funasr-seaco-paraformer-zh", "language": "zh",
           "sentences": [{"start": 0.0, "end": 1.0, "text": "你好"}],
           "words": [{"start": 0.0, "end": 0.5, "text_raw": "你", "seg_start": 0.0, "seg_text": "你好"},
                     {"start": 0.5, "end": 1.0, "text_raw": "好", "seg_start": 0.0, "seg_text": "你好"}]},
          open(req["resultPath"], "w", encoding="utf-8"), ensure_ascii=False)
json.dump({"stale": True}, open(__import__("os").path.join(req["outDir"], "words_zh.json"), "w"))
print("adapter stdout ok")
"""

FAIL_ADAPTER = """
import json, sys
req = json.load(open(sys.argv[sys.argv.index("--request") + 1], encoding="utf-8"))
open(req["wav"], "ab").close()
json.dump({"ok": False, "error": "模拟中文引擎崩溃"}, open(req["resultPath"], "w", encoding="utf-8"), ensure_ascii=False)
sys.exit(1)
"""


class ChineseTempIsolationTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="ears-zh-temp-test-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.ws = self.root / "工作区"
        self.ws.mkdir()
        for name in ("asr", "vad", "punc"):
            (self.root / name).mkdir()
        self.zh_py = sys.executable
        self.adapter_ok = self.root / "zh_ok.py"
        self.adapter_ok.write_text(OK_ADAPTER, encoding="utf-8")
        self.adapter_fail = self.root / "zh_fail.py"
        self.adapter_fail.write_text(FAIL_ADAPTER, encoding="utf-8")
        self.src = self.root / "输入.wav"
        common.write_wav(str(self.src), (0.05 * np.sin(2 * np.pi * 220 * np.arange(common.SR) / common.SR)).astype(np.float32), common.SR, "PCM_16")

    def job(self, out_dir, adapter=None, **extra):
        doc = {
            "outDir": str(out_dir),
            "input": str(self.src),
            "tasks": ["transcribe"],
            "language": "zh",
            "threads": 1,
            "pitch": False,
            "zhPython": self.zh_py,
            "funasrWorker": str(adapter or self.adapter_ok),
            "funasr": {k: str(self.root / k) for k in ("asr", "vad", "punc")},
        }
        doc.update(extra)
        return doc

    def temp_runs(self):
        temp_root = self.ws / ".anyaudio" / "ears" / "temp"
        if not temp_root.exists():
            return []
        return [p for p in temp_root.iterdir() if p.name.startswith(ears_worker.ZH_TEMP_PREFIX)]

    def test_new_sources_success_cleans_scratch_and_keeps_products(self):
        for category_path in (
            self.ws / ".anyaudio" / "ears" / "sources" / "歌-abcd1234" / "听写" / "v1-abc",
            self.ws / ".anyaudio" / "ears" / "projects" / "工程-abc123" / "听写" / "mix-v1-abc",
            self.ws / ".anyaudio" / "ears" / "temp" / "对比-abc12345",
        ):
            out_dir = category_path
            sentinel = self.ws / ".anyaudio" / "ears" / "temp" / "zh-run-keepme"
            sentinel.mkdir(parents=True, exist_ok=True)
            (sentinel / "words16k.wav").write_bytes(b"other-run")
            pre_out = self.ws / ".anyaudio" / "ears" / "temp" / "pre-existing-manual"
            pre_out.mkdir(parents=True, exist_ok=True)
            (pre_out / "zh_engine.log").write_text("manual log", encoding="utf-8")

            result = ears_worker.run(self.job(out_dir))
            self.assertTrue(result["ok"], result)
            self.assertTrue((out_dir / "words.json").is_file())
            self.assertTrue((out_dir / "words.meta.json").is_file())
            self.assertTrue((out_dir / "analysis.wav").is_file())
            for name in ZH_FILES:
                self.assertFalse((out_dir / name).exists(), f"{name} leaked into {out_dir}")
            self.assertEqual((sentinel / "words16k.wav").read_bytes(), b"other-run")
            self.assertEqual((pre_out / "zh_engine.log").read_text(encoding="utf-8"), "manual log")
            self.assertEqual(self.temp_runs(), [sentinel])

    def test_new_layout_failure_keeps_diagnostics_and_reports_path(self):
        out_dir = self.ws / ".anyaudio" / "ears" / "sources" / "歌-fail" / "听写" / "v1-bad"
        result = ears_worker.run(self.job(out_dir, adapter=self.adapter_fail))
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "TASK_FAILED")
        diag = Path(result["diagnosticsDir"])
        self.assertTrue(diag.is_dir())
        self.assertEqual(diag.parent, self.ws / ".anyaudio" / "ears" / "temp")
        self.assertIn(str(diag), result["error"])
        self.assertTrue((diag / "zh_engine.log").is_file())
        self.assertTrue((diag / "zh_result.json").is_file())
        self.assertTrue((diag / "funasr_request.json").is_file())
        self.assertTrue((diag / "words16k.wav").is_file())
        for name in ZH_FILES:
            self.assertFalse((out_dir / name).exists())

    def test_legacy_flat_and_explicit_custom_dirs_unchanged(self):
        legacy_flat = self.ws / ".anyaudio" / "ears" / "song-1700000000"
        custom = self.ws / "manual-out"
        outside = self.root / "外部工作区" / ".anyaudio" / "other" / "sources" / "v1"
        for target in (legacy_flat, custom, outside):
            result = ears_worker.run(self.job(target))
            self.assertTrue(result["ok"], result)
            self.assertTrue((target / "zh_result.json").is_file())
            self.assertTrue((target / "words16k.wav").is_file())
        self.assertEqual(self.temp_runs(), [])

    def test_outside_new_layout_timeout_leaves_legacy_untouched(self):
        out_dir = self.ws / "custom-timeout"
        orig_run = ears_worker.subprocess.run

        def fake_timeout(cmd, **kwargs):
            raise ears_worker.subprocess.TimeoutExpired(cmd, 1800)

        ears_worker.subprocess.run = fake_timeout
        try:
            result = ears_worker.run(self.job(out_dir))
        finally:
            ears_worker.subprocess.run = orig_run
        self.assertFalse(result["ok"])
        self.assertNotIn("diagnosticsDir", result)
        self.assertIsNone(ears_worker._new_layout_ears_root(str(self.ws / ".anyaudio" / "ears" / "sources")))
        self.assertIsNone(ears_worker._new_layout_ears_root(str(self.ws / ".anyaudio" / "ears" / "sources" / "a")))
        self.assertIsNotNone(ears_worker._new_layout_ears_root(str(self.ws / ".anyaudio" / "ears" / "sources" / "a" / "v1")))
        self.assertIsNotNone(ears_worker._new_layout_ears_root(str(self.ws / ".anyaudio" / "ears" / "temp" / "run1")))

    def test_new_layout_timeout_keeps_scratch(self):
        orig_run = ears_worker.subprocess.run

        def fake_timeout(cmd, **kwargs):
            raise ears_worker.subprocess.TimeoutExpired(cmd, 1800)

        ears_worker.subprocess.run = fake_timeout
        out_dir = self.ws / ".anyaudio" / "ears" / "temp" / "job-timeout"
        try:
            result = ears_worker.run(self.job(out_dir))
        finally:
            ears_worker.subprocess.run = orig_run
        self.assertFalse(result["ok"])
        diag = Path(result["diagnosticsDir"])
        self.assertTrue(diag.is_dir())
        self.assertIn("超时", result["error"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
