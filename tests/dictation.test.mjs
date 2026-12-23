import assert from "node:assert/strict"
import test from "node:test"
import { dictation, encodeAudio } from "../gui/dictation.ts"
import { capturePanel } from "../gui/panel.ts"

test("панель сохраняет положение при смене статуса, отмене и повторном запуске", async t => {
  let frames = []
  globalThis.task = { wait: () => new Promise(resolve => frames.push(resolve)) }
  t.after(() => { delete globalThis.task })
  const tick = async seconds => {
    const waiting = frames
    frames = []
    for (const next of waiting) next(seconds)
    await Promise.resolve()
  }
  let reduced = false
  const panel = capturePanel({
    GetService: () => ({ ReducedMotion: () => reduced }),
    CreateSignal: signal, Disposing: signal(),
  })
  const position = () => panel.frame().visible
  panel.update("starting")
  await tick(0.06)
  const partial = position()
  assert.ok(partial > 0 && partial < 1)
  panel.update("recording")
  assert.equal(position(), partial)
  panel.update("idle")
  assert.equal(position(), partial)
  await tick(0.04)
  const reversed = position()
  assert.ok(reversed > 0 && reversed < partial)
  panel.update("recording")
  assert.equal(position(), reversed)
  await tick(0.3)
  panel.update("processing")
  assert.equal(position(), 1)
  panel.update("idle")
  assert.equal(panel.frame().phase, "processing")
  await tick(0.2)
  assert.equal(position(), 0)
  reduced = true
  panel.update("starting")
  assert.equal(position(), 1)
  panel.update("idle")
  assert.equal(position(), 0)
  assert.equal(frames.length, 0)
})

test("передача PCM16 через текстовый stdin без потерь на границах блоков", () => {
  for (const size of [0, 1, 2, 3, 4, 6142, 6144, 6146, 32000, 320002]) {
    const data = Uint8Array.from({ length: size }, (_, i) => (i * 73) % 256)
    assert.equal(encodeAudio(data), Buffer.from(data).toString("base64"))
  }
})

function signal() {
  const listeners = new Set()
  return {
    Connect(fn) {
      listeners.add(fn)
      return { Disconnect: () => listeners.delete(fn) }
    },
    Fire(...args) { for (const fn of listeners) fn(...args) },
    Version() { return 0 },
  }
}

