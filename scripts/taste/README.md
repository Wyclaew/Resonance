# Zevk motoru ölçümleri

Betikler yerel veritabanını salt okur açar, kişisel veri basmaz. Ölçüm tarihi: 2026-12-25.

| Soru | Betik | Sonuç |
|---|---|---|
| Sıralama önerinin tutacağını biliyor mu? | `replay.py` | Oturum içi ayırt etme 0,624 → 0,676. Eşli fark +0,052, %95 aralık [+0,002, +0,098]: kazanç gerçek görünüyor ama sınırda. |
| Şarkının sakin/hareketli olduğu sesten anlaşılır mı? | `energy.py` | 44 kör etiketli başka şarkıda AUC 0,99. Belirsiz şarkılar bu kümede yok. |

**Çeşitlilik.** Yeni sıralama aynı sanatçılara yığılmıyor: gerçek verinin kopyasında 150 parti
kurulunca etkin tohum sanatçısı sayısı 217'den 370'e çıktı, ilk 10 sanatçının payı %21'den %15'e
indi (`RANK_SHARPNESS = 2`). Değer büyüdükçe sevilenler sıklaşır, çeşitlilik azalır.

**Denenip bırakılan.** Oturum moduna enerji ekleyen türevler bugünkü `mood.ts`'ten iyi çıkmadı.

## Sürüm 3 (2026-12-27): benzer sanatçılardan öğrenme

```
sqlite3 "file:<canlı>?mode=ro" ".backup kopya.db"     # uygulama açıkken canlı dosyayı kilitlememek için
node scripts/taste/run.mjs evaluate kopya.db           # yaklaşık bir dakika
```

Oturum içi ayırt etme, sürüm 2 (1.10.0 / 1.1.0) → sürüm 3. İlk %60 ayar için; son %40 (26 Kasım
sonrası, 1386 öneri, 167 geçilen) karar kuralı yazıldıktan sonra açıldı.

| Sınav dönemi | Sürüm 2 | Sürüm 3 | Fark, %95 aralık |
|---|---|---|---|
| Hepsi | 0,661 | 0,713 | +0,052 [+0,021, +0,086] |
| Kanıtı olmayan sanatçı | 0,527 | 0,673 | +0,145 [−0,023, +0,276] |
| Tanınan sanatçı | 0,680 | 0,706 | +0,026 [−0,003, +0,055] |
| Filtreli Keşfet | 0,640 | 0,666 | +0,026 [−0,016, +0,076] |

Ayar döneminde +0,035 [+0,016, +0,056]. Tek dinleyici, yalnız eski motorun önerdiği şarkılar: yeni
motorun farklı seçeceği şarkıların sonucu bu veriden bilinemez.

**Düzeltme (ikinci sızıntı).** `played_at` parçadan ÇIKIŞ anıdır; ölçüm bu yüzden şarkı çalarken verilen
oyu "önceden biliniyor" sayıyordu. Sınır artık şarkının başladığı an. Genel kazanç değişmedi (ilk ölçüm
+0,050); yeni sanatçıda ilk yazılan +0,164 [+0,013, +0,296] ise artık kesin değil.

**Düzeltme: sürüm 2 tablosu iyimserdi.** Komşuluk tablosu yalnız son hâlini saklar; o ölçüm bu yüzden
gelecekten bağ sızdırıyordu. "Kanıtı olmayan sanatçı 0,618" sayısı sızıntısız ölçümde 0,54–0,62
arasıdır. Artık tablo `rowid` sırasından o günkü hâline geri kurulur.

**Kısa süreli niyet: denendi, eklenmedi.** Hepsi ayar döneminde, aynı ölçümle:

| Yaklaşım | Sonuç |
|---|---|
| Oturumda az önce tutana / geçilene benzerlik (6 tür) | −0,02 … +0,01, sıfırdan ayırt edilemiyor |
| Son 1, 3, 7 günün zevki | 45 günlük kanıttan kötü |
| Kanıt yarı ömrü 21 / 10 gün | 0,693 → 0,686 / 0,668: kötü |
| Saate ve güne göre ağırlıklı kanıt | düz kanıttan iyi değil |
| Son tamamlananlarla aynı dil | tek başına +0,05, ama tümü uzun süreli dil tercihi; o çıkarılınca −0,01 |
| Uzun süreli dil oranı | sınavda ek katkısı +0,006 [−0,006, +0,019]; Türkçe başlık payını düşürüyor |
| Geçişler artınca sıralamayı keskinleştirme | puan × geçiş etkileşimi kanıtlanmadı [−1,3, +2,1] |

