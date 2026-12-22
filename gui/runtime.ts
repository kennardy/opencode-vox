import type { Runtime } from "./dictation"

const asset = "opencode-tinyasr-macos-arm64"
const url = `https://github.com/kennardy/opencode-tinyasr-plugin/releases/download/v1.0.0/${asset}`
const digest = "61ab671a801285bfefadc568428d0db51dfb7a0eb7d21e21b5ce3876f9f92b42"
const size = 42651328

export function runtime({ App, Process, Http, Toast }: WindowServices): Runtime {
  const program = `${App.PluginDataDir()}/${asset}`
  let pending: Promise<void> | undefined

  async function verified() {
    const check = await Process.RunAsync({
      program: "/usr/bin/openssl", args: ["dgst", "-sha256", "-r", program], timeout: 15,
    })
    return check.ok && check.stdout.trim().split(/\s+/)[0] === digest
  }

  async function prepare() {
    const arch = await Process.RunAsync({
      program: "/usr/sbin/sysctl", args: ["-n", "hw.optional.arm64"], timeout: 5,
    })
    if (!arch.ok || arch.stdout.trim() !== "1") {
      throw new Error("Для TinyASR нужен Mac с Apple Silicon и разрешение process.")
    }
    if (!(await verified())) {
      Toast.Info("TinyASR", "Загружаю распознаватель с GitHub (41 МиБ). Дождись надписи «Запись».")
      const fetch = (url: string) => Http.FetchAsync({ url, responseType: "bytes", timeout: 180 })
      let result = await fetch(url)
      const location = result.headers?.location
      if (result.status === 302 && location?.startsWith("https://release-assets.githubusercontent.com/")) {
        result = await fetch(location)
      }
      if (!result.ok || result.bytes?.length !== size) {
        throw new Error("Не удалось скачать TinyASR. Проверь доступ к GitHub и разрешение network, затем повтори.")
      }
      // Один файл на все версии: две копии не помещаются в квоту Desktop (64 МиБ).
      const written = await App.WriteDataFileAsync(asset, result.bytes)
      if (!written.ok) throw new Error("Не удалось сохранить TinyASR в каталоге данных плагина.")
      if (!(await verified())) {
        await App.DeleteDataFileAsync(asset)
        throw new Error("SHA-256 TinyASR не совпала. Запуск заблокирован. Повтори загрузку.")
      }
    }
    const mode = await Process.RunAsync({ program: "/bin/chmod", args: ["700", program], timeout: 5 })
    if (!mode.ok) throw new Error("Не удалось разрешить запуск TinyASR.")
  }

  return {
    program,
    prepare() {
      if (!pending) pending = prepare().finally(() => { pending = undefined })
      return pending
    },
  }
}
