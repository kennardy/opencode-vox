export type Preferences = { language: string; terms: string; live: boolean }
export type Phase = "idle" | "starting" | "recording" | "processing"
export type Runtime = { program: string; prepare?: () => Promise<void> }

type Take = {
  program: string
  destination: string
  settings: Preferences
  capture?: AudioCaptureHandle
  worker?: ProcessHandle
  stopFile?: string
  timer?: number
  meter?: Connection
}

// Никогда не замещаем выделенный текст: диктовка добавляется после него.
function insert(composer: ComposerService, text: string) {
  const { start, stop } = composer.Selection()
  const caret = Math.max(start, stop)
  const draft = composer.Text()
  if (composer.Composing() || (start !== stop && !composer.SetSelection(caret, caret))) {
    throw new Error("Не удалось поставить курсор. Заверши редактирование и повтори диктовку.")
  }
  const before = draft.slice(0, caret)
  const after = draft.slice(caret)
  const prefix = before && !/[\s([{«“]$/.test(before) ? " " : ""
  const suffix = after && !/^[\s.,!?:;)\]}»”]/.test(after) ? " " : ""
  composer.InsertText(prefix + text + suffix)
  composer.Focus()
  composer.RevealCaret()
}

// Desktop 2.6.7 может закрыть stdin до первого WriteBytes. Вся запись идёт
// с параметрами запуска через текстовый stdin, никогда через аргументы.
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const pairs = Array.from({ length: 4096 }, (_, i) => alphabet[i >> 6] + alphabet[i & 63])

export function encodeAudio(bytes: Uint8Array): string {
  const parts: string[] = []
  let part = ""
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const triple = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    part += pairs[triple >> 12] + pairs[triple & 4095]
    if (part.length >= 8192) {
      parts.push(part)
      part = ""
    }
  }
  if (i < bytes.length) {
    const last = (bytes[i] << 8) | (bytes[i + 1] || 0)
    part += pairs[last >> 4] + (i + 1 < bytes.length ? alphabet[(last & 15) << 2] + "=" : "==")
  }
  parts.push(part)
  return parts.join("")
}

async function recognize(service: ProcessService, take: Take, bytes: Uint8Array) {
  const worker = service.Spawn({
    program: take.program,
    args: [take.settings.language, "4", "--base64"],
    env: { TINYASR_TERMS: take.settings.terms },
    timeout: 180,
    stdin: encodeAudio(bytes),
    encoding: "utf8",
  })
  take.worker = worker
  const lines: string[] = []
  const stream = worker.Output.Connect((source, line) => {
    if (source === "stdout") lines.push(line.replace(/\r?\n$/, ""))
  })
  try {
    const exit = await worker.WaitAsync()
    if (exit.timedOut) throw new Error("Превышено время распознавания.")
    if (exit.code !== 0 || exit.killed || exit.error) {
      throw new Error(exit.error || `Распознаватель завершился с ошибкой (код ${exit.code ?? "неизвестен"}).`)
    }
    return lines.join("\n").trim()
  } finally {
    stream.Disconnect()
    if (worker.Running()) worker.Kill()
    take.worker = undefined
  }
}

