# Ortak öğrenme tanımı (sürüm 3)

Masaüstü ve mobil müzik zevkini **aynı kodla** öğrenir: `src/lib/learning/`. Mobil bu klasörü
bayt bayt kopyalar. Ortak örnekler `tests/fixtures/learning/*.json`; iki depo da aynı dosyayı koşar.

Kurallar:

- Çekirdek saf TypeScript'tir: veritabanı, ağ, saat, rastgelelik yok. "Şimdi", yerel saat, tohum ve
  satırlar girdidir.
- Sonucu değiştiren her düzenlemede `LEARNING_VERSION` artar ve örnekler yeniden üretilir:
  `node scripts/taste/run.mjs fixtures`.
- Sayılar 1e-9 göreli toleransla, sıralar birebir karşılaştırılır.
- Öğrenilen hiçbir şey sayaç olarak saklanmaz; olay geçmişinden (`play_history`, `votes`,
  `playlist_tracks`, `recommendation_history`) türetilir. İki cihaz aynı satırları görünce aynı
  zevki hesaplar; son-yazan-kazanır kimsenin öğrendiğini ezmez.

## 1. Kimlik (`identity.ts`)

| İşlev | Ne için |
|---|---|
| `artistKey(ad)` | Yazım farkını siler: kanal ekleri (`- Topic`, `VEVO`, `Official`), boşluk, `İ/I/ı`. |
| `tasteArtist(başlık, kanal)` | **Bütün zevk haritalarının ve aday puanlamasının anahtarı.** Kanal bir plak şirketiyse başlıktaki sanatçı; başlık "Şarkı - Remastered" ise ya da kanal başlıkta geçiyorsa kanal. |
| `songCore(başlık, sanatçı)` | Şarkının çekirdeği: aynı şarkının başka yüklemesi, slowed ya da cover'ı. Tekrar engeli ve "önerme" kararları bununla. |
| `isLikelySong` | Süre ve başlıkla podcast, mix, röportaj eleme. |

## 2. Bir dinleme ne anlatır (`listen.ts`)

`classifyExit` parça neden bırakıldıysa ona bakar. `positionMs` **bırakılan** parçanın konumudur;
hiç yüklenmeyen parça 0 verir.

| Durum | Geçmişe yazılır | Modu etkiler | Oturumda elenir |
|---|---|---|---|
| Hiç çalmadı (0 ms) | hayır | hayır | hayır |
| Çalma hatası | yalnız yarısı dinlendiyse | hayır | hayır |
| Önceki / sıradan atlama, 10 sn altı | hayır | hayır | hayır |
| "Önceki"den sonraki 8 sn içinde "sonraki", 10 sn altı | hayır | hayır | hayır |
| Bilerek "sonraki" | evet | öneriyse | öneriyse ve 20 sn / %30 altındaysa |
| Sonuna geldi | evet | öneriyse | hayır |

Satırın saati şarkının **en son çaldığı** andır, bırakıldığı an değil: gece duraklatılıp sabah geçilen
şarkı gecenin dinlemesidir. `updated_at` ise yazıldığı andır (senkron buna bakar). `context`, şarkıyı getiren
filtreye göre yazılır; çıkışta seçili olan filtreye göre değil. Devralınıp bu cihazda hiç çalmayan şarkı yazılmaz.

`ms_played` bırakılan **konumdur**, geçen süre değil: ileri sarılan kısım da sayılır. Eski kayıtlarda konumu
geçen süreden belirgin uzun satırlar var, ama son aylarda ~%1; tanım bu yüzden değişmedi.

Beğeni sinyali: 5 sn altı −0,35 · %15 altı −0,25 · %40 üstü +0,15 · %70 üstü +0,4.
"Tamamlandı" %70 üstüdür.

Genel zevke ağırlık (`playWeight`):

| Dinleme | Ağırlık |
|---|---|
| Kendi şarkın, herhangi bir listede | 0 |
| Arayıp çaldığın | 1 |
| Öneri (Keşfet ya da tarzsız liste) | 1 |
| Filtreli Keşfet'in önerisi | 0,2 |
| Tarzı atanmış ve yalıtılmış listede tutan / geçilen öneri | 0,5 / 0 |
| Eski satır (`is_rec` yok) | Son 2 günde önerildiyse öneri; bir listedeyse 0; değilse 1 |

## 3. Genel zevk (`signals.ts`)

- **Sanatçı yakınlığı** = oylar (yarı ömür ayarı, varsayılan 30 gün) + liste üyeliği (0,6; dört kat
  uzun yarı ömür; yalıtılmış listede 0,2 katı) + dinlemeler. Oy ve dinleme saat/gün uyumuyla
  çarpılır, taban 0,25.
- **Parça karması**: oylar ve tam sayılan dinlemeler. Üyelik parçayı beslemez.
- **Kanıt**: sayılan dinleme ve tamamlanma (yarı ömür 45 gün), son 3 gündeki çalma sayısı.
- Aynı **yerel** günde yeniden dinlemek +0,3, en çok üç kez.
- İndirme zevke sayılmaz: cihaza özeldir, iki cihazı farklı öğretirdi.

## 4. Sıralama (`rank.ts`)

"Bu sanatçı önerilince sonuna kadar dinlenir mi?", log-olasılık ölçeğinde:

