import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { dictation } from "./dictation"
import { capturePanel } from "./panel"
import { runtime } from "./runtime"

const defaults = [
  "API", "Docker", "FastAPI", "Git", "JSON", "Node", "OpenCode", "PostgreSQL",
  "Python", "README", "React", "Redis", "Rust", "TypeScript",
].join("\n")
const microphone = "opencode-tinyasr:microphone"

export default plugin.defineWindow(ctx => {
  const { Store, Commands, Composer, Toast } = ctx.services
  const language = Store.Value<string>("language", "ru")
  const terms = Store.Value<string>("terms", defaults)
  const live = Store.Value<boolean>("live", true)
  const editor = ctx.CreateEditor(terms.Get())
  const panel = capturePanel(ctx)
  const speech = dictation(ctx, () => ({ language: language.Get(), terms: terms.Get(), live: live.Get() }),
    runtime(ctx.services), panel.update)
  const binding = () => Commands.Keybind(`${ctx.id}.toggle`) || ""

  ctx.AddCommand({
    id: "toggle", title: "OpenCode Vox: начать или завершить диктовку",
    section: "prompt", bind: "mod+shift+m", editable: true,
    enabled: () => Composer.Active(),
    run: speech.toggle,
  })
  ctx.AddCommand({
    id: "cancel", title: "OpenCode Vox: отменить диктовку",
    section: "prompt", bind: "escape", editable: true,
    enabled: () => speech.status().state !== "idle",
    run: speech.cancel,
  })

  ctx.AddSlot({
    id: "microphone", at: "composer.toolbar", order: 1000,
    render() {
      const { state } = speech.status()
      const recording = state === "recording"
      const label = recording ? "Остановить и вставить текст" : state === "idle"
        ? "Начать диктовку" : state === "starting" ? "Подключаю микрофон" : "Распознаю речь"
      // У Desktop после слота есть собственный растягиваемый отступ (grow: 1).
      // Забираем почти всю свободную ширину, сохраняя размеры штатных действий.
      return ui.row({ grow: 1000, minW: 28, shrink: true, align: "center", justify: "end" }, [
        ui.iconButton({
          key: "tinyasr-toggle", icon: recording ? "stop" : microphone,
          variant: "ghost", label, help: label, keybind: `${ctx.id}.toggle`,
          color: recording ? "status-danger" : "icon-strong",
          disabled: state === "starting" || state === "processing",
          onPress: speech.toggle,
        }),
      ])
    },
  })
  ctx.AddSlot({
    id: "capture", at: "composer.before",
    render() {
      const { phase, visible, closing } = panel.frame()
      if (!visible) return null
      const { level } = speech.status()
      const cancel = "Отменить диктовку"
      const height = 32
      return ui.box({ key: "capture-clip", clip: true, w: "full", h: height * visible }, [
        ui.row({ key: "capture-content", pin: { top: 0, left: 0, right: 0 }, h: height,
          align: "center", justify: "end", gap: 8 }, [
          ui.text(phase === "recording" ? "Запись" : phase === "starting" ? "Микрофон…" : "Распознаю…",
            { color: phase === "recording" ? "status-danger" : "text-weak" }),
          phase === "recording" && ui.progressBar({ w: 64, height: 5, max: 1, value: level, label: "Уровень микрофона" }),
          ui.iconButton({ icon: "close", label: cancel, help: cancel, keybind: `${ctx.id}.cancel`,
            variant: "ghost", disabled: closing, onPress: speech.cancel }),
        ]),
      ])
    },
  })

  terms.Changed.Connect(value => {
    if (!editor.Focused() && value !== editor.Text()) editor.SetText(value)
  })
  ctx.AddSettingsPage({
    id: "tinyasr", title: "OpenCode Vox", icon: microphone,
    description: "Распознавание на этом Mac. Текст остаётся в черновике до отправки.",
    render() {
      const entries = editor.Text().split("\n").map(line => line.trim()).filter(Boolean)
      const invalid = entries.length > 32 || entries.some(line => line.length > 64 || line.includes("\0"))
      const unique = [...new Set(entries)].join("\n")
      return ui.col({ gap: 12, w: "full" }, [
        ui.settingsList({ title: "Диктовка" }, [
          ui.settingsRow({
            id: "mode", title: "Режим записи",
            description: "Живой режим показывает подсказку во время речи. Обычный использует микрофон OpenCode и выдаёт текст после остановки.",
          }, ui.segmented({
            label: "Режим записи", showLabels: true, value: live.Get() ? "live" : "batch",
            items: [{ id: "live", label: "Живой" }, { id: "batch", label: "Обычный" }],
            onChange: event => live.Set(event.value === "live"),
          })),
          ui.settingsRow({
            id: "language", title: "Язык речи",
            description: "Для русской речи с английскими терминами выбери RU. В режиме RU + EN язык определяется для каждой фразы.",
          }, ui.segmented({
            label: "Язык речи", showLabels: true, value: language.Get(),
            items: [{ id: "ru", label: "RU" }, { id: "ru,en", label: "RU + EN" }, { id: "en", label: "EN" }],
            onChange: event => {
              if (event.value && ["ru", "ru,en", "en"].includes(event.value)) language.Set(event.value)
            },
          })),
          ui.settingsRow({
            id: "keybind", title: "Начать или завершить запись",
            description: "Изменить сочетание можно в настройках клавиш по запросу OpenCode Vox.",
          }, ui.text(binding() || "Не назначено")),
        ]),
        ui.text("Словарь терминов", { color: "text-strong" }),
        ui.text("По одному слову или фразе на строку. Оставь поле пустым для отключения словаря.", { color: "text-weak" }),
        ui.field({ editor, multiline: true, label: "Словарь терминов", h: 192, w: "full", invalid }),
        ui.row({ gap: 8, align: "center" }, [
          ui.text(`${entries.length}/32 · до 64 символов в строке`, { color: invalid ? "status-danger" : "text-weak" }),
          ui.spacer({ grow: 1 }),
          ui.button({ text: "По умолчанию", onPress: () => editor.SetText(defaults) }),
          ui.button({
            text: "Сохранить", disabled: invalid || unique === terms.Get(), variant: "primary",
            onPress: () => {
              terms.Set(unique)
              editor.SetText(unique)
              Toast.Success("Словарь сохранён")
            },
          }),
        ]),
      ])
    },
  })
})
