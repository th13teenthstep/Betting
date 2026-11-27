# Ediləcəklər

## Telefondakı bazanı çıxarmaq (təcili)

Bir telefonda təxminən 9000 API sorğusu ilə doldurulmuş lokal baza var. Çıxarılana qədər
**tətbiqi silmək, məlumatlarını təmizləmək və `DB_VERSION`-u dəyişmək olmaz.**

- [x] Export/import xətasını düzəlt (`src/services/dbBackup.ts`: `copy()` gözlənilmirdi)
- [x] Xətanı emulyatorda təkrarla: 21/11 APK-sında export “0 MB” fayl verir
- [x] Export-u dəyiş: paylaşım yox, birbaşa telefonun `Download` qovluğuna yazır (26.11)
- [x] Emulyatorda yoxla (debug APK + Metro): fayl 20,7 MB, bütövlük “ok”, saylar eyni,
      API açarı faylda yoxdur, geri yükləmə işləyir
- [x] Release APK yığ: `app-release-11-26_22-31.apk` (eyni açar; export, Hafta İstatistikləri və
      Fikstür düzəlişləri daxildir). Emulyatorda 21/11 üstünə quraşdırıb sınandı (26.11)
- [ ] Əvvəlcə başqa telefonda export-u sına, faylın açıldığını yoxla
- [ ] Həmin telefonda APK-nı köhnənin **üstünə** quraşdır (silmədən)
- [ ] Ayarlar → “DB dosyasını telefona indir”, kompüterdə maç / əmsal / İY saylarını yoxla
- [ ] Faylı etibarlı yerdə saxla, sonra `assets/betting.db`-yə birləşdirməyi planla

## Arxa planda yükləmə (26.11)

- [x] Xidmət istənilən yükləmə başlayanda açılır (Fikstür / Analiz də), növü `specialUse`
      (`dataSync` Android 15+-da gündə 6 saatdan sonra bağlanırdı)
- [x] İnternet kəsiləndə növbədəki maçlar silinmir, gözləyib davam edir
- [x] “Durdur” bildirişi görünür; tətbiq yenidən açılanda yarımçıq növbə davam edir
- [x] Emulyatorda (Android 17, debug build) sınandı
- [x] Release APK yığ: `app-release-11-26_23-31.apk` (“Tahmin” tabı da daxildir). Emulyatorda
      22:31 versiyasının üstünə quraşdırıldı: data qaldı, xidmət arxa planda işləyir, export düzgündür
- [ ] Real telefonda sına; telefonda tətbiqin batareya rejimini “Məhdudiyyətsiz” et

## Səhv açılış / bağlanış əmsalları (hələlik saxlanılıb, 25.11.2026)

Şikayət: açılış / bağlanış əmsalı ilə tapılan oyunlarda rəqəmlər səhv görünür.

Məlum olanlar:
- Köhnə API açarının aylıq kvotası bitib (20.12.2026-da yenilənir), ona görə yeni əmsal gəlmirdi.
- Olympiacos – Milan (26.11): API cavabı düzgün oxunur; Bet365 açılış 2.25 / 3.40 / 2.80,
  25.11 cari 2.875 / 3.50 / 2.35 (2.875 Olympiacosundur).
- Arxivdəki 10 böyük liqa oyununda fayldakı açılış (`B365H`) API-nin `opening` dəyəri ilə
  heç birində tam eyni deyil; bağlanış 3 oyunda tam eynidir.
- Provayderin `opening` dəyəri onun ilk gördüyü qiymətdir; əmsal tarixçəsi vermir.

- [x] Fikstürdə əmsalın alınma vaxtını və “Eski oran!” xəbərdarlığını göstər (APK-ya hələ düşməyib)
- [ ] Yeni açarı telefonda Ayarlar-a yaz
- [ ] Müqayisə proqramında Bet365 açılışını yoxla: Barcelona – Real Madrid, Frosinone – Lecce (29.10),
      Crystal Palace – Newcastle, Galatasaray – Fenerbahçe
- [ ] Nəticəyə görə qərar ver: arxiv əmsallarını API-dən yenidən yükləmək / başqa əmsal mənbəyi
- [ ] “Analiz” axtarışında API açılışı ilə fayl açılışının müqayisə edilməsini həll et
- [ ] Lazım olsa “Açılış” adını dəyişmək barədə qərar ver
