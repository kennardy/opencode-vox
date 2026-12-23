export type Preferences = { language: string; terms: string; live: boolean }
export type Phase = "idle" | "starting" | "recording" | "processing" | "sending"
export type Runtime = { program: string; termLimit: number; prepare?: () => Promise<void> }

type SendRequest = {
  draft: string
  delivery: ComposerDelivery | null
  agent: string | null
  model: ComposerModel | null
}

type Take = {
  program: string
  destination: string
  settings: Preferences
  preview: string
  send?: SendRequest
  capture?: AudioCaptureHandle
  worker?: ProcessHandle
  stopFile?: string
  timer?: number
  meter?: Connection
}

function suffix(draft: string, text: string) {
  return draft && !/[\s([{«“]$/.test(draft) && !/^[.,!?:;)\]}»”]/.test(text) ? " " + text : text
}

// SetSelection и InsertText выполняются Desktop в порядке вызова.
function append(composer: ComposerService, text: string) {
  const draft = composer.Text()
  if (composer.Composing() || !composer.SetSelection(draft.length, draft.length)) {
    throw new Error("Не удалось поставить курсор. Заверши редактирование и повтори диктовку.")
  }
  composer.InsertText(suffix(draft, text))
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
  const chunks: string[] = []
  const stream = worker.Output.Connect((source, chunk) => {
    if (source === "stdout") chunks.push(chunk)
  })
  try {
    const exit = await worker.WaitAsync()
    if (exit.timedOut) throw new Error("Превышено время распознавания.")
    if (exit.code !== 0 || exit.killed || exit.error) {
      throw new Error(exit.error || `Распознаватель завершился с ошибкой (код ${exit.code ?? "неизвестен"}).`)
    }
    return chunks.join("").trim()
  } finally {
    stream.Disconnect()
    if (worker.Running()) worker.Kill()
    take.worker = undefined
  }
}

