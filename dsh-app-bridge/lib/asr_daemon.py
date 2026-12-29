# -*- coding: utf-8 -*-
"""asr_daemon.py —— 常驻的语音识别进程

模型只加载一次。之后每读一行（音频文件路径），回一行 JSON。

    <路径>\n  →  {"ok": true, "text": "..."}\n

开头会先打一行 {"ready": true}，插件靠它判断能不能发活。
"""
import json
import os
import sys


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass

    # faster_whisper 1.2.1 会传 metadata_errors 给 av.open，这版 PyAV 不认
    try:
        import av

        if not getattr(av, "_dsh_patched", False):
            _原open = av.open

            def _兼容open(*a, **kw):
                kw.pop("metadata_errors", None)
                return _原open(*a, **kw)

            av.open = _兼容open
            av._dsh_patched = True
    except Exception:
        pass

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        print(json.dumps({"ready": False, "error": "没装 faster-whisper：%s" % exc}, ensure_ascii=False), flush=True)
        return 3

    模型名 = os.environ.get("DSH_ASR_MODEL") or "small"
    try:
        m = WhisperModel(模型名, device="cpu", compute_type="int8")
    except Exception as exc:
        print(json.dumps({"ready": False, "error": "模型加载失败：%s" % exc}, ensure_ascii=False), flush=True)
        return 4

    print(json.dumps({"ready": True, "model": 模型名}), flush=True)

    for line in sys.stdin:
        路径 = line.strip()
        if not 路径:
            continue
        if 路径 == "__quit__":
            break
        if not os.path.exists(路径):
            print(json.dumps({"ok": False, "error": "文件不存在"}, ensure_ascii=False), flush=True)
            continue
        try:
            segs, info = m.transcribe(
                路径,
                language="zh",
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
                initial_prompt="以下是简体中文普通话。",
            )
            文 = "".join(s.text for s in segs).strip()
            print(json.dumps({"ok": True, "text": 文}, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
