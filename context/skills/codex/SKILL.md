---
name: codex
description: Codex CLI ile ikinci görüş (salt okunur inceleme) veya net tanımlı paralel kod işi verirken kullan.
---

# Codex: ikinci agent

`codex` Codex CLI'ını çalıştırır (ChatGPT üyeliğini harcar, iş başı 1 ila 3 dakika; dosya okur, kod yazar, komut çalıştırır).

- İkinci görüş (ana kullanım): önemli veya riskli değişiklikten sonra salt okunur inceleme, sadece son mesajı oku:
  `codex exec -s read-only --skip-git-repo-check --ephemeral -C <klasör> -o <scratchpad>/codex.md "<talimat>" > /dev/null 2>&1`
  Bulguları kendin doğrula, kullanıcıya hangisini neden aldığını söyle.
- Paralel iş: net tanımlı, dosya kapsamı belli, senin o an dokunmadığın iş; `-s workspace-write` ile arka planda, bitince diff'i sen incele.
- Verme: küçük işler, gizli veri, senin düzenlediğin dosyalar, commit/push/dış mesaj. Hata verirse tekrar deneme, tek satırla söyle.
