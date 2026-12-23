# -*- coding: utf-8 -*-
"""Separation provenance: what makes a retry reuse the vocal it already separated.

A job folder is the retry boundary. The run that separates writes
`separation.json` before transcription starts, so a crash in a later stage leaves
a record that can be checked instead of guessed: the input's content fingerprint,
the model and number of passes, and the vocal's own fingerprint. A later run in
the same folder reuses that vocal only while all of it still holds. A changed
input, a damaged vocal or another pass count is reported and refused, never
quietly replaced by the original mix — analysing the mix is exactly what turned
an interlude into false notes.

Job folders separated before this record existed are adopted once: `stems/info.json`
already carries the vocal's digest, and the source's name plus its mtime order
tie the pair together. The adopted record is then as strict as a fresh one.

A transcript is bound the same way: `words.meta.json` names the signal it was
heard from, so a score can refuse words that describe another audio.

Only the standard library and the shared JSON helpers: this is a decision about
files, not about audio.
"""

from __future__ import annotations

import hashlib
import json
import os
import time

from ears_common import SR

KIND = "anyaudio-ears-separation"
VERSION = 1
WORDS_KIND = "anyaudio-ears-words"
CHUNK = 1 << 20
# Filesystem mtimes are coarse (FAT: 2 s), so a source within this window of the
# vocal is still "not modified after separation".
MTIME_TOLERANCE = 2.0


def file_identity(path):
    """Content identity: size and sha256 of the bytes actually on disk."""
    digest = hashlib.sha256()
    size = 0
    try:
        with open(path, "rb") as handle:
            for block in iter(lambda: handle.read(CHUNK), b""):
                digest.update(block)
                size += len(block)
    except OSError as error:
        raise ValueError(f"could not read {path}: {error}") from error
    return {"path": os.path.abspath(path), "size": size, "sha256": digest.hexdigest()}


def same_content(left, right):
    return bool(left and right
                and left.get("size") == right.get("size")
                and left.get("sha256") == right.get("sha256"))


def manifest_path(out_dir):
    return os.path.join(out_dir, "separation.json")


def stems_dir(out_dir):
    return os.path.join(out_dir, "stems")


def words_meta_path(out_dir):
    return os.path.join(out_dir, "words.meta.json")


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def _atomic_json(path, document):
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    temp = f"{path}.tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(document, handle, ensure_ascii=False, indent=1)
        handle.write("\n")
    os.replace(temp, path)


def _decision(ok, reason, detail=None, **extra):
    payload = {"ok": ok, "reason": reason, "detail": detail or REASON_TEXT.get(reason, reason)}
    payload.update(extra)
    return payload


REASON_TEXT = {
    "no-separation": "this job folder has no separated vocal, so the original mix is the signal",
    "record-unreadable": "the separation record in this job folder is unreadable",
    "record-outdated": "the separation record was written by another ears version",
    "input-changed": "the audio in this job folder is not the file that was separated",
    "vocal-missing": "the recorded vocal stem is gone",
    "vocal-corrupt": "the vocal stem no longer matches its recorded fingerprint",
    "model-changed": "the separation model differs from the one that made this vocal",
    "model-missing": "the separation model is not installed, so a new separation cannot run",
    "no-model-record": "the separation record names no model",
    "params-changed": "the requested pass count differs from the recorded separation",
    "unverified-stems": "stems exist but no record can verify them",
    "source-modified-after-separation": "the source file changed after its vocal was separated",
    "no-words": "this job folder has no transcript",
    "words-for-another-signal": "the transcript describes a different signal",
    "words-unreadable": "the transcript cannot be read",
}


def _stems_from_info(info):
    return {
        "frames": int(info.get("frames") or 0),
        "rate": int(info.get("rate") or SR),
        "peak": info.get("peak"),
        "passes": int(info.get("passes") or 0),
    }


def _manifest(source, model_path, info, vocal, backing, triple=False, adopted=None):
    passes = int(info.get("passes") or (3 if triple else 1))
    vocal_id = file_identity(vocal)
    model = file_identity(model_path) if model_path and os.path.isfile(model_path) else None
    document = {
        "kind": KIND,
        "version": VERSION,
        "createdAt": round(time.time(), 3),
        "createdAtText": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "input": {**file_identity(source), "name": os.path.basename(source)},
        "separation": {
            "model": ({**model, "name": os.path.basename(model_path)} if model else None),
            "passes": passes,
            "rate": int(info.get("rate") or SR),
        },
        "vocal": {**vocal_id, "name": "vocal.wav",
                  "frames": int(info.get("frames") or 0), "peak": info.get("peak")},
        "backing": ({**file_identity(backing), "name": "backing.wav"}
                    if backing and os.path.isfile(backing) else None),
        "adopted": adopted,
    }
    return document


