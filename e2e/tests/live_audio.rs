//! What the live voice plays (UI-181) in headless Chromium, against a daemon on the fake launcher: the window's peer
//! talks to a realtime voice service inside the page (`live_audio/service.js`), a real WebRTC call that plays a
//! recorded realtime voice at its own level (`live_audio/voice.ogg`) and replays the `oai-events` of a real call: the
//! voice talks unasked after the context appends and goes on over the user's first words, then answers. The test reads
//! what reached the speakers: nothing before the answer, and the answer at a phone's speech level without clipping.

use anyhow::Context as _;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use e2e::Journey;
use omfp_daemon::agent::{FakeLauncher, FakeLive};

const SERVICE: &str = include_str!("live_audio/service.js");
const VOICE: &[u8] = include_bytes!("live_audio/voice.ogg");

/// The speakers' level every 20 ms: page time (ms), Web Audio's RMS and peak, and whether a media element played the
/// voice itself.
type Level = (f64, f64, f64, bool);

/// Digital silence after the hold's gain of 0, with room for rounding.
const SILENT_RMS: f64 = 0.001;
/// The answer's speech level at the speakers: −16.5 dBFS (the recorded voice arrives near −27 dBFS; levelled ≈ −13).
const SPEECH_RMS: f64 = 0.15;
/// A window above this RMS holds speech (the answer's pauses do not count toward its level).
const SPEECH_FRAME: f64 = 0.01;

// spec: UI-181
#[tokio::test(flavor = "multi_thread")]
async fn the_voice_is_silent_until_it_answers_then_plays_at_speech_level() -> anyhow::Result<()> {
    let launcher = FakeLauncher::new();
    launcher.script_live(FakeLive::connect(Vec::new()));
    let journey = Journey::start_fake(launcher.clone()).await?;
    journey.connected().await?;
    journey.create_thread("voice").await?;

    journey
        .eval(SERVICE, vec![STANDARD.encode(VOICE).into()])
        .await?;
    journey.click("[data-testid=live-mic]").await?;
    journey
        .until("the replayed call to end", async |page| {
            let state = page
                .eval(
                    "return { done: window.__liveAudio.done, error: window.__liveAudio.error };",
                    Vec::new(),
                )
                .await?;
            if let Some(error) = state["error"].as_str() {
                anyhow::bail!("the voice service failed: {error}");
            }
            Ok((state["done"] == true).then_some(()))
        })
        .await?;
    let audio = journey
        .eval("return window.__liveAudio;", Vec::new())
        .await?;
    let mark = |name: &str| {
        audio["marks"][name]
            .as_f64()
            .with_context(|| format!("the service marked no `{name}`"))
    };
    // When the service got the first context append, and when it started the answer.
    let (appended, answer_at) = (mark("appended")?, mark("answer")?);
    let levels: Vec<Level> = serde_json::from_value(audio["levels"].clone())?;

    // Before the answer: the unasked talk, also once the user started speaking over it, never reaches the speakers.
    let heard: Vec<String> = levels
        .iter()
        .filter(|&&(t, rms, _, element)| {
            (appended..answer_at).contains(&t) && (rms > SILENT_RMS || element)
        })
        .map(|&(t, rms, _, element)| {
            format!(
                "{:.0} ms after the first append: rms {rms:.3}{}",
                t - appended,
                if element { ", media element" } else { "" }
            )
        })
        .collect();
    assert_eq!(
        heard,
        Vec::<String>::new(),
        "the voice was heard before it answered"
    );

    // The answer: loud enough for a phone's speaker, never clipping.
    let answer: Vec<&Level> = levels
        .iter()
        .filter(|(t, ..)| (answer_at..answer_at + 3600.0).contains(t))
        .collect();
    let speech: Vec<f64> = answer
        .iter()
        .map(|&&(_, rms, ..)| rms)
        .filter(|rms| *rms > SPEECH_FRAME)
        .collect();
    assert!(
        speech.len() > 20,
        "the answer reached the speakers: {} windows of speech",
        speech.len()
    );
    #[allow(clippy::cast_precision_loss)]
    let level = (speech.iter().map(|rms| rms * rms).sum::<f64>() / speech.len() as f64).sqrt();
    assert!(
        level >= SPEECH_RMS,
        "the answer plays at rms {level:.3} ({:.1} dBFS), under {SPEECH_RMS}",
        20.0 * level.log10()
    );
    let peak = answer
        .iter()
        .map(|&&(_, _, peak, _)| peak)
        .fold(0.0, f64::max);
    assert!(peak < 1.0, "the answer clips: peak {peak:.3}");

    journey.finish("live voice audio").await
}
