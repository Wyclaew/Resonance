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