```
puan = 0,55·logit(oran) + 0,6·tanh(yakınlık) − 0,25·ln(1 + son 3 gün) + 0,35 (hiç kanıt yoksa)
oran = (tamamlanan + 4·önsel) / (dinlenen + 4)
```

**Önsel**, BENZER sanatçıların tamamlanma oranıdır (`buildArtistGraph`, `buildRanker`):

```
önsel = (Σ benzerlik·tamamlanan + 4·genel oran) / (Σ benzerlik·dinlenen + 4)
```

- Benzerlik, iki sanatçının radyo komşuluk vektörlerinin kosinüsüdür: hiç birlikte çıkmamış iki
  sanatçı da aynı sanatçılarla çıkıyorsa benzerdir. Vektör değeri `ln(1+birliktelik)/√ln(2+derece)`;
  her radyoda çıkan sanatçı az sayılır. Sanatçının kendisi de vektördedir (en büyük değeriyle).
- Sanatçının kendi kanıtı önselden çıkarılır; iki kez sayılmaz.
- Toplam doğrusaldır: `heard` bir kez kurulur, aday başına iş kendi komşusu kadardır.
- Komşuluk tablosu cihazda birikir ve senkronlanmaz: iki cihaz aynı kuralı uygular ama tablosu
  farklıysa yeni sanatçı puanı ayrışabilir. Tablo her yeni radyodan sonra yeniden okunmalıdır.

Örnekleme ağırlığı `exp(2·puan)`; tohumda oturum modu ve kullanıcının elle verdiği "daha çok /
daha az" ile çarpılır.

## 5. Sıra ve eşitlik (`order.ts`)

- Her öğenin şansı yalnız `(tohum, kimlik)` çiftinden gelir: `u = (hash32("tohum|kimlik") + 0,5) / 2³²`,
  anahtar `−ln(u) / ağırlık`, küçük olan önde. Girdi sırası sonucu etkilemez.
- Eşitlikte kimliği (UTF-16 sırasıyla) küçük olan öndedir. Eşit ağırlıklı komşular da böyle dizilir.
- `takeInTurns` kaynaklardan sırayla birer parça alır. Keşfet'te parti başına sanatçı başına 1,
  listede 2 parça.

### Bekleyen öneriler (`sortAhead`)

Öneri seçildikten ortanca 21 şarkı sonra çalınır ve %44'ü hiç duyulmaz. Bu yüzden filtresiz
Keşfet'te her beslemede bekleyenlerin **uzak kısmı** güncel sanatçı ağırlığıyla yeniden dizilir:

- Şarkı eklenmez, çıkarılmaz. Hemen sıradaki en az 5 şarkı (önden hazırlananlar kadar) oynamaz.
- Elle eklenen, taşınan, "Böyle devam et" / "Başka tarz" ile gelen, yoklama ve favori yerinde kalır.
- Şans parçanın kimliğine bağlıdır (`tohum = "ahead"`): ağırlık değişmedikçe yeniden açılışta ve başka
  cihazda da sıra aynı kalır.
- Üst üste aynı tohum sanatçıdan gelmez (başkası varsa).
- Filtreli Keşfet'te, kilitli tarzda ve listelerde uygulanmaz.

## 6. Tekrar (`repeat.ts`)

| Öneri | Ne zaman yeniden gelebilir |
|---|---|
| Duyuldu, genel Keşfet | 45 gün sonra |
| Duyuldu, filtreli Keşfet ya da liste | 14 gün sonra |
| Sırası hiç gelmedi | 3 gün sonra |
| Açıkça sevilmiş ve bu saate ait favori | 4 gün sonra, partinin en çok %15'i |
| Net oyu eksi, ertelenmiş ya da "bu listede önerme" | karar değişene ya da süre dolana kadar gelmez |

Filtre ve tarzlı listede havuz biterse engel gevşer; tür dışına çıkılmaz.

## 7. Liste zevki (`listTaste.ts`)

Listenin kendi geçmişinden türetilir, yarı ömür 180 gün, puan −6 … +6: üyelik 0,25 · tamamlama +1 ·
atlama −1 · yarım 0,3 · oy ±2. −2 ve altındaki sanatçı, ayrıca iki kez geçilip hiç tamamlanmayan
parça o listede önerilmez. Aday uyumu = sanatçı × dil/yazı payı × süre yakınlığı.

## 8. Oturum modu (`mood.ts`)

Son 3 saatin öneri dinlemelerinden, tohum sanatçı başına türetilir (çarpan 0,5 … 2). Uygulama
kapanınca ve cihaz değişince sürer. Bir duygu tahmini değildir: yalnız son dinlemelerin özetidir ve
arayüz de böyle söylemelidir.

## Senkronlanan ayar anahtarları

Bulut şeması değişmez; hepsi `settings` satırıdır.

| Anahtar | Değer |
|---|---|
| `rec.snooze.<songCore>` | Bitiş zamanı (ms); `0` geri alındı |
| `playlist.block.<listeId>.<songCore>` | `1` bu listede önerme, `0` geri alındı |
| `playlist.prior.<listeId>` | `{"at": ms, "artists": {"ad": puan}}`: eski telefon sayacının bir defalık aktarımı |

## Uyumluluk

Veritabanı göçü yok. Eski sürüm kullanan cihaz (sürüm 1: masaüstü 1.9.10, mobil 1.0.7; sürüm 2:
masaüstü 1.10.0, mobil 1.1.0) aynı satırları yazar ve okur; yalnız sıralaması eski kalır.