function setup(live = false, prepare) {
  const result = Promise.withResolvers()
  const started = Promise.withResolvers()
  const mic = {
    Level: signal(), Cancel() { mic.cancelled = true },
    StopAsync: async () => new Uint8Array([12, 19]),
  }
  const output = signal()
  const worker = {
    Output: { Connect: output.Connect, Fire: (source, line) => output.Fire(source, line + "\n") },
    chunk: data => output.Fire("stdout", data),
    Running: () => !worker.exited,
    Kill() { worker.killed = true; worker.exited = true },
    WaitAsync() { started.resolve(worker.spec.stdin); return result.promise },
  }
  const notices = []
  const events = []
  const tab = { id: "a", server: "local", active: true, kind: "session" }
  const composer = {
    draft: "План работы", range: { start: 0, stop: 4 },
    inserts: 0, delivery: "send",
    Delivery: () => composer.delivery, Picker: () => null,
    Agent: () => "build", Model: () => ({ providerId: "test", modelId: "local" }),
    SetText(text) { composer.draft = text },
    Submitted: signal(), Directory: () => "/test", Active: () => true,
    Text: () => composer.draft, Selection: () => composer.range, Composing: () => false,
    SetSelection(start, stop) { composer.range = { start, stop }; return true },
    InsertText(text) {
      composer.inserts++
      const { start, stop } = composer.range
      composer.draft = composer.draft.slice(0, start) + text + composer.draft.slice(stop)
    },
    Focus() {}, RevealCaret() {},
  }
  const services = {
    Toast: { Info: msg => notices.push(msg), Error: msg => notices.push(msg) },
    Tabs: { List: () => [tab], Changed: signal(), Open: spec => events.push(["open", spec]) },
    Sessions: { Routed: () => tab.kind === "draft" ? null : ({
      id: tab.id, serverId: tab.server, agent: "build", providerId: "test", modelId: "local",
    }), RoutedChanged: signal() },
    Server: {
      IsLive: () => true, CanWrite: () => true, EncodeUri: encodeURIComponent,
      async RequestAsync(method, path, body, options) {
        events.push([method, path, body, options.server, options.directory])
        const data = path === "/api/session" ? { id: "new" } : { id: body.id, sessionID: path.split("/")[3] }
        return { ok: true, json: { data } }
      },
    },
    Composer: composer,
    System: { RandomId: () => "test" },
    App: {
      RouteChanged: signal(), Announce() {}, TempDir: () => "/plugin/temp",
      async WriteDataFileAsync(path, text) { services.marker = { path, text }; return { ok: true } },
      async DeleteDataFileAsync() { services.marker = undefined; return true },
    },
    Audio: { StartCaptureAsync: async () => mic },
    Process: { Spawn(spec) { worker.spec = spec; return worker } },
  }
  const api = dictation({ services, Disposing: signal(), CreateSignal: signal },
    () => ({ language: "ru", terms: "OpenCode", live }), { program: "/test/tinyasr", prepare })
  function finish(text, code = 0) {
    worker.Output.Fire("stdout", text)
    worker.exited = true
    result.resolve({ code })
  }
  return { api, mic, services, tab, worker, composer, notices, events, finish, started: started.promise }
}

test("Desktop объединяет несколько событий и разрывает preview и final посреди строки", async () => {
  const t = setup(true)
  const pending = t.api.toggle()
  t.worker.chunk("rea")
  t.worker.chunk("dy:\r\nlevel:0.1\npreview:Первые слова\npre")
  t.worker.chunk("view:Начало ")
  assert.equal(t.api.status().preview, "Первые слова")
  t.worker.chunk("и конец\nprocessing:\npreview:Весь текст\nfin")
  t.worker.chunk("al:Всё ")
  assert.equal(t.api.status().preview, "Весь текст")
  t.finish("готово.")
  await pending
  assert.equal(t.composer.draft, "План работы Всё готово.")
})

test("обычная запись сохраняет абзацы и соединяет части слова", async () => {
  const t = setup()
  await t.api.toggle()
  const done = t.api.toggle()
  await t.started
  t.worker.chunk("пер")
  t.worker.chunk("вой\n\n")
  t.finish("части")
  await done
  assert.equal(t.composer.draft, "План работы первой\n\nчасти")
})

test("отмена во время загрузки модели не включает микрофон после её завершения", async () => {
  const download = Promise.withResolvers()
  const t = setup(true, () => download.promise)
  const pending = t.api.toggle()
  t.api.cancel()
  download.resolve()
  await pending
  assert.equal(t.worker.spec, undefined)
  assert.equal(t.api.status().state, "idle")
})

test("кнопки Vox до готовности микрофона не отправляют исходный черновик", async () => {
  const prepare = Promise.withResolvers()
  const t = setup(true, () => prepare.promise)
  const pending = t.api.toggle()
  t.api.send()
  t.api.insert()
  assert.equal(t.api.status().sending, false)
  t.api.cancel()
  prepare.resolve()
  await pending
  assert.deepEqual(t.events, [])
  assert.equal(t.worker.spec, undefined)
  assert.equal(t.composer.draft, "План работы")
  assert.equal(t.api.status().state, "idle")
})

test("ошибка подготовки блокирует запись в обычном режиме", async () => {
  const t = setup(false, async () => { throw Error("SHA-256") })
  let captures = 0
  t.services.Audio.StartCaptureAsync = async () => { captures++; return t.mic }
  await t.api.toggle()
  assert.equal(captures, 0)
  assert.equal(t.notices.length, 1)
  assert.equal(t.api.status().state, "idle")
})

