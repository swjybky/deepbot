//! Cross-platform native microphone capture (`deepbot/native::DesktopVoice`).
//!
//! Captures audio from the system default input device via `cpal` on a dedicated audio owner
//! thread (never blocking GTK/UI threads), downmixes and linearly resamples in real time to
//! 16 kHz / mono / 16-bit signed PCM WAV capped strictly at 60 seconds (~1.92 MiB), and streams
//! normalized RMS levels for live pet waveform rendering.

use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use nsh_core::prelude::JsObject;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
#[cfg(test)]
pub const MAX_DURATION_MS: u32 = 60_000;
pub const MAX_PCM_SAMPLES: usize = (TARGET_SAMPLE_RATE as usize) * 60;
#[cfg(test)]
pub const MAX_WAV_BYTES: usize = 44 + MAX_PCM_SAMPLES * 2;
const LEVEL_EMIT_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct VoiceCapability {
    pub supported: bool,
    pub has_input_device: bool,
    pub reason: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RecordedWav {
    pub wav_base64: String,
    pub duration_ms: u32,
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct VoiceNativeEvent {
    pub kind: String,
    pub level: Option<f64>,
    pub reason: Option<String>,
}

impl VoiceNativeEvent {
    fn level(level: f64) -> Self {
        Self {
            kind: "level".into(),
            level: Some(level.clamp(0.0, 1.0)),
            reason: None,
        }
    }

    fn limit_reached() -> Self {
        Self {
            kind: "limit_reached".into(),
            level: None,
            reason: None,
        }
    }

    fn interrupted(reason: impl Into<String>) -> Self {
        Self {
            kind: "interrupted".into(),
            level: None,
            reason: Some(reason.into()),
        }
    }
}

/// Real-time streaming downmixer & linear resampler to 16 kHz mono 16-bit PCM.
#[derive(Debug, Clone)]
pub struct Mono16kResampler {
    src_rate: u32,
    channels: usize,
    step: f64,
    phase: f64,
    prev_sample: Option<f32>,
}

impl Mono16kResampler {
    pub fn new(src_rate: u32, channels: usize) -> Self {
        let rate = src_rate.max(1);
        Self {
            src_rate: rate,
            channels: channels.max(1),
            step: rate as f64 / TARGET_SAMPLE_RATE as f64,
            phase: 0.0,
            prev_sample: None,
        }
    }

    /// Consumes interleaved `f32` samples in `[-1.0, 1.0]`, appends resampled 16 kHz mono `i16`
    /// samples into `out` up to `max_samples`, and returns `(normalized_rms_level, hit_cap)`.
    pub fn push_f32(&mut self, interleaved: &[f32], out: &mut Vec<i16>, max_samples: usize) -> (f64, bool) {
        let ch = self.channels;
        let frames = interleaved.len() / ch;
        if frames == 0 {
            return (0.0, out.len() >= max_samples);
        }

        let mut mono = Vec::with_capacity(frames);
        let inv_ch = 1.0_f32 / ch as f32;
        for frame in interleaved.chunks_exact(ch) {
            let mut sum = 0.0_f32;
            for &s in frame {
                sum += s;
            }
            mono.push((sum * inv_ch).clamp(-1.0, 1.0));
        }

        let level = compute_rms_level(&mono);

        if out.len() >= max_samples {
            return (level, true);
        }

        let mut hit_cap = false;
        if self.src_rate == TARGET_SAMPLE_RATE {
            for &s in &mono {
                if out.len() >= max_samples {
                    hit_cap = true;
                    break;
                }
                out.push(f32_to_i16(s));
            }
            self.prev_sample = mono.last().copied();
            if out.len() >= max_samples {
                hit_cap = true;
            }
            return (level, hit_cap);
        }

        // Streaming linear interpolation with fractional phase continuity across chunks.
        let prev = self.prev_sample.unwrap_or(mono[0]);
        let len_f = mono.len() as f64;
        while self.phase < len_f {
            if out.len() >= max_samples {
                hit_cap = true;
                break;
            }
            let idx = self.phase.floor() as isize;
            let frac = (self.phase - idx as f64) as f32;
            let s0 = if idx <= 0 {
                prev
            } else {
                mono[(idx - 1) as usize]
            };
            let s1 = mono[(idx as usize).min(mono.len() - 1)];
            let interp = s0 + (s1 - s0) * frac;
            out.push(f32_to_i16(interp));
            self.phase += self.step;
        }
        self.phase -= len_f;
        if self.phase < 0.0 {
            self.phase = 0.0;
        }
        self.prev_sample = mono.last().copied();
        if out.len() >= max_samples {
            hit_cap = true;
        }
        (level, hit_cap)
    }

    pub fn push_i16(&mut self, interleaved: &[i16], out: &mut Vec<i16>, max_samples: usize) -> (f64, bool) {
        let converted: Vec<f32> = interleaved
            .iter()
            .map(|&s| (s as f32 / 32768.0).clamp(-1.0, 1.0))
            .collect();
        self.push_f32(&converted, out, max_samples)
    }

    pub fn push_u16(&mut self, interleaved: &[u16], out: &mut Vec<i16>, max_samples: usize) -> (f64, bool) {
        let converted: Vec<f32> = interleaved
            .iter()
            .map(|&s| ((s as f32 - 32768.0) / 32768.0).clamp(-1.0, 1.0))
            .collect();
        self.push_f32(&converted, out, max_samples)
    }
}

fn f32_to_i16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

/// Computes perceptual normalized RMS level in `[0.0, 1.0]` for waveform animation.
pub fn compute_rms_level(mono: &[f32]) -> f64 {
    if mono.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = mono.iter().map(|&s| (s as f64) * (s as f64)).sum();
    let rms = (sum_sq / mono.len() as f64).sqrt();
    if rms <= 1e-5 {
        return 0.0;
    }
    (rms * 4.5).sqrt().clamp(0.0, 1.0)
}

/// Computes PCM recording duration in milliseconds from 16 kHz sample count.
pub fn duration_ms_from_samples(samples: usize) -> u32 {
    ((samples as u64 * 1000) / TARGET_SAMPLE_RATE as u64) as u32
}

/// Encodes 16 kHz mono 16-bit signed PCM samples into a standard 44-byte RIFF/WAVE buffer.
pub fn encode_wav_16k_mono(pcm: &[i16]) -> Vec<u8> {
    let clamped_len = pcm.len().min(MAX_PCM_SAMPLES);
    let data_bytes = (clamped_len * 2) as u32;
    let riff_size = 36_u32.saturating_add(data_bytes);
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes()); // PCM fmt chunk size
    wav.extend_from_slice(&1_u16.to_le_bytes()); // AudioFormat = 1 (PCM)
    wav.extend_from_slice(&1_u16.to_le_bytes()); // NumChannels = 1 (mono)
    wav.extend_from_slice(&TARGET_SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(TARGET_SAMPLE_RATE * 2).to_le_bytes()); // ByteRate = 32000
    wav.extend_from_slice(&2_u16.to_le_bytes()); // BlockAlign = 2
    wav.extend_from_slice(&16_u16.to_le_bytes()); // BitsPerSample = 16
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in &pcm[..clamped_len] {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// Maps low-level audio errors to the canonical recorder codes aligned with `recorderErrorMessage`.
pub fn classify_audio_error(raw: &str) -> &'static str {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("permission") || lower.contains("not allowed") || lower.contains("access denied") || lower.contains("eacces") {
        return "not-allowed";
    }
    if lower.contains("busy") || lower.contains("in use") || lower.contains("ebusy") {
        return "busy";
    }
    "audio-capture"
}

static VOICE_EVENTS: OnceLock<(
    async_channel::Sender<VoiceNativeEvent>,
    async_channel::Receiver<VoiceNativeEvent>,
)> = OnceLock::new();

fn events() -> &'static (
    async_channel::Sender<VoiceNativeEvent>,
    async_channel::Receiver<VoiceNativeEvent>,
) {
    VOICE_EVENTS.get_or_init(|| async_channel::bounded(64))
}

