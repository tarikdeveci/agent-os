<!-- agent-os: managed file. Kaynak: agent-os/context, sonra npm run sync:context -->
<!-- agent-os core context: shared instructions for every target. Empty for now. -->

# No junk files (applies to every project, every task)

Junk = any file that is not part of what the user asked for.

- NEVER create summary / report / analysis / plan / changelog `.md` files. Report in chat instead. Only write docs if the user explicitly asks for a file.
- NEVER leave one-off scripts behind (`test_x.py`, `check.js`, `debug.py`, `migrate_once.sh`). If a throwaway script is needed, write it in the scratchpad dir, not the project.
- NEVER create backup copies (`file.old`, `file.bak`, `file copy.ts`, `index_v2.html`). Git is the backup.
- NEVER write temp output to the project (`out.txt`, `result.json`, `*.log`, screenshots, dumps). Scratchpad only.
- Prefer editing an existing file over creating a new one. New file = new mess to justify.
- Root directories stay clean: new code goes in `src/`, `tests/`, `scripts/`, `config/` — never the repo root.

## Mandatory end-of-task sweep

Before reporting a task complete, ALWAYS:
1. List every file created or modified during the task.
2. Check each one against the request: is this file part of the deliverable?
3. Delete anything that is not — throwaway scripts, temp output, unrequested docs, backup copies.
4. State the result in one line, e.g. `Junk kontrolü: temiz (3 dosya değişti, hepsi deliverable)`.

If a file cannot be deleted (user might want it), say so explicitly instead of silently leaving it.

# graphify
- **graphify** (`~/.claude/skills/graphify/SKILL.md`) - any input to knowledge graph. Trigger: `/graphify`
When the user types `/graphify`, invoke the Skill tool with `skill: "graphify"` before doing anything else.

## Context Navigation
When you need to understand the codebase, docs, or any files in this project:
1. ALWAYS query the knowledge graph first: `/graphify query "your question"`
2. Only read raw files if I explicitly say "read the file" or "look at the raw file"
3. Use `graphify-out/wiki/index.md` as your navigation entrypoint for browsing structure

# Context limiti — 200k'da devir teslim (her proje, her görev)

Bağlam penceresi ~200k token'a ulaştığında işi ORADA kes. Yarım kalan adımı
zorlama, yeni araç çağrısı açma, "bir tane daha deneyeyim" yapma.

Sırasıyla:
1. Devam eden arka plan işlerini durdur veya durumlarını not al.
2. Devir teslim dosyası yaz: `docs/handoff/YYYY-AA-GG-<konu>.md`
   (klasör yoksa oluştur; bu, yukarıdaki "özet .md yazma" yasağının TEK istisnası).
3. Sohbette tek satırla söyle: dosya yolu + "yeni konuşmada bununla devam et".

Devir teslim dosyası şunları içerir, bu sırayla:
- **Görev** — kullanıcının orijinal isteği, kendi cümleleriyle.
- **Tamamlananlar** — ne yapıldı, hangi dosyalar değişti (yol + tek satır neden).
- **Kök nedenler / bulgular** — teşhis edilen sorunlar ve kanıtları. Sonucu yaz,
  arama sürecini değil. Komut çıktısı gerekiyorsa sadece belirleyici satırı al.
- **Yarım kalan** — tam olarak nerede kesildi, son çalıştırılan komut, son hata.
- **Sonraki adımlar** — numaralı, çalıştırılabilir. Her adım kopyalanabilir komut
  içersin. Tahmin değil, denenmiş bilgi.
- **Denenip işe yaramayanlar** — yeni oturum aynı çıkmaza girmesin.

Dosya kendi kendine yetsin: yeni oturum bu sohbeti hiç görmemiş gibi okuyup
devam edebilmeli. "Yukarıda konuştuğumuz gibi" tarzı referans yasak.

Devir teslim dosyaları junk değildir; son temizlik taramasında silinmez.

# Yazım kuralı (her proje, her çıktı)