test("поток уточняет подсказку без правок черновика, итог вставляется один раз", async () => {
  const t = setup(true)
  const pending = t.api.toggle()
  const line = s => t.worker.Output.Fire("stdout", s)
  line("ready:")
  assert.equal(t.api.status().state, "recording")
  line("preview:Для тайм")
  assert.equal(t.api.status().preview, "Для тайм")
  const long = "Проверка длинной диктовки. ".repeat(120)
  line(`preview:${long}\u2028Для тайм`)
  assert.equal(t.api.status().preview, `${long}\nДля тайм`)
  line(`preview:${long}\u2028Для TypeScript`)
  assert.equal(t.api.status().preview, `${long}\nДля TypeScript`)
  assert.equal(t.composer.draft, "План работы")
  await t.api.toggle()
  assert.deepEqual(t.services.marker, { path: "stop-test", text: "stop" })
  assert.equal(t.worker.spec.args.at(-1), "/plugin/temp/stop-test")
  line("processing:")
  line("preview:Для TypeScript.")
  assert.equal(t.composer.inserts, 0)
  t.finish("final:Для TypeScript.\u2028\u2028Далее.")
  await pending
  assert.equal(t.api.status().preview, "")
  assert.deepEqual(t.events, [])
  assert.equal(t.composer.inserts, 1)
  assert.equal(t.composer.draft, "План работы Для TypeScript.\n\nДалее.")
  assert.equal(t.services.marker, undefined)
})

for (const changeTab of [false, true]) {
  test(`очистка подсказки: ${changeTab ? "переход в другой чат" : "отмена"}`, async () => {
    const t = setup(true)
    const pending = t.api.toggle()
    t.worker.Output.Fire("stdout", "ready:")
    t.worker.Output.Fire("stdout", "preview:Слова")
    if (changeTab) {
      t.tab.id = "b"
      t.services.Tabs.Changed.Fire()
    } else t.api.cancel()
    t.worker.Output.Fire("stdout", "preview:Другие слова")
    t.finish("final:Другие слова.")
    await pending
    assert.equal(t.api.status().preview, "")
    assert.equal(t.composer.inserts, 0)
    assert.equal(t.worker.killed, true)
  })
}

test("сбой микрофона убирает подсказку и не вставляет промежуточный вариант", async () => {
  const t = setup(true)
  const pending = t.api.toggle()
  t.worker.Output.Fire("stdout", "ready:")
  t.worker.Output.Fire("stdout", "preview:Текст")
  t.finish("", 1)
  await pending
  assert.equal(t.api.status().preview, "")
  assert.equal(t.composer.inserts, 0)
  assert.equal(t.notices.length, 1)
})

for (const live of [true, false]) {
  test(`повторный клик отправляет только один финал: ${live ? "живой" : "обычный"}`, async () => {
    const t = setup(live)
    t.composer.delivery = live ? "queue" : "steer"
    const pending = t.api.toggle()
    const words = "Длинный текст. ".repeat(100) + "\nКонец"
    if (live) {
      t.worker.Output.Fire("stdout", "ready:")
      t.worker.Output.Fire("stdout", "preview:" + words.replace("\n", "\u2028"))
    } else await pending
    assert.equal(t.api.status().preview, live ? words : "")
    assert.equal(t.api.status().state, "recording")
    const done = t.api.send()
    t.api.send()
    t.api.insert()
    await t.started
    assert.equal(t.api.status().state, "processing")
    assert.equal(t.api.status().sending, true)
    assert.equal(t.composer.draft, "План работы")
    assert.deepEqual(t.events, [])
    t.finish(live ? "final:готов." : "готов.")
    await Promise.all([pending, done])
    assert.equal(t.composer.inserts, 0)
    assert.deepEqual(t.events, [["POST", "/api/session/a/prompt",
      { id: "msg_test", text: "План работы готов.", delivery: t.composer.delivery }, "local", "/test"]])
    assert.equal(t.composer.draft, "")
    assert.equal(t.api.status().state, "idle")
    assert.equal(t.api.status().preview, "")
  })
}

