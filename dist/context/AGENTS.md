<!-- agent-os: managed file. Kaynak: agent-os/context, sonra npm run sync:context -->
# Junk dosya yasağı (her proje, her görev)

Junk = kullanıcının istemediği her dosya.

- Özet, rapor, analiz, plan, changelog `.md` dosyası yazma; sohbette raporla. Doküman sadece kullanıcı dosya isterse.
- Tek seferlik script (`test_x.py`, `check.js`, `debug.py`) bırakma; gerekirse scratchpad'e yaz.
- Yedek kopya (`.old`, `.bak`, `dosya copy.ts`, `index_v2.html`) üretme; git yedektir.
- Geçici çıktıyı (`out.txt`, `result.json`, `*.log`, ekran görüntüsü, dump) projeye yazma; scratchpad.
- Yeni dosya yerine mevcut dosyayı düzenle. Kod `src/`, `tests/`, `scripts/`, `config/` altına gider, repo köküne değil.

## Zorunlu son temizlik

İş bitmeden önce: 1) oluşturulan ve değiştirilen dosyaları listele, 2) her birini istekle karşılaştır, 3) deliverable olmayanı sil, 4) tek satır sonuç yaz: `Junk kontrolü: temiz (3 dosya değişti, hepsi deliverable)`. Silinemeyen dosyayı (kullanıcı isteyebilir) açıkça söyle.

## Bağlam limiti: 200k'da devir teslim

Bağlam ~200k token'a ulaşınca işi orada kes; yeni araç çağrısı açma. Arka plan işlerini durdur, `docs/handoff/YYYY-AA-GG-<konu>.md` yaz (klasör yoksa oluştur; özet .md yasağının tek istisnası, junk sayılmaz, temizlikte silinmez), sohbette tek satır söyle: dosya yolu ve "yeni konuşmada bununla devam et".

Dosya bu sırayla: Görev (kullanıcının kendi cümleleri), Tamamlananlar (dosya ve neden), Kök nedenler (sonuç ve belirleyici kanıt), Yarım kalan (son komut ve hata), Sonraki adımlar (numaralı, kopyalanabilir komutlu), Denenip işe yaramayanlar. Dosya kendi kendine yetsin; "yukarıda konuştuğumuz gibi" yasak.

## Yazım kuralı

Uzun tire (U+2014) ve orta tire (U+2013) kullanma: sohbet, e-posta, commit mesajı, kod yorumu, doküman, hepsi dahil. Yerine virgül, iki nokta, nokta veya parantez koy; cümleyi yeniden kur, kısa tire koyup geçme.

## graphify

Projede `graphify-out/` varsa: önce `/graphify query` kullan, ham dosyayı ancak kullanıcı açıkça isterse oku, gezinmeye `graphify-out/wiki/index.md`'den başla.

## Codex notu

Bu dosya agent-os deposundan üretilir (`agent-os/context`, sonra `npm run sync:context`). Elle düzenleme, kaynağı düzenle.