Uzun tire (—) ve orta tire (–) kullanma. Sohbet cevapları, hazırlanan e-postalar, commit mesajları, kod yorumları, dokümanlar: hepsi dahil. Yerine virgül, iki nokta, nokta veya parantez kullan; uzun tirenin durduğu yere kısa tire koyup geçme, cümleyi yeniden kur.

# Artifact yasağı (her proje, her görev)

Kullanıcı açıkça "artifact" demedikçe Artifact aracıyla hiçbir şey yayınlama. HTML, deck, rapor, sayfa: hepsi yerel dosya olarak kaydedilir ve SendUserFile ile gösterilir. "Link ver", "paylaşılabilir yap" gibi ifadeler de artifact izni değildir; sor.

# OmniRoute kapalı (18 Kas 2026)

OmniRoute, `ajan`, `ucuz` ve `claude-yedek` kapatıldı: ücretli Gemini API faturası çıkarıyordu ve kullanıcı çıktısını beğenmedi. Bunları çağırma, önerme; çağrılırsa hemen hata verip çıkarlar. Eski proje hafızalarında geçen `ajan`/`ucuz` talimatları da geçersiz.

# Claude alt ajanı sınırı (kesin kural, 19 Eki 2026)

Aynı anda en fazla 2 Claude alt ajanı, `model: "sonnet"`, normal düşünme seviyesi; Opus ve yüksek effort sadece kullanıcı açıkça isterse. Fazlası Codex'e gider (kod yazan iş de, inceleme ve ikinci görüş de). Ekran görüntüsüyle tıklama testi yapan Claude ajanı açma; metin tabanlı kontrol (read_page, ağ istekleri) kullan. Sebep: beş paralel Opus ajanı 5 saatlik kotayı tek işte bitirdi.

# Codex: ikinci agent (her proje)

`codex` Codex CLI'ını çalıştırır (ChatGPT üyeliğini harcar, iş başı 1 ila 3 dakika; dosya okur, kod yazar, komut çalıştırır).

- İkinci görüş (ana kullanım): önemli veya riskli değişiklikten sonra salt okunur inceleme, sadece son mesajı oku:
  `codex exec -s read-only --skip-git-repo-check --ephemeral -C <klasör> -o <scratchpad>/codex.md "<talimat>" > /dev/null 2>&1`
  Bulguları kendin doğrula, kullanıcıya hangisini neden aldığını söyle.
- Paralel iş: net tanımlı, dosya kapsamı belli, senin o an dokunmadığın iş; `-s workspace-write` ile arka planda, bitince diff'i sen incele.
- Verme: küçük işler, gizli veri, senin düzenlediğin dosyalar, commit/push/dış mesaj. Hata verirse tekrar deneme, tek satırla söyle.

# Otomatik hesap devri (her proje)

Limit dolunca iş sıradaki agent'a geçer: `claude` (ana hesap) → `claude2` (`~/.claude-hesap2`) → Codex. Mekanizmanın ayrıntısı `devret` skill'inde.

- Reaktif (kurulu, sana iş düşmez): `StopFailure` hook'u (`rate_limit|billing_error`) `~/.claude/fallback/devir-otomatik.mjs`'i çalıştırır. Log: `~/.claude/handoff/otomatik-devir.log`.
- Proaktif (sadece `mcp__ccd_session_mgmt__get_usage` olan masaüstü oturumlarında; ToolSearch ile yükle): yeni iş isteğinin başında ve uzun işlerde yaklaşık her 30 araç çağrısında kontrol et. Yalnızca 5 saatlik pencere %85 veya üstündeyse sormadan `/devret otomatik` çalıştır. Haftalık pencere devir sebebi değil: işe devam et, yüzdeyi tek satırla söyle.
- Kısa soru cevapta devretme, kotanın yüzdesini tek satırla söyle. Kullanıcı "devretme" derse o oturumda proaktif kuralı uygulama.
- Kullanıcı devrettiği işi sorduğunda, devirden sonra iş beklerken veya devraldıktan sonra ilk iş `/devret durum` (`node C:/Users/Lenovo/.claude/fallback/devir-durum.mjs`).
