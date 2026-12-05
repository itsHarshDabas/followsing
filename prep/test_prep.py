"""Run with:  python -m unittest discover -s prep"""

import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lrc  # noqa: E402
import prep  # noqa: E402


class LrcTests(unittest.TestCase):
    def test_basic_multi_stamp_offset_and_breaks(self):
        doc = lrc.parse_lrc(
            "﻿[ti:Song]\n[offset:+500]\n"
            "[00:10.00][00:40.00]Chorus line\n"
            "[00:20.5]Verse line here\n"
            "[00:25.00]\n"
        )
        self.assertEqual(doc.meta["ti"], "Song")
        self.assertEqual([l.text for l in doc.lines], ["Chorus line", "Verse line here", "Chorus line"])
        self.assertAlmostEqual(doc.lines[0].start, 9.5)
        # verse ends at the empty-line break, not 9s later
        self.assertAlmostEqual(doc.lines[1].end, 24.5)
        # first chorus is capped instead of lasting until 20s
        self.assertLess(doc.lines[0].end, 20.0)

    def test_enhanced_word_stamps(self):
        doc = lrc.parse_lrc("[00:01.00]<00:01.00>arz <00:01.50>kiya <00:02.25>hai <00:03.00>\n")
        words = doc.lines[0].words
        self.assertEqual([w.text for w in words], ["arz", "kiya", "hai"])
        self.assertEqual([(w.start, w.end) for w in words], [(1.0, 1.5), (1.5, 2.25), (2.25, 3.0)])
        self.assertEqual(doc.lines[0].source, "enhanced")

    def test_three_digit_ms_and_colon_fraction(self):
        doc = lrc.parse_lrc("[01:02.345]a\n[01:03:50]b\n")
        self.assertAlmostEqual(doc.lines[0].start, 62.345)
        self.assertAlmostEqual(doc.lines[1].start, 63.5)

    def test_detect_script(self):
        self.assertEqual(lrc.detect_script("अर्ज़ किया है"), "devanagari")
        self.assertEqual(lrc.detect_script("عرض کیا ہے"), "arabic")
        self.assertEqual(lrc.detect_script("arz kiya hai"), "latin")

    def test_fill_missing_interpolates(self):
        ws = [lrc.Word("a", 1.0, 1.2), lrc.Word("bb"), lrc.Word("c", 2.0, 2.2)]
        lrc.fill_missing(ws, 1.0, 3.0)
        self.assertAlmostEqual(ws[1].start, 1.2)
        self.assertAlmostEqual(ws[1].end, 2.0)


class AlignTests(unittest.TestCase):
    def setUp(self):
        # Stand-in for whisperx/torch so the alignment glue can be tested without GPUs.
        wx = types.ModuleType("whisperx")
        wx.load_align_model = lambda language_code, device, model_name=None: ("m", {"language": language_code})
        wx.load_audio = lambda path: [0.0] * 16000 * 30

        def fake_align(segs, model, meta, audio, device, return_char_alignments=False):
            seg = segs[0]
            toks = seg["text"].split(" ")
            if "fail" in toks:
                return {"segments": [{"words": [{"word": "x"}]}]}
            step = 0.4
            base = seg["start"] + 0.5
            words = [{"word": t, "start": base + i * step, "end": base + i * step + 0.3} for i, t in enumerate(toks)]
            words[1].pop("start")  # one unaligned word, like a symbol wav2vec2 can't place
            return {"segments": [{"words": words}]}

        wx.align = fake_align
        torch = types.ModuleType("torch")
        torch.cuda = types.SimpleNamespace(is_available=lambda: False)
        sys.modules["whisperx"], sys.modules["torch"] = wx, torch

    def tearDown(self):
        sys.modules.pop("whisperx", None)
        sys.modules.pop("torch", None)

    def test_align_and_fallback(self):
        doc = lrc.parse_lrc("[00:01.00]arz kiya hai\n[00:05.00]this will fail now\n[00:09.00]\n")
        n = prep.align_whisperx(doc.lines, Path("x.wav"), "en", "auto", None)
        self.assertEqual(n, 1)
        prep.finalize(doc.lines, 30.0)
        a, b = doc.lines
        self.assertEqual(a.source, "aligned")
        self.assertAlmostEqual(a.words[0].start, 1.15)
        self.assertIsNotNone(a.words[1].start)  # interpolated
        self.assertEqual(b.source, "estimated")
        for l in doc.lines:
            for w1, w2 in zip(l.words, l.words[1:]):
                self.assertLessEqual(w1.end, w2.start + 1e-9)

    def test_language_pick(self):
        lines = lrc.parse_lrc("[00:01.00]arz kiya hai\n").lines
        self.assertEqual(prep.pick_align_language(lines, "auto"), ("en", "latin"))
        lines = lrc.parse_lrc("[00:01.00]अर्ज़ किया है\n").lines
        self.assertEqual(prep.pick_align_language(lines, "auto"), ("hi", "devanagari"))


if __name__ == "__main__":
    unittest.main()
