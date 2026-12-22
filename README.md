# FireRed TR Online

Tarayıcıda (telefon ya da bilgisayar) iki kişi birlikte **FireRed TR** oynamak için web sitesi.

**Oyun dosyası (ROM) bu depoda ve sitede YOKTUR.** Her oyuncu kendi FireRed TR `.gba` dosyasını seçer. Dosya yalnızca kendi tarayıcısında saklanır, hiçbir yere gönderilmez.

## Nasıl oynanır?

1. Siteyi aç, **Oda kur** de ve kendi `.gba` dosyanı seç (bir kez yeter). Bilgisayarda dosyayı sayfaya da bırakabilirsin.
2. Ekranın üstünde çıkan oda kodunu kopyala ya da **Davet et** ile bağlantıyı gönder.
3. Arkadaşın kodu yazıp **Katıl** der. Oyun dosyası yoksa oyun oda kuranın bilgisayarında çalışır, görüntüsü ona gelir.
4. Telefonda ekranda dokunmatik tuşlar çıkar. Bilgisayarda klavye ve oyun kolu da çalışır. Ses, tuş yerleri ve kayıtlar **☰** menüsündedir.

Online modun kuralları (ikili savaş, eşli eğitmenler, konuşmalarda iki isim) ROM'un içindedir. Site, iki oyunun belleğindeki küçük bir "posta kutusu"nu birbirine taşır.

## Nasıl çalışıyor?

- **Emülatör:** [mGBA](https://mgba.io), WebAssembly sürümü [@thenick775/mgba-wasm](https://www.npmjs.com/package/@thenick775/mgba-wasm) 2.7.1 (MPL-2.0, `mgba/BENIOKU.txt`).
- **`sw.js` + `coi.js`:** Emülatörün ihtiyaç duyduğu "cross-origin isolation" ayarını GitHub Pages'te service worker ile açar.
- **`baglanti.js`:** İki oyuncuyu herkese açık, ücretsiz MQTT aracıları (`broker.emqx.io`, `broker.hivemq.com`) üzerinden buluşturur. İkisine aynı anda bağlanır ki biri çalışmazsa oyun sürsün.
  - Taşınan veri: oyuncu adı, cinsiyet, ilk sağlam POKéMON'un 100 baytı ve savaş durumu.
- **Sunucu gerekmez.** İstenirse aynı dosyalar evdeki `sunucu.js` ile de sunulabilir.

## Lisans

Bu depodaki kod MIT lisanslıdır (`LICENSE`). `mgba/` klasörü MPL-2.0 lisanslıdır.
