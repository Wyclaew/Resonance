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

## Değişen oturuma ne kadar çabuk uyuyor? (2026-12-28, üçüncü tur)

```
node scripts/taste/run.mjs evaluate kopya.db    # kuyruk gecikmesi ve "aday" satırı da basılır
node scripts/taste/run.mjs queue                # kuyruk gecikmeli kapalı döngü benzetimi
```

**Asıl gecikme öğrenmede değil kuyrukta.** Seçilen öneri ortanca 21 şarkı (yaklaşık 2,5 saat) sonra
çalınıyor, %44'ü iki gün içinde öneri olarak hiç duyulmuyor. Yeni tepki yalnız kuyruğun sonuna eklenenleri etkiliyordu.

**Alınan: bekleyenleri yeniden dizmek** (`sortAhead`, docs/LEARNING.md bölüm 5). Puan formülü aynı.

| Ölçüm | Önce | Sonra | Fark, %95 aralık |
|---|---|---|---|
| Geçme, ayar dönemi (kaba tahmin) | %9,1 | %7,2 | −2,6 … −1,2 puan |
| Geçme, sınav dönemi (kaba tahmin) | %9,7 | %7,5 | −3,1 … −1,4 puan |
| Yeni sanatçı payı, sınav | %17,2 | %18,3 | |

Neden kaba: tablo, duyulan şarkıları onluk dilimlere bölüp "yalnız öne dizilen %56'sı çalınsaydı" diye
sorar (dilimin sırası, ilk şarkısında bilinenle kurulur). Hiç duyulmayanları da modelin tahminiyle sayan ayrı bir
hesapta sınav kazancı %9,8 → %8,2'dir; yalnız 18 kuyruk dilimi vardır ve kesin sıralama varsayar, uygulanan yumuşak
dizme daha az kazandırabilir. Gerçek kullanımdaki kazanç ÖLÇÜLMEDİ.

Benzetim (24 tekrar, tamamlama farkı; etkin sanatçı sayısı):

| Dinleyici | Yalnız keskinleştirme | Dizme | Sanatçı: önce / keskin / dizme |
|---|---|---|---|
| Zevki değişen | +0,028 ± 0,013 | +0,035 ± 0,011 | 146 / 127 / 143 |
| Değişimden sonraki ilk 20 şarkı | +0,075 ± 0,060 | +0,088 ± 0,071 | |
| Sabit zevk | +0,034 ± 0,012 | +0,035 ± 0,013 | 164 / 136 / 144 |
| Soğuk başlangıç | +0,039 ± 0,010 | +0,050 ± 0,019 | 175 / 137 / 137 |
| Her gün başka niyet | +0,015 ± 0,011 | +0,008 ± 0,016 | 234 / 207 / 230 |

Keşfet'i hiç yenilemeyen dinleyicide (`YENILE=0`, 16 tekrar) kazanç küçülür: sabit zevk +0,017 ± 0,015, zevki
değişen +0,009 ± 0,011; değişimden sonraki ilk 20 şarkıda fark yok (−0,050 ± 0,070). Bekleyen şarkı aç kalmadı.

Kazancın çoğu "daha iyi bildiğini öne almak"tır; dizme bunu zevk değişince çeşitliliği daha az azaltarak yapar.
Sabit zevkte ve soğuk başlangıçta sanatçı çeşitliliği %12–22 düşer. Günlük niyeti yakaladığı kanıtlanmadı.

**Alınmayan: "az önce kendi listenden ne dinledin?"** Şimdiye kadarki en umut verici anlık sinyal. Kendi
listesinden bitirdiği şarkılara benzerliğin etkisi zamanla sönüyor (0–24 saat 0,73 · 1–2 gün 0,39 · 3–4 gün
0,17 · 7–8 gün 0,10, standart sapma başına), yani uzun süreli zevkin gölgesi değil.
Ayar döneminde +0,037 [+0,011, +0,063]; önceden yazılan kural sınavda alt sınırın 0'ı geçmesiydi:
**+0,011 [−0,013, +0,035], geçemedi.** Motorda yok; `evaluate` çıktısındaki "aday" satırı veri biriktikçe
yeniden sınar (o satır puanı parti başına kurduğu için sayılar biraz oynar).

**Diğerleri.** Geçişler kümeleniyor ama aynı tohumdan geleni ayırmıyor: bir şarkı geçildiyse aynı radyodan gelen
%18,9, başka radyodan gelen %20,2 geçiliyor (sıradan kestirildi, 148 ve 430 çift). Yani bu veride
geçişten hangi tarzın istenmediği okunamıyor; nedeni bilinmiyor. Son 3 günün kanıtını eklemek çapraz sınamada kazandırmadı (+0,002).

**Düzeltme: sürüm 3 tablosu `GRAF=gun` ile alınmıştı.** Yeni sanatçı kazancı benzerlik tablosu günde bir
tazelenirse +0,145 [−0,023, +0,276], her partide tazelenirse +0,164 [+0,013, +0,296]. Kesinliği değiştiren
buydu, oy sızıntısı değil. Uygulama büyük tabloyu 6 saatte bir tazeler: sonuç sınırda sayılmalı.

Sınav dönemi daha önceki turlarda da kullanıldı; bağımsız kanıt gücü her turda azalır. Yeni veri gerekir.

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
