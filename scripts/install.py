"""Устанавливает локальный GUI-плагин и отдельную программу с моделями."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from fetch import ROOT, prepare_all

NAME = "opencode-tinyasr"
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
PLUGIN = CONFIG / "opencode/plugins" / NAME
RUNTIME = Path.home() / ".local/lib" / NAME
BINARY = RUNTIME / NAME


def install():
    if PLUGIN.is_symlink() or RUNTIME.is_symlink():
        raise SystemExit("Каталог установки является символической ссылкой.")
    if PLUGIN.exists() and not (PLUGIN / "plugin.toml").read_text().startswith(f'id = "{NAME}"'):
        raise SystemExit("Каталог плагина уже занят.")
    if BINARY.exists() and not (RUNTIME / "tinyasr.lock.json").exists():
        raise SystemExit("Путь к программе уже занят.")
    prepare_all()
    subprocess.run(["cargo", "fetch", "--locked"], cwd=ROOT, check=True)
    subprocess.run(["cargo", "build", "--release", "--locked", "--offline"], cwd=ROOT, check=True)
    built = ROOT / "target/release" / NAME
    silence = subprocess.run([built, "ru", "4"], input=bytes(32000), stdout=subprocess.PIPE, check=True)
    if silence.stdout.strip():
        raise SystemExit("Проверка распознавания тишины не пройдена.")
    RUNTIME.mkdir(mode=0o700, parents=True, exist_ok=True)
    PLUGIN.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=RUNTIME) as tmp:
        for source in [built, ROOT / "vendor/tinyasr/LICENSE", ROOT / "tinyasr.lock.json", ROOT / "THIRD_PARTY.md"]:
            staged = Path(tmp) / source.name
            shutil.copy2(source, staged)
            staged.replace(RUNTIME / source.name)
    with tempfile.TemporaryDirectory(dir=PLUGIN.parent.parent) as tmp:
        staged = Path(tmp) / NAME
        shutil.copytree(ROOT / "gui", staged)
        # При локальной сборке загрузчик релиза и доступ к сети не нужны.
        (staged / "runtime.ts").write_text(
            'export function runtime() { return { termLimit: 64, program: ' + json.dumps(str(BINARY)) + ' } }\n'
        )
        manifest = staged / "plugin.toml"
        manifest.write_text(manifest.read_text().replace(', "network"', ''))
        if PLUGIN.exists():
            backup = Path(tmp) / "previous"
            PLUGIN.rename(backup)
            try:
                staged.rename(PLUGIN)
            except OSError:
                backup.rename(PLUGIN)
                raise
        else:
            staged.rename(PLUGIN)
    print("Плагин:", PLUGIN)
    print("Распознаватель:", BINARY)


if __name__ == "__main__":
    install()