def write_manifest(out_dir, source, model_path, info, vocal, backing=None, triple=False):
    """Record a fresh separation immediately, before any later stage can fail."""
    document = _manifest(source, model_path, info, vocal, backing, triple)
    _atomic_json(manifest_path(out_dir), document)
    return document


def adopt_manifest(out_dir, source, model_path, info, vocal, backing=None):
    """Upgrade an older job folder once, saying that the source fingerprint was
    taken now rather than at separation time."""
    document = _manifest(source, model_path, info, vocal, backing, adopted={
        "from": "stems/info.json",
        "note": "separation predates the record; source fingerprint recorded at adoption",
    })
    _atomic_json(manifest_path(out_dir), document)
    return document


def read_manifest(out_dir):
    path = manifest_path(out_dir)
    if not os.path.isfile(path):
        return None, "no-separation"
    document = _read_json(path)
    if not isinstance(document, dict) or document.get("kind") != KIND:
        return None, "record-unreadable"
    if int(document.get("version") or 0) != VERSION:
        return document, "record-outdated"
    return document, None


def verify(out_dir, source, model_path=None, triple=None, need_stems=False):
    """Can this job folder's vocal be analysed instead of the original mix?

    `need_stems=True` is an explicit separation request: the model, its passes and
    the backing stem must match too, because the caller is asking for that exact
    product. An analysis retry only needs the input and the vocal to still be the
    same bytes; it records a changed model but does not void an existing vocal.
    """
    if not os.path.isfile(source):
        return _decision(False, "input-changed", "the input audio is not there")
    document, problem = read_manifest(out_dir)
    if problem == "record-unreadable":
        return _decision(False, problem)
    if problem == "record-outdated":
        return _decision(False, problem)
    if document is not None:
        return _verify_record(out_dir, source, document, model_path, triple, need_stems)
    return _verify_legacy(out_dir, source, need_stems)


def _verify_record(out_dir, source, document, model_path, triple, need_stems):
    recorded = document.get("input") or {}
    try:
        current_size = os.path.getsize(source)
    except OSError:
        return _decision(False, "input-changed", "the input audio is not readable")
    if current_size != recorded.get("size"):
        return _decision(False, "input-changed",
                         f"the input is {current_size} bytes; {recorded.get('size')} bytes were separated")
    current = file_identity(source)
    if current["sha256"] != recorded.get("sha256"):
        return _decision(False, "input-changed")
    vocal = os.path.join(stems_dir(out_dir), "vocal.wav")
    if not os.path.isfile(vocal):
        return _decision(False, "vocal-missing")
    vocal_id = file_identity(vocal)
    if not same_content(vocal_id, document.get("vocal")):
        return _decision(False, "vocal-corrupt")
    separation = document.get("separation") or {}
    passes = int(separation.get("passes") or 0)
    if passes not in (1, 3):
        return _decision(False, "record-unreadable", "the record names no usable pass count")
    model = separation.get("model")
    model_changed = None
    if need_stems:
        if triple is not None and passes != (3 if triple else 1):
            return _decision(False, "params-changed",
                             f"the record is a {passes}-pass separation; {3 if triple else 1} were requested")
        if not model:
            return _decision(False, "no-model-record")
        if not model_path or not os.path.isfile(model_path):
            return _decision(False, "model-missing")
        if not same_content(file_identity(model_path), model):
            return _decision(False, "model-changed")
    elif model and model_path and os.path.isfile(model_path):
        model_changed = not same_content(file_identity(model_path), model)
    backing = document.get("backing")
    if need_stems and backing:
        backing_path = os.path.join(stems_dir(out_dir), "backing.wav")
        if not os.path.isfile(backing_path):
            return _decision(False, "vocal-missing", "the recorded backing stem is gone")
        if not same_content(file_identity(backing_path), backing):
            return _decision(False, "vocal-corrupt", "the backing stem no longer matches its record")
    vocal_record = document.get("vocal") or {}
    stems = {"frames": int(vocal_record.get("frames") or 0),
             "rate": int(separation.get("rate") or SR),
             "peak": vocal_record.get("peak"), "passes": passes}
    return _decision(
        True, "verified",
        origin="manifest", manifest=document, vocal=vocal, vocalIdentity=vocal_id,
        input=recorded, separation=separation, stems=stems,
        modelChanged=model_changed,
    )


