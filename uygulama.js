import { agSec } from './baglanti.js';
// FireRed TR — ONLINE istemcisi (2026-12-16). Ayrıntı: online/BENIOKU.md
//
// Akış: oyun dosyası (kullanıcının kendi .gba'sı, tarayıcıda saklanır) -> oda kur / koda katıl -> mGBA (WebAssembly) açılır ->
// her 400 ms'de oyunun belleğindeki posta kutusu (gTROnline, include/tr_online.h) okunur, oda sunucusu üzerinden ortağa gider;
// ortaktan gelen ad / cinsiyet / POKéMON kutuya yazılır. Oyun gerisini kendisi yapar (ikili savaş, eş eğitmen, iki isim).

// ------------------------------------------------------------------ 1. emülatör belleğini yakala
// mGBA iş parçacıklı derlendiği için belleğini kendisi "new WebAssembly.Memory({shared:true})" ile kurar. Kurucuyu sarıp
// nesneyi saklıyoruz: oyunun EWRAM'ı bu belleğin içinde bir yerde (adresini imzayla buluruz).
const AsilBellek = WebAssembly.Memory;
let wasmBellek = null;
WebAssembly.Memory = function (tanim) {
  const m = new AsilBellek(tanim);
  if (tanim && tanim.shared) wasmBellek = m;
  return m;
};
WebAssembly.Memory.prototype = AsilBellek.prototype;

// ------------------------------------------------------------------ 2. kutu düzeni (include/tr_online.h ile AYNI olmalı)
const KUTU = {
  EWRAM_OFS: 0x1BE00,     // gHeap (0x02000000) + TR_ONLINE_HEAP_BOYUT
  IMZA: 'FRTR-ONLINE-KUTU', SURUM: 1,
  online: 0x14, ortakCins: 0x15, ortakVar: 0x16, benimCins: 0x17, ortakAd: 0x18, benimAd: 0x20, benimSayi: 0x28,
  savasta: 0x29, rakip: 0x2A, sayac: 0x2C, harita: 0x2E, partnerAktif: 0x30, esDahil: 0x31, rakipB: 0x32, ortakMon: 0x50,
  benimKonum: 0xB4, ortakKonum: 0xBC, ortakDurum: 0xC3, KONUM_BOYUT: 8, misafirKur: 0xC8,   // x(2) y(2) harita(2) yön(1) durum(1)
};
const PARTI_OFS = 0x24284, PARTI_SAYI_OFS = 0x24029, MON_BOYUT = 100;   // vanilla gPlayerParty / gPlayerPartyCount

const $ = id => document.getElementById(id);
const durumYaz = (metin, sinif) => { const p = $('odaDurum'); p.textContent = metin; p.className = sinif || ''; };