for (const reason of ["тишина", "ошибка", "отмена", "смена чата", "отправка из другого источника"]) {
  test(`отмена отправки: ${reason}`, async () => {
    const t = setup(true)
    const pending = t.api.toggle()
    t.worker.Output.Fire("stdout", "ready:")
    await t.api.send()
    if (reason === "отмена") t.api.cancel()
    if (reason === "смена чата") t.tab.id = "b"
    if (reason === "отправка из другого источника") t.composer.Submitted.Fire()
    t.finish(reason === "тишина" ? "final:" : "final:новой", reason === "ошибка" ? 1 : 0)
    await pending
    assert.deepEqual(t.events, [])
    assert.equal(t.api.status().state, "idle")
    assert.equal(t.composer.draft, "План работы")
  })
}

test("Вставить дополняет выделенный черновик без отправки и лишнего пробела", async () => {
  const t = setup(true)
  t.composer.draft = "План работы\n"
  t.composer.range = { start: 0, stop: t.composer.draft.length }
  const pending = t.api.toggle()
  t.worker.Output.Fire("stdout", "ready:")
  await t.api.insert()
  t.api.send()
  assert.equal(t.api.status().sending, false)
  t.finish("final:новой")
  await pending
  assert.equal(t.composer.draft, "План работы\nновой")
  assert.deepEqual(t.events, [])
})

for (const mismatch of ["агент", "модель", "вариант"]) {
  test(`если отличается ${mismatch}, остаётся черновик без уведомления`, async () => {
    const t = setup(true)
    if (mismatch === "агент") t.composer.Agent = () => "plan"
    if (mismatch === "модель") t.composer.Model = () => ({ providerId: "test", modelId: "other" })
    if (mismatch === "вариант") t.services.Sessions.Routed = () => ({
      id: t.tab.id, serverId: "local", modelId: "local", providerId: "test", variant: "high",
    })
    const pending = t.api.toggle()
    t.worker.Output.Fire("stdout", "ready:")
    await t.api.send()
    t.finish("final:готов.")
    await pending
    assert.deepEqual(t.events, [])
    assert.deepEqual(t.notices, [])
    assert.equal(t.composer.draft, "План работы готов.")
  })
}

test("ручная правка при распознавании отменяет отправку и сохраняется вместе с финалом", async () => {
  const t = setup()
  await t.api.toggle()
  const done = t.api.send()
  await t.started
  t.composer.draft += " почти"
  t.finish("готов.")
  await done
  assert.deepEqual(t.events, [])
  assert.equal(t.composer.draft, "План работы почти готов.")
})

test("после подтверждения сервером новая правка остаётся в поле", async () => {
  const t = setup()
  const post = t.services.Server.RequestAsync
  t.services.Server.RequestAsync = (...args) => {
    t.composer.draft = "Следующий вопрос"
    assert.equal(t.api.status().state, "sending")
    return post(...args)
  }
  await t.api.toggle()
  const done = t.api.send()
  await t.started
  t.finish("готов.")
  await done
  assert.equal(t.events.length, 1)
  assert.equal(t.composer.draft, "Следующий вопрос")
})

for (const reason of ["отказ", "таймаут", "чужой ответ"]) {
  test(`нет подтверждения: ${reason}, без повтора и потери текста`, async () => {
    const t = setup()
    let attempts = 0
    t.services.Server.RequestAsync = async () => {
      attempts++
      if (reason === "таймаут") throw Error("timeout")
      if (reason === "отказ") return { ok: false }
      return { ok: true, json: { data: { id: "msg_other", sessionID: "a" } } }
    }
    await t.api.toggle()
    const done = t.api.send()
    await t.started
    t.finish("готов.")
    await done
    assert.equal(attempts, 1)
    assert.equal(t.composer.draft, "План работы готов.")
    assert.equal(t.notices.length, 1)
  })
}

