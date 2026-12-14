# -*- coding: utf-8 -*-
"""Isolated parity check against the accepted four-song baseline.

The baseline (research `experiments/ears-20261213/next`, commit 75025fb) is the
only oracle here. This suite feeds its own cache — the raw note grid, the word
times and the f0 curve — into this engine and compares note by note:

  * phrases                      30 / 36 / 20 / 24
  * the raw pass (review=False)  identical to the baseline's automatic score,
                                 273 / 430 / 91 / 312 notes, all four fields;
  * the review pass (review=True) geometry untouched and every phrase starting
                                 on a lyric — the general rule the port owns;
  * the lyric differences that   the baseline's per-song listening corrections,
    remain                       counted below. They are listening data, not
                                 algorithm, and are deliberately not in the
                                 engine;
  * the archived accepted score  Moon River merges exactly one note (91 -> 90),
                                 which is that per-song correction again.

The baseline is found through `EARS_NEXT_DIR`, else the known local checkout.
Without it the suite reports a skip: a missing research tree is an install
state, not a broken algorithm. Nothing here writes into the research tree.
"""

from __future__ import annotations

import json
import os
import sys
import traceback

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")
if ENGINE not in sys.path:
    sys.path.insert(0, ENGINE)

import ears_score  # noqa: E402

SONGS = [
    {"key": "danyuan", "lang": "zh", "phrases": 30, "auto": 273,
     "corrections": 22, "archive": 273},
    {"key": "say", "lang": "en", "phrases": 36, "auto": 430,
     "corrections": 0, "archive": 430},
    {"key": "moon", "lang": "en", "phrases": 20, "auto": 91,
     "corrections": 8, "archive": 90, "merged": True},
    {"key": "clock", "lang": "zh", "phrases": 24, "auto": 312,
     "corrections": 12, "archive": 312},
]

results = []


def add(name, fn):
    try:
        results.append({"name": name, "ok": True, **(fn() or {})})
    except Exception as error:  # noqa: BLE001 - the report needs the reason
        results.append({"name": name, "ok": False,
                        "error": f"{type(error).__name__}: {error}",
                        "trace": traceback.format_exc()[-800:]})


def baseline_dir():
    candidates = [os.environ.get("EARS_NEXT_DIR"),
                  os.path.join("D:" + os.sep, "AnyAudio研究", "vocal2midi-poc",
                               "experiments", "ears-20261213", "next")]
    for path in candidates:
        if not path:
            continue
        if os.path.isfile(os.path.join(path, "auto_phrase", "local_fit.py")) \
                and os.path.isfile(os.path.join(path, "full_base", "build_full.py")):
            return path
    return None


def read(path):
    with open(path, encoding="utf8") as handle:
        return json.load(handle)


def geometry(four):
    return [(round(note[0], 6), round(note[1], 6), int(round(float(note[2])))) for note in four]


def same_four(left, right):
    """Worst difference between two four-field note lists, or None when equal."""
    if len(left) != len(right):
        return f"{len(left)} notes against {len(right)}"
    worst = 0.0
    for index, (a, b) in enumerate(zip(left, right)):
        if int(round(float(a[2]))) != int(round(float(b[2]))) or a[3] != b[3]:
            return f"note {index}: {a} against {b}"
        worst = max(worst, abs(a[0] - b[0]), abs(a[1] - b[1]))
        if worst > 1e-9:
            return f"note {index}: {a} against {b}"
    return None


def merged(four, index):
    """The baseline's per-song merge: the short leading note folds into the next."""
    head, nxt = four[index], four[index + 1]
    return four[:index] + [[head[0], round(head[1] + nxt[1], 6), head[2], head[3]]] + four[index + 2:]


def merge_candidates(four, reference):
    """Indices where folding two adjacent notes reproduces the reference exactly."""
    found = []
    for index in range(len(four) - 1):
        head, nxt = four[index], four[index + 1]
        if abs(float(head[2]) - float(nxt[2])) > 1e-9 or head[1] >= 0.08:
            continue
        if abs(head[0] + head[1] - nxt[0]) > 1e-6:
            continue
        if geometry(merged(four, index)) == geometry(reference):
            found.append(index)
    return found


def measure(next_dir, local_fit, build_full, song):
    key = song["key"]
    title = local_fit.NAMES[key]
    phrases, curve = local_fit.produce(key)
    run = os.path.join(next_dir, "run", title)
    raw = read(os.path.join(run, "notes.json"))
    units = [unit for phrase in phrases for unit in phrase["units"]]

    def baseline(review):
        build_full.REVIEW = review
        try:
            four = []
            for index, phrase in enumerate(phrases):
                four.extend([list(note) for note in build_full.repair(phrase, curve, key, index)[0]])
            return four
        finally:
            build_full.REVIEW = False

    automatic = baseline(False)
    reviewed = baseline(True)
    raw_four, _raw_review, raw_report = ears_score.build(
        raw["notes"], units, curve, raw["song_dur"], song["lang"], review=False)
    review_four, review_rows, review_report = ears_score.build(
        raw["notes"], units, curve, raw["song_dur"], song["lang"], review=True)
    archive = read(os.path.join(next_dir, "full_base", "out", key, "score.json"))
    return {"key": key, "phrases": phrases, "automatic": automatic, "reviewed": reviewed,
            "raw": raw_four, "review": review_four, "rows": review_rows,
            "raw_report": raw_report, "report": review_report,
            "archive": [[note["start"], note["dur"], note["midi"], note["lyric"]]
                        for note in archive["notes"]],
            "archive_phrases": archive["meta"]["phrases"]}