// ------------------------------------------------------------------ 3. küçük IndexedDB deposu (ROM + kayıtlar)
function depo() {
  return new Promise((ok, hata) => {
    const r = indexedDB.open('frtr-online', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('dosya');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => hata(r.error);
  });
}
async function depoAl(anahtar) {
  const db = await depo();
  return new Promise(ok => { const r = db.transaction('dosya').objectStore('dosya').get(anahtar); r.onsuccess = () => ok(r.result || null); r.onerror = () => ok(null); });
}
async function depoKoy(anahtar, deger) {
  const db = await depo();
  return new Promise(ok => { const t = db.transaction('dosya', 'readwrite'); t.objectStore('dosya').put(deger, anahtar); t.oncomplete = () => ok(); t.onerror = () => ok(); });
}

// ------------------------------------------------------------------ 4. oyun karakterleri -> ekranda gösterilecek yazı
function adCoz(baytlar) {
  let s = '';
  for (const b of baytlar) {
    if (b === 0xFF) break;
    if (b >= 0xBB && b <= 0xD4) s += String.fromCharCode(65 + b - 0xBB);
    else if (b >= 0xD5 && b <= 0xEE) s += String.fromCharCode(97 + b - 0xD5);
    else if (b >= 0xA1 && b <= 0xAA) s += String.fromCharCode(48 + b - 0xA1);
    else if (b === 0x00) s += ' ';
    else s += '•';
  }
  return s.trim() || '?';
}

// ------------------------------------------------------------------ 5. durum
const kayitYuvasi = new URLSearchParams(location.search).get('kayit') || '1';   // aynı cihazda iki oyuncu: ?kayit=2
let romBaytlari = null, Module = null, ag = null, oda = null, rol = null, ortakBagli = false, tekBasina = false;
let ewram = -1, sonOrtak = null, sonPartim = null, sonGonderim = 0;

// ------------------------------------------------------------------ 6. ROM seçimi
async function romHazirla() {
  romBaytlari = await depoAl('rom');
  if (romBaytlari) $('romDurum').textContent = 'Oyun dosyası hazır (' + Math.round(romBaytlari.byteLength / 1024) + ' KB). İstersen başkasını seç.';
  try {   // yalnız sunucu --rom ile ve bu bilgisayardan açıldıysa
    const r = await fetch('yerel/oyun.gba', { method: 'HEAD' });
    if (r.ok) $('yerelRom').hidden = false;
  } catch (e) { /* yok */ }
}
$('romSec').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  const b = new Uint8Array(await f.arrayBuffer());
  if (b.length < 0x100000 || String.fromCharCode(...b.subarray(0xAC, 0xB0)) !== 'BPRE') {
    $('romDurum').textContent = 'Bu dosya FireRed oyun dosyasına benzemiyor. FireRed TR .gba dosyasını seç.';
    return;
  }
  romBaytlari = b;
  await depoKoy('rom', b);
  $('romDurum').textContent = 'Oyun dosyası hazır: ' + f.name;
});
$('yerelRom').addEventListener('click', async () => {
  const r = await fetch('yerel/oyun.gba');
  romBaytlari = new Uint8Array(await r.arrayBuffer());
  await depoKoy('rom', romBaytlari);
  $('romDurum').textContent = 'Bu bilgisayardaki oyun dosyası kullanılıyor.';
});

// ------------------------------------------------------------------ 7. bağlantı (baglanti.js: evdeki sunucu ya da MQTT)
let agHazir = null;
function agAl() {
  if (!agHazir) agHazir = agSec(iletiAl).then(a => (ag = a));
  return agHazir;
}
function gonder(nesne) { if (ag) ag.gonder(nesne); }

function iletiAl(m) {
  if (m.t === 'oda') {
    oda = m.kod; rol = m.rol;
    localStorage.setItem('frtr-son-oda', oda);
    $('odaBilgi').textContent = 'ODA ' + oda;
    if (rol === 'ana' && !Module) durumYaz('', '');
    if (rol === 'ana') {
      $('odaDurum').innerHTML = 'Oda kuruldu. Bu kodu arkadaşına ver:<span class="kod"></span>';
      $('odaDurum').querySelector('.kod').textContent = oda;
    }
    $('davet').hidden = false;
    $('davetOyun').hidden = false;
    if (rol !== 'ana' && !localStorage.getItem(dunyaAnahtari())) {
      // misafir: önce ana oyuncunun dünyası (kayıt dosyası) gelir, sonra oyun açılır; oyun cinsiyet + isim sorup yanına ışınlar
      dunyaBekle = true; misafirKur = 1;
      durumYaz('Ortağının dünyası bekleniyor… (ortağının oyunu telefonunda AÇIK ve ekranda olmalı)');
      if (ortakBagli) dunyaIste();
    } else {
      if (rol !== 'ana') misafirKur = 3;   // daha önce katıldı: kendi kaydıyla açılır, ortağın yanına ışınlanır
      oyunuBaslat();
    }
  } else if (m.t === 'kayit-iste') {
    kayitYolla(m);
  } else if (m.t === 'kayit-hata') {
    durumYaz('Ortağının telefonu dünyayı gönderemedi (' + m.e + '). Aşağıdaki düğmeyle kendi oyununla başlayabilirsin.', 'hata');
    kacisGoster();
  } else if (m.t === 'kayit-yok') {
    durumYaz('Ortağın oyunu henüz hiç KAYDEDİLMEMİŞ. Ortağın oyunda START → KAYDET yapsın; kendiliğinden tekrar denenecek.', 'hata');
  } else if (m.t === 'kayit-parca') {
    kayitParcaAl(m);
  } else if (m.t === 'baglanti-koptu') {
    ortakBagli = false; ortakDurumu(); konumYaz(null);
  } else if (m.t === 'hata') {
    durumYaz(m.mesaj, 'hata');
  } else if (m.t === 'ortak-geldi') {
    ortakBagli = true; ortakDurumu(); sonGonderim = 0;
    if (dunyaBekle) dunyaIste();
  } else if (m.t === 'konum') {
    konumYaz(m.b);
  } else if (m.t === 'ortak-gitti') {
    ortakBagli = false; sonOrtak = null; ortakDurumu(); kutuyaYazOnline(0); konumYaz(null);
  } else if (m.t === 'veri') {
    if (m.s !== SURUM && !eskiUyarildi) {   // ortağın sayfası eski sürüm: misafir katılımını anlamaz
      eskiUyarildi = true;
      durumYaz('Ortağının sayfası ESKİ sürüm. Ortağın sayfayı yenilesin (sayfayı aşağı çek ya da ↻), sonra aynı kodla tekrar girin.', 'hata');
      if (dunyaBekle) kacisGoster();
    }
    ortakBagli = true; sonOrtak = m; ortakDurumu(); kutuyaYazOrtak(m);
  }
}

