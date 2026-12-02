//! What the live voice plays (UI-532, UI-533) in headless Chromium, against a daemon on the fake launcher: the window's
//! peer talks to a realtime voice service inside the page (`live_audio/service.js`), a real WebRTC call that plays a
//! recorded realtime voice at its own level (`live_audio/voice.ogg`) and replays the `oai-events` of a real call: the
//! voice talks unasked after the context appends and goes on over the user's first words, then answers. The test reads
//! what reached the speakers: the ready cue once the peer connected, then nothing before the answer, and the answer at
//! a phone's speech level without clipping.

use anyhow::Context as _;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use e2e::Journey;
use omfp_daemon::agent::{FakeLauncher, FakeLive};

const SERVICE: &str = include_str!("live_audio/service.js");
const VOICE: &[u8] = include_bytes!("live_audio/voice.ogg");

/// The speakers' level every 20 ms: page time (ms), Web Audio's RMS and peak, whether a media element played the
/// voice itself, and the live panel's status.
type Level = (f64, f64, f64, bool, Option<String>);

/// Digital silence after the hold's gain of 0, with room for rounding.
const SILENT_RMS: f64 = 0.001;
/// The ready cue lasts 0.3 s; this long after the peer connected the speakers are silent again.
const CUE_MS: f64 = 450.0;
/// The cue's loudest 20 ms reach at least this RMS.
const CUE_RMS: f64 = 0.05;
/// The answer's speech level at the speakers: −16.5 dBFS (the recorded voice arrives near −27 dBFS; levelled ≈ −13).
const SPEECH_RMS: f64 = 0.15;
/// A window above this RMS holds speech (the answer's pauses do not count toward its level).
const SPEECH_FRAME: f64 = 0.01;

// spec: UI-532, UI-533
#[tokio::test(flavor = "multi_thread")]
async fn a_cue_when_the_voice_hears_the_user_then_silence_until_it_answers_at_speech_level()
-> anyhow::Result<()> {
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
    // When the window's peer connected, and when the service started the answer.
    let (connected, answer_at) = (mark("connected")?, mark("answer")?);
    let levels: Vec<Level> = serde_json::from_value(audio["levels"].clone())?;

    // The ready cue as soon as the peer connected, and one short vibration.
    let cue = levels
        .iter()
        .filter(|(t, ..)| (connected..connected + CUE_MS).contains(t))
        .map(|&(_, rms, ..)| rms)
        .fold(0.0, f64::max);
    assert!(cue >= CUE_RMS, "the ready cue played: rms {cue:.3}");
    assert_eq!(
        audio["vibrations"],
        serde_json::json!([60]),
        "one vibration with the cue"
    );
    let status_at = |at: f64| {
        levels
            .iter()
            .find(|(t, ..)| *t >= at)
            .and_then(|(.., status)| status.as_deref())
    };
    assert_eq!(
        status_at(connected + CUE_MS),
        Some("listening"),
        "the panel listens"
    );

    // The panel shows the voice speaking only once the user hears it.
    let speaking: Vec<f64> = levels
        .iter()
        .filter(|(t, .., status)| {
            (connected..answer_at).contains(t) && status.as_deref() == Some("speaking")
        })
        .map(|(t, ..)| t - connected)
        .collect();
    assert_eq!(
        speaking,
        Vec::<f64>::new(),
        "`speaking` before the voice was heard"
    );

    // Nothing else before the answer: the unasked talk, also once the user started speaking over it, never reaches
    // the speakers.
    let heard: Vec<String> = levels
        .iter()
        .filter(|&&(t, rms, _, element, _)| {
            (t < connected || (connected + CUE_MS..answer_at).contains(&t))
                && (rms > SILENT_RMS || element)
        })
        .map(|&(t, rms, _, element, _)| {
            format!(
                "{:.0} ms after the peer connected: rms {rms:.3}{}",
                t - connected,
                if element { ", media element" } else { "" }
            )
        })
        .collect();
    assert_eq!(
        heard,
        Vec::<String>::new(),
        "the voice was heard before it answered"
    );

    assert_answer_level(&levels, answer_at);

    journey.finish("live voice audio").await
}

/// The answer, the 3.6 s from `answer_at`: loud enough for a phone's speaker, never clipping.
fn assert_answer_level(levels: &[Level], answer_at: f64) {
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
        .map(|&&(_, _, peak, ..)| peak)
        .fold(0.0, f64::max);
    assert!(peak < 1.0, "the answer clips: peak {peak:.3}");
}
