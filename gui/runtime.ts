import type { Runtime } from "./dictation"

const asset = "opencode-tinyasr-macos-arm64"
const url = `https://github.com/kennardy/opencode-vox/releases/download/v1.2.0/${asset}`
const digest = "f23f1308b3bc7a3bcf2b882073648282f1ae0a51782008ad5734e5ae36c99850"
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
      throw new Error("Для OpenCode Vox нужен Mac с Apple Silicon и разрешение process.")
    }
    if (!(await verified())) {
      Toast.Info("OpenCode Vox", "Загружаю распознаватель с GitHub (41 МиБ). Дождись надписи «Запись».")
      const fetch = (url: string) => Http.FetchAsync({ url, responseType: "bytes", timeout: 180 })
      let result = await fetch(url)
      const location = result.headers?.location
      if (result.status === 302 && location?.startsWith("https://release-assets.githubusercontent.com/")) {
        result = await fetch(location)
      }
      if (!result.ok || result.bytes?.length !== size) {
        throw new Error("Не удалось скачать распознаватель. Проверь доступ к GitHub и разрешение network, затем повтори.")
      }
      // Один файл на все версии: две копии не помещаются в квоту Desktop (64 МиБ).
      const written = await App.WriteDataFileAsync(asset, result.bytes)
      if (!written.ok) throw new Error("Не удалось сохранить распознаватель в каталоге данных плагина.")
      if (!(await verified())) {
        await App.DeleteDataFileAsync(asset)
        throw new Error("Контрольная сумма SHA-256 не совпала. Запуск заблокирован. Повтори загрузку.")
      }
    }
    const mode = await Process.RunAsync({ program: "/bin/chmod", args: ["700", program], timeout: 5 })
    if (!mode.ok) throw new Error("Не удалось разрешить запуск распознавателя.")
  }

  return {
    program,
    termLimit: 64,
    prepare() {
      if (!pending) pending = prepare().finally(() => { pending = undefined })
      return pending
    },
  }
}
