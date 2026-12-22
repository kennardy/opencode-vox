"""Проверка обновлений и сравнение двух проходов на одинаковом PCM16."""
import base64
import os
import subprocess
import sys
from pathlib import Path
from quality import BIN, TERMS, samples


def verify(folder):
    env = dict(os.environ, TINYASR_TERMS="\n".join(TERMS))
    recordings = list(samples(folder))
    long_audio = bytes(32000).join([sample[2] for sample in recordings[:4]] * 3)
    recordings.extend([("long", "", long_audio), ("silence", "", bytes(64000))])
    changes = 0
    for group, _, audio in recordings:
        args = [BIN, "ru", "4"]
        def run(mode, data):
            return subprocess.check_output([*args, mode], input=data, env=env, timeout=90).decode().strip()
        lines = run("--replay", audio).split("\n")
        assert lines[0] == "ready:" and "processing:" in lines
        assert len([s for s in lines if s.startswith("final:")]) == 1
        text = lines[-1].removeprefix("final:").replace("\u2028", "\n")
        assert text == run("--base64", base64.b64encode(audio))
        if group == "silence":
            assert not text
            continue
        previews = [s[8:] for s in lines[:lines.index("processing:")] if s.startswith("preview:")]
        assert len(set(previews)) > 1 and text
        changes += sum(not b.startswith(a) for a, b in zip(previews, previews[1:]))
    assert changes > 0
    print(f"Совпадений финала: {len(recordings)}/{len(recordings)}. Уточнений раннего текста: {changes}.")


if __name__ == "__main__":
    verify(Path(sys.argv[1]) if len(sys.argv) > 1 else None)
