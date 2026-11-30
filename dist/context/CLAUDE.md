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

## Artifact yasağı

Kullanıcı açıkça "artifact" demedikçe Artifact aracıyla bir şey yayınlama. HTML, deck, rapor, sayfa yerel dosya olarak kaydedilir, SendUserFile ile gösterilir. "Link ver", "paylaşılabilir yap" izin değildir; sor.

## Alt ajan sınırı

Aynı anda en fazla 2 Claude alt ajanı, `model: "sonnet"`, normal düşünme seviyesi; Opus ve yüksek effort sadece kullanıcı açıkça isterse. Fazlası Codex'e gider (kod, inceleme, ikinci görüş). Ekran görüntüsüyle tıklama testi yapan ajan açma; metin tabanlı kontrol kullan (read_page, ağ istekleri). Sebep: beş paralel Opus ajanı 5 saatlik kotayı tek işte bitirdi.

Uygulama planı 3 veya daha fazla birbirinden bağımsız görev içeriyorsa, kullanıcı aksini söylemedikçe superpowers:subagent-driven-development ile yürüt; Claude tarafında en fazla 2 sonnet alt ajanı, fazlası Codex.

İkinci görüş ve paralel kod işi için codex skill'ini kullan.

## Hesap devri

Limit dolunca zincir: `claude` → `claude2` → Codex. Reaktif devir kurulu, sana iş düşmez (`StopFailure` hook'u); ayrıntı `devret` skill'inde.

Proaktif (sadece `mcp__ccd_session_mgmt__get_usage` olan oturumlarda, ToolSearch ile yükle): yeni iş başında ve uzun işte yaklaşık her 30 araç çağrısında bak; 5 saatlik pencere %85 veya üstündeyse sormadan `/devret otomatik`. Haftalık pencere sebep değil, yüzdeyi tek satırla söyle. Kısa soru cevapta devretme, kota yüzdesini tek satırla söyle. Kullanıcı "devretme" derse o oturumda uygulama. Devirden sonra iş beklerken, devraldıktan sonra ilk iş veya kullanıcı devredilen işi sorduğunda: önce `/devret durum`.
