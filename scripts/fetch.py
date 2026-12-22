"""Скачивает только Rust-библиотеку и три нужные модели из фиксированной ревизии."""
import concurrent.futures
import gzip
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
REV = "b96f6cd1c8d98f86b74098f58cad70a89b64b7c6"
LOCK = ROOT / "tinyasr.lock.json"


def download(path):
    return subprocess.check_output([
        "curl", "-fsSL", "--proto", "=https", "--retry", "3", "--max-time", "120",
        f"https://raw.githubusercontent.com/dkaraush/tinyasr/{REV}/{path}",
    ])


def prepare(item):
    path, digest = item
    model = path.startswith("models/")
    dest = ROOT / path[:-3] if model else ROOT / "vendor/tinyasr" / path
    if dest.is_file() and hashlib.sha256(dest.read_bytes()).hexdigest() == digest:
        return
    data = download(path)
    if model:
        data = gzip.decompress(data)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Не совпала контрольная сумма {path}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    temp = dest.with_suffix(dest.suffix + ".part")
    temp.write_bytes(data)
    temp.replace(dest)


def prepare_all():
    with concurrent.futures.ThreadPoolExecutor(6) as workers:
        list(workers.map(prepare, json.loads(LOCK.read_text()).items()))


if __name__ == "__main__":
    prepare_all()
