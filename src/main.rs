use base64::{engine::general_purpose::STANDARD, read::DecoderReader};
use std::io::{self, Read};
use std::process::ExitCode;
use tinyasr::{Files, Models, Transcription, Word};

mod live;

const RATE: usize = 16_000;
const MAX_BYTES: usize = RATE * 2 * 600;

fn append(text: &mut String, word: Word) {
    if !text.is_empty() && !word.join && !text.ends_with('\n') && !word.text.starts_with('\n') {
        text.push(' ');
    }
    text.push_str(&word.text);
}

fn load() -> Result<Models, &'static str> {
    let mut models = Models::load(Files {
        asr: include_bytes!("../models/en-ru-uk.tzf"),
        vad: include_bytes!("../models/silero_vad.onnx"),
    })?;
    models.set_para(Some(include_bytes!("../models/tinypar.tpar")))?;
    models.set_threads(4);
    Ok(models)
}

fn samples(bytes: &[u8]) -> impl Iterator<Item = f32> + '_ {
    bytes
        .chunks_exact(2)
        .map(|p| f32::from(i16::from_le_bytes([p[0], p[1]])) / 32768.0)
}

fn decode(
    models: &Models,
    bytes: &[u8],
    languages: &[&str],
    beam: usize,
    terms: &[&str],
) -> Result<String, &'static str> {
    if bytes.len() > MAX_BYTES || !bytes.len().is_multiple_of(2) {
        return Err("Некорректная длина записи PCM16");
    }
    let mut decoder = Transcription::new(models, languages, beam);
    if !terms.is_empty() {
        decoder.set_context_phrases(terms, tinyasr::DEFAULT_CONTEXT_SCORE);
    }
    let mut text = String::new();
    let mut frame = Vec::with_capacity(RATE);
    for chunk in bytes.chunks(RATE * 2) {
        frame.clear();
        frame.extend(samples(chunk));
        decoder.push(&frame);
        for word in decoder.by_ref().flatten() {
            append(&mut text, word);
        }
    }
    decoder.finish();
    for word in decoder.flatten() {
        append(&mut text, word);
    }
    Ok(text)
}

fn run() -> Result<(), &'static str> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let langs: &[&str] = match args.first().map(String::as_str) {
        Some("ru") => &["ru"],
        Some("en") => &["en"],
        Some("ru,en") => &["ru", "en"],
        _ => return Err("Укажите язык: ru, en или ru,en"),
    };
    let beam = match args.get(1).map(String::as_str) {
        Some("4") => tinyasr::DEFAULT_BEAM,
        Some("8") => 8,
        _ => return Err("Допустимая ширина поиска: 4 или 8"),
    };
    let dictionary = std::env::var("TINYASR_TERMS").unwrap_or_default();
    let terms: Vec<_> = dictionary
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    // ContextGraph::from_phrases обрабатывает MAX_PHRASES * 2 явных подсказок.
    if terms.len() > 64 || terms.iter().any(|term| term.chars().count() > 64) {
        return Err("Словарь: до 64 терминов по 64 символа");
    }
    let models = load()?;
    if matches!(args.get(2).map(String::as_str), Some("--live" | "--replay")) {
        let stop = if args[2] == "--live" {
            Some(std::path::Path::new(
                args.get(3).ok_or("Не задан сигнал остановки")?,
            ))
        } else {
            None
        };
        return live::run(&models, langs, beam, &terms, stop);
    }
    let mut input = Vec::new();
    let stdin = io::stdin().lock();
    let mut source: Box<dyn Read> = match args.get(2).map(String::as_str) {
        Some("--base64") => Box::new(DecoderReader::new(stdin, &STANDARD)),
        None => Box::new(stdin),
        _ => return Err("Неподдерживаемый формат записи"),
    };
    source
        .by_ref()
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "Ошибка чтения аудио")?;
    let text = decode(&models, &input, langs, beam, &terms)?;
    println!("{}", text.trim());
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_punctuation_and_paragraphs() {
        let mut text = String::new();
        for (token, join) in [
            ("Тест", false),
            ("!", true),
            ("\n\n", true),
            ("Дальше.", true),
        ] {
            append(
                &mut text,
                Word {
                    text: token.into(),
                    join,
                    start: 0.0,
                    end: 0.0,
                },
            );
        }
        assert_eq!(text, "Тест!\n\nДальше.");
    }

    #[test]
    fn rejects_truncated_pcm() {
        assert!(decode(&load().unwrap(), &[1], &["ru"], 4, &[]).is_err());
    }

    #[test]
    fn silence_with_vocabulary_stays_empty() {
        let text = decode(
            &load().unwrap(),
            &vec![0; RATE * 4],
            &["ru"],
            4,
            &["OpenCode"],
        )
        .unwrap();
        assert!(text.is_empty());
    }
}