$('odaKur').addEventListener('click', async () => {
  if (!romHazirMi()) return;
  try { durumYaz('Oda kuruluyor…'); await (await agAl()).kur(); } catch (e) { durumYaz(e.message, 'hata'); }
});
$('katil').addEventListener('click', katil);
$('kodGir').addEventListener('keydown', e => { if (e.key === 'Enter') katil(); });
async function katil() {
  if (!romHazirMi()) return;
  const kod = $('kodGir').value.trim().toUpperCase();
  if (kod.length !== 6) return durumYaz('Oda kodu 6 harf/rakam olmalı.', 'hata');
  try { durumYaz('Katılınıyor…'); await (await agAl()).katil(kod); } catch (e) { durumYaz(e.message, 'hata'); }
}
$('tekBasina').addEventListener('click', () => { if (!romHazirMi()) return; tekBasina = true; oyunuBaslat(); });
function romHazirMi() {
  if (romBaytlari) return true;
  durumYaz('Önce oyun dosyasını seç.', 'hata');
  return false;
}

function ortakDurumu() {
  const o = $('ortakBilgi');
  if (tekBasina) { o.textContent = 'Tek başına'; o.className = ''; return; }
  if (!ortakBagli) { o.textContent = oda ? 'Ortak bekleniyor… (kod: ' + oda + ')' : 'Bağlantı yok'; o.className = ''; return; }
  o.textContent = sonOrtak ? 'Ortak: ' + adCoz(sonOrtak.ad) + (sonOrtak.mon ? '' : ' (POKéMON\'u yok)') : 'Ortak bağlandı';
  o.className = 'bagli';
  const s = $('ortakSavas');
  if (sonOrtak && sonOrtak.savasta && sonOrtak.rakip) {
    s.textContent = adCoz(sonOrtak.ad) + ' bir eğitmenle savaşıyor — senin POKéMON\'un onun yanında savaşa katıldı!';
    s.hidden = false;
  } else s.hidden = true;
}

// ------------------------------------------------------------------ 8. emülatör
async function oyunuBaslat() {
  if (Module) return;
  $('giris').hidden = true;
  $('oyun').hidden = false;
  if (!oda) $('odaBilgi').textContent = tekBasina ? '' : '';
  ortakDurumu();
  const { default: mGBA } = await import('./mgba/mgba.wrapper.js');
  Module = await mGBA({ canvas: $('ekran') });
  await Module.FSInit();
  const yol = Module.filePaths();
  const romYolu = yol.gamePath + '/frtr.gba', kayitYolu = yol.savePath + '/frtr-' + kayitYuvasi + '.sav';
  Module.FS.writeFile(romYolu, romBaytlari);
  const kayit = await depoAl('kayit-' + kayitYuvasi);
  try { Module.FS.unlink(kayitYolu); } catch (e) { /* yok */ }
  if (kayit) Module.FS.writeFile(kayitYolu, kayit);
  Module.addCoreCallbacks({
    saveDataUpdatedCallback: () => { const s = Module.getSave(); if (s) depoKoy('kayit-' + kayitYuvasi, new Uint8Array(s)); },
  });
  Module.loadGame(romYolu, kayitYolu);
  Module.toggleInput(false);   // klavyeyi biz yönetiyoruz (oda kodu kutusu vb. ile çakışmasın)
  setInterval(esitle, 400);
  setInterval(konumYolla, 100);
}

