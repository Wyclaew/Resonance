# Resonance

Lightweight, karma-based personal music player. **Mac & Windows** (Android planned: `docs/MOBILE.md`).

- **Lightweight:** Tauri 2 (Rust + system webview). Not Electron.
- **Source:** YouTube (yt-dlp). Spotify / YouTube Music playlists can be imported via link (**no key required** for Spotify).
- **Karma:** Reddit-style upvotes/downvotes on playlists — with time-decay scoring.
- **Learning recommendation:** A lightweight and explainable algorithm that learns what you vote for, **how much you actually listen to**, and **what you add to your playlists** based on the day/time. It discovers **new artists** in the styles you like; songs you love return at the right day/time.
- **Discover:** An endless discovery mode driven entirely by recommendations, without playlists (the queue is always pre-filled).
- **Completely local:** no servers, no accounts, data stays on your device.
- **Turkish / English** interface, **dark / light** theme.

> Resonance is licensed under the [MIT License](LICENSE). This license covers the project software, not third-party music, media, or dependencies, which remain subject to their own rights and licenses. Use the application only with content you are authorized to access and in accordance with applicable platform terms.

## Good to know

- **Audio source:** sound always comes from YouTube. Spotify's audio can't be fetched, so an imported Spotify playlist is matched track by track on YouTube.
- **Importing:** paste a public Spotify, YouTube or YouTube Music playlist link, or a Resonance share code (`RSNC1:…`). Without a key, Spotify gives at most 100 tracks per playlist; a free one-time key (Settings → Integrations) lifts that limit. YouTube gives about 100 tracks without signing in; choosing your browser in the same place uses its YouTube session for longer and private playlists. Cookies stay on your device.
- **Your own files:** local songs are played in place, not copied, and count toward recommendations like any other track.
- **Backups:** the exported JSON holds playlists and votes, not audio files, settings or secret keys.
- **Personal use:** fetching audio from YouTube may conflict with YouTube's Terms of Service; use the app at your own risk.
- **Built with:** Tauri, React, rodio, yt-dlp and ffmpeg.

## Development

```bash
npm install
npm run build                                  # frontend type check
cd src-tauri && cargo check                    # Rust type check
npm run tauri build -- --debug --bundles app   # local debug bundle
npm run tauri build                            # generate .dmg / .exe
```

Requirements: Node, Rust. Uses system `yt-dlp` + `ffmpeg` if available (fast), otherwise falls back to the embedded sidecar in the application.

### Installation Note for macOS Users

Our application is currently not signed with an official Apple Developer certificate. Therefore, when you download and try to open the `.dmg` file, macOS Gatekeeper may display an **"App is damaged and should be moved to the Trash"** or **"Cannot be verified"** warning. This is completely normal for open-source applications.

To run it without issues, please follow these steps:

1. Open the downloaded `.dmg` file and drag the app into your **Applications** folder.
2. Open **Terminal** on your Mac.
3. Run the following command to remove the macOS quarantine lock:

```bash
xattr -cr /Applications/Resonance.app
```
> *Note: Make sure to replace `Resonance.app` with the exact name of the application.*

4. You can now safely launch the app from your Applications folder or Launchpad! 

> `npm run tauri dev` fails to open the GUI in some environments — see `CLAUDE.md` for details and the validation flow.

## Documentation

| File | Content |
| --- | --- |
| `CLAUDE.md` | **Architecture, critical decisions, pitfalls** — read before starting development |
| `docs/MOBILE.md` | Mobile app plan (audio layer options, phases, risks) |
| `docs/SYNC.md` | Cross-device sync plan (Supabase, schema changes) |
| `docs/RELEASE.md` | Release / CI guide |

## Status

**v1.2.0** — desktop is mature and in daily use. M0–M8 completed; runs flawlessly on Mac, all known download/playback issues on Windows have been resolved.

| Phase | Content | Status |
| --- | --- | --- |
| M0 | Skeleton (Tauri + React + SQLite) | ✅ |
| M1 | Core playback (yt-dlp + Rust audio engine) | ✅ |
| M2 | Library & playlists | ✅ |
| M3 | Karma (upvote/downvote + decay) | ✅ |
| M4 | Learning recommendation algorithm | ✅ |
| M5 | Import (Spotify / YouTube Music) | ✅ |
| M6 | Detailed settings | ✅ |
| M7 | Extras (lyrics, sleep timer, media keys, command palette, ambiance, autostart) | ✅ |
| M8 | Packaging & CI (dmg + exe) | ✅ |
| — | Discover mode, smart shuffle, resume playback, backup/restore | ✅ |
| — | TR/EN language, light theme, onboarding guide (v1.2.0) | ✅ |
| M9 | Mobile (Android) + sync | 📋 planned |

Optional/deferred: equalizer (DSP in rodio), mini/menubar player, true streaming.

---

Created by: **Wyclaew**