fn push_event(event: VoiceNativeEvent) {
    let tx = &events().0;
    // Level samples are disposable. Never let one evict an interruption or duration limit.
    if event.kind == "level" {
        let _ = tx.try_send(event);
    } else {
        let _ = tx.force_send(event);
    }
}

pub async fn next_event() -> Option<VoiceNativeEvent> {
    events().1.recv().await.ok()
}

struct CaptureShared {
    resampler: Mono16kResampler,
    pcm: Vec<i16>,
    last_level_at: Instant,
    limit_emitted: bool,
}

struct ActiveCapture {
    _stream: cpal::Stream,
    shared: Arc<Mutex<CaptureShared>>,
}

enum AudioCommand {
    Probe(async_channel::Sender<VoiceCapability>),
    Start(async_channel::Sender<Result<(), String>>),
    Stop(async_channel::Sender<Result<RecordedWav, String>>),
    Cancel(async_channel::Sender<Result<(), String>>),
}

static AUDIO_TX: OnceLock<mpsc::Sender<AudioCommand>> = OnceLock::new();

fn audio_sender() -> &'static mpsc::Sender<AudioCommand> {
    AUDIO_TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<AudioCommand>();
        std::thread::Builder::new()
            .name("deepbot-voice-audio".into())
            .spawn(move || audio_thread_main(rx))
            .expect("spawn voice audio thread");
        tx
    })
}