def _verify_legacy(out_dir, source, need_stems):
    info_path = os.path.join(stems_dir(out_dir), "info.json")
    vocal = os.path.join(stems_dir(out_dir), "vocal.wav")
    if not os.path.isfile(info_path) and not os.path.isfile(vocal):
        return _decision(False, "no-separation")
    if not need_stems and not os.path.isfile(vocal):
        return _decision(False, "vocal-missing")
    if need_stems:
        # An explicit separation with no record cannot be claimed to match the
        # installed model, and separating again is cheap next to a wrong source.
        return _decision(False, "no-model-record",
                         "this job folder predates the separation record; separating again is required")
    info = _read_json(info_path) if os.path.isfile(info_path) else None
    if not isinstance(info, dict):
        return _decision(False, "unverified-stems")
    stems = _stems_from_info(info)
    if stems["frames"] <= 0 or stems["rate"] != SR or stems["passes"] not in (1, 3):
        return _decision(False, "unverified-stems")
    recorded = str(info.get("vocal_sha256") or "")
    if len(recorded) != 64:
        return _decision(False, "unverified-stems")
    vocal_id = file_identity(vocal)
    if vocal_id["sha256"] != recorded:
        return _decision(False, "vocal-corrupt")
    name = os.path.basename(source)
    recorded_name = str(info.get("input") or "")
    if recorded_name and os.path.normcase(recorded_name) != os.path.normcase(name):
        return _decision(False, "input-changed")
    if os.path.getmtime(source) > os.path.getmtime(vocal) + MTIME_TOLERANCE:
        return _decision(False, "source-modified-after-separation")
    return _decision(
        True, "verified",
        origin="legacy", vocal=vocal, vocalIdentity=vocal_id, info=info, stems=stems,
        separation={"model": None, "passes": stems["passes"], "rate": stems["rate"]},
        modelChanged=None,
    )


def write_words_meta(out_dir, analysis, language, source, count):
    """Bind a transcript to the exact signal it was heard from."""
    document = {
        "kind": WORDS_KIND,
        "version": 1,
        "createdAt": round(time.time(), 3),
        "language": language,
        "count": int(count),
        "source": {"path": os.path.abspath(source), "name": os.path.basename(source),
                   "sha256": analysis.get("sourceSha256")},
        "analysis": {
            "kind": analysis.get("kind"),
            "path": os.path.abspath(analysis.get("path") or ""),
            "size": analysis.get("size"),
            "sha256": analysis.get("sha256"),
            "sourceSha256": analysis.get("sourceSha256"),
        },
    }
    _atomic_json(words_meta_path(out_dir), document)
    return document


def read_words(out_dir, analysis, words_dir=None):
    """-> (words document | None, state, detail).

    state: verified | legacy-unverified | stale | absent. A transcript without a
    record is still usable (old job folders), but it is never called verified.
    `words_dir` lets a run attach a verified transcript stored in another job
    folder without copying files; `out_dir` is still used when omitted.
    """
    source_dir = words_dir or out_dir
    words_path = os.path.join(source_dir, "words.json")
    if not os.path.isfile(words_path):
        return None, "absent", REASON_TEXT["no-words"]
    document = _read_json(words_path)
    if not isinstance(document, dict) or not isinstance(document.get("words"), list):
        return None, "stale", REASON_TEXT["words-unreadable"]
    meta_path = words_meta_path(source_dir)
    if not os.path.isfile(meta_path):
        return document, "legacy-unverified", "words.json predates the record"
    meta = _read_json(meta_path)
    recorded = (meta or {}).get("analysis") or {}
    if meta is None:
        return document, "legacy-unverified", "the transcript record is unreadable"
    recorded_path = str(recorded.get("path") or "")
    # Signal identity is content, not folder placement: the same separated
    # vocal bytes referenced from another job folder still carry these words.
    if recorded.get("sha256") and analysis.get("sha256"):
        if recorded.get("sha256") == analysis.get("sha256"):
            return document, "verified", ""
        return None, "stale", REASON_TEXT["words-for-another-signal"]
    if recorded_path and os.path.normcase(os.path.abspath(recorded_path)) != \
            os.path.normcase(os.path.abspath(analysis.get("path") or "")):
        return None, "stale", REASON_TEXT["words-for-another-signal"]
    if recorded.get("sha256") != analysis.get("sha256"):
        return None, "stale", REASON_TEXT["words-for-another-signal"]
    return document, "verified", ""
