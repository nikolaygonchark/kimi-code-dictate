mod audio;

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::ops::Range;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, Sender};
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
    Start { lang: String, pack: Option<String> },
    Stop,
    SetLang { lang: String, pack: Option<String> },
    Ping,
    Clear,
    Shutdown,
    Audio(Vec<f32>),
}

enum InnerExit {
    Switch { pack: Option<String>, lang: String, resume: bool },
    Shutdown,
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

fn load_pack_models(pack_path: &Option<String>, vad_bytes: &[u8], para_bytes: Option<&[u8]>, threads: usize) -> Result<(Models, Vec<String>), String> {
    let asr_bytes = match pack_path {
        None => gunzip(ASR_GZ).map_err(str::to_string)?,
        Some(p) => {
            let f = File::open(Path::new(p)).map_err(|e| format!("Не удалось открыть файл модели: {e}"))?;
            let mut reader = GzDecoder::new(BufReader::new(f));
            let mut out = Vec::new();
            reader.read_to_end(&mut out).map_err(|e| format!("Повреждённый или не gzip файл модели: {e}"))?;
            out
        }
    };

    let mut models = Models::load(Files { asr: &asr_bytes, vad: vad_bytes }).map_err(str::to_string)?;
    drop(asr_bytes);

    models.set_threads(threads);
    if let Some(para) = para_bytes {
        let _ = models.set_para(Some(para));
    }

    let langs = models.langs().into_iter().map(str::to_string).collect();
    Ok((models, langs))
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

fn same_lang(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes().zip(b.bytes()).all(|(x, y)| x.eq_ignore_ascii_case(&y) || (matches!(x, b'-' | b'_') && matches!(y, b'-' | b'_')))
}

fn resolve_lang(mode: &str, langs: &[String]) -> Option<String> {
    if langs.is_empty() {
        return None;
    }
    if mode == "ru_en" {
        return langs.iter().find(|l| l.as_str() == "ru").cloned().or_else(|| langs.first().cloned());
    }
    let m = mode.trim();
    if let Some(c) = langs.iter().find(|c| same_lang(c, m)) {
        return Some(c.clone());
    }
    if let Some(c) = langs.iter().find(|c| {
        let base = c.split(['-', '_']).next().unwrap_or("");
        same_lang(base, m)
    }) {
        return Some(c.clone());
    }
    None
}

fn start_session<'a>(
    models: &'a Models,
    langs: &[String],
    mode: &str,
    tb: &mut TextBuilder,
    session: &mut Option<Session<'a>>,
    mic: &mut Option<MicHandle>,
    engine_tx: &Sender<EngineMsg>,
    levels: &Arc<Mutex<Vec<f32>>>,
    audio_buf: &mut Vec<f32>,
    lid_step: &mut usize,
    current_lang: &mut String,
    out_tx: &Sender<String>,
) -> bool {
    let Some(code) = resolve_lang(mode, langs) else {
        send_json(out_tx, json!({ "type": "error", "message": format!("Выбранная модель не содержит язык {mode}") }));
        return false;
    };
    *current_lang = code.clone();
    match Session::new(models, &code, Options { beam: 4, ..Options::default() }) {
        Ok(s) => match start_mic(engine_tx.clone(), levels.clone()) {
            Ok(h) => {
                *session = Some(s);
                *mic = Some(h);
                audio_buf.clear();
                *lid_step = 0;
                tb.clear_all();
                send_json(out_tx, json!({ "type": "recording", "active": true, "lang": mode }));
                emit_text(out_tx, tb, true);
                true
            }
            Err(e) => {
                send_json(out_tx, json!({ "type": "error", "message": e }));
                false
            }
        },
        Err(e) => {
            send_json(out_tx, json!({ "type": "error", "message": format!("Ошибка запуска распознавания: {e}") }));
            false
        }
    }
}

fn stop_session<'a>(
    models: &'a Models,
    lid_model: &lid::Model,
    langs: &[String],
    engine_rx: &Receiver<EngineMsg>,
    session: &mut Option<Session<'a>>,
    mic: &mut Option<MicHandle>,
    tb: &mut TextBuilder,
    audio_buf: &mut Vec<f32>,
    lang_mode: &str,
    current_lang: &mut String,
    lid_step: &mut usize,
    out_tx: &Sender<String>,
) {
    if mic.is_some() || session.is_some() {
        mic.take();
        while let Ok(m) = engine_rx.try_recv() {
            match m {
                EngineMsg::Audio(chunk) => {
                    if session.is_some() {
                        process_audio(models, lid_model, langs, &chunk, session, tb, audio_buf, lang_mode, current_lang, lid_step);
                    }
                }
                EngineMsg::Shutdown => std::process::exit(0),
                _ => {}
            }
        }
        if let Some(mut s) = session.take() {
            handle_events(s.finish(), tb);
        }
        audio_buf.clear();
        tb.collapse_partial();
        emit_text(out_tx, tb, false);
        send_json(out_tx, json!({ "type": "levels", "bars": vec![0.0f32; N_BARS] }));
        send_json(out_tx, json!({ "type": "recording", "active": false, "lang": lang_mode }));
    }
}

