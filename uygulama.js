import { agSec, YerelAg } from './baglanti.js';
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
const P = new URLSearchParams(location.search);
// ?uzakkopya=1: bu sayfa, ana oyuncunun bilgisayarında çalışan MİSAFİRİN oyunu (ana sayfanın içindeki çerçeve)
const kopyaMod = P.get('uzakkopya') === '1';
const kayitYuvasi = kopyaMod ? 'uzak' : (P.get('kayit') || '1');   // aynı cihazda iki oyuncu: ?kayit=2
let uzakIstemci = false;   // telefon oyun dosyası olmadan katıldı: ekran ana oyuncunun bilgisayarından gelir
if (kopyaMod) {
  // misafirin oyununun ekranını ana sayfa okuyup telefona yollayacak: WebGL çizim tamponu her kareden sonra silinmesin
  const asilBaglam = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (tur, ayar) {
    if (/webgl/i.test(tur)) ayar = Object.assign({}, ayar, { preserveDrawingBuffer: true });
    return asilBaglam.call(this, tur, ayar);
  };
}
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
// oyun iletileri: misafirin oyunu bu bilgisayardaysa (yerelAg) ona, değilse internetteki ortağa
function gonder(nesne) { const a = yerelAg || ag; if (a) a.gonder(nesne); }
function agGonder(nesne) { if (ag) ag.gonder(nesne); }   // her zaman internetteki ortağa (telefon)