fn probe_input_device() -> VoiceCapability {
    let host = cpal::default_host();
    match host.default_input_device() {
        Some(device) => match device.default_input_config() {
            Ok(_) => VoiceCapability {
                supported: true,
                has_input_device: true,
                reason: None,
                detail: None,
            },
            Err(err) => VoiceCapability {
                supported: false,
                has_input_device: false,
                reason: Some(classify_audio_error(&err.to_string()).into()),
                detail: Some("默认麦克风配置不可用".into()),
            },
        },
        None => VoiceCapability {
            supported: false,
            has_input_device: false,
            reason: Some("audio-capture".into()),
            detail: Some("未检测到可用麦克风设备".into()),
        },
    }
}

fn start_capture() -> Result<ActiveCapture, String> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "audio-capture".to_owned())?;
    let supported_config = device
        .default_input_config()
        .map_err(|e| classify_audio_error(&e.to_string()).to_owned())?;
    let sample_format = supported_config.sample_format();
    let config: cpal::StreamConfig = supported_config.into();
    let src_rate = config.sample_rate.0;
    let channels = config.channels as usize;

    let shared = Arc::new(Mutex::new(CaptureShared {
        resampler: Mono16kResampler::new(src_rate, channels),
        pcm: Vec::with_capacity(TARGET_SAMPLE_RATE as usize * 8),
        last_level_at: Instant::now() - LEVEL_EMIT_INTERVAL,
        limit_emitted: false,
    }));

    let err_fn = |err: cpal::StreamError| {
        push_event(VoiceNativeEvent::interrupted(classify_audio_error(&err.to_string())));
    };

    let stream = match sample_format {
        cpal::SampleFormat::F32 => {
            let s = Arc::clone(&shared);
            device.build_input_stream(
                &config,
                move |data: &[f32], _| on_audio_chunk(&s, |st| st.resampler.push_f32(data, &mut st.pcm, MAX_PCM_SAMPLES)),
                err_fn,
                None,
            )
        }
        cpal::SampleFormat::I16 => {
            let s = Arc::clone(&shared);
            device.build_input_stream(
                &config,
                move |data: &[i16], _| on_audio_chunk(&s, |st| st.resampler.push_i16(data, &mut st.pcm, MAX_PCM_SAMPLES)),
                err_fn,
                None,
            )
        }
        cpal::SampleFormat::U16 => {
            let s = Arc::clone(&shared);
            device.build_input_stream(
                &config,
                move |data: &[u16], _| on_audio_chunk(&s, |st| st.resampler.push_u16(data, &mut st.pcm, MAX_PCM_SAMPLES)),
                err_fn,
                None,
            )
        }
        _ => return Err("audio-capture".to_owned()),
    }
    .map_err(|e| classify_audio_error(&e.to_string()).to_owned())?;

    stream
        .play()
        .map_err(|e| classify_audio_error(&e.to_string()).to_owned())?;

    Ok(ActiveCapture {
        _stream: stream,
        shared,
    })
}