#[allow(clippy::too_many_arguments)]
fn run_inner<'a>(
    models: &'a Models,
    lid_model: &lid::Model,
    langs: &[String],
    engine_tx: &Sender<EngineMsg>,
    engine_rx: &Receiver<EngineMsg>,
    out_tx: &Sender<String>,
    levels: &Arc<Mutex<Vec<f32>>>,
    cur_pack: Option<String>,
    mut lang_mode: String,
    auto_start: bool,
) -> InnerExit {
    let mut session: Option<Session<'a>> = None;
    let mut mic: Option<MicHandle> = None;
    let mut audio_buf: Vec<f32> = Vec::new();
    let mut lid_step = 0usize;
    let mut current_lang = resolve_lang(&lang_mode, langs).unwrap_or_else(|| langs[0].clone());
    let mut tb = TextBuilder::new();
    let mut last_eq = Instant::now();

    if auto_start {
        start_session(models, langs, &lang_mode, &mut tb, &mut session, &mut mic, engine_tx, levels, &mut audio_buf, &mut lid_step, &mut current_lang, out_tx);
    }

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
                        EngineMsg::SetLang { lang, pack } => {
                            if lang.trim().is_empty() {
                                continue;
                            }
                            if pack != cur_pack {
                                send_json(out_tx, json!({ "type": "pack_loading", "pack": pack }));
                                stop_session(models, lid_model, langs, engine_rx, &mut session, &mut mic, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step, out_tx);
                                tb.clear_all();
                                return InnerExit::Switch { pack, lang, resume: false };
                            }
                            let changed = lang_mode != lang;
                            lang_mode = lang;
                            if changed {
                                send_json(out_tx, json!({ "type": "lang", "lang": lang_mode }));
                            }
                            if session.is_some() {
                                if let Some(code) = resolve_lang(&lang_mode, langs) {
                                    if let Ok(new_s) = Session::new(models, &code, Options { beam: 4, ..Options::default() }) {
                                        tb.collapse_partial();
                                        session = Some(new_s);
                                        current_lang = code;
                                        audio_buf.clear();
                                        lid_step = 0;
                                    }
                                }
                            }
                        }
                        EngineMsg::Start { lang, pack } => {
                            if pack != cur_pack {
                                send_json(out_tx, json!({ "type": "pack_loading", "pack": pack }));
                                stop_session(models, lid_model, langs, engine_rx, &mut session, &mut mic, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step, out_tx);
                                tb.clear_all();
                                return InnerExit::Switch { pack, lang, resume: true };
                            }
                            if !lang.trim().is_empty() {
                                lang_mode = lang;
                            }
                            if session.is_some() {
                                send_json(out_tx, json!({ "type": "lang", "lang": lang_mode }));
                                continue;
                            }
                            send_json(out_tx, json!({ "type": "lang", "lang": lang_mode }));
                            start_session(models, langs, &lang_mode, &mut tb, &mut session, &mut mic, engine_tx, levels, &mut audio_buf, &mut lid_step, &mut current_lang, out_tx);
                        }
                        EngineMsg::Stop => {
                            stop_session(models, lid_model, langs, engine_rx, &mut session, &mut mic, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step, out_tx);
                        }
                        EngineMsg::Clear => {
                            tb.clear_all();
                        }
                        EngineMsg::Ping => {
                            send_json(out_tx, json!({ "type": "pong", "recording": session.is_some() }));
                        }
                        EngineMsg::Shutdown => {
                            mic.take();
                            session.take();
                            return InnerExit::Shutdown;
                        }
                        EngineMsg::Audio(chunk) => {
                            if session.is_some() {
                                process_audio(models, lid_model, langs, &chunk, &mut session, &mut tb, &mut audio_buf, &lang_mode, &mut current_lang, &mut lid_step);
                            }
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                mic.take();
                return InnerExit::Shutdown;
            }
        }

        if tb.dirty {
            emit_text(out_tx, &mut tb, session.is_some());
        }
        if session.is_some() && last_eq.elapsed() >= Duration::from_millis(40) {
            last_eq = Instant::now();
            if let Ok(guard) = levels.lock() {
                send_json(out_tx, json!({ "type": "levels", "bars": *guard }));
            }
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
                    let lang = v.get("lang").and_then(Value::as_str)
                        .or_else(|| v.get("mode").and_then(Value::as_str))
                        .unwrap_or("ru_en")
                        .to_string();
                    let pack = v.get("packPath").and_then(Value::as_str).filter(|s| !s.is_empty() && *s != "embedded").map(str::to_string);
                    let msg = match cmd {
                        "start" => Some(EngineMsg::Start { lang, pack }),
                        "stop" => Some(EngineMsg::Stop),
                        "lang" => Some(EngineMsg::SetLang { lang, pack }),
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

    let vad_bytes = match gunzip(VAD_GZ) {
        Ok(b) => b,
        Err(e) => {
            send_json(&out_tx, json!({ "type": "error", "message": e }));
            return;
        }
    };
    let para_bytes = gunzip(PARA_GZ).ok();
    let threads = std::thread::available_parallelism().map(|n| n.get().min(4)).unwrap_or(2);

    let mut lid_model = match gunzip(LID_GZ) {
        Ok(b) => match lid::Model::from_bytes(&b) {
            Ok(m) => m,
            Err(e) => {
                send_json(&out_tx, json!({ "type": "error", "message": format!("LID: {e}") }));
                return;
            }
        },
        Err(e) => {
            send_json(&out_tx, json!({ "type": "error", "message": format!("LID: {e}") }));
            return;
        }
    };
    let _ = lid_model.set_vad(&vad_bytes);
    lid_model.set_threads(threads);

    let levels: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(vec![0.0f32; N_BARS]));
    let mut cur_pack: Option<String> = None;
    let mut lang_mode = "ru_en".to_string();
    let mut resume = false;
    let mut first = true;

    loop {
        let (models, langs) = match load_pack_models(&cur_pack, &vad_bytes, para_bytes.as_deref(), threads) {
            Ok(v) => v,
            Err(e) => {
                send_json(&out_tx, json!({ "type": "error", "message": e }));
                if cur_pack.is_some() {
                    cur_pack = None;
                    lang_mode = "ru_en".to_string();
                    send_json(&out_tx, json!({ "type": "lang", "lang": lang_mode }));
                    continue;
                }
                return;
            }
        };

        if first {
            send_json(&out_tx, json!({ "type": "ready", "langs": langs, "pack": "embedded" }));
            first = false;
        } else {
            send_json(&out_tx, json!({ "type": "pack_ready", "pack": cur_pack, "langs": langs, "lang": lang_mode }));
        }

        match run_inner(&models, &lid_model, &langs, &engine_tx, &engine_rx, &out_tx, &levels, cur_pack.clone(), lang_mode.clone(), resume) {
            InnerExit::Switch { pack, lang, resume: r } => {
                cur_pack = pack;
                lang_mode = lang;
                resume = r;
            }
            InnerExit::Shutdown => return,
        }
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
