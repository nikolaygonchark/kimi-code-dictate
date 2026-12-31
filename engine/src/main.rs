mod audio;

use std::io::{self, BufRead, Read, Write};
use std::ops::Range;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use audio::{start_mic, MicHandle, N_BARS};
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use tinyasr::lid;
use tinyasr::{Event, Files, Models, Options, Session, Word};

const ASR_GZ: &[u8] = include_bytes!("../models/en-ru-uk.tzf.gz");
const VAD_GZ: &[u8] = include_bytes!("../models/silero_vad.onnx.gz");
const LID_GZ: &[u8] = include_bytes!("../models/tinylid.bin.gz");
const PARA_GZ: &[u8] = include_bytes!("../models/tinypar.tpar.gz");

pub enum EngineMsg {
    Start(String),
    Stop,
    SetLang(String),
    Ping,
    Clear,
    Shutdown,
    Audio(Vec<f32>),
}

struct TextBuilder {
    text: String,
    partial_range: Range<usize>,
    session_start: usize,
    dirty: bool,
}

impl TextBuilder {
    fn new() -> Self {
        Self { text: String::new(), partial_range: 0..0, session_start: 0, dirty: false }
    }

    fn reset_for_session(&mut self) {
        self.text.clear();
        self.partial_range = 0..0;
        self.session_start = 0;
        self.dirty = true;
    }

    fn clear_all(&mut self) {
        self.text.clear();
        self.partial_range = 0..0;
        self.session_start = 0;
        self.dirty = true;
    }

    fn partial_text(&self) -> &str {
        let r = clamp_range(&self.partial_range, &self.text);
        &self.text[r.start..r.end]
    }

    fn apply_commit(&mut self, words: &[Word]) {
        if words.is_empty() {
            return;
        }
        let r = clamp_range(&self.partial_range, &self.text);
        let pos = r.start;
        let mut piece = words_to_text(words);
        if !piece.is_empty() && !piece.starts_with('\n') && needs_space_before(&self.text, pos) {
            piece.insert(0, ' ');
        }
        let plen = piece.len();
        self.text.replace_range(r, &piece);
        let end = pos + plen;
        self.partial_range = end..end;
        self.dirty = true;
    }

    fn apply_partial(&mut self, open: &[Word], tail: &[Word]) {
        let mut all = open.to_vec();
        all.extend_from_slice(tail);
        let mut piece = words_to_text(&all);
        let r = clamp_range(&self.partial_range, &self.text);
        let pos = r.start;
        if !piece.is_empty() && !piece.starts_with('\n') && needs_space_before(&self.text, pos) {
            piece.insert(0, ' ');
        }
        let plen = piece.len();
        self.text.replace_range(r, &piece);
        let end = pos + plen;
        self.partial_range = pos..end;
        self.dirty = true;
    }

    fn apply_replace(&mut self, words: &[Word]) {
        let start = self.session_start.min(self.text.len());
        let r = clamp_range(&self.partial_range, &self.text);
        let end = r.end.max(start);
        let piece = words_to_text(words);
        let plen = piece.len();
        self.text.replace_range(start..end, &piece);
        let new_end = start + plen;
        self.partial_range = new_end..new_end;
        self.dirty = true;
    }

    fn collapse_partial(&mut self) {
        let end = clamp_range(&self.partial_range, &self.text).end;
        self.partial_range = end..end;
    }
}

fn gunzip(bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut out = Vec::new();
    GzDecoder::new(bytes).read_to_end(&mut out).map_err(|_| "Не удалось распаковать модель")?;
    Ok(out)
}

