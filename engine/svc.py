"""Private JSON line endpoint for the singing process manager."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys

protocol = sys.stdout
sys.stdout = sys.stderr
sys.stdin.reconfigure(encoding="utf-8")
sys.path.insert(0, os.getcwd())


def send(**event):
    print(json.dumps(event, ensure_ascii=True), file=protocol, flush=True)


def validate(directory):
    import torch
    data = torch.load(directory / "voice.pth", map_location="cpu", weights_only=True)
    if not isinstance(data, dict) or not data.get("weight") or not data.get("config"):
        raise ValueError("需要导出的 RVC 成品声线")
    if data.get("version") != "v2" or not data.get("f0", 1):
        raise ValueError("当前支持带音高的 RVC v2 声线")
    if (directory / "voice.index").exists():
        import faiss
        import numpy as np
        # In-memory decoding avoids Windows ANSI filenames.
        idx = faiss.deserialize_index(np.fromfile(directory / "voice.index", dtype=np.uint8))
        if idx.d != 768 or idx.ntotal < 8:
            raise ValueError("索引与 RVC v2 不兼容")


def start(device):
    import torch
    if device == "cpu":
        torch.cuda.is_available = lambda: False
        torch.set_num_threads(min(8, os.cpu_count() or 1))
    elif device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("无法启用 NVIDIA 显卡，请检查驱动或切换 CPU")
    from rvc.infer.infer import VoiceConverter
    converter = VoiceConverter()
    return converter, "cuda" if torch.cuda.is_available() else "cpu"


def convert(converter, task):
    import torch
    import numpy as np
    import random
    for seed in (torch.manual_seed, np.random.seed, random.seed):
        seed(42)
    params = task["settings"]
    idx = task["index"]
    if params["retrieval"] and (not idx or not Path(idx).is_file()):
        raise ValueError("缺少配套索引，请重新导入或将检索比例设为零")
    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        converter.convert_audio(
            audio_input_path=task["input"], audio_output_path=task["out"],
            model_path=task["model"], index_path=idx, pitch=params["pitch"],
            index_rate=params["retrieval"], protect=params["protect"],
            volume_envelope=params["dynamics"], f0_method="rmvpe",
            f0_autotune=params["tune"] > 0, f0_autotune_strength=params["tune"],
            export_format="WAV", inference_engine="torch",
        )
    if "FAISS index" in log.getvalue():
        raise ValueError("声线索引读取失败，请检查配套文件")
    if not Path(task["out"]).is_file():
        raise RuntimeError(log.getvalue()[-400:] or "换声未生成音频")


def main():
    op, option = sys.argv[1:3]
    if op == "validate":
        validate(Path(option))
        return
    converter, device = start(option)
    if op == "check":
        converter.load_hubert("contentvec", None)
        return
    send(type="ready", device=device)
    for line in sys.stdin:
        task = json.loads(line)
        if task.get("op") == "shutdown":
            break
        try:
            convert(converter, task)
            send(type="result", id=task["id"], ok=True, device=device)
        except Exception as exc:
            send(type="result", id=task["id"], ok=False, error=str(exc)[:500])


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        send(type="fatal", error=str(exc)[:500])
        raise