// ------------------------------------------------------------------ 8a. misafir: ana oyuncunun dünyasına katılma
// Ana oyuncu kayıt dosyasını (pil kaydı, 128 KB) parça parça yollar. Misafir onu kendi kayıt yuvasına yazar ve oyunu açar;
// oyun "Devam et"ten sonra cinsiyet + isim sorar ve ana oyuncunun yanına ışınlar (kutu misafirKur, tr_qol.c TR_OnlineMisafirDene).
const SURUM = 2;   // misafir katılımı (kayit-iste) olan sürüm; değişince artır
let dunyaBekle = false, misafirKur = 0, dunyaZamanlayici = null, gelenParcalar = null, eskiUyarildi = false, dunyaIstekSayisi = 0;
// misafir sonsuza dek beklemesin: kendi kaydıyla (ya da yeni oyunla) başlama düğmesi
function kacisGoster() {
  if ($('kacis') || !dunyaBekle) return;
  const d = document.createElement('button');
  d.id = 'kacis'; d.type = 'button'; d.className = 'dugme ikincil';
  d.textContent = 'Beklemeden kendi oyunumla başla';
  d.addEventListener('click', () => { dunyaBekle = false; misafirKur = 0; clearTimeout(dunyaZamanlayici); d.remove(); oyunuBaslat(); });
  $('odaDurum').after(d);
}
function dunyaAnahtari() { return 'frtr-dunya-' + oda + '-' + kayitYuvasi; }
function dunyaIste() {
  // eksik parçaları iste (ilk istekte hepsi); 4 sn'de ilerleme yoksa yeniden
  const g = gelenParcalar;
  dunyaIstekSayisi++;
  if (!g && !eskiUyarildi) {
    if (dunyaIstekSayisi === 4) durumYaz('Ortağından yanıt yok. Ortağının sayfası AÇIK ve ekranda olmalı; birkaç dakikadır açıksa ortağın sayfayı yenilesin.', 'hata');
    if (dunyaIstekSayisi >= 4) kacisGoster();
  }
  const eksik = g ? [...Array(g.n).keys()].filter(i => g.p[i] === undefined) : null;
  gonder({ t: 'kayit-iste', kimlik: g ? g.kimlik : null, eksik });
  clearTimeout(dunyaZamanlayici);
  dunyaZamanlayici = setTimeout(() => { if (dunyaBekle && ortakBagli) dunyaIste(); }, 4000);
}
let kayitOnbellek = null;
const kayitSayac = window.__frtrKayit = { istek: 0, gonderilen: 0, alinan: 0 };   // hata ayıklama
// kayıt dosyası çoğunlukla boş: göndermeden önce sıkıştır (128 KB -> genelde 20-40 KB)
const sikistirmaVar = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
async function sikistir(b, ac) {
  const akim = new Blob([b]).stream().pipeThrough(ac ? new DecompressionStream('deflate-raw') : new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(akim).arrayBuffer());
}
function b64(b) { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
async function kayitYolla(m) {
  try { await kayitYollaIc(m); } catch (e) { gonder({ t: 'kayit-hata', e: String(e && e.message || e).slice(0, 80) }); }
}
async function kayitYollaIc(m) {
  kayitSayac.istek++;
  if (!kayitOnbellek || !m || m.kimlik !== kayitOnbellek.kimlik || !Array.isArray(m.eksik)) {
    const kayit = Module && Module.getSave && Module.getSave();
    if (!kayit || !kayit.length) { gonder({ t: 'kayit-yok' }); return; }
    const z = sikistirmaVar ? 1 : 0;
    const v = b64(z ? await sikistir(new Uint8Array(kayit), false) : new Uint8Array(kayit)), PARCA = 8000, n = Math.ceil(v.length / PARCA);
    kayitOnbellek = { kimlik: Date.now() % 1e9, n, z, p: [...Array(n).keys()].map(i => v.slice(i * PARCA, (i + 1) * PARCA)) };
    m = { eksik: [...Array(n).keys()] };
  }
  const o = kayitOnbellek;
  kayitSayac.son = { istenenKimlik: m.kimlik, benimKimlik: o.kimlik, n: o.n, eksik: m.eksik && m.eksik.length };
  // hepsi birden gider (arka plandaki sekmede zamanlayıcılar yavaşlar); aracılar sırayı karıştırsa da (kim, n) kümesi korur
  // parça sayısı 'adet': 'n' adını bağlantı katmanı sıra numarası olarak kullanıyor
  for (const i of m.eksik) if (i >= 0 && i < o.n) { gonder({ t: 'kayit-parca', kimlik: o.kimlik, i, adet: o.n, z: o.z, d: o.p[i] }); kayitSayac.gonderilen++; }
}
async function kayitParcaAl(m) {
  if (!dunyaBekle) return;
  if (!gelenParcalar || gelenParcalar.kimlik !== m.kimlik) gelenParcalar = { kimlik: m.kimlik, n: m.adet, p: [] };
  gelenParcalar.p[m.i] = m.d;
  kayitSayac.alinan++;
  kayitSayac.son = { kimlik: gelenParcalar.kimlik, n: gelenParcalar.n, i: m.i, uzunluk: m.d && m.d.length };
  clearTimeout(dunyaZamanlayici);   // ilerleme var: 4 sn sessizlikten sonra eksikleri iste
  dunyaZamanlayici = setTimeout(() => { if (dunyaBekle && ortakBagli) dunyaIste(); }, 4000);
  const tamam = gelenParcalar.p.filter(x => x !== undefined).length;
  durumYaz('Ortağının dünyası alınıyor… %' + Math.round(100 * tamam / gelenParcalar.n));
  if (tamam < gelenParcalar.n) return;
  const s = atob(gelenParcalar.p.join('')), z = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) z[i] = s.charCodeAt(i);
  const u = m.z === 0 ? z : await sikistir(z, true);
  gelenParcalar = null; dunyaBekle = false; clearTimeout(dunyaZamanlayici);
  await depoKoy('kayit-' + kayitYuvasi, u);
  durumYaz('Ortağının dünyası geldi. "Devam et" de; sonra kendini tanıt.');
  oyunuBaslat();
}
function misafirKutuya(u8, k) {
  if (!misafirKur) return;
  const deger = u8[k + KUTU.misafirKur];
  if (deger === 9) {   // oyun kurulumu bitirdi
    if (misafirKur === 1) localStorage.setItem(dunyaAnahtari(), '1');
    misafirKur = 0;
  } else if (deger !== 2 && deger !== 4 && deger !== 8) u8[k + KUTU.misafirKur] = misafirKur;   // 2/4/8: oyun işliyor
}

