//! Synthesised text input — types into whichever window currently has
//! keyboard focus on the user's desktop.
//!
//! ## How it works
//!
//! We use the [`enigo`](https://docs.rs/enigo) crate. On Windows that means
//! `SendInput` with `KEYEVENTF_UNICODE` (the `VK_PACKET` mechanism), which
//! works in essentially every app that accepts keyboard input — Notepad,
//! Word, browser inputs, VS Code, Teams, terminals, etc. On macOS it uses
//! CGEvent; on Linux it uses XTest (X11) or the equivalent on Wayland.
//!
//! ## Why this isn't `target.inject` (the older bridge stub)
//!
//! The older spec envisaged capturing an HWND/AXUIElement snapshot of the
//! "target" the moment the hotkey was pressed and re-targeting injection
//! to that specific window. That's better UX (clicking on the pill mid-
//! sentence doesn't redirect the typing), but the implementation is much
//! larger (per-platform window enumeration + per-platform accessibility
//! APIs). This module is the MVP: type into whatever has focus *right
//! now*. The user is responsible for not stealing focus while dictating.
//!
//! ## Caveats / known sharp edges
//!
//! - **DirectInput games** ignore `VK_PACKET`; injection appears to do
//!   nothing. Not a use case we care about for dictation.
//! - **Password fields** typically accept the typed characters but might
//!   reject paste from clipboard managers. Unicode SendInput is fine
//!   there in practice, but we still log a warning if our own window
//!   advertises a password input.
//! - **Modifier keys held by the user** (e.g. the user is still pressing
//!   the global-shortcut Alt) can corrupt the injected text. Enigo
//!   serialises its key events with the OS so this is rare, but if we
//!   see complaints we'd add a `release_held_modifiers` pre-step.

use std::sync::Mutex;

use enigo::{Enigo, Keyboard, Settings};
use once_cell::sync::Lazy;
use serde::Serialize;
use thiserror::Error;
use tracing::{info, warn};

/// `Enigo::new` does platform-specific setup (e.g. obtaining a Win32 input
/// handle). Holding a single instance avoids paying that cost per call
/// during a fast burst of transcribed segments. The mutex serialises
/// access — concurrent typing into the same focused field would only
/// interleave keystrokes anyway.
static ENIGO: Lazy<Mutex<Option<Enigo>>> = Lazy::new(|| Mutex::new(None));

#[derive(Debug, Error)]
pub enum InjectionError {
    #[error("Failed to initialise input simulator: {0}")]
    Init(String),
    #[error("Failed to inject text: {0}")]
    Type(String),
    #[error("Empty payload")]
    Empty,
    #[error("Payload too large ({size} chars; max {max})")]
    TooLarge { size: usize, max: usize },
}

impl Serialize for InjectionError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("InjectionError", 2)?;
        let kind = match self {
            InjectionError::Init(_) => "Init",
            InjectionError::Type(_) => "Type",
            InjectionError::Empty => "Empty",
            InjectionError::TooLarge { .. } => "TooLarge",
        };
        s.serialize_field("kind", kind)?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

/// Hard ceiling on a single inject call. Sane transcribed fragments are
/// well under 1 KB; this guards against runaway payloads being typed at
/// 5–20 chars/ms into the user's editor.
const MAX_INJECT_CHARS: usize = 8 * 1024;

/// Types `text` into the currently-focused window via OS-level
/// synthesised keystrokes. Returns once the OS has accepted the events
/// (it doesn't wait for the target to render them).
pub fn inject_text(text: &str) -> Result<(), InjectionError> {
    if text.is_empty() {
        return Err(InjectionError::Empty);
    }
    if text.chars().count() > MAX_INJECT_CHARS {
        return Err(InjectionError::TooLarge {
            size: text.chars().count(),
            max: MAX_INJECT_CHARS,
        });
    }

    let mut guard = ENIGO
        .lock()
        .map_err(|e| InjectionError::Init(format!("mutex poisoned: {e}")))?;

    if guard.is_none() {
        let e = Enigo::new(&Settings::default())
            .map_err(|e| InjectionError::Init(e.to_string()))?;
        *guard = Some(e);
    }
    let enigo = guard.as_mut().expect("just initialised");

    info!("injecting {} chars into focused window", text.chars().count());
    if let Err(e) = enigo.text(text) {
        // Common failure on Windows: caller's foreground window changed
        // mid-call (e.g. UAC dialog stole focus). Surface the error so the
        // renderer can show a banner; don't poison the static.
        warn!("enigo.text failed: {e}");
        return Err(InjectionError::Type(e.to_string()));
    }
    Ok(())
}