def main():
    next_dir = baseline_dir()
    if not next_dir:
        print(json.dumps({
            "checks": 1, "failed": 0,
            "results": [{"name": "skip ears parity: the accepted baseline is not here",
                         "ok": True,
                         "note": "set EARS_NEXT_DIR to experiments/ears-20261213/next"}],
        }, ensure_ascii=False))
        return 0

    for sub in ("auto_phrase", "phrase_voice", "full_base"):
        sys.path.insert(0, os.path.join(next_dir, sub))
    try:
        import local_fit  # noqa: E402 - the baseline's own grouping and fit
        import build_full  # noqa: E402 - the baseline's own repair and review
    except Exception as error:  # noqa: BLE001 - a missing dependency is a skip
        print(json.dumps({
            "checks": 1, "failed": 0,
            "results": [{"name": "skip ears parity: the baseline cannot be imported",
                         "ok": True, "note": f"{type(error).__name__}: {error}"}],
        }, ensure_ascii=False))
        return 0

    loaded = {}
    for song in SONGS:
        loaded[song["key"]] = measure(next_dir, local_fit, build_full, song)

    for song in SONGS:
        key = song["key"]
        data = loaded[key]

        def phrase_check(key=key, song=song, data=data):
            if not data["report"]["phrases"] == data["raw_report"]["phrases"] == song["phrases"]:
                raise AssertionError(
                    f"phrases: engine {data['report']['phrases']}, baseline "
                    f"{len(data['phrases'])}, accepted {song['phrases']}")
            wrong = same_four(data["raw"], data["automatic"])
            if wrong:
                raise AssertionError(f"the raw pass is not the baseline's score: {wrong}")
            return {"measure": {"phrases": data["report"]["phrases"],
                                "raw_notes": len(data["raw"])}}

        add(f"{key}: {song['phrases']} phrases and a raw pass identical note for note",
            phrase_check)

        def review_check(key=key, data=data):
            if geometry(data["review"]) != geometry(data["automatic"]):
                raise AssertionError("the review pass moved a note's onset or pitch")
            empty = [row["index"] for row in data["rows"] if row["no_initial_lyric"]]
            if empty:
                raise AssertionError(f"phrases still start on an empty lyric: {empty}")
            return {"measure": {"review_notes": len(data["review"])}}

        add(f"{key}: the review pass keeps the geometry and starts every phrase on a lyric",
            review_check)

        def correction_check(song=song, data=data):
            four, reference = data["review"], data["reviewed"]
            index = None
            if song.get("merged"):
                found = merge_candidates(four, reference)
                if len(found) != 1:
                    raise AssertionError(
                        f"expected exactly one merged onset in the reviewed baseline, "
                        f"found {found} for {len(four)} notes against {len(reference)}")
                index = found[0]
                four = merged(four, index)
            elif len(four) != len(reference):
                raise AssertionError(f"{len(four)} notes against {len(reference)}")
            diffs = [(i, four[i][3], reference[i][3])
                     for i in range(len(reference)) if four[i][3] != reference[i][3]]
            if len(diffs) != song["corrections"]:
                raise AssertionError(
                    f"{len(diffs)} lyric differences, the baseline's per-song listening "
                    f"corrections are {song['corrections']}: {diffs[:8]}")
            return {"measure": {"listening_corrections": len(diffs),
                                "merged_at": index}}

        add(f"{key}: the only lyric changes left are the {song['corrections']} "
            f"per-song listening corrections", correction_check)

        if song.get("merged"):
            def merge_check(song=song, data=data):
                found = merge_candidates(data["review"], data["reviewed"])
                if len(found) != 1:
                    raise AssertionError(f"one merged onset expected, found {found}")
                index = found[0]
                if len(data["review"]) != song["auto"] or len(data["reviewed"]) != song["archive"]:
                    raise AssertionError(
                        f"the engine must keep {song['auto']} notes where the accepted "
                        f"score has {song['archive']}: {len(data['review'])} / "
                        f"{len(data['reviewed'])}")
                folded = merged(data["review"], index)[index]
                archived = data["archive"][index]
                if geometry([folded]) != geometry([archived]):
                    raise AssertionError(f"merged {folded} but the archive has {archived}")
                return {"measure": {"merge_index": index,
                                    "merged": [round(v, 3) if isinstance(v, float) else v
                                               for v in folded]}}

            add("moon: the one merged note is the per-song correction, not the engine",
                merge_check)

    def archive_check():
        rows = []
        for song in SONGS:
            data = loaded[song["key"]]
            if len(data["archive"]) != song["archive"]:
                raise AssertionError(f"{song['key']}: {len(data['archive'])} archived notes, "
                                     f"expected {song['archive']}")
            if data["archive_phrases"] != song["phrases"]:
                raise AssertionError(f"{song['key']}: {data['archive_phrases']} archived "
                                     f"phrases, expected {song['phrases']}")
            rows.append({"key": song["key"], "phrases": song["phrases"],
                         "raw": len(data["raw"]), "review": len(data["review"]),
                         "archive": len(data["archive"])})
        return {"measure": rows}

    add("the archived accepted score still reads 273/430/90/312 over 30/36/20/24",
        archive_check)

    failures = [item for item in results if not item["ok"]]
    print(json.dumps({"checks": len(results), "failed": len(failures), "results": results},
                     ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