fn load_models() -> Result<(Models, lid::Model, Vec<String>), String> {
    let asr_bytes = gunzip(ASR_GZ).map_err(str::to_string)?;
    let vad_bytes = gunzip(VAD_GZ).map_err(str::to_string)?;
    let mut models = Models::load(Files { asr: &asr_bytes, vad: &vad_bytes }).map_err(str::to_string)?;
    drop(asr_bytes);

    let threads = std::thread::available_parallelism().map(|n| n.get().min(4)).unwrap_or(2);
    models.set_threads(threads);
    if let Ok(para) = gunzip(PARA_GZ) {
        let _ = models.set_para(Some(&para));
    }

    let langs: Vec<String> = models.langs().into_iter().map(str::to_string).collect();

    let lid_bytes = gunzip(LID_GZ).map_err(str::to_string)?;
    let mut lid_model = lid::Model::from_bytes(&lid_bytes).map_err(str::to_string)?;
    drop(lid_bytes);
    let _ = lid_model.set_vad(&vad_bytes);
    lid_model.set_threads(threads);

    Ok((models, lid_model, langs))
}

fn words_to_text(words: &[Word]) -> String {
    let mut out = String::new();
    for w in words {
        if w.text == "\n" || w.text == "\n\n" {
            out.push_str(&w.text);
        } else {
            if !out.is_empty() && !w.join && !out.ends_with('\n') {
                out.push(' ');
            }
            out.push_str(&w.text);
        }
    }
    out
}

fn clamp_pos(s: &str, mut p: usize) -> usize {
    p = p.min(s.len());
    while !s.is_char_boundary(p) && p > 0 {
        p -= 1;
    }
    p
}

fn clamp_range(r: &Range<usize>, s: &str) -> Range<usize> {
    let a = clamp_pos(s, r.start);
    let b = clamp_pos(s, r.end).max(a);
    a..b
}

fn needs_space_before(text: &str, pos: usize) -> bool {
    if pos == 0 || !text.is_char_boundary(pos.min(text.len())) {
        return false;
    }
    let before = text[..pos].chars().next_back().unwrap_or(' ');
    !before.is_whitespace()
}

fn send_json(out_tx: &Sender<String>, v: Value) {
    if let Ok(s) = serde_json::to_string(&v) {
        let _ = out_tx.send(s);
    }
}

fn emit_text(out_tx: &Sender<String>, tb: &mut TextBuilder, recording: bool) {
    if tb.dirty {
        tb.dirty = false;
        send_json(out_tx, json!({
            "type": "text",
            "text": tb.text,
            "partial": tb.partial_text(),
            "recording": recording,
        }));
    }
}

fn handle_events(evs: Vec<Event>, tb: &mut TextBuilder) {
    for e in evs {
        match e {
            Event::Commit(w) => tb.apply_commit(&w),
            Event::Replace(w) => tb.apply_replace(&w),
            Event::Partial { open, tail } => tb.apply_partial(&open, &tail),
            Event::Eou { .. } => {}
        }
    }
}

fn main() {
    run();
}

