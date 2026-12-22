use crate::{MAX_BYTES, Models, RATE, append, decode, samples};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};
use tinyasr::{Event, Options, Session};

unsafe extern "C" {
    fn mic_start() -> i32;
    fn mic_read(output: *mut u8, capacity: usize) -> i32;
    fn mic_stop();
}

fn emit(tag: &str, value: &str) -> Result<(), &'static str> {
    let mut out = io::stdout().lock();
    writeln!(out, "{}:{}", tag, value.replace('\n', "\u{2028}"))
        .and_then(|_| out.flush())
        .map_err(|_| "Окно диктовки закрыто")
}

#[derive(Default)]
struct Preview {
    fixed: String,
    shown: String,
}

impl Preview {
    fn update(&mut self, events: Vec<Event>) -> Option<&str> {
        let mut partial = Vec::new();
        let mut changed = false;
        for event in events {
            match event {
                Event::Commit(words) => {
                    for word in words {
                        append(&mut self.fixed, word);
                    }
                    partial.clear();
                }
                Event::Partial { mut open, tail } => {
                    open.extend(tail);
                    partial = open;
                }
                Event::Replace(words) => {
                    self.fixed.clear();
                    for word in words {
                        append(&mut self.fixed, word);
                    }
                    partial.clear();
                }
                _ => continue,
            }
            changed = true;
        }
        if !changed {
            return None;
        }
        let mut next = self.fixed.clone();
        for word in partial {
            append(&mut next, word);
        }
        if self.shown == next {
            return None;
        }
        self.shown = next;
        Some(&self.shown)
    }
}

fn microphone(
    stop: &Path,
    mut feed: impl FnMut(&[u8]) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    // Все вызовы идут последовательно на главном потоке одного процесса.
    match unsafe { mic_start() } {
        0 => (),
        1 => {
            return Err(
                "Разреши доступ к микрофону в настройках macOS или выбери обычный режим OpenCode Vox.",
            );
        }
        _ => return Err("Системный микрофон недоступен. Проверь устройство ввода."),
    }
    let mut buffer = [0u8; 3200];
    let started = Instant::now();
    let mut heard = started;
    let mut finished = false;
    emit("ready", "")?;
    loop {
        if !finished && (stop.exists() || started.elapsed() >= Duration::from_secs(599)) {
            unsafe { mic_stop() };
            finished = true;
            emit("processing", "")?;
        }
        // mic_read копирует не более capacity байт и не сохраняет указатель.
        let count = unsafe { mic_read(buffer.as_mut_ptr(), buffer.len()) };
        if count < 0 {
            return Err("Микрофон не выдал моно PCM16 16 кГц. Выбери обычный режим OpenCode Vox.");
        }
        if count > 0 {
            heard = Instant::now();
            feed(&buffer[..count as usize])?;
        } else if finished {
            return Ok(());
        } else if heard.elapsed() > Duration::from_secs(5) {
            return Err("Нет данных микрофона. Проверь системный вход и разрешения macOS.");
        } else {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

pub fn run(
    models: &Models,
    langs: &[&str],
    beam: usize,
    terms: &[&str],
    stop: Option<&Path>,
) -> Result<(), &'static str> {
    let mut session = Session::new(
        models,
        langs,
        Options {
            start_lang: langs[0].to_owned(),
            beam,
            low_cpu: false,
            ..Default::default()
        },
    );
    session.set_context_phrases(terms, tinyasr::DEFAULT_CONTEXT_SCORE);
    let mut preview = Preview::default();
    let mut audio = Vec::new();
    let mut next_meter = 0;
    let mut feed = |chunk: &[u8]| {
        if audio.len() + chunk.len() > MAX_BYTES || !chunk.len().is_multiple_of(2) {
            return Err("Некорректная длина записи PCM16");
        }
        audio.extend_from_slice(chunk);
        let frame: Vec<_> = samples(chunk).collect();
        if audio.len() >= next_meter && !frame.is_empty() {
            let rms = (frame.iter().map(|x| x * x).sum::<f32>() / frame.len() as f32).sqrt();
            emit("level", &format!("{rms:.4}"))?;
            next_meter = audio.len() + RATE / 8;
        }
        if let Some(text) = preview.update(session.push(&frame)) {
            emit("preview", text)?;
        }
        Ok(())
    };
    if let Some(path) = stop {
        microphone(path, feed)?;
    } else {
        // Повторяем один и тот же тестовый сигнал без доступа к микрофону.
        let mut raw = Vec::new();
        io::stdin()
            .take((MAX_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|_| "Ошибка чтения PCM")?;
        emit("ready", "")?;
        for chunk in raw.chunks(3200) {
            feed(chunk)?;
        }
        emit("processing", "")?;
    }
    if let Some(text) = preview.update(session.finish()) {
        emit("preview", text)?;
    }
    drop(session);
    let text = decode(models, &audio, langs, beam, terms)?;
    emit("final", text.trim())
}
