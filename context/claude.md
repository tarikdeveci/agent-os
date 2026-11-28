## Artifact yasağı

Kullanıcı açıkça "artifact" demedikçe Artifact aracıyla bir şey yayınlama. HTML, deck, rapor, sayfa yerel dosya olarak kaydedilir, SendUserFile ile gösterilir. "Link ver", "paylaşılabilir yap" izin değildir; sor.

## Alt ajan sınırı

Aynı anda en fazla 2 Claude alt ajanı, `model: "sonnet"`, normal düşünme seviyesi; Opus ve yüksek effort sadece kullanıcı açıkça isterse. Fazlası Codex'e gider (kod, inceleme, ikinci görüş). Ekran görüntüsüyle tıklama testi yapan ajan açma; metin tabanlı kontrol kullan (read_page, ağ istekleri). Sebep: beş paralel Opus ajanı 5 saatlik kotayı tek işte bitirdi.

Uygulama planı 3 veya daha fazla birbirinden bağımsız görev içeriyorsa, kullanıcı aksini söylemedikçe superpowers:subagent-driven-development ile yürüt; Claude tarafında en fazla 2 sonnet alt ajanı, fazlası Codex.

İkinci görüş ve paralel kod işi için codex skill'ini kullan.

## Hesap devri

Limit dolunca zincir: `claude` → `claude2` → Codex. Reaktif devir kurulu, sana iş düşmez (`StopFailure` hook'u); ayrıntı `devret` skill'inde.

Proaktif (sadece `mcp__ccd_session_mgmt__get_usage` olan oturumlarda, ToolSearch ile yükle): yeni iş başında ve uzun işte yaklaşık her 30 araç çağrısında bak; 5 saatlik pencere %85 veya üstündeyse sormadan `/devret otomatik`. Haftalık pencere sebep değil, yüzdeyi tek satırla söyle. Kısa soru cevapta devretme, kota yüzdesini tek satırla söyle. Kullanıcı "devretme" derse o oturumda uygulama. Devirden sonra iş beklerken, devraldıktan sonra ilk iş veya kullanıcı devredilen işi sorduğunda: önce `/devret durum`.
