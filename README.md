# Raf

Oynanacak ve alınacak oyunlar için kişisel site. Bilgisayarında çalışır, veriler `data/` klasöründe durur.

## Açmak

`Raf'ı Aç.bat` dosyasına çift tıkla. Tarayıcıda http://localhost:4321 açılır. Siyah pencere açık kaldığı sürece site çalışır.

Alternatif: bu klasörde `npm start`.

## Neyi nereden çeker

| Bilgi | Kaynak |
|---|---|
| Arama, kapak, çıkış yılı, açıklama | Steam (+ IsThereAnyDeal) |
| Metascore | metacritic.com sayfası: **en çok eleştirmen incelemesi alan platformun** puanı (sayfa okunamazsa Steam/ITAD'nin PC puanı) |
| Ana hikâye süresi | HowLongToBeat |
| Türkiye fiyatları, en düşük fiyat | IsThereAnyDeal (TR bölgesi); anahtar yoksa sadece Steam |
| Dolar/euro → TL | frankfurter (ECB), yedek: exchangerate-api |

## IsThereAnyDeal anahtarı (ücretsiz)

Epic, Ubisoft Store, GOG, Microsoft Store, Fanatical, GMG gibi mağazaların fiyatları ve tüm zamanların en düşük fiyatı için gerekir.
isthereanydeal.com'da hesap aç → Apps → My Apps → yeni uygulama → API Key'i sitede ⚙ Ayarlar'a yapıştır.

Not: EA App, IsThereAnyDeal'in Türkiye listesinde yok; EA oyunlarının Steam/Epic fiyatları görünür.

## Bir şey yanlış geldiyse

Oyuna tıkla → "Düzelt": Metascore, süre ve yılı elle girebilir ya da HowLongToBeat linkini yapıştırabilirsin. Elle girilen değerler "Bilgileri yenile"de ezilmez.

## Yedek

Tüm liste `data/games.json`, ayarlar `data/config.json`. Bu iki dosyayı kopyalamak yedek için yeterli.