test("новый чат создаётся с выбранными настройками и открывается после отправки", async () => {
  const t = setup()
  t.tab.kind = "draft"
  t.composer.draft = ""
  await t.api.toggle()
  const done = t.api.send()
  await t.started
  t.finish("Привет!")
  await done
  assert.deepEqual(t.events, [
    ["POST", "/api/session", { location: { directory: "/test" }, agent: "build",
      model: { providerID: "test", id: "local" } }, "local", "/test"],
    ["POST", "/api/session/new/prompt", { id: "msg_test", text: "Привет!" }, "local", "/test"],
    ["open", { server: "local", directory: "/test", sessionId: "new", focus: true }],
  ])
})

test("уровень сигнала, PCM и вставка в конец без потери выделения", async () => {
  const t = setup()
  await t.api.toggle()
  t.mic.Level.Fire(0.1)
  assert.ok(t.api.status().level > 0)
  const done = t.api.toggle()
  assert.deepEqual(Buffer.from(await t.started, "base64"), Buffer.from([12, 19]))
  assert.equal(t.worker.spec.env.TINYASR_TERMS, "OpenCode")
  assert.deepEqual(t.worker.spec.args, ["ru", "4", "--base64"])
  t.finish("новой")
  await done
  assert.equal(t.composer.draft, "План работы новой")
  assert.equal(t.api.status().state, "idle")
  assert.deepEqual(t.notices, [])
})

test("отмена до получения разрешения освобождает микрофон", async () => {
  const t = setup()
  const pending = t.api.toggle()
  t.api.cancel()
  await pending
  assert.equal(t.mic.cancelled, true)
  assert.equal(t.api.status().state, "idle")
})

test("при смене вкладки запись прекращается", async () => {
  const t = setup()
  await t.api.toggle()
  t.tab.id = "other"
  t.services.Tabs.Changed.Fire()
  assert.equal(t.mic.cancelled, true)
  assert.equal(t.api.status().state, "idle")
})

for (const cause of ["отмена", "смена чата", "отправка черновика"]) {
  test(`${cause} во время распознавания: запоздалый ответ игнорируется`, async () => {
    const t = setup()
    await t.api.toggle()
    const done = t.api.toggle()
    await t.started
    if (cause === "смена чата") {
      t.tab.id = "b"
      t.services.Sessions.RoutedChanged.Fire()
      t.tab.id = "a"
    } else if (cause === "отмена") t.api.cancel()
    else t.composer.Submitted.Fire()
    assert.equal(t.worker.killed, true)
    t.finish("Запоздалый текст.")
    await done
    assert.equal(t.composer.draft, "План работы")
  })
}

test("при запрете доступа к микрофону можно повторить запись", async () => {
  const t = setup()
  t.services.Audio.StartCaptureAsync = async () => null
  await t.api.toggle()
  assert.equal(t.api.status().state, "idle")
  assert.equal(t.notices.length, 1)
  t.services.Audio.StartCaptureAsync = async () => t.mic
  await t.api.toggle()
  assert.equal(t.api.status().state, "recording")
  t.api.cancel()
})

for (const code of [0, 1]) {
  test(code ? "ошибка процесса не меняет черновик" : "тишина не меняет черновик", async () => {
    const t = setup()
    await t.api.toggle()
    const done = t.api.toggle()
    await t.started
    t.finish(code ? "ошибка" : "", code)
    await done
    assert.equal(t.notices.length, 1)
    assert.equal(t.composer.draft, "План работы")
    assert.equal(t.api.status().state, "idle")
  })
}