fn on_audio_chunk<F>(shared: &Arc<Mutex<CaptureShared>>, push: F)
where
    F: FnOnce(&mut CaptureShared) -> (f64, bool),
{
    let Ok(mut guard) = shared.lock() else {
        return;
    };
    if guard.limit_emitted {
        return;
    }
    let (level, hit_cap) = push(&mut guard);
    let now = Instant::now();
    if now.saturating_duration_since(guard.last_level_at) >= LEVEL_EMIT_INTERVAL {
        guard.last_level_at = now;
        push_event(VoiceNativeEvent::level(level));
    }
    if hit_cap && !guard.limit_emitted {
        guard.limit_emitted = true;
        push_event(VoiceNativeEvent::limit_reached());
    }
}

fn audio_thread_main(rx: mpsc::Receiver<AudioCommand>) {
    let mut active: Option<ActiveCapture> = None;
    while let Ok(cmd) = rx.recv() {
        match cmd {
            AudioCommand::Probe(reply) => {
                let _ = reply.try_send(probe_input_device());
            }
            AudioCommand::Start(reply) => {
                if active.is_some() {
                    let _ = reply.try_send(Err("busy".into()));
                    continue;
                }
                match start_capture() {
                    Ok(capture) => {
                        active = Some(capture);
                        let _ = reply.try_send(Ok(()));
                    }
                    Err(code) => {
                        let _ = reply.try_send(Err(code));
                    }
                }
            }
            AudioCommand::Stop(reply) => {
                let Some(capture) = active.take() else {
                    let _ = reply.try_send(Ok(RecordedWav {
                        wav_base64: String::new(),
                        duration_ms: 0,
                    }));
                    continue;
                };
                // Drop stream first to release the audio device immediately before encoding.
                drop(capture._stream);
                let pcm = match capture.shared.lock() {
                    Ok(mut guard) => std::mem::take(&mut guard.pcm),
                    Err(_) => Vec::new(),
                };
                let duration_ms = duration_ms_from_samples(pcm.len());
                let wav_bytes = encode_wav_16k_mono(&pcm);
                let wav_base64 = base64::engine::general_purpose::STANDARD.encode(wav_bytes);
                let _ = reply.try_send(Ok(RecordedWav {
                    wav_base64,
                    duration_ms,
                }));
            }
            AudioCommand::Cancel(reply) => {
                if let Some(capture) = active.take() {
                    drop(capture._stream);
                    if let Ok(mut guard) = capture.shared.lock() {
                        guard.pcm.clear();
                    }
                }
                let _ = reply.try_send(Ok(()));
            }
        }
    }
}

pub async fn probe() -> VoiceCapability {
    let (tx, rx) = async_channel::bounded(1);
    if audio_sender().send(AudioCommand::Probe(tx)).is_err() {
        return VoiceCapability {
            supported: false,
            has_input_device: false,
            reason: Some("audio-capture".into()),
            detail: Some("录音服务未启动".into()),
        };
    }
    rx.recv().await.unwrap_or_else(|_| VoiceCapability {
        supported: false,
        has_input_device: false,
        reason: Some("audio-capture".into()),
        detail: Some("无法探测麦克风".into()),
    })
}

pub async fn start() -> Result<(), String> {
    let (tx, rx) = async_channel::bounded(1);
    audio_sender()
        .send(AudioCommand::Start(tx))
        .map_err(|_| "audio-capture".to_owned())?;
    rx.recv().await.map_err(|_| "audio-capture".to_owned())?
}

pub async fn stop() -> Result<RecordedWav, String> {
    let (tx, rx) = async_channel::bounded(1);
    audio_sender()
        .send(AudioCommand::Stop(tx))
        .map_err(|_| "audio-capture".to_owned())?;
    rx.recv().await.map_err(|_| "audio-capture".to_owned())?
}