// ------------------------------------------------------------------ 8b. ortağın karakteri: konum alışverişi (saniyede 10 kez)
// Oyun kendi konumunu kutu+0xB4'e yazar; biz onu ortağa yollarız, ortağınkini kutu+0xBC'ye koyarız. Oyun ortağı aynı haritadaysa
// RED/LEAF görünümlü ayrı bir kişi olarak çizer ve yürütür (tr_qol.c TR_OnlineGolge).
let sonKonum = '', sonKonumZamani = 0;
function konumYolla() {
  const u8 = bellek();
  if (!u8 || ewram < 0 || tekBasina || !ortakBagli) return;
  const k = ewram + KUTU.EWRAM_OFS;
  const b = Array.from(u8.slice(k + KUTU.benimKonum, k + KUTU.benimKonum + KUTU.KONUM_BOYUT));
  const metin = b.join(','), simdi = Date.now();
  if (metin === sonKonum && simdi - sonKonumZamani < 2000) return;
  sonKonum = metin; sonKonumZamani = simdi;
  gonder({ t: 'konum', b });
}
function konumYaz(b) {
  const u8 = bellek();
  if (!u8 || ewram < 0) return;
  const k = ewram + KUTU.EWRAM_OFS;
  if (!b || b.length !== KUTU.KONUM_BOYUT) { u8[k + KUTU.ortakDurum] = 0; return; }
  u8.set(b.map(x => x & 0xFF), k + KUTU.ortakKonum);
}

// ------------------------------------------------------------------ 9. posta kutusu
function bellek() { return wasmBellek ? new Uint8Array(wasmBellek.buffer) : null; }
const IMZA32 = new Uint32Array(new TextEncoder().encode(KUTU.IMZA).buffer);

