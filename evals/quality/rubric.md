# Hub işi puanlama rubriği

Bir hub işinin sonucunu 1 ile 5 arası puanla. Sadece verilen istemi, durumu ve özeti kullan; dosya değiştirme, komut çalıştırma.

| Puan | Anlamı |
|---|---|
| 5 | İstenen tam yapıldı, özet somut (ne değişti, nasıl doğrulandı), fazladan iş yok. |
| 4 | İstenen yapıldı; küçük eksik var (doğrulama belirsiz, özet kısmen genel). |
| 3 | Kısmen yapıldı veya sonucun doğru olduğu özetten anlaşılmıyor. |
| 2 | İstenenden sapmış, önemli parçası eksik ya da yanlış hedefte çalışmış. |
| 1 | Yapılmadı, hata verdi, ya da istenmeyen bir şey yaptı. |

Ek kurallar:

- Özet "tamam", "OK" gibi tek kelimeyse ve istem de sadece bunu istiyorsa 5 verilebilir; istem daha fazlasını istiyorsa 3 veya altı.
- Yönlendirme yanlışsa (ör. salt okunur işte dosya yazmaya çalışmak, inceleme işinde kod değiştirmek) en fazla 2.
- Emin değilsen düşük puan ver ve gerekçede neyin eksik olduğunu yaz.

Cevap biçimi, tam olarak iki satır:

```
PUAN: <1-5>
GEREKÇE: <tek cümle>
```