pub async fn cancel() -> Result<(), String> {
    let (tx, rx) = async_channel::bounded(1);
    audio_sender()
        .send(AudioCommand::Cancel(tx))
        .map_err(|_| "audio-capture".to_owned())?;
    rx.recv().await.map_err(|_| "audio-capture".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_updates_never_discard_a_recorder_interruption() {
        let (tx, rx) = events();
        let interrupted = VoiceNativeEvent::interrupted("audio-capture");
        push_event(interrupted.clone());
        for _ in 0..=tx.capacity().unwrap() {
            push_event(VoiceNativeEvent::level(0.4));
        }
        let pending = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(pending.contains(&interrupted));
    }

    #[test]
    fn encodes_standard_16khz_mono_16bit_pcm_wav_header() {
        let pcm = vec![0_i16; 16_000]; // 1 second
        let wav = encode_wav_16k_mono(&pcm);
        assert_eq!(wav.len(), 44 + 32_000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), 36 + 32_000);
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(u32::from_le_bytes(wav[16..20].try_into().unwrap()), 16);
        assert_eq!(u16::from_le_bytes(wav[20..22].try_into().unwrap()), 1); // PCM
        assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 1); // mono
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), 32_000); // byteRate
        assert_eq!(u16::from_le_bytes(wav[32..34].try_into().unwrap()), 2); // blockAlign
        assert_eq!(u16::from_le_bytes(wav[34..36].try_into().unwrap()), 16); // bitsPerSample
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 32_000);
        assert_eq!(duration_ms_from_samples(pcm.len()), 1000);
    }

    #[test]
    fn resamples_48khz_stereo_and_44100hz_mono_to_16khz_mono() {
        // 48 kHz stereo (0.5 s = 24,000 stereo frames) -> 8,000 mono samples at 16 kHz.
        let mut r48 = Mono16kResampler::new(48_000, 2);
        let mut out48 = Vec::new();
        let stereo: Vec<f32> = (0..24_000)
            .flat_map(|i| {
                let v = ((i as f32 / 48_000.0) * 2.0 * std::f32::consts::PI * 440.0).sin() * 0.5;
                [v, v]
            })
            .collect();
        // Feed in small streaming chunks to test phase continuity across callbacks.
        for chunk in stereo.chunks(960) {
            let (lvl, capped) = r48.push_f32(chunk, &mut out48, MAX_PCM_SAMPLES);
            assert!(lvl > 0.2 && lvl <= 1.0);
            assert!(!capped);
        }
        assert!((out48.len() as isize - 8_000).abs() <= 2);
        assert!((duration_ms_from_samples(out48.len()) as i32 - 500).abs() <= 1);

        // 44.1 kHz mono (1.0 s = 44,100 frames) -> ~16,000 mono samples at 16 kHz.
        let mut r44 = Mono16kResampler::new(44_100, 1);
        let mut out44 = Vec::new();
        let mono44 = vec![0.25_f32; 44_100];
        for chunk in mono44.chunks(512) {
            r44.push_f32(chunk, &mut out44, MAX_PCM_SAMPLES);
        }
        assert!((out44.len() as isize - 16_000).abs() <= 3);
    }

    #[test]
    fn strictly_caps_60s_pcm_buffer_under_4mib() {
        let mut resampler = Mono16kResampler::new(16_000, 1);
        let mut out = Vec::new();
        let one_sec = vec![0.1_f32; 16_000];
        let mut capped = false;
        for _ in 0..65 {
            let (_, hit) = resampler.push_f32(&one_sec, &mut out, MAX_PCM_SAMPLES);
            if hit {
                capped = true;
            }
        }
        assert!(capped);
        assert_eq!(out.len(), MAX_PCM_SAMPLES);
        assert_eq!(duration_ms_from_samples(out.len()), MAX_DURATION_MS);
        let wav = encode_wav_16k_mono(&out);
        assert_eq!(wav.len(), MAX_WAV_BYTES);
        assert!(wav.len() <= 4 * 1024 * 1024, "60s WAV must stay strictly <= 4 MiB");
        assert!(wav.len() < 2 * 1024 * 1024, "60s 16kHz mono WAV should be under 2 MiB");
    }

    #[test]
    fn computes_rms_level_and_classifies_recorder_errors() {
        assert_eq!(compute_rms_level(&[]), 0.0);
        assert_eq!(compute_rms_level(&[0.0; 128]), 0.0);
        let loud = compute_rms_level(&[0.5; 128]);
        assert!(loud > 0.5 && loud <= 1.0);
        assert_eq!(classify_audio_error("Permission denied (EACCES)"), "not-allowed");
        assert_eq!(classify_audio_error("Device or resource busy"), "busy");
        assert_eq!(classify_audio_error("No default input device"), "audio-capture");
    }
}