let adaylar = [], sonTarama = 0;
function kutuBul(u8) {
  if (ewram >= 0 && kutuImzaliMi(u8, ewram + KUTU.EWRAM_OFS)) return true;
  ewram = -1;
  const simdi = performance.now();
  if (simdi - sonTarama < 1000) return false;
  sonTarama = simdi;
  // imzanın ilk 4 baytını 4'er bayt hizalı ara; sayacı değişen aday gerçek kutudur (ROM'daki bir kopya değişmez)
  const u32 = new Uint32Array(u8.buffer, 0, u8.byteLength >> 2);
  const yeni = [];
  for (let i = u32.indexOf(IMZA32[0]); i !== -1; i = u32.indexOf(IMZA32[0], i + 1)) {
    if (u32[i + 1] === IMZA32[1] && u32[i + 2] === IMZA32[2] && u32[i + 3] === IMZA32[3] && u32[i + 4] === KUTU.SURUM)
      yeni.push({ adr: i * 4, sayac: u8[i * 4 + KUTU.sayac] | (u8[i * 4 + KUTU.sayac + 1] << 8) });
  }
  for (const a of yeni) {
    const eski = adaylar.find(x => x.adr === a.adr);
    if (eski && eski.sayac !== a.sayac) { ewram = a.adr - KUTU.EWRAM_OFS; adaylar = []; return true; }
  }
  adaylar = yeni;
  return false;
}
function kutuImzaliMi(u8, k) {
  for (let i = 0; i < 16; i++) if (u8[k + i] !== KUTU.IMZA.charCodeAt(i)) return false;
  return true;
}

function sagMon(mon) {   // POKéMON var, yumurta değil, canı > 0
  const bayrak = mon[0x13], can = mon[0x56] | (mon[0x57] << 8);
  return (bayrak & 2) && !(bayrak & 4) && can > 0;
}

function esitle() {
  const u8 = bellek();
  if (!u8 || !kutuBul(u8)) return;
  const k = ewram + KUTU.EWRAM_OFS;
  if (tekBasina) { u8[k + KUTU.online] = 0; return; }
  if (sonOrtak && ortakBagli) kutuyaYazOrtak(sonOrtak);   // oyun yeniden başlasa da kutu dolu kalsın
  misafirKutuya(u8, k);
  const partnerAktif = u8[k + KUTU.partnerAktif];
  if (!partnerAktif) {   // savaşta 2. yuva ortağın POKéMON'u; o sırada partimizi göndermeyiz
    const sayi = Math.min(6, u8[ewram + PARTI_SAYI_OFS]);
    sonPartim = null;
    for (let i = 0; i < sayi; i++) {
      const mon = u8.slice(ewram + PARTI_OFS + i * MON_BOYUT, ewram + PARTI_OFS + (i + 1) * MON_BOYUT);
      if (sagMon(mon)) { sonPartim = Array.from(mon); break; }
    }
  }
  const simdi = performance.now();
  if (simdi - sonGonderim < 1200 && !u8[k + KUTU.savasta]) return;
  sonGonderim = simdi;
  gonder({
    t: 'veri', s: SURUM, ad: Array.from(u8.slice(k + KUTU.benimAd, k + KUTU.benimAd + 8)), cins: u8[k + KUTU.benimCins],
    mon: sonPartim, savasta: u8[k + KUTU.savasta], rakip: u8[k + KUTU.rakip] | (u8[k + KUTU.rakip + 1] << 8),
    harita: u8[k + KUTU.harita] | (u8[k + KUTU.harita + 1] << 8),
  });
}

function kutuyaYazOrtak(m) {
  const u8 = bellek();
  if (!u8 || ewram < 0) return;
  const k = ewram + KUTU.EWRAM_OFS;
  if (u8[k + KUTU.partnerAktif]) return;   // savaş sürerken ortağın POKéMON'u değişmesin
  for (let i = 0; i < 8; i++) u8[k + KUTU.ortakAd + i] = m.ad[i] ?? 0xFF;
  u8[k + KUTU.ortakCins] = m.cins ? 1 : 0;
  if (m.mon && m.mon.length === MON_BOYUT) {
    u8.set(m.mon, k + KUTU.ortakMon);
    u8[k + KUTU.ortakVar] = 1;
  } else u8[k + KUTU.ortakVar] = 0;
  u8[k + KUTU.online] = 1;
}
function kutuyaYazOnline(deger) {
  const u8 = bellek();
  if (u8 && ewram >= 0) u8[ewram + KUTU.EWRAM_OFS + KUTU.online] = deger;
}