export function dictation(ctx: WindowContext, preferences: () => Preferences, runtime: Runtime,
  onState?: (state: Phase) => void) {
  const { Audio, App, Composer, Tabs, Sessions, Process, Toast, System, Server } = ctx.services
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

  function ready() {
    Composer.Focus()
    update("recording")
    App.Announce("Запись началась")
  }

  function unchanged(request: SendRequest) {
    const model = Composer.Model()
    return request.draft === Composer.Text() && !Composer.Composing() && !Composer.Picker() &&
      request.delivery === Composer.Delivery() && request.agent === Composer.Agent() &&
      model?.providerId === request.model?.providerId && model?.modelId === request.model?.modelId &&
      model?.variant === request.model?.variant
  }

  async function deliver(take: Take, text: string) {
    if (!text) {
      Toast.Info("Речь не обнаружена", "Проверь уровень микрофона и попробуй ещё раз.")
      return
    }
    const request = take.send
    if (!request) return append(Composer, text)
    const session = Sessions.Routed()
    const tab = Tabs.List().find(t => t.active)
    const directory = Composer.Directory()
    const server = session?.serverId ?? tab?.server
    const { draft, delivery, agent, model } = request
    function keep(reason: string) {
      if (!valid(take)) return
      append(Composer, text)
      Toast.Info("Текст добавлен в черновик", reason)
    }
    if (!delivery || !unchanged(request)) return keep("Черновик или режим изменился. Проверь текст перед отправкой.")
    if (!server || !directory || !Server.IsLive() || !Server.CanWrite() || (!session && tab?.kind !== "draft")) {
      return keep("Отправка сейчас недоступна. Используй стрелку OpenCode.")
    }
    // Прямой prompt использует настройки сессии. Не меняем их за спиной пользователя.
    if (session && ((agent && session.agent && agent !== session.agent) ||
      (model && session.modelId && (model.modelId !== session.modelId ||
        model.providerId !== session.providerId || (session.variant && model.variant !== session.variant))))) {
      return append(Composer, text)
    }
    if (draft.includes("\uFFFC")) return keep("Для встроенных вложений используй стрелку OpenCode.")
    releaseMeter(take)
    const options = { server, directory, timeout: 30 }
    let sessionID = session?.id
    try {
      if (!sessionID) {
        const created = await Server.RequestAsync<{ data: { id: string } }>("POST", "/api/session", {
          location: { directory },
          ...(agent ? { agent } : {}),
          ...(model ? { model: { providerID: model.providerId, id: model.modelId, ...(model.variant ? { variant: model.variant } : {}) } } : {}),
        }, options)
        if (!valid(take)) return
        if (!created.ok || !created.json?.data?.id) return keep("Не удалось создать чат.")
        if (!unchanged(request)) return keep("Черновик изменился. Проверь текст перед отправкой.")
        sessionID = created.json.data.id
      }
      const id = "msg_" + System.RandomId()
      update("sending")
      const result = await Server.RequestAsync<{ data: { id: string; sessionID: string } }>(
        "POST", `/api/session/${Server.EncodeUri(sessionID)}/prompt`, {
          id, text: draft + suffix(draft, text), ...(delivery === "send" ? {} : { delivery }),
        }, options)
      if (!valid(take)) return
      if (!result.ok || result.json?.data?.id !== id || result.json.data.sessionID !== sessionID) {
        return keep("Нет подтверждения отправки. Проверь чат перед повтором.")
      }
    } catch {
      return keep("Нет подтверждения отправки. Проверь чат перед повтором.")
    }
    // Ответ может прийти уже после следующей правки или перехода на другую вкладку.
    if (draft && Composer.Text() === draft && !Composer.Composing()) Composer.SetText("")
    if (!session) Tabs.Open({ server, directory, sessionId: sessionID, focus: true })
    else Composer.Focus()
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
      function receive(data: string) {
        if (current !== take) return
        if (data.startsWith("level:")) {
          showLevel(Number(data.slice(6)) || 0)
          return
        }
        if (!valid(take)) return
        if (data === "ready:") {
          ready()
        } else if (data === "processing:") {
          update("processing")
        } else if (data.startsWith("preview:")) {
          take.preview = data.slice(8).replace(/\u2028/g, "\n")
          changed.Fire()
        } else if (data.startsWith("final:")) {
          final = data.slice(6).replace(/\u2028/g, "\n").trim()
        }
      }
      // Output передаёт произвольные фрагменты stdout, включая части одной
      // длинной строки и несколько полных обновлений за одно событие.
      let tail = ""
      stream = worker.Output.Connect((source, chunk) => {
        if (source === "stderr") {
          if (chunk && !chunk.includes("AVCapture")) failure = chunk.trim().slice(0, 250)
          return
        }
        const lines = (tail + chunk).split("\n")
        tail = lines.pop() ?? ""
        for (const line of lines) receive(line.replace(/\r$/, ""))
      })
      const exit = await worker.WaitAsync()
      if (!valid(take)) return
      if (tail) receive(tail)
      if (exit.code !== 0 || exit.killed || exit.error || final === undefined) {
        throw new Error(exit.error || failure || "Нет ответа от микрофона. В настройках OpenCode Vox можно выбрать обычный режим.")
      }
      await deliver(take, final)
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
    const take: Take = { destination: target, settings: preferences(), program: runtime.program, preview: "" }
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
      ready()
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
      await deliver(take, text)
    } catch (error) {
      if (current === take) Toast.Error("OpenCode Vox", error instanceof Error ? error.message : "Не удалось обработать запись.")
    } finally {
      if (current === take) cancel()
    }
  }

  function finish(send: boolean) {
    const take = current
    if (!take || state !== "recording" || !valid(take)) return
    if (send) {
      take.send = {
        draft: Composer.Text(), delivery: Composer.Delivery(), agent: Composer.Agent(), model: Composer.Model(),
      }
    }
    return take.settings.live ? finishLive(take) : stop(take)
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
    toggle: () => current ? finish(false) : start(),
    send: () => finish(true),
    insert: () => finish(false),
    cancel: () => state !== "sending" && cancel(),
    status() {
      changed.Version()
      return { state, level, preview: current?.preview ?? "", sending: !!current?.send }
    },
  }
}