export function dictation(ctx: WindowContext, preferences: () => Preferences, runtime: Runtime,
  onState?: (state: Phase) => void) {
  const { Audio, App, Composer, Tabs, Sessions, Process, Toast, System } = ctx.services
  const changed = ctx.CreateSignal()
  let current: Take | undefined
  let state: Phase = "idle"
  let level = 0

  function destination() {
    if (!Composer.Active()) return ""
    const tab = Tabs.List().find(t => t.active)
    const session = Sessions.Routed()
    return JSON.stringify([tab?.server, tab?.id, session?.serverId, session?.id, Composer.Directory()])
  }

  function update(next: typeof state) {
    state = next
    onState?.(next)
    changed.Fire()
  }

  function releaseMeter(take: Take) {
    if (take.timer !== undefined) clearTimeout(take.timer)
    take.meter?.Disconnect()
    take.meter = undefined
    take.timer = undefined
    level = 0
  }

  function cancel() {
    const take = current
    if (!take) return false
    current = undefined
    releaseMeter(take)
    if (take.settings.live) Composer.ClearGhostText()
    take.capture?.Cancel()
    if (take.worker?.Running()) take.worker.Kill()
    update("idle")
    return true
  }

  function valid(take: Take) {
    if (current !== take) return false
    if (destination() === take.destination) return true
    cancel()
    return false
  }

  function showLevel(rms: number) {
    level = Math.min(1, Math.sqrt(Math.max(0, rms)) * 1.8)
    changed.Fire()
  }

  function deliver(text: string) {
    if (text) insert(Composer, text)
    else Toast.Info("Речь не обнаружена", "Проверь уровень микрофона и попробуй ещё раз.")
  }

  async function live(take: Take) {
    const file = `stop-${System.RandomId()}`
    take.stopFile = file
    let final: string | undefined
    let failure = ""
    let stream: Connection | undefined
    try {
      const worker = Process.Spawn({
        program: take.program,
        args: [take.settings.language, "4", "--live", `${App.TempDir()}/${file}`],
        env: { TINYASR_TERMS: take.settings.terms },
        timeout: 840,
        encoding: "utf8",
      })
      take.worker = worker
      stream = worker.Output.Connect((source, line) => {
        if (current !== take) return
        const data = line.replace(/\r?\n$/, "")
        if (source === "stderr") {
          if (data && !data.includes("AVCapture")) failure = data.slice(0, 250)
          return
        }
        if (data.startsWith("level:")) {
          showLevel(Number(data.slice(6)) || 0)
          return
        }
        if (!valid(take)) return
        if (data === "ready:") {
          Composer.Focus()
          update("recording")
          App.Announce("Запись началась")
        } else if (data === "processing:") {
          update("processing")
        } else if (data.startsWith("preview:")) {
          const text = data.slice(8).replace(/\u2028/g, "\n")
          if (text) Composer.SetGhostText(text, { kind: "hint" })
          else Composer.ClearGhostText()
        } else if (data.startsWith("final:")) {
          final = data.slice(6).replace(/\u2028/g, "\n").trim()
        }
      })
      const exit = await worker.WaitAsync()
      if (!valid(take)) return
      if (exit.code !== 0 || exit.killed || exit.error || final === undefined) {
        throw new Error(exit.error || failure || "Нет ответа от микрофона. В настройках OpenCode Vox можно выбрать обычный режим.")
      }
      Composer.ClearGhostText()
      deliver(final)
    } catch (error) {
      if (current === take) Toast.Error("OpenCode Vox", error instanceof Error ? error.message : "Ошибка живой диктовки.")
    } finally {
      stream?.Disconnect()
      if (current === take) cancel()
      await App.DeleteDataFileAsync(file, { temp: true }).catch(() => false)
    }
  }

  async function finishLive(take: Take) {
    if (!take.stopFile || !valid(take)) return
    update("processing")
    try {
      // Временный маркер содержит только команду остановки. PCM остаётся в RAM.
      const result = await App.WriteDataFileAsync(take.stopFile, "stop", { temp: true })
      if (!result.ok) throw new Error()
    } catch {
      if (current !== take) return
      cancel()
      Toast.Error("OpenCode Vox", "Не удалось завершить запись. Микрофон отключён.")
      return
    }
    if (current === take) {
      take.timer = setTimeout(() => {
        if (current !== take) return
        cancel()
        Toast.Error("OpenCode Vox", "Истекло время ожидания распознавания.")
      }, 180000)
    }
  }

  async function start() {
    const target = destination()
    if (!target || current) return
    const take: Take = { destination: target, settings: preferences(), program: runtime.program }
    current = take
    update("starting")
    if (runtime.prepare) {
      try {
        await runtime.prepare()
      } catch (error) {
        if (current !== take) return
        cancel()
        Toast.Error("OpenCode Vox", error instanceof Error ? error.message : "Не удалось подготовить распознаватель.")
        return
      }
      if (!valid(take)) return
    }
    if (take.settings.live) return live(take)
    try {
      const mic = await Audio.StartCaptureAsync({
        format: "pcm16", channels: 1, sampleRate: 16000, maxSeconds: 600,
      })
      if (!valid(take)) {
        mic?.Cancel()
        return
      }
      if (!mic) throw new Error()
      take.capture = mic
      take.meter = mic.Level.Connect(rms => {
        if (current !== take || state !== "recording") return
        showLevel(rms)
      })
      // Останавливаем чуть раньше лимита хоста, чтобы получить весь буфер.
      take.timer = setTimeout(() => { if (current === take) void stop(take) }, 599000)
      update("recording")
      App.Announce("Запись началась")
    } catch {
      if (current !== take) return
      cancel()
      Toast.Error("Микрофон недоступен", "Разреши OpenCode доступ к микрофону в настройках macOS и проверь устройство ввода.")
    }
  }

  async function stop(take: Take) {
    if (!take.capture || state !== "recording" || !valid(take)) return
    update("processing")
    releaseMeter(take)
    try {
      const bytes = await take.capture.StopAsync()
      take.capture = undefined
      if (!valid(take)) return
      const text = bytes.length ? await recognize(Process, take, bytes) : ""
      if (!valid(take)) return
      deliver(text)
    } catch (error) {
      if (current === take) Toast.Error("OpenCode Vox", error instanceof Error ? error.message : "Не удалось обработать запись.")
    } finally {
      if (current === take) cancel()
    }
  }

  function toggle() {
    if (!current) return start()
    if (state === "recording") return current.settings.live ? finishLive(current) : stop(current)
  }

  function checkRoute() {
    if (current) valid(current)
  }
  Tabs.Changed.Connect(checkRoute)
  Sessions.RoutedChanged.Connect(checkRoute)
  App.RouteChanged.Connect(checkRoute)
  Composer.Submitted.Connect(cancel)
  ctx.Disposing.Connect(cancel)
  return {
    toggle, cancel,
    status() {
      changed.Version()
      return { state, level }
    },
  }
}