// ------------------------------------------------------------------ 10. tuşlar: dokunmatik, klavye, oyun kolu
const basili = new Map();   // tuş -> kaç kaynak basıyor
function bas(t) { const n = (basili.get(t) || 0) + 1; basili.set(t, n); if (n === 1 && Module) Module.buttonPress(t); }
function birak(t) { const n = (basili.get(t) || 0) - 1; basili.set(t, Math.max(0, n)); if (n === 0 && Module) Module.buttonUnpress(t); }

document.querySelectorAll('#pad button[data-t]').forEach(d => {
  const t = d.dataset.t;
  let aktif = false, basZamani = 0;
  const ac = e => { e.preventDefault(); if (!aktif) { aktif = true; basZamani = performance.now(); d.classList.add('basili'); bas(t); if (navigator.vibrate) navigator.vibrate(8); } };
  // çok kısa dokunuş oyunun tuş okumasını (karede bir) kaçırmasın: en az 70 ms basılı say
  const kapa = e => {
    e.preventDefault();
    if (!aktif) return;
    aktif = false;
    d.classList.remove('basili');
    setTimeout(() => birak(t), Math.max(0, 70 - (performance.now() - basZamani)));
  };
  d.addEventListener('pointerdown', e => { d.setPointerCapture(e.pointerId); ac(e); });
  d.addEventListener('pointerup', kapa);
  d.addEventListener('pointercancel', kapa);
  d.addEventListener('lostpointercapture', kapa);
  d.addEventListener('contextmenu', e => e.preventDefault());
});

const KLAVYE = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', x: 'A', X: 'A', z: 'B', Z: 'B',
  Enter: 'Start', Backspace: 'Select', a: 'L', A: 'L', s: 'R', S: 'R' };
const klavyeBasili = new Set();
addEventListener('keydown', e => {
  if ($('oyun').hidden || e.target.closest('input, dialog[open]')) return;
  const t = KLAVYE[e.key];
  if (!t) return;
  e.preventDefault();
  if (!klavyeBasili.has(e.code)) { klavyeBasili.add(e.code); bas(t); }
});
addEventListener('keyup', e => {
  const t = KLAVYE[e.key];
  if (t && klavyeBasili.delete(e.code)) birak(t);
});
addEventListener('blur', () => { for (const [t, n] of basili) if (n > 0) { basili.set(t, 0); if (Module) Module.buttonUnpress(t); } klavyeBasili.clear(); });

// Oyun kolu (standart düzen): 0 A, 1 B, 4 L, 5 R, 8 SELECT, 9 START, 12-15 yön; sol çubuk da yön
const KOL = { 0: 'A', 1: 'B', 2: 'B', 3: 'A', 4: 'L', 5: 'R', 6: 'L', 7: 'R', 8: 'Select', 9: 'Start', 12: 'Up', 13: 'Down', 14: 'Left', 15: 'Right' };
const kolOnceki = new Set();
function kolOku() {
  const simdi = new Set();
  for (const kol of navigator.getGamepads ? navigator.getGamepads() : []) {
    if (!kol) continue;
    kol.buttons.forEach((b, i) => { if (b.pressed && KOL[i]) simdi.add(KOL[i]); });
    const [x, y] = kol.axes;
    if (x < -0.5) simdi.add('Left'); if (x > 0.5) simdi.add('Right');
    if (y < -0.5) simdi.add('Up'); if (y > 0.5) simdi.add('Down');
  }
  for (const t of simdi) if (!kolOnceki.has(t)) bas(t);
  for (const t of kolOnceki) if (!simdi.has(t)) birak(t);
  kolOnceki.clear(); simdi.forEach(t => kolOnceki.add(t));
  requestAnimationFrame(kolOku);
}
requestAnimationFrame(kolOku);
addEventListener('gamepadconnected', () => { if ('ontouchstart' in window === false) $('pad').hidden = true; });

