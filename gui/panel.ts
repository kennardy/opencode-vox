import type { Phase } from "./dictation"

// Верх панели движется вместе с верхом обрезающего контейнера.
// Нижняя кромка контейнера всегда совпадает с краем поля ввода.
export function capturePanel(ctx: WindowContext) {
  const redraw = ctx.CreateSignal()
  const app = ctx.GetService("App")
  let phase: Phase = "idle"
  let visible = 0
  let target = 0
  let revision = 0

  async function move(to: number) {
    const id = ++revision
    const from = visible
    const duration = (to ? 0.22 : 0.16) * Math.abs(to - from)
    let elapsed = 0
    while (elapsed < duration && !app.ReducedMotion()) {
      const dt = await task.wait()
      if (id !== revision) return
      elapsed += dt
      const t = Math.min(1, elapsed / duration)
      const eased = to ? 1 - (1 - t) ** 3 : t * t
      visible = from + (to - from) * eased
      redraw.Fire()
    }
    visible = to
    redraw.Fire()
  }

  ctx.Disposing.Connect(() => { revision++ })
  return {
    update(state: Phase) {
      if (state !== "idle") phase = state
      const next = state === "idle" ? 0 : 1
      if (target === next) return
      target = next
      void move(next)
    },
    frame() {
      redraw.Version()
      return { phase, visible, closing: target === 0 }
    },
  }
}