"Etkisi yok" değil, "bu veride kanıtlanamadı": ayar döneminde 225 geçiş var, ±0,03'ten küçük etkiyi
göstermeye yetmez. `is_rec` / `seed_artist` yazan satırlar biriktikçe yeniden sınanmalı.

**Benzetim** (12 tekrar, sürüm 3 − sürüm 2): fark 0,000 … +0,021, hiçbiri kesin değil; gerileme yok,
etkin sanatçı sayısı %1–11 daha az.

## Denenip çekirdeğe alınmayanlar (2026-12-27, ikinci tur)

| Fikir | Ayar dönemi | Karar |
|---|---|---|
| Şarkının kendi geçmişini puana katmak | −0,014 [−0,043, +0,012] | yok |
| Son tutanlara ses şiddeti yakınlığı | −0,013 [−0,026, +0,001] | yok |
| Hiç tanınmayandan 0,5 düşük adayı elemek | geçiş %5,7 → %5,4 (sürüm 3'ün seçimine göre ağırlıklı) | kazanç küçük, sıradan sessizce şarkı silmek riskli: yok |
| Filtreli Keşfet'i yalnız filtre içindeki tepkilerle sıralamak | +0,085 [+0,014, +0,142] | sınavda +0,134 [−0,051, +0,261]; önceden yazılan sınırı (−0,03) geçemedi: yok |

**Filtreli Keşfet, genel zevkle sıralanınca** rastgeleye göre iki dönemde birlikte +0,168 [+0,083, +0,240]
(402 öneri, geçiş %22; filtresizde %9). Varsayılan yine kapalı: "filtre zevkimden ayrı olsun" Eren'in
kararı. İsteyen filtre panelinden açar.

**Üst üste geçiş.** Önceki öneri tuttuysa sıradaki %9 geçiliyor; iki geçişten sonra ayar döneminde %24
(29), sınavda %38 (24). Yaklaşık 5 oturumda bir olur. Sebep bilinmediği için sıra kendiliğinden değişmez,
"Başka tarz" teklif edilir. Teklifin işe yaradığı ÖLÇÜLMEDİ.

## Sürüm 2 (2026-12-26)

```
node scripts/taste/run.mjs simulate   # gizli zevki bilinen sentetik dinleyiciler, kapalı döngü
node scripts/taste/run.mjs fixtures   # masaüstü ve mobilin ortak örneklerini yeniden üretir
```

**Gerçek geçmiş** (3421 öneri, 392 geçilen, 131 oturum; oturum içi ayırt etme, 1.9.10 → sürüm 2):

| Öneriler | Eski | Yeni | Fark, %95 aralık |
|---|---|---|---|
| Kanıtı olmayan sanatçı | 0,390 | 0,618 | +0,228 [+0,065, +0,397] |
| Tanınan sanatçı | 0,678 | 0,684 | +0,006 [−0,014, +0,024] |
| Hepsi | 0,639 | 0,661 | +0,022 [−0,006, +0,052] |

Kesin olan kazanç yeni sanatçılarda: eskisi orada yazı turadan kötüydü. Genel fark tek başına
kanıtlanmış değil. Tek bir dinleyicinin geçmişi; başkasına genellenemez.

**Sentetik dinleyiciler** (12 tekrar, 40 gün, eşli fark ± %95): tek tarz +0,042 ± 0,014, üç cihaz
+0,021 ± 0,019 daha iyi; geniş zevk −0,006 ± 0,013, soğuk başlangıç +0,014 ± 0,076, zevki değişen
+0,004 ± 0,015, çok geçen +0,006 ± 0,028 fark yok. Etkin sanatçı sayısı benzer (90–221). Dünya modeli
bizim varsayımımız: gerçek kaliteyi kanıtlamaz, yalnız gerilemeyi ve kilitlenmeyi yakalar.

**Çıkarılanlar.** Saat dilimi çarpanı (etkisi 0,01), sanatçı kabul oranı çarpanı (ölçülebilir katkı
yok), indirme sinyali (iki cihazı farklı öğretiyordu). `recent` ve `unheard` terimlerinin katkısı bu
veride ayırt edilemiyor; bıkkınlığı ve kapanmayı önlemek için duruyorlar.