// ------------------------------------------------------------------ 11. menü
$('menuAc').addEventListener('click', () => $('menu').showModal());
$('menuKapat').addEventListener('click', () => $('menu').close());
$('tamEkran').addEventListener('click', () => { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch?.(() => {}); $('menu').close(); });
$('padGoster').addEventListener('click', () => {
  const p = $('pad');
  if (p.classList.contains('oto')) { p.classList.remove('oto'); p.hidden = false; } else p.hidden = !p.hidden;
  $('menu').close();
});
$('kaydiIndir').addEventListener('click', () => {
  const s = Module && Module.getSave();
  if (!s) return alert('Henüz kayıt yok: oyunun içinden KAYDET.');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([s]));
  a.download = 'frtr-online-' + kayitYuvasi + '.sav';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
$('kayitYukle').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  await depoKoy('kayit-' + kayitYuvasi, new Uint8Array(await f.arrayBuffer()));
  location.reload();
});

// davet: oda kodu bağlantının içinde (?oda=KOD); arkadaş açınca kod kutusu dolu gelir
async function davetPaylas() {
  if (!oda) return;
  const url = location.origin + location.pathname + '?oda=' + oda;
  const metin = 'FireRed TR online: odama gel! Kod: ' + oda;
  try {
    if (navigator.share) await navigator.share({ title: 'FireRed TR online', text: metin, url });
    else { await navigator.clipboard.writeText(metin + '\n' + url); alert('Bağlantı kopyalandı:\n' + url); }
  } catch (e) { /* vazgeçti */ }
}
$('davet').addEventListener('click', davetPaylas);
$('davetOyun').addEventListener('click', () => { $('menu').close(); davetPaylas(); });

// ------------------------------------------------------------------ 12. başlangıç
if (!crossOriginIsolated) {
  durumYaz('Bu sayfa güvenli bağlantı ister: adres https:// ile ya da bu bilgisayarda localhost ile açılmalı.', 'hata');
}
const davetKodu = new URLSearchParams(location.search).get('oda');
const sonOda = davetKodu || localStorage.getItem('frtr-son-oda');
if (sonOda) $('kodGir').value = sonOda.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
if (davetKodu) durumYaz('Davet kodu hazır: oyun dosyan seçili değilse önce onu seç, sonra "Katıl"a bas.');
if (matchMedia('(hover: hover) and (min-width: 900px)').matches) $('pad').classList.add('oto');
romHazirla();

// geliştirici için: tarayıcı konsolunda frtrOnline.durum() kutunun yerini ve içeriğini gösterir
window.frtrOnline = {
  // hata ayıklama: oyunun EWRAM'inden (0x02000000-0x0203FFFF) bayt oku, ör. frtrOnline.bayt(0x02036e38, 36*16)
  bayt(adr, n = 16) {
    const u8 = bellek();
    if (!u8 || ewram < 0 || adr < 0x02000000 || adr + n > 0x02040000) return null;
    return Array.from(u8.slice(ewram + adr - 0x02000000, ewram + adr - 0x02000000 + n));
  },
  durum() {
    const u8 = bellek();
    if (!u8 || ewram < 0) return { bulundu: false, bellek: !!u8 };
    const k = ewram + KUTU.EWRAM_OFS;
    return { bulundu: true, ewram, online: u8[k + KUTU.online], benimAd: adCoz(u8.slice(k + KUTU.benimAd, k + KUTU.benimAd + 8)),
      ortakAd: adCoz(u8.slice(k + KUTU.ortakAd, k + KUTU.ortakAd + 8)), ortakVar: u8[k + KUTU.ortakVar], savasta: u8[k + KUTU.savasta],
      partnerAktif: u8[k + KUTU.partnerAktif], esDahil: u8[k + KUTU.esDahil], sayac: u8[k + KUTU.sayac] | (u8[k + KUTU.sayac + 1] << 8),
      partiSayisi: u8[ewram + PARTI_SAYI_OFS],
      benimKonum: Array.from(u8.slice(k + KUTU.benimKonum, k + KUTU.benimKonum + 8)), ortakKonum: Array.from(u8.slice(k + KUTU.ortakKonum, k + KUTU.ortakKonum + 8)), oda, rol, ortakBagli, ortakMonVar: !!(sonOrtak && sonOrtak.mon),
      baglanti: ag ? (ag.baglar ? ag.baglar.map(b => b.url.split('/')[2] + (b.hazir ? ' bağlı' : ' yok')) : 'evdeki sunucu') : 'yok' };
  },
  bas, birak,
};
