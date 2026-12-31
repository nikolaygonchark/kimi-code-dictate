use std::f32::consts::PI;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use crate::EngineMsg;

pub const N_BARS: usize = 20;

pub struct MicHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl Drop for MicHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

struct Resampler {
    ratio: f64,
    pos: f64,
    buf: Vec<f32>,
}

impl Resampler {
    fn new(from: u32, to: u32) -> Self {
        Self { ratio: from as f64 / to as f64, pos: 0.0, buf: Vec::new() }
    }

    fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.buf.extend_from_slice(input);
        while self.pos + 1.0 < self.buf.len() as f64 {
            let idx = self.pos as usize;
            let frac = (self.pos - idx as f64) as f32;
            out.push(self.buf[idx] + frac * (self.buf[idx + 1] - self.buf[idx]));
            self.pos += self.ratio;
        }
        let drop_n = (self.pos.floor() as usize).min(self.buf.len());
        if drop_n > 0 {
            self.buf.drain(..drop_n);
            self.pos -= drop_n as f64;
        }
    }
}

fn band_freqs() -> [f32; N_BARS] {
    let mut f = [0.0f32; N_BARS];
    let (lo, hi) = (140.0f32, 6800.0f32);
    for (i, item) in f.iter_mut().enumerate() {
        *item = lo * (hi / lo).powf(i as f32 / (N_BARS - 1) as f32);
    }
    f
}

fn update_levels(window: &[f32], levels: &Arc<Mutex<Vec<f32>>>, smooth: &mut [f32; N_BARS]) {
    const N: usize = 512;
    if window.len() < N {
        return;
    }
    let mut rms_sq = 0.0f32;
    let mut x = [0.0f32; N];
    for (i, s) in window.iter().enumerate() {
        let w = 0.5 - 0.5 * (2.0 * PI * i as f32 / (N - 1) as f32).cos();
        x[i] = s * w;
        rms_sq += s * s;
    }
    let rms = (rms_sq / window.len() as f32).sqrt();
    let gate = ((rms - 0.004) / 0.03).clamp(0.0, 1.0);
    let freqs = band_freqs();

    let mut next = [0.0f32; N_BARS];
    for (k, &f) in freqs.iter().enumerate() {
        let omega = 2.0 * PI * f / 16000.0;
        let coeff = 2.0 * omega.cos();
        let (mut s1, mut s2) = (0.0f32, 0.0f32);
        for &v in &x {
            let s = v + coeff * s1 - s2;
            s2 = s1;
            s1 = s;
        }
        let power = (s1 * s1 + s2 * s2 - coeff * s1 * s2).max(0.0);
        let mag = power.sqrt() / (N as f32 * 0.25);
        let db = 20.0 * (mag + 1e-6).log10();
        let target = ((db + 52.0) / 42.0).clamp(0.0, 1.0) * gate.max(0.05);
        let alpha = if target > smooth[k] { 0.55 } else { 0.2 };
        next[k] = smooth[k] + (target - smooth[k]) * alpha;
    }
    *smooth = next;
    if let Ok(mut guard) = levels.lock() {
        guard.copy_from_slice(&next);
    }
}

