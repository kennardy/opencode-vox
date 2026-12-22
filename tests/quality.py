"""Парное сравнение настроек на синтезе macOS и фрагменте тестовой выборки FLEURS."""
import itertools
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import wave

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "target/release/opencode-tinyasr"
PHRASES = [
    "Проверь настройки проекта и запусти тесты.",
    "Как работает поиск по названию файла?",
    "При переключении между чатами сохраняй черновик сообщения.",
    "Если запись пустая, покажи предупреждение и ничего не отправляй.",
    "Добавь поддержку TypeScript и проверь запросы к API.",
    "Напиши тест для приложения на Python.",
    "Установи плагин для OpenCode и настрой микрофон.",
    "Проверь сборку проекта на Rust и обнови README.",
    "Измени компонент React и добавь обработку ошибок.",
    "Покажи пример использования FastAPI и PostgreSQL.",
    "Проверь статус в Git и создай новую ветку.",
    "Исправь ошибку при загрузке файла JSON.",
    "Добавь в проект Docker и настрой Redis.",
    "Сравни производительность Node и Python.",
]
TERMS = sorted(set(re.findall("[A-Za-z]+", " ".join(PHRASES))))


def tokens(text):
    return re.findall(r"[a-zа-я0-9]+", text.lower().replace("ё", "е"))


def distance(a, b):
    row = list(range(len(b) + 1))
    for x in a:
        prev, row = row, [row[0] + 1]
        for j, y in enumerate(b):
            row.append(min(prev[j+1] + 1, row[j] + 1, prev[j] + (x != y)))
    return row[-1]


def samples(folder):
    with tempfile.TemporaryDirectory() as tmp:
        for i, text in enumerate(PHRASES):
            path = str(Path(tmp) / f"{i}.wav")
            subprocess.run(["say", "-v", "Milena", "--file-format=WAVE",
                            "--data-format=LEI16@16000", "-o", path, text], check=True)
            with wave.open(path) as wav:
                yield "say", text, wav.readframes(wav.getnframes())
    if folder is None:
        return
    refs = {}
    for line in (folder / "fleurs.tsv").read_text().splitlines():
        _, name, text, *_ = line.split("\t")
        refs[name] = text
    with tarfile.open(folder / "fleurs.part", "r|gz") as archive:
        for entry in itertools.islice((e for e in archive if e.isfile()), 12):
            audio = archive.extractfile(entry).read()
            pcm = subprocess.check_output(["ffmpeg", "-loglevel", "error", "-i", "pipe:0",
                                           "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], input=audio)
            yield "FLEURS", refs[Path(entry.name).name], pcm


def compare(folder):
    data = list(samples(folder))
    results = []
    for lang, beam, dictionary in itertools.product(["ru", "ru,en"], ["4", "8"], [False, True]):
        errors = {}
        hits = total = 0
        texts = []
        for group, ref, pcm in data:
            env = dict(os.environ, TINYASR_TERMS="\n".join(TERMS) if dictionary else "")
            text = subprocess.check_output([BIN, lang, beam], env=env, input=pcm).decode().strip()
            texts.append(text)
            gold, guess = tokens(ref), tokens(text)
            score = errors.setdefault(group, [0, 0])
            score[0] += distance(gold, guess)
            score[1] += len(gold)
            if group == "say":
                for word in re.findall("[A-Za-z]+", ref):
                    hits += int(word.lower() in guess)
                    total += 1
        record = dict(language=lang, beam=beam, dictionary=dictionary,
                      errors=errors, terms=[hits, total])
        print(record, flush=True)
        results.append(dict(record, texts=texts))
    if folder:
        (folder / "results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    compare(Path(sys.argv[1]) if len(sys.argv) > 1 else None)
