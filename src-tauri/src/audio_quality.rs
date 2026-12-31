//! Metadata-only local AAC quality check. No network, decoding of copyrighted
//! material, or artificial bitrate upscaling. ADTS core sample rate may differ
//! from decoded output (HE-AAC), so classify by measured bitrate alone.
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

const RATES: [u32; 13] = [96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub bitrate_kbps: u32,
    pub core_sample_rate: u32,
    pub channels_config: u8,
    pub duration_ms: u64,
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub status: &'static str,
    pub metadata: Option<Metadata>,
}

fn invalid() -> io::Error { io::Error::new(io::ErrorKind::InvalidData, "Invalid or unsupported ADTS") }

fn inspect_reader(mut r: impl Read + Seek, bytes: u64) -> io::Result<Metadata> {
    let mut frames = 0u64;
    let mut samples = 0u64;
    let mut offset = 0u64;
    let mut payload = 0u64;
    let mut rate = 0;
    let mut channels = 0;
    // Bound pathological corrupt inputs and scan only complete files.
    while offset < bytes && frames < 2_000_000 {
        let mut h = [0u8; 7];
        r.read_exact(&mut h)?;
        if h[0] != 0xff || h[1] & 0xf6 != 0xf0 { return Err(invalid()); }
        let next_rate = *RATES.get(((h[2] >> 2) & 0xf) as usize).ok_or_else(invalid)?;
        let next_channels = ((h[2] & 1) << 2) | (h[3] >> 6);
        if frames == 0 { rate = next_rate; channels = next_channels; }
        if rate != next_rate || channels != next_channels || next_channels == 0 { return Err(invalid()); }
        let size = (((h[3] & 3) as u64) << 11) | ((h[4] as u64) << 3) | ((h[5] as u64) >> 5);
        let header = if h[1] & 1 == 0 { 9 } else { 7 };
        // Multi-block CRC ADTS has additional positions/CRC fields; rather than
        // counting those as audio payload, reject that uncommon format.
        if (header == 9 && h[6] & 3 != 0) || size <= header || size > bytes - offset { return Err(invalid()); }
        payload += size - header;
        r.seek(SeekFrom::Current(size as i64 - 7))?;
        offset += size;
        samples += 1024 * (1 + (h[6] & 3) as u64);
        frames += 1;
    }
    if offset != bytes || samples < 1024 || rate == 0 { return Err(invalid()); }
    let duration_ms = samples * 1000 / rate as u64;
    let bitrate_kbps = (payload * 8 * rate as u64 / samples / 1000) as u32;
    Ok(Metadata { bitrate_kbps, core_sample_rate: rate, channels_config: channels, duration_ms, bytes })
}

fn open_regular(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.file_type().is_file() { return Err(invalid()); }
    File::open(path)
}

pub fn inspect(path: &Path) -> io::Result<Metadata> {
    let f = open_regular(path)?;
    let len = f.metadata()?.len();
    inspect_reader(BufReader::new(f), len)
}

fn classification(m: Metadata) -> &'static str {
    // Stereo AAC only: mono/multichannel bitrate cannot be fairly compared
    // with stereo. These are metadata bands, not perceptual quality scores.
    if m.channels_config != 2 { "unknown" }
    else if m.bitrate_kbps < 96 { "low" }
    else if m.bitrate_kbps < 128 { "medium" }
    else { "normal" }
}

pub fn report(path: Option<&Path>) -> Report {
    match path {
        None => Report { status: "missing", metadata: None },
        Some(p) => match inspect(p) {
            Ok(m) => Report { status: classification(m), metadata: Some(m) },
            Err(_) => Report { status: "unknown", metadata: None },
        }
    }
}

fn eligible(old: Metadata, new: Metadata) -> bool {
    let tolerance = (old.duration_ms / 100).max(2000);
    matches!(classification(old), "low" | "medium")
        && classification(new) == "normal"
        && new.bitrate_kbps >= old.bitrate_kbps + 24
        && new.core_sample_rate >= old.core_sample_rate
        && new.channels_config == old.channels_config
        && old.duration_ms.abs_diff(new.duration_ms) <= tolerance
}

