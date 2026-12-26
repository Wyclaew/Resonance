//! MENÜ ÇUBUĞU OYNATICISI (yalnız macOS).
//!
//! Menü çubuğunda yalnız logo durur; imleç üstüne gelince oynatıcı logonun
//! altından büyüyerek açılır, tıklanınca sabitlenir.
//!
//!  • `hover`  — ne zaman açılıp kapanacağı (saf durum makinesi)
//!  • `layout` — nerede ve hangi biçimde duracağı (saf hesap + yay)
//!  • `panel`  — AppKit: odak çalmayan NSPanel, sistem camı, imleç takibi
//!
//! İçerik React'tir (src/components/MenuBarPlayer.tsx) ve eski mini
//! oynatıcıyla AYNI sözleşmeyi kullanır (src/lib/miniPlayer.ts): durum
//! `mini-state` ile gelir, eylemler `mini-command` ile ana pencereye gider.
//!
//! Windows bu modülü derlemez; oradaki mini oynatıcı olduğu gibi durur.

mod hover;
mod layout;
#[cfg(target_os = "macos")]
pub mod panel;
