# GitHub'a otomatik indirilebilir sürüm atma

Hazır `.dmg` (Mac) ve `.exe` (Windows) dosyalarını GitHub'da indirilebilir
sürüm olarak yayınlamak için. CI (`.github/workflows/release.yml`) her şeyi
otomatik derler — sen sadece bir **etiket (tag)** push edersin.

## Bir kerelik kurulum

1. **GitHub'da repo oluştur** (önerilen: **Private** — yt-dlp ToS/telif nedeniyle).
   github.com → New repository → adını ver → Create.

2. **Yerel projeyi bağla ve gönder** (proje klasöründe):

   ```bash
   cd /Users/erne/Desktop/MusicPlayer
   git add -A
   git commit -m "Resonance ilk sürüm"
   git branch -M main
   git remote add origin https://github.com/KULLANICI_ADIN/resonance.git
   git push -u origin main
   ```

   > `binaries/` klasörü `.gitignore`'da (CI indirir, repoya gitmez). Bu normal.

## Her sürüm çıkarışında

1. Sürüm numarasını **üç dosyada birden** artır (ör. `1.2.0` → `1.2.1`):
   - `package.json` → `"version"`
   - `src-tauri/tauri.conf.json` → `"version"`  ← Hakkında ekranı bunu gösterir
   - `src-tauri/Cargo.toml` → `version`

2. `Cargo.lock`'u yenile (aksi halde CI'da eski sürüm kalır):

   ```bash
   cd src-tauri && cargo check    # Cargo.lock'taki resonance sürümünü günceller
   ```

3. Doğrula: `npm run check` (tsc, testler, şema ve SQL denetimi, cargo) ve
   `npm run build` temiz geçmeli. Aynı denetim her push ve PR'da CI'da da koşar
   (`.github/workflows/check.yml`).

4. Sürüm adayındaki değişiklikleri commit'le, önce **etiketsiz aday dalını** gönder. macOS ve Windows `Check` işleri ile yerel uygulama doğrulamasının tamamlanmasını bekle. Mevcut `main` ve en son yayınlanan etiketi doğrula; başka bir sürüm araya girdiyse dur.

5. Denetimler geçince onaylı adayın `main` ile hızlı ileri birleştirmesini yap ve yalnız bu sürümün yeni etiketini gönder (eski etiketleri topluca gönderme veya değiştirme).

   ```bash
   git tag -a v1.2.0 -m "Resonance 1.2.0" <doğrulanmış-commit>
   git push origin refs/tags/v1.2.0
   ```

6. Etiket push'lanınca **GitHub Actions** Mac `.dmg`, Windows `.exe`, güncelleyici imzaları ve `latest.json` üretir. Mevcut iş akışında `releaseDraft: false` ve `prerelease: false`: etiket göndermek **canlı yayın işlemi**dir, ikinci bir manuel yayın adımı yoktur. Dolayısıyla etiketi doğrulama öncesinde kullanma. İşler başarıyla bitince Releases sayfasında iki platformun varlığını, imzaları ve `latest.json` sürümünü doğrula.

## Notlar

- İlerlemeyi **Actions** sekmesinden izleyebilirsin (derleme ~5-10 dk).
- `GITHUB_TOKEN` otomatik gelir, ek ayar gerekmez.
- **Private repo**: sürümleri yalnızca sen (ve eklediğin kişiler) indirebilir.
  Arkadaşlarınla paylaşmak istersen ya repoyu public yap ya da `.dmg`/`.exe`
  dosyasını doğrudan gönder.
- İmzasız olduğu için indirenler ilk açılışta:
  - **macOS**: sağ tık → Aç (ya da `xattr -cr /Applications/Resonance.app`)
  - **Windows**: SmartScreen → "Yine de çalıştır"
- Şu an **Apple Silicon (.dmg)** ve **Windows x64 (.exe)** üretiliyor. Intel Mac
  da istersen workflow'a `macos-13` + `x86_64-apple-darwin` satırı eklenir.
- Etiket olmadan elle tetiklemek için: Actions → Release → **Run workflow**.