/// Copy a user-selected same-recording ADTS file into the cache, then atomically
/// replace the old file only when the caller has validated local decoding and
/// the measured quality and duration checks pass. The input is never altered.
pub fn replace_with_local<G>(old_path: &Path, source_path: &Path, expected_bytes: u64,
    validate: impl FnOnce(&Path, Metadata)->io::Result<G>,
    finish: impl FnOnce(&mut G)->io::Result<()>) -> io::Result<Metadata> {
    if old_path.canonicalize()? == source_path.canonicalize()? {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Choose a different local file"));
    }
    let before = fs::symlink_metadata(old_path)?;
    if before.len() != expected_bytes { return Err(io::Error::other("Existing file size changed; rescan")); }
    let old = inspect(old_path)?;
    let mut src = open_regular(source_path)?;
    let name = old_path.file_name().ok_or_else(invalid)?.to_string_lossy();
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let tmp = old_path.with_file_name(format!("{name}.repair-{ts}.part"));
    let mut dest = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let outcome = (|| {
        io::copy(&mut src, &mut dest)?;
        dest.sync_all()?;
        drop(dest);
        let new = inspect(&tmp)?;
        if !eligible(old, new) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Replacement is not measurably better, or duration/format differs"));
        }
        // Retain an optional caller lease (playback gate) until this closure exits.
        let mut lease = validate(&tmp, new)?;
        let after = fs::symlink_metadata(old_path)?;
        if !after.file_type().is_file() || after.len() != before.len() || after.modified()? != before.modified()? {
            return Err(io::Error::new(io::ErrorKind::Other, "Existing file changed; try again"));
        }
        // Keep the original outside ordinary cache pruning. Hard-linking retains
        // its inode on supported filesystems and fails safely if unavailable.
        let backups = old_path.parent().ok_or_else(invalid)?.join(".quality-backups");
        match fs::create_dir(&backups) {
            Ok(()) => {},
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {},
            Err(e) => return Err(e),
        }
        if !fs::symlink_metadata(&backups)?.file_type().is_dir() { return Err(invalid()); }
        let backup = backups.join(format!("{name}.before-{ts}"));
        fs::hard_link(old_path, &backup)?;
        if let Err(e) = fs::rename(&tmp, old_path) {
            let _ = fs::remove_file(&backup);
            return Err(e);
        }
        // The caller has locked/updated the exact DB row in a transaction. If
        // committing fails, put the original inode back atomically. Retain
        // backup if even restoration fails, so recovery remains possible.
        if let Err(commit_error) = finish(&mut lease) {
            let restore = fs::hard_link(&backup, &tmp).and_then(|_| fs::rename(&tmp, old_path));
            match restore {
                Ok(()) => { let _ = fs::remove_file(&backup); return Err(commit_error); }
                Err(restore_error) => return Err(io::Error::other(format!("Metadata commit failed: {commit_error}; original preserved in {}: {restore_error}", backup.display()))),
            }
        }
        Ok(new)
    })();
    if outcome.is_err() { let _ = fs::remove_file(&tmp); }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    // Structurally valid ADTS headers, synthetic payload; no musical content.
    fn frames(size: usize, n: usize) -> Vec<u8> {
        let mut out = Vec::new();
        for _ in 0..n {
            let mut h = vec![0u8; size];
            h[..7].copy_from_slice(&[0xff,0xf1,0x50,0x80 | ((size >> 11) as u8 & 3), (size >> 3) as u8, ((size & 7) << 5) as u8 | 0x1f, 0xfc]);
            out.extend(h);
        }
        out
    }
    fn measure(size: usize, n: usize) -> Metadata {
        let b=frames(size,n); let len=b.len() as u64;
        inspect_reader(Cursor::new(b),len).unwrap()
    }
    #[test] fn rate_and_upgrade() {
        let low=measure(145,1000);
        let high=measure(390,1000);
        assert_eq!(classification(low), "low");
        assert_eq!(classification(high), "normal");
        assert_eq!(classification(measure(330,1000)), "medium");
        // 373-byte frames look >=128 kbps with 7-byte headers; true payload is 126.
        assert_eq!(measure(373,1000).bitrate_kbps, 126);
        assert_eq!(classification(measure(373,1000)), "medium");
        assert_eq!(classification(Metadata {channels_config: 1, ..low}), "unknown");
        assert!(eligible(low,high));
        assert!(!eligible(high,low));
        assert!(!eligible(low,measure(390, 500)));
        assert!(!eligible(low,measure(200,1000)));
    }

    #[test] fn failed_validation_keeps_original_and_input() {
        let dir = std::env::temp_dir().join(format!("resonance-quality-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.aac");
        let candidate = dir.join("candidate.aac");
        let low = frames(145,1000);
        let high = frames(390,1000);
        std::fs::write(&old,&low).unwrap();
        std::fs::write(&candidate,&high).unwrap();
        assert!(replace_with_local(&old,&candidate, low.len() as u64, |_, _| Err::<(), _>(invalid()), |_| Ok(())).is_err());
        assert_eq!(std::fs::read(&old).unwrap(), low);
        assert_eq!(std::fs::read(&candidate).unwrap(), high);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        // A failed commit must restore bytes, not merely warn after changing.
        assert!(replace_with_local(&old,&candidate, low.len() as u64, |_, _| Ok(()), |_| Err(invalid())).is_err());
        assert_eq!(std::fs::read(&old).unwrap(), low);
        assert_eq!(std::fs::read_dir(dir.join(".quality-backups")).unwrap().count(), 0);
        assert!(replace_with_local(&old,&candidate, low.len() as u64, |_, _| Ok(()), |_| Ok(())).is_ok());
        assert_eq!(std::fs::read(&old).unwrap(), high);
        assert_eq!(std::fs::read(&candidate).unwrap(), high);
        let backups = std::fs::read_dir(dir.join(".quality-backups")).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read(backups[0].path()).unwrap(), low);
        assert!(replace_with_local(&old,&candidate, low.len() as u64, |_, _| Ok(()), |_| Ok(())).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test] fn truncated_is_unknown() {
        let mut b=frames(145,10); b.pop();
        let len=b.len() as u64;
        assert!(inspect_reader(Cursor::new(b),len).is_err());
    }
}
