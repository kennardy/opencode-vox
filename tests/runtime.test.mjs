import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { runtime } from "../gui/runtime.ts"

const execute = promisify(execFile)

async function setup(t, download) {
  const folder = await mkdtemp(join(tmpdir(), "TinyASR тест "))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const calls = []
  const model = runtime({
    App: {
      PluginDataDir: () => folder,
      async WriteDataFileAsync(file, bytes) {
        await writeFile(join(folder, file), bytes)
        return { ok: true }
      },
      DeleteDataFileAsync: file => rm(join(folder, file)),
    },
    Process: {
      async RunAsync({ program, args }) {
        calls.push(program)
        try {
          return { ok: true, ...await execute(program, args) }
        } catch {
          return { ok: false }
        }
      },
    },
    Http: { FetchAsync: download },
    Toast: { Info() {} },
  })
  return { model, calls }
}

test("после ошибки сети повторная загрузка проверяет SHA-256 до выдачи прав", async t => {
  let count = 0
  const { model, calls } = await setup(t, async () => {
    if (++count === 1) return { ok: false, status: 503 }
    return { ok: true, bytes: new Uint8Array(42651328) }
  })
  await assert.rejects(model.prepare(), /GitHub/)
  await assert.rejects(model.prepare(), /SHA-256/)
  await assert.rejects(readFile(model.program), { code: "ENOENT" })
  assert.equal(calls.includes("/bin/chmod"), false)
})

// Файл опубликованной сборки отличается от произвольной локальной сборки.
test("релиз загружается один раз, запускается и повторно работает офлайн",
  { skip: !process.env.TINYASR_RELEASE }, async t => {
    let count = 0
    const { model } = await setup(t, async ({ url }) => {
      count++
      if (process.env.TINYASR_RELEASE === "github") {
        const response = await fetch(url)
        return { ok: response.ok, bytes: new Uint8Array(await response.arrayBuffer()) }
      }
      return { ok: true, bytes: await readFile(process.env.TINYASR_RELEASE) }
    })
    await Promise.all([model.prepare(), model.prepare()])
    await model.prepare()
    assert.equal(count, 1)
    const terms = Array.from({ length: 64 }, (_, i) => `VoxTerm${i}`).join("\n")
    const child = execute(model.program, ["ru", "4", "--replay"], {
      env: { ...process.env, TINYASR_TERMS: terms },
    })
    child.child.stdin.end(Buffer.alloc(32000))
    assert.match((await child).stdout, /processing:\nfinal:\n$/)
  })