fn run() {
    let stdin = io::stdin();
    let stdout = io::stdout();

    let (out_tx, out_rx) = mpsc::channel::<String>();
    std::thread::Builder::new().name("stdout-writer".into()).spawn(move || {
        let mut w = io::BufWriter::new(stdout);
        for line in out_rx {
            if writeln!(w, "{}", line).is_err() {
                break;
            }
            let _ = w.flush();
        }
    }).expect("stdout writer thread");

    let (engine_tx, engine_rx) = mpsc::channel::<EngineMsg>();
    let stdin_tx = engine_tx.clone();

    std::thread::Builder::new().name("stdin-reader".into()).spawn(move || {
        let reader = io::BufReader::new(stdin.lock());
        for line in reader.lines() {
            match line {
                Ok(l) => {
                    let trimmed = l.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(trimmed) else { continue };
                    let cmd = v.get("cmd").and_then(Value::as_str).unwrap_or("");
                    let msg = match cmd {
                        "start" => {
                            let lang = v.get("lang").and_then(Value::as_str).unwrap_or("ru_en").to_string();
                            Some(EngineMsg::Start(lang))
                        }
                        "stop" => Some(EngineMsg::Stop),
                        "lang" => {
                            let mode = v.get("mode").and_then(Value::as_str).unwrap_or("ru_en").to_string();
                            Some(EngineMsg::SetLang(mode))
                        }
                        "ping" => Some(EngineMsg::Ping),
                        "clear" => Some(EngineMsg::Clear),
                        "quit" => Some(EngineMsg::Shutdown),
                        _ => None,
                    };
                    if let Some(m) = msg {
                        if stdin_tx.send(m).is_err() {
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let _ = stdin_tx.send(EngineMsg::Shutdown);
    }).expect("stdin reader thread");

    let (models, lid_model, langs) = match load_models() {
        Ok(v) => v,
        Err(e) => {
            send_json(&out_tx, json!({ "type": "error", "message": e }));
            return;
        }
    };
    send_json(&out_tx, json!({ "type": "ready", "langs": langs }));

    let opt = || Options { beam: 4, ..Options::default() };
    let default_start_lang = if langs.iter().any(|l| l == "ru") { "ru".to_string() } else { langs[0].clone() };
    let mut current_lang = default_start_lang.clone();
    let mut lang_mode = "ru_en".to_string();
    let mut session: Option<Session<'_>> = None;
    let mut audio_buf: Vec<f32> = Vec::new();
    let mut lid_step = 0usize;
    let mut mic: Option<MicHandle> = None;
    let levels: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(vec![0.0f32; N_BARS]));
    let mut tb = TextBuilder::new();
    let mut last_eq = Instant::now();

    loop {
        match engine_rx.recv_timeout(Duration::from_millis(30)) {
            Ok(first) => {
                let mut batch = vec![first];
                for _ in 0..300 {
                    match engine_rx.try_recv() {
                        Ok(m) => batch.push(m),
                        Err(_) => break,
                    }
                }
                for msg in batch {
                    match msg {
                        EngineMsg::SetLang(m) => {
                            if matches!(m.as_str(), "ru" | "en" | "ru_en") {
                                lang_mode = m;
                                send_json(&out_tx, json!({ "type": "lang", "lang": lang_mode }));
                            }
                        }
                        EngineMsg::Ping => {
                            send_json(&out_tx, json!({ "type": "pong", "recording": session.is_some() }));
                        }
                        EngineMsg::Clear => {
                            tb.clear_all();
                        }
                        EngineMsg::Start(m) => {
                            if matches!(m.as_str(), "ru" | "en" | "ru_en") {
                                lang_mode = m;
                            }
                            if session.is_some() {
                                continue;
                            }
                            let start_lang = match lang_mode.as_str() {
                                "en" => if langs.iter().any(|l| l == "en") { "en".to_string() } else { default_start_lang.clone() },
                                _ => default_start_lang.clone(),
                            };
                            current_lang = start_lang.clone();
                            match Session::new(&models, &start_lang, opt()) {
                                Ok(s) => {
                                    match start_mic(engine_tx.clone(), levels.clone()) {
                                        Ok(h) => {
                                            session = Some(s);
                                            mic = Some(h);
                                            audio_buf.clear();
                                            lid_step = 0;
                                            tb.reset_for_session();
                                            send_json(&out_tx, json!({ "type": "recording", "active": true, "lang": current_lang }));
                                            emit_text(&out_tx, &mut tb, true);
                                        }
                                        Err(e) => {
                                            send_json(&out_tx, json!({ "type": "error", "message": e }));
                                        }
                                    }
                                }
                                Err(e) => {
                                    send_json(&out_tx, json!({ "type": "error", "message": format!("Ошибка запуска: {e}") }));
                                }
                            }
                        }
                        EngineMsg::Audio(chunk) => {
                            if session.is_some() {
                                process_audio(&models, &lid_model, &langs, &chunk, &mut session, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step);
                            }
                        }
                        EngineMsg::Stop => {
                            if mic.is_some() || session.is_some() {
                                mic.take();
                                while let Ok(m) = engine_rx.try_recv() {
                                    if let EngineMsg::Audio(chunk) = m {
                                        if session.is_some() {
                                            process_audio(&models, &lid_model, &langs, &chunk, &mut session, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step);
                                        }
                                    } else {
                                        // Preserve non-audio control messages by handling minimal ones or pushing back via helper queue
                                        handle_non_audio_while_stopping(m, &mut lang_mode, &out_tx);
                                    }
                                }
                                if let Some(mut s) = session.take() {
                                    handle_events(s.finish(), &mut tb);
                                }
                                audio_buf.clear();
                                tb.collapse_partial();
                                emit_text(&out_tx, &mut tb, false);
                                send_json(&out_tx, json!({ "type": "levels", "bars": vec![0.0f32; N_BARS] }));
                                send_json(&out_tx, json!({ "type": "recording", "active": false }));
                            }
                        }
                        EngineMsg::Shutdown => {
                            mic.take();
                            session.take();
                            return;
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                mic.take();
                return;
            }
        }

        if tb.dirty {
            emit_text(&out_tx, &mut tb, session.is_some());
        }
        if session.is_some() && last_eq.elapsed() >= Duration::from_millis(40) {
            last_eq = Instant::now();
            if let Ok(guard) = levels.lock() {
                send_json(&out_tx, json!({ "type": "levels", "bars": *guard }));
            }
        }
    }
}

fn handle_non_audio_while_stopping(m: EngineMsg, lang_mode: &mut String, out_tx: &Sender<String>) {
    match m {
        EngineMsg::Clear => {}
        EngineMsg::SetLang(mode) => {
            if matches!(mode.as_str(), "ru" | "en" | "ru_en") {
                *lang_mode = mode.clone();
                send_json(out_tx, json!({ "type": "lang", "lang": mode }));
            }
        }
        EngineMsg::Shutdown => std::process::exit(0),
        _ => {}
    }
}

fn process_audio<'a>(
    models: &'a Models,
    lid_model: &lid::Model,
    langs: &[String],
    chunk: &[f32],
    session: &mut Option<Session<'a>>,
    tb: &mut TextBuilder,
    audio_buf: &mut Vec<f32>,
    lang_mode: &str,
    current_lang: &mut String,
    lid_step: &mut usize,
) {
    if let Some(s) = session.as_mut() {
        handle_events(s.push(chunk), tb);
        audio_buf.extend_from_slice(chunk);

        let lid_schedule: [(f32, f32); 4] = [(1.5, 0.85), (3.0, 0.75), (6.0, 0.7), (10.0, 0.7)];
        if lang_mode == "ru_en" && *lid_step < lid_schedule.len() {
            let (sec, min_p) = lid_schedule[*lid_step];
            if audio_buf.len() as f32 >= sec * tinyasr::SAMPLE_RATE as f32 {
                *lid_step += 1;
                let take = audio_buf.len().min(20 * tinyasr::SAMPLE_RATE as usize);
                let mut cand: Vec<&str> = Vec::new();
                if langs.iter().any(|l| l == "ru") { cand.push("ru"); }
                if langs.iter().any(|l| l == "en") { cand.push("en"); }
                if cand.len() >= 2 {
                    if let Some((lang, p)) = lid_model.detect(&audio_buf[..take], &cand) {
                        let threshold = if current_lang == "ru" { min_p } else { 0.6 };
                        if p >= threshold && lang != current_lang.as_str() && (lang == "ru" || lang == "en") {
                            if let Ok(mut fresh) = Session::new(models, &lang, Options { beam: 4, ..Options::default() }) {
                                let evs = fresh.push(&audio_buf[..take]);
                                handle_events(evs, tb);
                                *current_lang = lang;
                                *session = Some(fresh);
                            }
                        }
                    }
                }
            }
        }
        if *lid_step >= lid_schedule.len() && !audio_buf.is_empty() {
            audio_buf.clear();
        }
    }
}