pub fn start_mic(
    audio_tx: Sender<EngineMsg>,
    levels: Arc<Mutex<Vec<f32>>>,
) -> Result<MicHandle, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();

    let join = std::thread::Builder::new()
        .name("mic-capture".into())
        .spawn(move || {
            let host = cpal::default_host();
            let device = match host.default_input_device() {
                Some(d) => d,
                None => {
                    let _ = init_tx.send(Err("Микрофон не найден. Проверьте подключение микрофона в Windows.".into()));
                    return;
                }
            };
            let supported = match device.default_input_config() {
                Ok(c) => c,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Не удалось открыть настройки микрофона: {e}")));
                    return;
                }
            };
            let rate = supported.sample_rate().0;
            let channels = supported.channels() as usize;
            let sample_format = supported.sample_format();
            let stream_config: cpal::StreamConfig = supported.into();
            let (pcm_tx, pcm_rx) = mpsc::channel::<Vec<f32>>();

            let build = |format: cpal::SampleFormat| -> Result<cpal::Stream, String> {
                let err_cb = |_| {};
                match format {
                    cpal::SampleFormat::F32 => device.build_input_stream(
                        &stream_config,
                        move |data: &[f32], _| {
                            let mut mono = Vec::with_capacity(data.len() / channels);
                            for frame in data.chunks(channels) {
                                mono.push(frame.iter().sum::<f32>() / channels as f32);
                            }
                            let _ = pcm_tx.send(mono);
                        },
                        err_cb,
                        None,
                    )
                    .map_err(|e| format!("Не удалось открыть микрофон: {e}")),
                    cpal::SampleFormat::I16 => device.build_input_stream(
                        &stream_config,
                        move |data: &[i16], _| {
                            let mut mono = Vec::with_capacity(data.len() / channels);
                            for frame in data.chunks(channels) {
                                let s = frame.iter().map(|&v| v as f32 / 32768.0).sum::<f32>();
                                mono.push(s / channels as f32);
                            }
                            let _ = pcm_tx.send(mono);
                        },
                        err_cb,
                        None,
                    )
                    .map_err(|e| format!("Не удалось открыть микрофон: {e}")),
                    cpal::SampleFormat::U16 => device.build_input_stream(
                        &stream_config,
                        move |data: &[u16], _| {
                            let mut mono = Vec::with_capacity(data.len() / channels);
                            for frame in data.chunks(channels) {
                                let s = frame.iter().map(|&v| (v as f32 - 32768.0) / 32768.0).sum::<f32>();
                                mono.push(s / channels as f32);
                            }
                            let _ = pcm_tx.send(mono);
                        },
                        err_cb,
                        None,
                    )
                    .map_err(|e| format!("Не удалось открыть микрофон: {e}")),
                    other => Err(format!("Формат микрофона {other:?} не поддерживается.")),
                }
            };

            let stream = match build(sample_format) {
                Ok(s) => s,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Не удалось открыть микрофон: {e}")));
                    return;
                }
            };
            if let Err(e) = stream.play() {
                let _ = init_tx.send(Err(format!("Не удалось запустить запись с микрофона: {e}")));
                return;
            }
            if init_tx.send(Ok(())).is_err() {
                return;
            }

            let mut resampler = Resampler::new(rate, 16000);
            let mut window: Vec<f32> = Vec::with_capacity(1024);
            let mut smooth = [0.0f32; N_BARS];
            let mut pending: Vec<f32> = Vec::new();
            let mut last_eq = Instant::now();

            while !stop_thread.load(Ordering::SeqCst) {
                match pcm_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(mono) => {
                        let mut rs = Vec::new();
                        resampler.push(&mono, &mut rs);
                        window.extend_from_slice(&rs);
                        if window.len() > 512 {
                            let excess = window.len() - 512;
                            window.drain(..excess);
                        }
                        pending.extend_from_slice(&rs);

                        if last_eq.elapsed() >= Duration::from_millis(20) {
                            update_levels(&window, &levels, &mut smooth);
                            last_eq = Instant::now();
                        }
                        if pending.len() >= 800 {
                            if audio_tx.send(EngineMsg::Audio(std::mem::take(&mut pending))).is_err() {
                                return;
                            }
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            if !pending.is_empty() {
                let _ = audio_tx.send(EngineMsg::Audio(pending));
            }
        })
        .map_err(|e| format!("Не удалось создать поток записи: {e}"))?;

    match init_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(())) => Ok(MicHandle { stop, join: Some(join) }),
        Ok(Err(e)) => {
            let _ = join.join();
            Err(e)
        }
        Err(_) => Err("Микрофон не ответил за 3 секунды.".into()),
    }
}
