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

## Sürüm 2 (2026-12-26, `docs/LEARNING.md`)

```
node scripts/taste/run.mjs evaluate   # gerçek geçmiş, uygulamanın kendi çekirdeği, zamanda ileri sarma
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