// internetten (ya da evdeki sunucudan) gelen iletiler
function iletiAl(m) {
  if (uzakIstemci) return uzakIstemciIleti(m);
  if (rol === 'ana' || m.t === 'oda') {
    if (m.t === 'uzak-iste' || m.t === 'rtc' || m.t === 'tus' || m.t === 'uzak-reset') return uzakAnaIleti(m);
    if (yerelAg) {   // misafirin oyunu bu bilgisayarda: internetteki ortak yalnız ekran + tuş
      if (m.t === 'ortak-gitti' || m.t === 'baglanti-koptu') return uzakAnaIleti(m);
      if (m.t !== 'oda' && m.t !== 'hata') return;
    }
  }
  return oyunIleti(m);
}
// oyunla ilgili iletiler (internetten ya da aynı bilgisayardaki misafir oyunundan)
function oyunIleti(m) {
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
  const kod = $('kodGir').value.trim().toUpperCase();
  if (kod.length !== 6) return durumYaz('Oda kodu 6 harf/rakam olmalı.', 'hata');
  uzakIstemci = !romBaytlari;   // oyun dosyası yok: oyun ortağın bilgisayarında çalışır, ekranı buraya gelir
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
  if (uzakIstemci) { o.textContent = ortakBagli ? 'Ortağının dünyasındasın' : 'Ortak bekleniyor…'; o.className = ortakBagli ? 'bagli' : ''; return; }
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
// oyunu yeniden başlat: sayfa yenilenir, aynı odaya kendiliğinden dönülür (mGBA'nın quickReload / loadGame'i çalışırken
// oyunu güvenilir sıfırlamadı). Son kayıt tarayıcıda durur; misafir kendiliğinden oyuna girip ortağının yanına ışınlanır.
async function kaydiHemenSakla() {   // emülatörün son kaydını beklemeden tarayıcıya yaz (sayfa yenilenmeden önce)
  const s = Module && Module.getSave && Module.getSave();
  if (s) await depoKoy('kayit-' + kayitYuvasi, new Uint8Array(s));
  return !!s;
}
async function oyunuSifirla() {
  await kaydiHemenSakla();
  if (tekBasina) sessionStorage.setItem('frtr-geri', JSON.stringify({ tek: true }));
  else if (oda) sessionStorage.setItem('frtr-geri', JSON.stringify({ oda, ana: rol === 'ana' }));
  location.reload();
}
async function geriDon() {   // yenilemeden sonra: aynı odaya dön
  const g = JSON.parse(sessionStorage.getItem('frtr-geri') || 'null');
  sessionStorage.removeItem('frtr-geri');
  if (!g || !romBaytlari) return;
  if (g.tek) { tekBasina = true; oyunuBaslat(); return; }
  try {
    durumYaz('Odaya geri dönülüyor…');
    const a = await agAl();
    if (g.ana) await a.yenidenKur(g.oda);
    else { $('kodGir').value = g.oda; await a.katil(g.oda); }
  } catch (e) { durumYaz(e.message, 'hata'); }
}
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
  // mGBA kendiliğinden "anlık durum" saklar ve açılışta kayıt dosyası yerine onu yükler. Dosyanın adı ROM adından geldiği için
  // aynı tarayıcıdaki iki oyun birbirinin durumunu yüklüyordu (misafir "RED" oluyordu, yeniden başlatma da işlemiyordu): kapat.
  Module.setCoreSettings({ autoSaveStateEnable: false, restoreAutoSaveStateOnLoad: false });
  for (const d of Module.FS.readdir('/autosave')) if (d.endsWith('.ss')) try { Module.FS.unlink('/autosave/' + d); } catch (e) { /* yok */ }
  Module.loadGame(romYolu, kayitYolu);
  Module.toggleInput(false);   // klavyeyi biz yönetiyoruz (oda kodu kutusu vb. ile çakışmasın)
  if (kopyaMod) try { Module.setVolume(0); } catch (e) { /* yok */ }   // iki oyunun sesi üst üste binmesin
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
let otoBaslangic = 0, otoSonA = 0;
function misafirKutuya(u8, k) {
  if (!misafirKur) return;
  const deger = u8[k + KUTU.misafirKur];
  // başlık ekranı, "DEVAM ET" ve "Previously on your quest" özetini kendiliğinden geç (A: başlık/menü seçimi/özette sonraki sahne):
  // misafir doğrudan "kendini tanıt" sorusuna gelsin. İlk girişte betik başlayınca (2) durur; en çok 2 dakika dener.
  // 4: yeniden girişte "ortağının yanına gidiyorsun" yazısı (soru yok) — onu da geç
  if ((deger === 0 || deger === 1 || deger === 3 || deger === 4) && Module) {
    const simdi = performance.now();
    if (!otoBaslangic) otoBaslangic = simdi;
    if (simdi - otoBaslangic < 120000 && simdi - otoSonA > 1300) {
      otoSonA = simdi;
      Module.buttonPress('A');
      setTimeout(() => { if (!(basili.get('A') > 0)) Module.buttonUnpress('A'); }, 120);
    }
  }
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

// ------------------------------------------------------------------ 8c. UZAK OYUN: katılanın oyun dosyası yok (2026-12-16)
// Telefon oyun dosyası olmadan katılırsa misafirin oyunu ANA oyuncunun bilgisayarında, sayfadaki küçük bir çerçevede
// (?uzakkopya=1) ikinci bir emülatör olarak çalışır. İki oyun aynı bilgisayarda YerelAg ile konuşur (ortak karakter, konum,
// ikili savaş, dünya aktarımı aynen). Telefona yalnız o çerçevenin GÖRÜNTÜSÜ gider (WebRTC; olmazsa MQTT ile resim resim),
// telefonun tuşları geri gelir. Oyun dosyası hiçbir zaman internete çıkmaz.
const BUZ = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
function adaylariBekle(pc, ms = 3000) {   // tüm bağlantı adayları toplanınca (ya da süre dolunca) tek seferde gönder
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(ok => {
    const bitir = () => { pc.removeEventListener('icegatheringstatechange', bak); ok(); };
    const bak = () => { if (pc.iceGatheringState === 'complete') bitir(); };
    pc.addEventListener('icegatheringstatechange', bak);
    setTimeout(bitir, ms);
  });
}

// ---- ana oyuncu tarafı (bilgisayar)
let yerelAg = null, uzakCerceve = null, uzakOturumAna = null, uzakPcAna = null, uzakKanalAna = null, uzakAkis = null;
let kopyaTuval = null, kopyaDongu = null, kareZamanlayici = null, uzakTusSira = 0, uzakTuslar = new Map(), uzakYedekZamanlayici = null;
function uzakAnaIleti(m) {
  if (m.t === 'uzak-iste') {
    if (!Module || typeof m.o !== 'string') return;   // kendi oyunumuz daha açılmadı: telefon birkaç sn sonra yine ister
    uzakCerceveKur();
    if (m.o !== uzakOturumAna) { uzakOturumAna = m.o; uzakYayinBaslat(); }
    else if (!uzakPcAna && !kareZamanlayici) uzakYayinBaslat();
  } else if (m.t === 'rtc') {
    if (m.o === uzakOturumAna && m.sdp && uzakPcAna && uzakPcAna.signalingState === 'have-local-offer')
      uzakPcAna.setRemoteDescription(m.sdp).catch(() => kareAkisiBaslat());
  } else if (m.t === 'tus') {
    if (m.o === uzakOturumAna) uzakTusUygula(m);
  } else if (m.t === 'uzak-reset') {   // telefon "Oyunu yeniden başlat" dedi: misafirin oyununu (çerçeveyi) yenile
    if (m.o === uzakOturumAna && uzakCerceve) uzakCerceveYenile();
  } else if (m.t === 'ortak-gitti' || m.t === 'baglanti-koptu') {
    uzakYayinDurdur();   // telefon gitti; misafirin oyunu çalışmayı sürdürür, telefon dönünce görüntü yeniden başlar
    uzakOturumAna = null;
  }
}
function uzakCerceveKur() {
  if (uzakCerceve) return;
  yerelAg = new YerelAg(oyunIleti, oda, 'ana');
  ortakBagli = false; sonOrtak = null; ortakDurumu(); konumYaz(null);
  const panel = document.createElement('div');
  panel.id = 'uzakPanel';
  const yazi = document.createElement('p');
  yazi.textContent = 'Ortağının oyunu (telefonundan oynuyor). Bu sayfayı kapatma.';
  uzakCerceve = document.createElement('iframe');
  uzakCerceve.title = 'Ortağının oyunu';
  uzakCerceve.src = location.pathname + '?uzakkopya=1&oda=' + encodeURIComponent(oda);
  panel.append(yazi, uzakCerceve);
  document.body.append(panel);
  agGonder({ t: 'uzak-durum', yazi: 'Oyunun ortağının bilgisayarında açılıyor…' });
}
async function uzakCerceveYenile() {
  try { await uzakCerceve.contentWindow.frtrOnline.kaydiSakla(); } catch (e) { /* çerçeve hazır değil */ }
  const eskiBelge = uzakCerceve.contentDocument;
  uzakYayinDurdur();
  clearInterval(kopyaDongu); kopyaTuval = null; uzakAkis = null;   // yeni sayfanın tuvalinden yeniden kopyalanacak
  agGonder({ t: 'uzak-durum', yazi: 'Oyunun yeniden başlıyor…' });
  uzakCerceve.contentWindow.location.reload();
  uzakYayinBaslat(eskiBelge);
}
function cerceveTuvali(eskiBelge) {   // misafirin oyunu açılınca onun ekran tuvali (yenilendiyse yeni sayfanınki)
  return new Promise(ok => {
    const bak = () => {
      try {
        const w = uzakCerceve && uzakCerceve.contentDocument !== eskiBelge && uzakCerceve.contentWindow, c = w && w.document.getElementById('ekran');
        if (c && w.frtrOnline && w.frtrOnline.calisiyor()) return ok(c);
      } catch (e) { /* çerçeve yükleniyor */ }
      setTimeout(bak, 400);
    };
    bak();
  });
}
async function uzakYayinBaslat(eskiBelge) {
  uzakYayinDurdur();
  const oturum = uzakOturumAna;
  uzakTusSira = 0;
  const tuval = await cerceveTuvali(eskiBelge);
  if (oturum !== uzakOturumAna) return;
  if (!kopyaTuval) {
    // emülatörün WebGL tuvalinden doğrudan akış her tarayıcıda kare vermiyor: saniyede 30 kez düz (2D) bir tuvale kopyala
    kopyaTuval = document.createElement('canvas');
    kopyaTuval.width = 240; kopyaTuval.height = 160;
    const c = kopyaTuval.getContext('2d');
    kopyaDongu = setInterval(() => { try { c.drawImage(tuval, 0, 0, 240, 160); } catch (e) { /* çerçeve kapandı */ } }, 33);
    uzakAkis = kopyaTuval.captureStream(30);
  }
  try {
    const pc = uzakPcAna = new RTCPeerConnection({ iceServers: BUZ });
    for (const t of uzakAkis.getVideoTracks()) pc.addTrack(t, uzakAkis);
    uzakKanalAna = pc.createDataChannel('tus');
    uzakKanalAna.onmessage = e => { try { const m = JSON.parse(e.data); if (m.o === uzakOturumAna) uzakTusUygula(m); } catch (x) { /* bozuk */ } };
    pc.onconnectionstatechange = () => {
      if (pc !== uzakPcAna) return;
      if (pc.connectionState === 'connected') kareAkisiDurdur();
      else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') kareAkisiBaslat();
    };
    await pc.setLocalDescription(await pc.createOffer());
    await adaylariBekle(pc);
    if (oturum !== uzakOturumAna) return;
    agGonder({ t: 'rtc', o: oturum, sdp: pc.localDescription.toJSON() });
  } catch (e) { kareAkisiBaslat(); }
  agGonder({ t: 'uzak-durum', yazi: '' });
  // doğrudan görüntü bağlantısı (WebRTC) 10 sn'de kurulamazsa yedek: internet aracısı üzerinden saniyede ~8 resim
  clearTimeout(uzakYedekZamanlayici);
  uzakYedekZamanlayici = setTimeout(() => {
    if (oturum === uzakOturumAna && !(uzakPcAna && uzakPcAna.connectionState === 'connected')) kareAkisiBaslat();
  }, 10000);
}
function kareAkisiBaslat() {
  if (kareZamanlayici || !kopyaTuval) return;
  kareZamanlayici = setInterval(() => {
    if (uzakOturumAna) agGonder({ t: 'kare', o: uzakOturumAna, d: kopyaTuval.toDataURL('image/jpeg', 0.6).split(',')[1] });
  }, 125);
}
function kareAkisiDurdur() { clearInterval(kareZamanlayici); kareZamanlayici = null; }
function uzakYayinDurdur() {
  kareAkisiDurdur();
  clearTimeout(uzakYedekZamanlayici);
  if (uzakPcAna) { try { uzakPcAna.close(); } catch (e) { /* kapalı */ } }
  uzakPcAna = null; uzakKanalAna = null;
  uzakTusUygula({ q: Infinity, s: [] });   // basılı kalan tuş olmasın
  uzakTusSira = 0;
}
function uzakTusUygula(m) {   // m.s: telefonda o an basılı tuşların tamamı; m.q: sıra (eski ileti geç gelirse atla)
  if (!(m.q > uzakTusSira) || !Array.isArray(m.s)) return;
  uzakTusSira = m.q === Infinity ? 0 : m.q;
  let w = null;
  try { w = uzakCerceve && uzakCerceve.contentWindow.frtrOnline; } catch (e) { /* yok */ }
  if (!w) return;
  const yeni = new Set(m.s.filter(t => typeof t === 'string'));
  const simdi = performance.now();
  for (const t of yeni) if (!uzakTuslar.has(t)) { uzakTuslar.set(t, simdi); w.bas(t); }
  for (const [t, zaman] of uzakTuslar) if (!yeni.has(t)) {
    uzakTuslar.delete(t);
    // ağdan "bas" ve "bırak" aynı kareye düşerse oyun dokunuşu kaçırmasın: en az 60 ms basılı tut
    setTimeout(() => { if (!uzakTuslar.has(t)) w.birak(t); }, Math.max(0, 60 - (simdi - zaman)));
  }
}

// ---- misafirin oyunu (çerçeve, ana oyuncunun bilgisayarında)
async function kopyaBaslat() {
  document.body.classList.add('kopya');
  $('giris').hidden = true;
  romBaytlari = await depoAl('rom');
  if (!romBaytlari) return;
  oda = P.get('oda');
  ag = new YerelAg(oyunIleti, oda, 'misafir');
  agHazir = Promise.resolve(ag);
  oyunIleti({ t: 'oda', kod: oda, rol: 'katilimci' });
}

// ---- telefon tarafı (oyun dosyası yok)
const uzakOturum = Math.random().toString(36).slice(2, 10);
let uzakPc = null, uzakKanal = null, uzakIsteZamanlayici = null, tusSira = 0, sonGoruntu = 0;
function uzakIstemciIleti(m) {
  if (m.t === 'oda') {
    oda = m.kod; rol = m.rol;
    localStorage.setItem('frtr-son-oda', oda);
    $('odaBilgi').textContent = 'ODA ' + oda;
    uzakEkranAc();
    uzakBilgi('Ortağına bağlanılıyor… (ortağının sayfası bilgisayarında açık olmalı)');
  } else if (m.t === 'ortak-geldi') {
    ortakBagli = true; ortakDurumu(); uzakIste();
  } else if (m.t === 'ortak-gitti' || m.t === 'baglanti-koptu') {
    ortakBagli = false; ortakDurumu();
    uzakBilgi('Ortağının bağlantısı koptu. Geri gelmesi bekleniyor…');
  } else if (m.t === 'hata') {
    uzakBilgi(m.mesaj);
  } else if (m.t === 'veri') {
    sonOrtak = m; ortakBagli = true; ortakDurumu();
  } else if (m.t === 'uzak-durum') {
    if (Date.now() - sonGoruntu > 3000) uzakBilgi(m.yazi);
  } else if (m.t === 'rtc') {
    if (m.o === uzakOturum && m.sdp) uzakCevapla(m.sdp);
  } else if (m.t === 'kare') {
    if (m.o !== uzakOturum || typeof m.d !== 'string') return;
    const v = $('uzakVideo'), r = $('uzakResim');
    if (v.readyState >= 2 && !v.paused && !v.hidden) return;   // doğrudan görüntü akıyor: yedek resimlere gerek yok
    r.hidden = false; v.hidden = true;
    r.src = 'data:image/jpeg;base64,' + m.d;
    goruntuGeldi();
  }
}
function uzakBilgi(yazi) { const y = $('uzakYazi'); if (y) y.textContent = yazi || ''; }
function uzakEkranAc() {
  $('giris').hidden = true;
  $('oyun').hidden = false;
  $('ekran').hidden = true;
  if (!$('uzakVideo')) {
    const v = document.createElement('video');
    v.id = 'uzakVideo'; v.muted = true; v.playsInline = true; v.autoplay = true; v.setAttribute('playsinline', '');
    const r = document.createElement('img');
    r.id = 'uzakResim'; r.alt = 'Oyun ekranı'; r.hidden = true;
    const y = document.createElement('div');
    y.id = 'uzakYazi'; y.setAttribute('role', 'status');
    $('ekranKap').append(v, r, y);
    v.addEventListener('playing', () => { v.hidden = false; $('uzakResim').hidden = true; goruntuGeldi(); });
  }
  ortakDurumu();
  setInterval(() => { if (ortakBagli) tusYolla(); }, 1000);   // kaybolan tuş iletisi kalıcı olmasın
}
function goruntuGeldi() { if (Date.now() - sonGoruntu > 3000) uzakBilgi(''); sonGoruntu = Date.now(); }
function uzakIste() {   // görüntü gelene kadar birkaç sn'de bir iste (ortağın oyunu daha açılıyor olabilir)
  clearTimeout(uzakIsteZamanlayici);
  if (!ortakBagli) return;
  if (Date.now() - sonGoruntu > 4000) agGonder({ t: 'uzak-iste', o: uzakOturum });
  uzakIsteZamanlayici = setTimeout(uzakIste, 5000);
}
async function uzakCevapla(teklif) {
  try {
    if (uzakPc) uzakPc.close();
    const pc = uzakPc = new RTCPeerConnection({ iceServers: BUZ });
    pc.ontrack = e => {
      const v = $('uzakVideo');
      v.srcObject = e.streams[0] || new MediaStream([e.track]);
      v.play().catch(() => {});
    };
    pc.ondatachannel = e => { uzakKanal = e.channel; uzakKanal.onopen = () => tusYolla(); };
    await pc.setRemoteDescription(teklif);
    await pc.setLocalDescription(await pc.createAnswer());
    await adaylariBekle(pc);
    agGonder({ t: 'rtc', o: uzakOturum, sdp: pc.localDescription.toJSON() });
  } catch (e) { /* olmazsa ana oyuncu resim resim yollar */ }
}
function tusYolla() {
  const s = [...basili].filter(([, n]) => n > 0).map(([t]) => t);
  const m = { t: 'tus', o: uzakOturum, q: ++tusSira, s };
  if (uzakKanal && uzakKanal.readyState === 'open') uzakKanal.send(JSON.stringify(m));
  else agGonder(m);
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
function bas(t) { const n = (basili.get(t) || 0) + 1; basili.set(t, n); if (n === 1) { if (Module) Module.buttonPress(t); if (uzakIstemci) tusYolla(); } }
function birak(t) { const n = (basili.get(t) || 0) - 1; basili.set(t, Math.max(0, n)); if (n === 0) { if (Module) Module.buttonUnpress(t); if (uzakIstemci) tusYolla(); } }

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
  if (kopyaMod || $('oyun').hidden || e.target.closest('input, dialog[open]')) return;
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
  if (kopyaMod) return;   // misafirin oyunu yalnız telefondan gelen tuşlarla oynanır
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
// oyunu yeniden başlat (reset): kayıt silinmez, oyun başlık ekranından açılır
$('sifirla').addEventListener('click', () => {
  $('menu').close();
  if (!confirm('Oyun yeniden başlasın mı? Kaydetmediğin ilerleme gider.')) return;
  if (uzakIstemci) agGonder({ t: 'uzak-reset', o: uzakOturum });
  else oyunuSifirla();
});
// giriş ekranına dön: oyun sayfadan kalkar (kayıtlar tarayıcıda kalır)
$('cikis').addEventListener('click', () => {
  $('menu').close();
  if (!confirm('Oyundan çıkıp giriş ekranına dönülsün mü? Kaydetmediğin ilerleme gider.')) return;
  location.href = location.pathname;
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
if (kopyaMod) kopyaBaslat(); else romHazirla().then(geriDon);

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
  calisiyor: () => !!Module,
  kaydiSakla: () => kaydiHemenSakla(),
  // hata ayıklama: emülatörün kayıt dosyasında bir bayt dizisi kaç kez geçiyor (ör. ad "AB" = [0xBB,0xBC,0xFF])
  kayittaAra(dizi) {
    const b = Module && Module.getSave && Module.getSave();
    if (!b) return null;
    let n = 0;
    for (let i = 0; i + dizi.length <= b.length; i++) if (dizi.every((x, j) => b[i + j] === x)) n++;
    return n;
  },

  // uzak oyun durumu (hata ayıklama)
  uzak: () => ({ oturumAna: uzakOturumAna, pcAna: uzakPcAna && uzakPcAna.connectionState, sinyalAna: uzakPcAna && uzakPcAna.signalingState,
    resimAkisi: !!kareZamanlayici, cerceve: !!uzakCerceve, oturum: uzakIstemci ? uzakOturum : null, pc: uzakPc && uzakPc.connectionState,
    kanal: uzakKanal && uzakKanal.readyState, sonGoruntu: sonGoruntu ? Date.now() - sonGoruntu : null,
    misafirKur, dunyaBekle, otoSure: otoBaslangic ? Math.round(performance.now() - otoBaslangic) : 0, ewram }),
  uzakYedekDene: () => { kareAkisiBaslat(); return !!kareZamanlayici; },   // test: yedek resim akışını elle başlat
  async uzakIst() {
    const pc = uzakPc || uzakPcAna, r = [];
    if (!pc) return r;
    (await pc.getStats()).forEach(x => { if (/rtp|media-source/.test(x.type)) r.push({ tur: x.type, cozulen: x.framesDecoded, giden: x.framesSent, kare: x.frames, bayt: x.bytesReceived || x.bytesSent, gen: x.width || x.frameWidth }); });
    return r;
  },
};
