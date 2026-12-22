import { agSec, YerelAg } from './baglanti.js';
import { ortakKur, ekranBaglantisi, keskinGonder, OK, IKILI } from './ortak.js';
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
  IMZA: 'FRTR-ONLINE-KUTU', SURUM: 2,
  online: 0x14, ortakCins: 0x15, ortakVar: 0x16, benimCins: 0x17, ortakAd: 0x18, benimAd: 0x20, benimSayi: 0x28,
  savasta: 0x29, rakip: 0x2A, sayac: 0x2C, harita: 0x2E, partnerAktif: 0x30, esDahil: 0x31, rakipB: 0x32, ortakMon: 0x50,
  benimKonum: 0xB4, ortakKonum: 0xBC, ortakDurum: 0xC3, KONUM_BOYUT: 8, misafirKur: 0xC8,   // x(2) y(2) harita(2) yön(1) durum(1)
  guvenli: 0xCB, rol: 0xCC, sahneIste: 0xCD, bekliyor: 0xCE, benimDil: 0xCF, kimlikAd: 0xD0, kimlikCins: 0xD8, kimlikDil: 0xD9,
  benimSecim: 0xDA, ortakSecim: 0xDB, dunyaNo: 0xE0, depoAdr: 0xEC,
};
const PARTI_OFS = 0x24284, PARTI_SAYI_OFS = 0x24029, MON_BOYUT = 100;   // vanilla gPlayerParty / gPlayerPartyCount

const $ = id => document.getElementById(id);
const durumYaz = (metin, sinif) => {
  const p = $('odaDurum'); p.textContent = metin; p.className = sinif || '';
  if (kopyaMod && yerelYazi) yerelYazi(metin);   // ikinci oyuncunun telefonunda da görünsün
};
let yerelYazi = null;
function bildir(yazi) {   // kısa bilgi: oyunu durdurmaz, kendiliğinden kaybolur
  const b = $('bildirim');
  b.textContent = yazi; b.hidden = false;
  clearTimeout(bildir.z); bildir.z = setTimeout(() => { b.hidden = true; }, 4500);
}
// Tarayıcının kendi soru penceresi bütün sayfayı (oyunu ve ortakla bağlantıyı) dondurur; bu soru dondurmaz
function sor(baslik, yazi, evet) {
  const k = $('soru');
  $('soruBaslik').textContent = baslik; $('soruYazi').textContent = yazi; $('soruEvet').textContent = evet;
  k.returnValue = ''; k.showModal();
  return new Promise(ok => k.addEventListener('close', () => ok(k.returnValue === 'evet'), { once: true }));
}
$('soruEvet').addEventListener('click', () => $('soru').close('evet'));
$('soruHayir').addEventListener('click', () => $('soru').close(''));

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
// Emülatör de oyun kollarını kendisi okur (SDL): bilgisayardaki kol, gizli çerçevedeki ortağın oyununa da basardı.
// Kolları yalnız bu sayfa okur (kolOku); emülatöre hiç gösterilmez.
const dokunmatik = matchMedia('(pointer: coarse)').matches;
const kollar = navigator.getGamepads ? navigator.getGamepads.bind(navigator) : () => [];
try { Object.defineProperty(navigator, 'getGamepads', { value: () => [], configurable: true }); } catch (e) { /* yok */ }
const kayitYuvasi = kopyaMod ? 'uzak' : (P.get('kayit') || '1');   // aynı cihazda iki oyuncu: ?kayit=2
let uzakIstemci = false;   // telefon oyun dosyası olmadan katıldı: ekran ana oyuncunun bilgisayarından gelir
{
  // ekran başka tuvale kopyalanabilsin (telefona yollama, ortak savaşta ortağın ekranı): WebGL çizim tamponu her kareden sonra silinmesin
  const asilBaglam = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (tur, ayar) {
    if (/webgl/i.test(tur)) ayar = Object.assign({}, ayar, { preserveDrawingBuffer: true });
    return asilBaglam.call(this, tur, ayar);
  };
}
let romBaytlari = null, Module = null, ag = null, oda = null, rol = null, ortakBagli = false, tekBasina = false;
let romIzi = '', ewram = -1, sonOrtak = null, sonPartim = null, sonEkip = [], sonTam = [], sonGonderim = 0;

// ------------------------------------------------------------------ 6. ROM seçimi
function romYaz(metin, hata) {
  $('romDurum').textContent = metin; $('romDurum').className = hata ? 'hata' : '';
  $('romKutu').classList.toggle('hazir', !!romBaytlari);
  $('romEtiket').querySelector('span').textContent = romBaytlari ? 'Değiştir' : 'Dosya seç';
  $('katilNot').textContent = romBaytlari ? 'Oyun bu cihazda, kendi dosyanla çalışır.'
    : 'Oyun dosyan yoksa da olur: oyun arkadaşının bilgisayarında çalışır, görüntüsü buraya gelir (sessiz).';
}
async function romHazirla() {
  romBaytlari = await depoAl('rom');
  if (romBaytlari && romSurumu(romBaytlari) < KUTU.SURUM) { romBaytlari = null; romYaz(ESKI_ROM, true); }
  else romYaz(romBaytlari ? 'Oyun dosyan hazır.' : 'Oyun dosyan (.gba) seçili değil.');
  try {   // yalnız sunucu --rom ile ve bu bilgisayardan açıldıysa
    const r = await fetch('yerel/oyun.gba', { method: 'HEAD' });
    if (r.ok) $('yerelRom').hidden = false;
  } catch (e) { /* yok */ }
}
// oyun dosyası online kipin bu sürümünü biliyor mu (tr_qol.c gTROnlineSurumIzi: "FRTR-SURUM-2")
function romSurumu(b) {
  const iz = [...'FRTR-SURUM-'].map(c => c.charCodeAt(0));
  for (let i = b.indexOf(iz[0]); i !== -1; i = b.indexOf(iz[0], i + 1)) if (iz.every((x, j) => b[i + j] === x)) return b[i + iz.length] - 48;
  return 0;
}
async function romIziAl() {   // iki oyuncunun oyun dosyası aynı mı
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', romBaytlari));
  romIzi = [...h.subarray(0, 6)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const ESKI_ROM = 'Bu oyun dosyası eski sürüm. Yeni sürümü seç.';
let romSonrasi = null;   // dosya seçilince sürecek iş (Oda kur / Tek başına oyna)
async function romAl(f) {
  const is = romSonrasi; romSonrasi = null;
  if (!f) return;
  const b = new Uint8Array(await f.arrayBuffer());
  if (b.length < 0x100000 || String.fromCharCode(...b.subarray(0xAC, 0xB0)) !== 'BPRE') return romYaz('Bu dosya uygun değil. FireRed TR .gba dosyasını seç.', true);
  if (romSurumu(b) < KUTU.SURUM) return romYaz(ESKI_ROM, true);
  romBaytlari = b;
  await depoKoy('rom', b);
  romYaz('Hazır: ' + f.name);
  if (is) is();
}
$('romSec').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; romAl(f); });
$('romSec').addEventListener('cancel', () => { romSonrasi = null; });
for (const o of ['dragover', 'drop']) $('giris').addEventListener(o, e => {   // bilgisayarda dosyayı sayfaya bırak
  e.preventDefault();
  if (o === 'drop') romAl(e.dataTransfer.files[0]);
});
$('yerelRom').addEventListener('click', async () => {
  const r = await fetch('yerel/oyun.gba');
  romBaytlari = new Uint8Array(await r.arrayBuffer());
  await depoKoy('rom', romBaytlari);
  romYaz('Bu bilgisayardaki oyun dosyası kullanılıyor.');
});
// etiket görünümlü dosya düğmeleri klavyeyle de açılsın
for (const e of ['romEtiket', 'kayitEtiket']) $(e).addEventListener('keydown', o => { if (o.key === 'Enter' || o.key === ' ') { o.preventDefault(); $(e).querySelector('input').click(); } });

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
    if (m.t === 'uzak-iste' || m.t === 'rtc' || m.t === 'tus' || m.t === 'uzak-reset' || m.t === 'uzak-durum-is') return uzakAnaIleti(m);
    if (yerelAg) {   // misafirin oyunu bu bilgisayarda: internetteki ortak yalnız ekran + tuş
      if (m.t === 'ortak-gitti' || m.t === 'baglanti-koptu') return uzakAnaIleti(m);
      if (m.t === 'kayit-iste' && m.yeni) return uzakDevret(m);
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
    if (rol === 'ana' && !Module) durumYaz('Oyun açılıyor…');
    $('bekleKod').textContent = oda;
    $('davetOyun').hidden = false;
    if (rol !== 'ana') {
      // ikinci oyuncu: birinci oyuncunun oyununun o anki hâline girer (başlık ekranı, OAK tanıtımı yok)
      if (Module) return;
      dunyaBekle = true;
      durumYaz('Ortağının oyunu bekleniyor…');
      if (!kopyaMod) odaYokUyar(y => durumYaz(y, 'hata'));
      benGeldim();
    } else oyunuBaslat();
  } else if (m.t === 'kayit-iste') {
    kayitYolla(m);
  } else if (m.t === 'kayit-yok') {
    durumYaz('Ortağın şu an bir sahnede ya da savaşta. Boşa çıkınca yanına geleceksin…');
  } else if (m.t === 'uzak-durum') {
    if (uzakCerceve) agGonder(m);
  } else if (m.t === 'kayit-parca') {
    kayitParcaAl(m);
  } else if (m.t === 'baglanti-koptu') {
    ortakBagli = false; ortakDurumu(); konumYaz(null);
  } else if (m.t === 'hata') {
    durumYaz(m.mesaj, 'hata');
  } else if (m.t === 'ortak-geldi') {
    ortakBagli = true; ortakDurumu(); sonGonderim = 0;
  } else if (m.t === 'irtc') {
    ekranBag.ileti(m);
  } else if (ortakOyun.ileti(m)) {
    /* ortak savaş / ortak sahne */
  } else if (m.t === 'konum') {
    konumYaz(m.b);
  } else if (m.t === 'ortak-gitti') {
    ortakBagli = false; sonOrtak = null; ortakDurumu(); kutuyaYazOnline(0); konumYaz(null);
  } else if (m.t === 'veri') {
    if (m.s !== SURUM) {
      durumYaz('Ortağının sayfası eski sürüm. İkiniz de sayfayı yenileyin.', 'hata');
      return;
    }
    ortakBagli = true; sonOrtak = m; ortakDurumu(); kutuyaYazOrtak(m);
    if (rol !== 'ana') dunyayaBak(m);
  }
}

async function odaKur() {
  if (!romHazirMi(odaKur)) return;
  tamEkranDene();
  $('odaKur').disabled = true;
  try { durumYaz('Oda kuruluyor…'); await (await agAl()).kur(); } catch (e) { durumYaz(e.message, 'hata'); }
  $('odaKur').disabled = false;
}
$('odaKur').addEventListener('click', odaKur);
$('katil').addEventListener('click', () => { tamEkranDene(); katil(); });
$('kodGir').addEventListener('keydown', e => { if (e.key === 'Enter') katil(); });
$('kodGir').addEventListener('input', () => { const k = $('kodGir'); k.value = kodTemizle(k.value); });
function kodTemizle(k) { return k.toUpperCase().replace(/İ/g, 'I').replace(/[^A-Z0-9]/g, '').slice(0, 6); }
// herkese açık aracılar "böyle bir oda yok" demez: ortak bir süre görünmezse söyle
function odaYokUyar(yaz) {
  setTimeout(() => { if (!ortakBagli) yaz('Bu kodla açık bir oda görünmüyor. Kodu ve arkadaşının sayfasının açık olduğunu kontrol et. Beklemeyi sürdürüyorum…'); }, 12000);
}
async function katil() {
  const kod = kodTemizle($('kodGir').value);
  $('katilKutu').append($('odaDurum'));
  if (kod.length !== 6) return durumYaz('Oda kodu 6 harf/rakam olmalı.', 'hata');
  uzakIstemci = !romBaytlari;   // oyun dosyası yok: oyun ortağın bilgisayarında çalışır, ekranı buraya gelir
  try { durumYaz('Katılınıyor…'); await (await agAl()).katil(kod); } catch (e) { durumYaz(e.message, 'hata'); }
}
function tekOyna() { if (!romHazirMi(tekOyna)) return; tekBasina = true; tamEkranDene(); oyunuBaslat(); }
$('tekBasina').addEventListener('click', tekOyna);
function romHazirMi(sonra) {   // dosya yoksa seçtir, seçilince kaldığı yerden sürdür
  $('kurKutu').append($('odaDurum'));
  if (romBaytlari) return true;
  romSonrasi = sonra;
  $('romSec').click();
  return false;
}

let bekleKapandi = false;
function ortakDurumu() {
  const o = $('ortakBilgi');
  $('bekle').hidden = bekleKapandi || kopyaMod || rol !== 'ana' || ortakBagli || !oda;
  if (tekBasina) { o.textContent = 'Tek başına'; o.className = ''; return; }
  if (uzakIstemci) { o.textContent = ortakBagli ? 'Ortağının dünyasındasın' : 'Ortak bekleniyor…'; o.className = ortakBagli ? 'bagli' : ''; return; }
  if (!ortakBagli) { o.textContent = oda ? 'Ortak bekleniyor…' : 'Bağlantı yok'; o.className = ''; return; }
  o.textContent = sonOrtak ? 'Ortak: ' + adCoz(sonOrtak.ad) + (sonOrtak.mon ? '' : ' (POKéMON\'u yok)') : 'Ortak bağlandı';
  o.className = 'bagli';
  const s = $('ortakSavas');
  if (sonOrtak && sonOrtak.savasta && sonOrtak.rakip && !ortakOyun.izliyor()) {
    s.textContent = adCoz(sonOrtak.ad) + (sonOrtak.cift ? ' bir eğitmenle savaşıyor — POKéMON\'ların onun yanında! Yanına gidersen kendin yönetirsin.' : ' savaşıyor…');
    s.hidden = false;
  } else s.hidden = true;
}

// ------------------------------------------------------------------ 8. emülatör
// oyunu yeniden başlat: sayfa yenilenir, aynı odaya kendiliğinden dönülür (mGBA'nın quickReload / loadGame'i çalışırken
// oyunu güvenilir sıfırlamadı). Son kayıt tarayıcıda durur; misafir kendiliğinden oyuna girip ortağının yanına ışınlanır.
async function kaydiHemenSakla() {   // emülatörün son kaydını beklemeden tarayıcıya yaz (sayfa yenilenmeden önce)
  const s = Module && Module.getSave && Module.getSave();
  if (s) await depoKoy('kayit-' + kayitYuvasi, new Uint8Array(s));
  if (rol !== 'ana') await anlikSakla();
  return !!s;
}
let kayitKilitli = false;
function donusYaz() {   // sayfa yenilenince aynı yere dön (geriDon)
  if (tekBasina) sessionStorage.setItem('frtr-geri', JSON.stringify({ tek: true }));
  else if (oda) sessionStorage.setItem('frtr-geri', JSON.stringify({ oda, ana: rol === 'ana' }));
}
async function oyunuSifirla() {
  await kaydiHemenSakla();
  donusYaz();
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
  await romIziAl();
  $('giris').hidden = true;
  $('oyun').hidden = false;
  uyanikTut();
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
    saveDataUpdatedCallback: () => { if (kayitKilitli) return; const s = Module.getSave(); if (s) depoKoy('kayit-' + kayitYuvasi, new Uint8Array(s)); },
  });
  // mGBA kendiliğinden "anlık durum" saklar ve açılışta kayıt dosyası yerine onu yükler. Dosyanın adı ROM adından geldiği için
  // aynı tarayıcıdaki iki oyun birbirinin durumunu yüklüyordu (misafir "RED" oluyordu, yeniden başlatma da işlemiyordu): kapat.
  Module.setCoreSettings({ autoSaveStateEnable: false, restoreAutoSaveStateOnLoad: false });
  for (const d of Module.FS.readdir('/autosave')) if (d.endsWith('.ss')) try { Module.FS.unlink('/autosave/' + d); } catch (e) { /* yok */ }
  if (ilkAnlik) $('ekran').style.visibility = 'hidden';   // kopya yüklenene kadar başlık ekranı görünmesin
  Module.loadGame(romYolu, kayitYolu);
  Module.toggleInput(false);   // klavyeyi biz yönetiyoruz (oda kodu kutusu vb. ile çakışmasın)
  sesVer(Module, kopyaMod ? 0 : sesDuzeyi);   // iki oyunun sesi üst üste binmesin
  if (ilkAnlik) await ilkAnlikYukle();
  oyunHazir = true;
  setInterval(esitle, 400);
  setInterval(() => { konumYolla(); sahneBak(); }, 100);
  if (!tekBasina) setInterval(ortakOyun.tik, 50);
  if (!tekBasina && rol !== 'ana') setInterval(anlikSakla, 15000);
}

// ------------------------------------------------------------------ 8a. ikinci oyuncu: birinci oyuncunun dünyasına katılma
// Birinci oyuncunun emülatörü o anki hâlini ("anlık", mGBA savestate) verir, ikinci oyuncunun emülatörü aynısını yükler: başlık ekranı,
// OAK'ın tanıtımı, "devam et" yok ve hiçbir tuşa kendiliğinden basılmaz. Sonra oyun yalnız dil, cinsiyet ve ad sorar (kutu misafirKur = 1).
// İkinci oyuncunun kendi anlığı 15 saniyede bir saklanır; aynı dünyaya dönünce oradan sürer ve ortağının yanına gider (misafirKur = 3).
// Birlikte yaşanan sahneler (OAK'ın laboratuvarı): oyun kutu.sahneIste = 1 yapıp durur, o karenin kopyası ikinci oyuncuya gider.
const SURUM = 4;   // sayfalar arası anlaşma; değişince artır
const YUVA = 9, ANLIK_BAYRAK = 2 | 8;   // kayıt verisi + saat (ekran resmi yok)
let dunyaBekle = false, misafirKur = 0, dunyaZamanlayici = null, gelenParcalar = null, ilkAnlik = null, oyunHazir = false;
let sonSahne = 0, sahne = null, dunyaBakiliyor = false, kendiKimligim = null;
const kutuAdr = () => ewram + KUTU.EWRAM_OFS;
const u32Oku = (u8, i) => (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0;
function anlikYolu() { const d = Module.filePaths().saveStatePath; return d + '/frtr.ss' + YUVA; }
function anlikAl() {
  // Emülatör ayrı iş parçacığında yürüyor: kopya bir işin ortasına denk gelirse yüklenince oyun donabiliyor (denemede 14'te 1).
  // Bu yüzden kopya yalnız oyun kareyi bitirmiş, yenisini beklerken geçerli sayılır (yığın işaretçisi en dışta); değilse yeniden alınır.
  let b;
  for (let i = 0; i < 60; i++) {
    try { Module.FS.unlink(anlikYolu()); } catch (e) { /* yok */ }
    Module.saveStateSlot(YUVA, ANLIK_BAYRAK);
    b = new Uint8Array(Module.FS.readFile(anlikYolu()));
    const d = new DataView(b.buffer, b.byteOffset), sp = d.getUint32(0x20 + 13 * 4, true), kip = d.getUint32(0x20 + 16 * 4, true) & 0x1F;
    if (sp >> 15 !== 0x03000000 >> 15 || (sp >= 0x03007E20 && sp < 0x03007F00 && kip === 0x1F)) break;
    for (const t = performance.now(); performance.now() - t < 1.5;);
  }
  return b;
}
function guvenliAnlik() {   // oyuncu dünyada boştayken; değilse null
  const u8 = bellek();
  if (!oyunHazir || !u8 || ewram < 0 || !u8[kutuAdr() + KUTU.guvenli]) return null;
  const s = anlikAl();
  return u8[kutuAdr() + KUTU.guvenli] ? s : null;
}
const bekleMs = ms => new Promise(ok => setTimeout(ok, ms));
// anlığı yükle ve kutuyu "ikinci oyuncu" yap. kur: 1 tanış, 3 yanına git, 0 sahnenin içindeyiz
async function anlikYukle(b, kur, kimlik) {
  Module.FS.writeFile(anlikYolu(), b);
  Module.loadState(YUVA);
  misafirKur = kur;
  for (let i = 0; i < 12; i++) {
    const u8 = bellek(), k = kutuAdr();
    if (u8[k + KUTU.rol] !== 2 || i === 0) {   // yükleme bitmeden yazılan silinir: tutana kadar yaz
      for (let j = 0; j < 8; j++) u8[k + KUTU.kimlikAd + j] = kimlik ? kimlik.ad[j] ?? 0xFF : 0xFF;
      if (kimlik) { u8[k + KUTU.kimlikCins] = kimlik.cins; u8[k + KUTU.kimlikDil] = kimlik.dil; }
      u8[k + KUTU.misafirKur] = kur;
      if (sonOrtak) kutuyaYazOrtak(sonOrtak);
      u8[k + KUTU.rol] = 2;
    }
    await bekleMs(30);
  }
  sonGonderim = 0;
}
async function ilkAnlikYukle() {
  const a = ilkAnlik;
  for (let i = 0; i < 100 && !kutuBul(bellek(), 150); i++) await bekleMs(100);   // oyun açılıp kutusunu kurana kadar
  if (ewram < 0) { durumYaz('Oyun açılamadı. Sayfayı yenileyip yeniden katıl.', 'hata'); return; }
  await anlikYukle(a.b, a.kur, a.kimlik);
  if (a.ek) {   // oyun dosyası yenilendi: eski anlık kullanılamaz; kendi takımı ve kutuları yeni kopyaya taşınır
    const u8 = bellek(), depoYeri = u32Oku(u8, kutuAdr() + KUTU.depoAdr) - 0x02000000;
    u8.set(a.ek.parti, ewram + PARTI_OFS);
    u8[ewram + PARTI_SAYI_OFS] = a.ek.sayi;
    if (a.ek.kutular && depoYeri > 0 && depoYeri < 0x38000) u8.set(a.ek.kutular, ewram + depoYeri);
  }
  ilkAnlik = null;
  $('ekran').style.visibility = '';
}
function kimligimiOku(u8) {
  const k = kutuAdr();
  return { ad: Array.from(u8.slice(k + KUTU.benimAd, k + KUTU.benimAd + 8)), cins: u8[k + KUTU.benimCins], dil: u8[k + KUTU.benimDil] };
}
const DEPO_BOYUT = 0x83D0;   // struct PokemonStorage
let anlikSurer = false;
async function anlikSakla() {   // ikinci oyuncunun kaldığı yer
  if (anlikSurer || rol === 'ana' || tekBasina || misafirKur !== 0 || !oyunHazir) return;
  const b = guvenliAnlik();
  if (!b) return;
  anlikSurer = true;
  const u8 = bellek(), yer = u32Oku(u8, kutuAdr() + KUTU.depoAdr) - 0x02000000;
  await depoKoy('an-' + kayitYuvasi, {
    b, dunya: u32Oku(u8, kutuAdr() + KUTU.dunyaNo), rom: romIzi, kimlik: kimligimiOku(u8), sahne: sonSahne,
    ek: { parti: u8.slice(ewram + PARTI_OFS, ewram + PARTI_OFS + 600), sayi: u8[ewram + PARTI_SAYI_OFS], kutular: yer > 0 && yer < 0x38000 ? u8.slice(ewram + yer, ewram + yer + DEPO_BOYUT) : null },
  });
  anlikSurer = false;
}
// ikinci oyuncu: ortağın dünyası hakkında her 'veri' iletisinde karar ver
async function dunyayaBak(m) {
  if (dunyaBakiliyor) return;
  dunyaBakiliyor = true;
  try {
    if (!romIzi) await romIziAl();
    if (m.rom && m.rom !== romIzi) {   // oyun dosyaları farklı: kopya açılamaz; oyun ortağın cihazında çalışsın, görüntüsü gelsin
      if (!kopyaMod && !Module) { uzakIstemci = true; uzakEkranAc(); uzakIste(); }
      return;
    }
    if (dunyaBekle) {
      if (!m.dunya) { durumYaz('Ortağın oyunun başında. Oyuna girince sen de yanına geleceksin…'); return; }
      if (gelenParcalar || dunyaZamanlayici) return;   // zaten isteniyor
      const a = await depoAl('an-' + kayitYuvasi);
      if (a && a.dunya === m.dunya && a.rom === m.rom) {
        dunyaBekle = false; sonSahne = a.sahne || 0;
        ilkAnlik = { b: a.b, kur: 3, kimlik: a.kimlik };
        durumYaz('Kaldığın yerden devam ediyorsun…');
        oyunuBaslat();
        return;
      }
      if (a && a.dunya === m.dunya) ekTasi = a.ek;
      dunyaIste();
    } else if (oyunHazir && m.dunya && misafirKur === 0) {
      const u8 = bellek(), benim = u8 && ewram >= 0 ? u32Oku(u8, kutuAdr() + KUTU.dunyaNo) : 0;
      if (benim && benim !== m.dunya) { dunyaBekle = true; dunyaIste(); }   // ortak yeni oyuna başladı
    }
  } finally { dunyaBakiliyor = false; }
}
let ekTasi = null;
// oyun dosyası olan ikinci oyuncu: ortağında eski (dosyasız) oyunum hâlâ çalışıyor olabilir; "artık kendi cihazımdayım" de
async function benGeldim() {
  if (!romIzi) await romIziAl();
  if (!dunyaBekle || Module || uzakIstemci) return;
  if (!sonOrtak && ag) gonder({ t: 'kayit-iste', yeni: 1, rom: romIzi });
  setTimeout(benGeldim, 4000);
}
let devir = null;
async function uzakDevret(m) {   // birinci oyuncu: ortağın burada çalışan oyununu onun cihazına devret
  if (m.rom !== romIzi) return agGonder({ t: 'veri', s: SURUM, ad: null, rom: romIzi, dunya: 1 });   // dosyalar farklı: oyunu burada çalışmayı sürdürsün
  let d = null;
  try { d = uzakCerceve.contentWindow.frtrOnline.devirAl(); } catch (e) { /* çerçeve hazır değil */ }
  uzakYayinDurdur(); uzakOturumAna = null;
  $('uzakPanel').remove(); uzakCerceve = null; yerelAg = null;
  devir = null;
  if (d) { devir = await paketle(d.b); devir.kisi = d.kimlik; }
  sonGonderim = 0;
}
function dunyaIste() {
  // eksik parçaları iste (ilk istekte hepsi); 4 sn'de ilerleme yoksa yeniden
  const g = gelenParcalar;
  gonder({ t: 'kayit-iste', kimlik: g ? g.kimlik : null, eksik: g ? [...Array(g.n).keys()].filter(i => g.p[i] === undefined) : null });
  clearTimeout(dunyaZamanlayici);
  dunyaZamanlayici = setTimeout(() => { dunyaZamanlayici = null; if ((dunyaBekle || gelenParcalar) && ortakBagli) dunyaIste(); }, 3000);
}
const kayitSayac = window.__frtrKayit = { istek: 0, gonderilen: 0, alinan: 0 };   // hata ayıklama
const sikistirmaVar = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
async function sikistir(b, ac) {
  const akim = new Blob([b]).stream().pipeThrough(ac ? new DecompressionStream('deflate-raw') : new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(akim).arrayBuffer());
}
function b64(b) { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
const paketler = new Map();   // kimlik -> parçalar (son birkaçı; eksik parça yeniden istenebilir)
async function paketle(b, sahneNo) {
  const z = sikistirmaVar ? 1 : 0, v = b64(z ? await sikistir(b, false) : b), PARCA = 8000, n = Math.ceil(v.length / PARCA);
  const o = { kimlik: Math.floor(Math.random() * 1e9) + 1, n, z, sahne: sahneNo || 0, p: [...Array(n).keys()].map(i => v.slice(i * PARCA, (i + 1) * PARCA)) };
  paketler.set(o.kimlik, o);
  while (paketler.size > 3) paketler.delete(paketler.keys().next().value);
  return o;
}
function paketGonder(o, hangi) {   // 'adet': 'n' adını bağlantı katmanı sıra numarası olarak kullanıyor
  for (const i of hangi || [...Array(o.n).keys()]) if (i >= 0 && i < o.n) { gonder({ t: 'kayit-parca', kimlik: o.kimlik, i, adet: o.n, z: o.z, sahne: o.sahne, kisi: o.kisi, d: o.p[i] }); kayitSayac.gonderilen++; }
}
async function kayitYolla(m) {   // birinci oyuncu
  kayitSayac.istek++;
  const eski = m.kimlik && paketler.get(m.kimlik);
  if (eski && Array.isArray(m.eksik)) return paketGonder(eski, m.eksik);
  const u8 = bellek();
  if (sahne && u8 && u8[kutuAdr() + KUTU.bekliyor]) {   // laboratuvarda ortağını bekliyor: doğrudan seçim sahnesine gelsin
    sahne.paket = sahne.paket || await paketle(sahne.b, sahne.id);
    return paketGonder(sahne.paket);
  }
  if (devir) { const d = devir; devir = null; return paketGonder(d); }
  const b = guvenliAnlik();
  if (!b) return gonder({ t: 'kayit-yok' });
  paketGonder(await paketle(b));
}
async function kayitParcaAl(m) {   // ikinci oyuncu
  if (rol === 'ana' || (!dunyaBekle && !m.sahne) || (m.sahne && m.sahne === sonSahne)) return;
  if (!gelenParcalar || gelenParcalar.kimlik !== m.kimlik) gelenParcalar = { kimlik: m.kimlik, n: m.adet, p: [] };
  gelenParcalar.p[m.i] = m.d;
  kayitSayac.alinan++;
  clearTimeout(dunyaZamanlayici);   // ilerleme var: 3 sn sessizlikten sonra eksikleri iste
  dunyaZamanlayici = setTimeout(() => { dunyaZamanlayici = null; if (gelenParcalar && ortakBagli) dunyaIste(); }, 3000);
  const tamam = gelenParcalar.p.filter(x => x !== undefined).length;
  if (dunyaBekle) durumYaz('Ortağının yanına gidiliyor… %' + Math.round(100 * tamam / gelenParcalar.n));
  if (tamam < gelenParcalar.n) return;
  const s = atob(gelenParcalar.p.join('')), z = Uint8Array.from(s, c => c.charCodeAt(0));
  gelenParcalar = null; clearTimeout(dunyaZamanlayici); dunyaZamanlayici = null;
  const b = m.z === 0 ? z : await sikistir(z, true);
  dunyaBekle = false;
  if (m.sahne) sonSahne = m.sahne;
  if (!Module) {
    ilkAnlik = m.kisi ? { b, kur: 3, kimlik: m.kisi } : { b, kur: m.sahne ? 0 : 1, kimlik: null, ek: ekTasi };
    ekTasi = null;
    durumYaz('Ortağının yanındasın!');
    return oyunuBaslat();
  }
  const u8 = bellek();
  await anlikYukle(b, m.sahne ? 0 : 1, m.sahne ? kendiKimligim || kimligimiOku(u8) : null);
}
// birinci oyuncu: oyun bir sahneyi paylaşmak istediğinde kopyasını al, ikinci oyuncu hazır olunca gönder
async function sahneBak() {
  const u8 = bellek();
  if (rol !== 'ana' || tekBasina || !u8 || ewram < 0) return;
  const k = kutuAdr(), simdi = Date.now();
  if (u8[k + KUTU.sahneIste] === 1) {
    sahne = { b: anlikAl(), id: Math.floor(Math.random() * 1e9) + 1, zaman: simdi, gonderim: 0, paket: null, secim: u8[k + KUTU.benimSecim] !== 0 };
    u8[k + KUTU.sahneIste] = 2;
  }
  if (!sahne) return;
  const bekliyor = u8[k + KUTU.bekliyor] === 1, aldi = sonOrtak && sonOrtak.sk === sahne.id;
  if (!bekliyor && simdi - sahne.zaman > (sahne.secim ? 180000 : 8000)) { sahne = null; return; }
  if (aldi || !ortakBagli || !sonOrtak || !sonOrtak.hazir || simdi - sahne.gonderim < 6000) return;
  sahne.gonderim = simdi;
  const o = sahne;
  o.paket = o.paket || await paketle(o.b, o.id);
  paketGonder(o.paket);
}
function misafirKutuya(u8, k) {
  if (rol !== 'ana' && misafirKur === 0 && u8[k + KUTU.guvenli]) kendiKimligim = kimligimiOku(u8);
  if (!misafirKur) return;
  const deger = u8[k + KUTU.misafirKur];
  if (deger === 9) misafirKur = 0;   // oyun kurulumu bitirdi
  else if (deger !== 2 && deger !== 4 && deger !== 8) u8[k + KUTU.misafirKur] = misafirKur;   // 2/4/8: oyun işliyor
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
  } else if (m.t === 'uzak-durum-is') {   // telefon kayıt yerlerini istedi (kaydet / yükle / sil / liste)
    if (m.o === uzakOturumAna) uzakDurumIs(m);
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
  // ortağın oyunu burada çalışır ama GÖRÜNMEZ; yalnız geliştirici denetimi için ?gelistirici=1 ya da frtrOnline.uzakGoster()
  panel.className = P.get('gelistirici') === '1' ? '' : 'gizli';
  panel.setAttribute('aria-hidden', 'true');
  uzakCerceve = document.createElement('iframe');
  uzakCerceve.title = 'Ortağının oyunu';
  uzakCerceve.tabIndex = -1;
  uzakCerceve.src = location.pathname + '?uzakkopya=1&oda=' + encodeURIComponent(oda);
  panel.append(uzakCerceve);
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
    // telefonda net görünsün (2026-12-17): görüntü 3 kat büyütülüp piksel piksel (bulanıklaştırmadan) kopyalanır; sıkıştırıcı da keskin kenarları korur
    kopyaTuval = document.createElement('canvas');
    kopyaTuval.width = 240 * AKIS_KAT; kopyaTuval.height = 160 * AKIS_KAT;
    const c = kopyaTuval.getContext('2d');
    kopyaDongu = setInterval(() => { try { c.imageSmoothingEnabled = false; const iz = cerceveIzliyor(); c.drawImage(iz ? $('ekran') : tuval, 0, 0, kopyaTuval.width, kopyaTuval.height); perdeCiz(c, kopyaTuval.width, kopyaTuval.height, iz ? ortakOyun.gizli(1) : uzakCerceve.contentWindow.frtrOnline.gizli(2)); } catch (e) { /* çerçeve kapandı */ } }, 33);
    uzakAkis = kopyaTuval.captureStream(30);
    for (const t of uzakAkis.getVideoTracks()) t.contentHint = 'detail';
  }
  try {
    const pc = uzakPcAna = new RTCPeerConnection({ iceServers: BUZ });
    for (const t of uzakAkis.getVideoTracks()) keskinGonder(pc, t, uzakAkis);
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
function cerceveIzliyor() { try { return uzakCerceve.contentWindow.frtrOnline.izliyor(); } catch (e) { return false; } }
const AKIS_KAT = 3;
let yedekTuval = null;
function kareAkisiBaslat() {
  if (kareZamanlayici || !kopyaTuval) return;
  if (!yedekTuval) { yedekTuval = document.createElement('canvas'); yedekTuval.width = 480; yedekTuval.height = 320; }
  const c = yedekTuval.getContext('2d');
  kareZamanlayici = setInterval(() => {
    if (!uzakOturumAna) return;
    c.imageSmoothingEnabled = false; c.drawImage(kopyaTuval, 0, 0, 480, 320);
    agGonder({ t: 'kare', o: uzakOturumAna, d: yedekTuval.toDataURL('image/jpeg', 0.8).split(',')[1] });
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
let uzakTusKesildi = 0;
function uzakTusUygula(m) {   // m.s: telefonda o an basılı tuşların tamamı; m.q: sıra (eski ileti geç gelirse atla)
  if (!(m.q > uzakTusSira) || !Array.isArray(m.s)) return;
  uzakTusSira = m.q === Infinity ? 0 : m.q;
  clearTimeout(uzakTusKesildi);   // telefon basılı tuşu 250 ms'de bir yineler; 1,5 sn ses çıkmazsa tuş basılı kalmasın
  if (m.s.length) uzakTusKesildi = setTimeout(() => uzakTusUygula({ q: uzakTusSira + 0.5, s: [] }), 1500);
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
  yerelYazi = yazi => ag.gonder({ t: 'uzak-durum', yazi });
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
    odaYokUyar(uzakBilgi);
  } else if (m.t === 'ortak-geldi') {
    ortakBagli = true; ortakDurumu(); uzakIste();
  } else if (m.t === 'ortak-gitti' || m.t === 'baglanti-koptu') {
    ortakBagli = false; ortakDurumu();
    uzakBilgi('Ortağının bağlantısı koptu. Geri gelmesi bekleniyor…');
  } else if (m.t === 'hata') {
    if ($('giris').hidden) uzakBilgi(m.mesaj); else durumYaz(m.mesaj, 'hata');
  } else if (m.t === 'veri') {
    sonOrtak = m; ortakBagli = true; ortakDurumu();
  } else if (m.t === 'uzak-durum') {
    if (Date.now() - sonGoruntu > 3000) uzakBilgi(m.yazi);
  } else if (m.t === 'rtc') {
    if (m.o === uzakOturum && m.sdp) uzakCevapla(m.sdp);
  } else if (m.t === 'uzak-durumlar') {
    if (m.o === uzakOturum) uzakDurumGeldi(m);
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
  uyanikTut();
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
setInterval(() => { if (uzakIstemci && ([...basili].some(([, n]) => n > 0) || tusSon-- > 0)) tusYolla(true); }, 250);
let tusSon = 0;   // son tuş bırakıldıktan sonra birkaç kez daha "hepsi boş" de (bırakma iletisi kaybolursa)
function tusYolla(yineleme) {
  if (!yineleme) tusSon = 3;
  const s = [...basili].filter(([, n]) => n > 0).map(([t]) => t);
  const m = { t: 'tus', o: uzakOturum, q: ++tusSira, s };
  if (uzakKanal && uzakKanal.readyState === 'open') uzakKanal.send(JSON.stringify(m));
  else agGonder(m);
}

// ------------------------------------------------------------------ 9. posta kutusu
function bellek() { return wasmBellek ? new Uint8Array(wasmBellek.buffer) : null; }
const IMZA32 = new Uint32Array(new TextEncoder().encode(KUTU.IMZA).buffer);

let adaylar = [], sonTarama = 0;
function kutuBul(u8, ara = 1000) {
  if (ewram >= 0 && kutuImzaliMi(u8, ewram + KUTU.EWRAM_OFS)) return true;
  ewram = -1;
  const simdi = performance.now();
  if (!u8 || simdi - sonTarama < ara) return false;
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
  u8[k + KUTU.rol] = rol === 'ana' ? 1 : 2;
  if (sonOrtak && ortakBagli) kutuyaYazOrtak(sonOrtak);   // oyun yeniden başlasa da kutu dolu kalsın
  misafirKutuya(u8, k);
  const partnerAktif = u8[k + KUTU.partnerAktif];
  if (!partnerAktif && !u8[k + OK.sonuc]) {   // savaşta 2. yuva ortağın POKéMON'u; o sırada partimizi göndermeyiz
    const sayi = Math.min(6, u8[ewram + PARTI_SAYI_OFS]);
    sonPartim = null; sonEkip = []; sonTam = [];
    for (let i = 0; i < sayi; i++) {
      const mon = u8.slice(ewram + PARTI_OFS + i * MON_BOYUT, ewram + PARTI_OFS + (i + 1) * MON_BOYUT);
      if ((mon[0x13] & 2) && !(mon[0x13] & 4)) sonTam.push(Array.from(mon));
      if (sagMon(mon)) { if (!sonPartim) sonPartim = Array.from(mon); else if (sonEkip.length < (u8[k + OK.ozellik] & 8 ? 5 : 2)) sonEkip.push(Array.from(mon)); }
    }
  }
  const simdi = performance.now();
  if (simdi - sonGonderim < 1200 && !u8[k + KUTU.savasta]) return;
  sonGonderim = simdi;
  gonder({
    t: 'veri', s: SURUM, ad: Array.from(u8.slice(k + KUTU.benimAd, k + KUTU.benimAd + 8)), cins: u8[k + KUTU.benimCins],
    mon: sonPartim, ekip: sonEkip, tam: sonTam.length > (sonPartim ? 1 + sonEkip.length : 0) ? sonTam : undefined,   // tam: bayılanlar dahil (FireRed İkili, şampiyonluk)
    savasta: u8[k + KUTU.savasta], rakip: u8[k + KUTU.rakip] | (u8[k + KUTU.rakip + 1] << 8),
    harita: u8[k + KUTU.harita] | (u8[k + KUTU.harita + 1] << 8),
    rom: romIzi, dunya: u32Oku(u8, k + KUTU.dunyaNo), secim: u8[k + KUTU.benimSecim], sk: sonSahne,
    cift: u8[ewram + 0x22B4C] & 1,   // gBattleTypeFlags: ikili savaş
    hazir: rol !== 'ana' && oyunHazir && misafirKur === 0 && !dunyaBekle,
  });
}

function kutuyaYazOrtak(m) {
  const u8 = bellek();
  if (!u8 || ewram < 0) return;
  const k = ewram + KUTU.EWRAM_OFS;
  if (u8[k + KUTU.partnerAktif] || u8[k + OK.sonuc]) return;   // savaş sürerken ortağın POKéMON'u değişmesin
  for (let i = 0; i < 8; i++) u8[k + KUTU.ortakAd + i] = m.ad[i] ?? 0xFF;
  u8[k + KUTU.ortakCins] = m.cins ? 1 : 0;
  const tam = (u8[k + OK.ozellik] & 8) && u8[ewram + IKILI + 0x393] && m.tam && m.tam.length ? m.tam : null, ilk = tam ? tam[0] : m.mon;
  if (ilk && ilk.length === MON_BOYUT) {
    u8.set(ilk, k + KUTU.ortakMon);
    const ekip = ((tam ? tam.slice(1) : m.ekip) || []).filter(x => x.length === MON_BOYUT).slice(0, u8[k + OK.ozellik] & 8 ? 5 : 2);   // FireRed İkili altı POKéMON'u da alır
    ekip.forEach((x, i) => u8.set(x, i < 2 ? k + OK.ortakMon2 + i * MON_BOYUT : ewram + 0x3FD58 + (i - 2) * MON_BOYUT));
    u8[k + OK.ortakSayi] = 1 + ekip.length;
    u8[k + KUTU.ortakVar] = 1;
  } else u8[k + KUTU.ortakVar] = 0;
  if (rol === 'ana' && sahne && m.sk === sahne.id && m.secim && u8[k + KUTU.bekliyor]) u8[k + KUTU.ortakSecim] = m.secim;
  u8[k + KUTU.online] = 1;
}
function kutuyaYazOnline(deger) {
  const u8 = bellek();
  if (u8 && ewram >= 0) u8[ewram + KUTU.EWRAM_OFS + KUTU.online] = deger;
}

// ------------------------------------------------------------------ 9b. ortak savaş + ortak sahne (ortak.js)
let izleDongu = 0;
function izleEkran(tur) {   // 'tuval': aynı bilgisayardaki öteki oyun, 'video': başka cihaz
  const e = document.createElement(tur === 'tuval' ? 'canvas' : 'video');
  e.id = 'izleEkran'; e.className = tur;
  if (tur === 'tuval') { e.width = 240; e.height = 160; } else { e.muted = true; e.playsInline = true; e.autoplay = true; }
  return e;
}
const izleVideo = izleEkran('video');
function izleYazisi(yazi) {
  let y = $('izleYazi');
  if (!y) { y = document.createElement('div'); y.id = 'izleYazi'; y.setAttribute('role', 'status'); $('ekranKap').append(y); }
  y.textContent = yazi;
  clearTimeout(izleYazisi.z);
  if (yazi) izleYazisi.z = setTimeout(() => { y.textContent = ''; }, 5000);
}
const ekranBag = ekranBaglantisi(gonder, () => $('ekran'), () => izleVideo, () => { ortakOyun.vazgec(60000); izleYazisi('Ortağının ekranı gelmedi. Savaşı onun yanında POKéMON\'ların sürdürüyor.'); }, (c, w, h) => perdeCiz(c, w, h, ortakOyun.gizli(1)));
// düello (FireRed İkili): seçim yapanın menüsü ötekine görünmez. kod 1 = alt kısım (hamle kutusu), 2 = bütün ekran (takım listesi)
const perdeYazisi = () => 'Rakibin seçiyor…';
function perdeCiz(c, w, h, kod) {
  if (!kod) return;
  const y = kod === 1 ? h * 0.7 : 0;
  c.fillStyle = '#1b2b44'; c.fillRect(0, y, w, h - y);
  c.fillStyle = '#fff'; c.font = `${Math.round(h / 13)}px sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText(perdeYazisi(), w / 2, (y + h) / 2);
}
function perdeGoster(kod) {
  if (kopyaMod) return;   // telefona giden görüntü kopyalanırken kapatılır (uzakYayinBaslat)
  let p = $('perde');
  if (!p) { p = document.createElement('canvas'); p.id = 'perde'; p.width = 720; p.height = 480; $('ekranKap').append(p); }
  p.hidden = !kod;
  const ek = $('ekran');   // oyun ekranının tam üstüne otursun
  Object.assign(p.style, { inset: 'auto', margin: 0, left: ek.offsetLeft + 'px', top: ek.offsetTop + 'px', width: ek.offsetWidth + 'px', height: ek.offsetHeight + 'px' });
  const c = p.getContext('2d');
  c.clearRect(0, 0, 720, 480);
  perdeCiz(c, 720, 480, kod);
}
// ses: birlikte sahne/savaş izlenirken öteki oyunun sesi duyulur, yoksa kendi oyununki
let izleSesi = false, sesDuzeyi = Math.min(1, Math.max(0, Number(localStorage.getItem('frtr-ses') ?? 1)));
function sesVer(m, v) { try { m.setVolume(v); } catch (e) { /* ses yok */ } }
function sesUygula() {
  if (Module) sesVer(Module, izleSesi ? 0 : sesDuzeyi);
  try { if (uzakCerceve) uzakCerceve.contentWindow.frtrOnline.ses(izleSesi ? sesDuzeyi : 0); } catch (e) { /* çerçeve yenileniyor */ }
}
const ortakOyun = ortakKur({
  gizle: perdeGoster,
  bellek, gonder, get basili() { return basili; },
  kutu: () => (ewram < 0 ? -1 : ewram + KUTU.EWRAM_OFS),
  ewram: () => ewram, parti: () => ewram + PARTI_OFS,
  hazir: () => oyunHazir && misafirKur === 0 && !dunyaBekle, bagli: () => ortakBagli,
  tuslariBirak: () => { for (const [t, n] of basili) if (n > 0 && Module) Module.buttonUnpress(t); },
  yayinla: () => { if (!kopyaMod && !yerelAg) ekranBag.yayinla().catch(() => {}); },
  yaninaGit: () => { const u8 = bellek(); if (u8 && ewram >= 0) u8[ewram + KUTU.EWRAM_OFS + KUTU.misafirKur] = 0; misafirKur = 3; },   // önceki kurulumdan kalan "bitti" (9) isteği iptal etmesin
  goruntuAc: g => {
    if (kopyaMod) return;   // telefona giden görüntüyü ana sayfa değiştirir (cerceveIzliyor)
    const ad = sonOrtak ? adCoz(sonOrtak.ad) : 'Ortağın';
    izleYazisi(g.s ? ad + ' ile birlikte savaşıyorsun! Sıran gelince sen seç.' : ad + ' ile birlikte bir sahnedesin.');
    cancelAnimationFrame(izleDongu);
    if (yerelAg && uzakCerceve) {
      const t = izleEkran('tuval'), c = t.getContext('2d');
      $('ekranKap').append(t);
      const ciz = () => { try { c.drawImage(uzakCerceve.contentWindow.document.getElementById('ekran'), 0, 0, 240, 160); perdeCiz(c, 240, 160, uzakCerceve.contentWindow.frtrOnline.gizli(1)); } catch (e) { /* çerçeve yenileniyor */ } izleDongu = requestAnimationFrame(ciz); };
      ciz();
      izleSesi = true; sesUygula();
    } else { $('ekranKap').append(izleVideo); ekranBag.izle(); }
  },
  goruntuKapa: () => {
    if (kopyaMod) return;
    cancelAnimationFrame(izleDongu); ekranBag.birak();
    const t = $('izleEkran'); if (t) t.remove();
    izleSesi = false; sesUygula();
  },
});

// ------------------------------------------------------------------ 10. tuşlar: dokunmatik, klavye, oyun kolu
const basili = new Map();   // tuş -> kaç kaynak basıyor
function bas(t) { const n = (basili.get(t) || 0) + 1; basili.set(t, n); if (n === 1) { if (Module && !ortakOyun.tusKapali()) Module.buttonPress(t); if (uzakIstemci) tusYolla(); ortakOyun.tusDegisti(); } }
function birak(t) { const n = (basili.get(t) || 0) - 1; basili.set(t, Math.max(0, n)); if (n === 0) { if (Module) Module.buttonUnpress(t); if (uzakIstemci) tusYolla(); ortakOyun.tusDegisti(); } }

let titresimAcik = localStorage.getItem('frtr-titresim') !== '0', duzenModu = false;
document.querySelectorAll('#pad button[data-t]:not(.y)').forEach(d => {
  const t = d.dataset.t;
  let aktif = false, basZamani = 0;
  const ac = e => { e.preventDefault(); if (duzenModu) return; if (!aktif) { aktif = true; basZamani = performance.now(); d.classList.add('basili'); bas(t); if (titresimAcik && navigator.vibrate) navigator.vibrate(8); } };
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

// Yön tuşu tek parçadır: parmak kaldırılmadan sağdan yukarıya kaydırılabilir. Yön, merkeze göre açıyla bulunur.
{
  const y = $('yon');
  let no = null, simdiki = null, basZamani = 0;
  const sec = t => {
    if (t === simdiki) return;
    const eski = simdiki, gecen = performance.now() - basZamani;
    simdiki = t; basZamani = performance.now();
    y.querySelectorAll('.y').forEach(d => d.classList.toggle('basili', d.dataset.t === t));
    if (eski) { if (t) birak(eski); else setTimeout(() => birak(eski), Math.max(0, 70 - gecen)); }   // kısa dokunuş kaçmasın
    if (t) { bas(t); if (titresimAcik && navigator.vibrate) navigator.vibrate(8); }
  };
  const bak = e => {
    const r = y.getBoundingClientRect(), dx = (e.clientX - r.left) / r.width - 0.5, dy = (e.clientY - r.top) / r.height - 0.5;
    if (Math.hypot(dx, dy) < 0.1) return;   // tam ortada yön belirsiz: öncekini koru
    // çapraza yakınken iki yön arasında titremesin: eksen değişimi belirgin olmalı
    const yatay = simdiki === 'Left' || simdiki === 'Right' ? Math.abs(dx) * 1.25 > Math.abs(dy) : Math.abs(dx) > Math.abs(dy) * (simdiki ? 1.25 : 1);
    sec(yatay ? (dx < 0 ? 'Left' : 'Right') : (dy < 0 ? 'Up' : 'Down'));
  };
  const bitir = e => { if (e.pointerId === no) { no = null; sec(null); } };
  y.addEventListener('pointerdown', e => { e.preventDefault(); if (duzenModu || no !== null) return; no = e.pointerId; y.setPointerCapture(no); bak(e); });
  y.addEventListener('pointermove', e => { if (e.pointerId === no) bak(e); });
  for (const o of ['pointerup', 'pointercancel', 'lostpointercapture']) y.addEventListener(o, bitir);
  y.addEventListener('contextmenu', e => e.preventDefault());
}

const KLAVYE = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', x: 'A', X: 'A', z: 'B', Z: 'B',
  Enter: 'Start', Backspace: 'Select', a: 'L', A: 'L', s: 'R', S: 'R' };
const klavyeBasili = new Map();   // fiziksel tuş -> oyun tuşu (Shift / Caps Lock basılıyken değişse de doğru tuş bırakılsın)
addEventListener('keydown', e => {
  if (kopyaMod || $('oyun').hidden || document.querySelector('dialog[open]') || e.ctrlKey || e.altKey || e.metaKey) return;
  const t = KLAVYE[e.key];
  if (!t) return;
  e.preventDefault();
  if (!klavyeBasili.has(e.code)) { klavyeBasili.set(e.code, t); bas(t); }
});
addEventListener('keyup', e => {
  const t = klavyeBasili.get(e.code);
  if (t && klavyeBasili.delete(e.code)) birak(t);
});
function hepsiniBirak() {   // sayfa arkaya gitti / odak kaçtı: hiçbir tuş basılı kalmasın
  let vardi = false;
  for (const [t, n] of basili) if (n > 0) { vardi = true; basili.set(t, 0); if (Module) Module.buttonUnpress(t); }
  klavyeBasili.clear();
  if (vardi && uzakIstemci) tusYolla();
  if (vardi) ortakOyun.tusDegisti();
}
if (!kopyaMod) {
  addEventListener('blur', hepsiniBirak);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hepsiniBirak(); });
}

// Oyun kolu (standart düzen): 0 A, 1 B, 4 L, 5 R, 8 SELECT, 9 START, 12-15 yön; sol çubuk da yön
const KOL = { 0: 'A', 1: 'B', 2: 'B', 3: 'A', 4: 'L', 5: 'R', 6: 'L', 7: 'R', 8: 'Select', 9: 'Start', 12: 'Up', 13: 'Down', 14: 'Left', 15: 'Right' };
// Telefonda oyun kolu kapalı başlar: kimse ekrana dokunmadan oyuna tuş gitmesin. İsteyen menüden açar.
let kolAcik = !dokunmatik || localStorage.getItem('frtr-kol') === '1';
function kolYaz() { $('kolAc').hidden = !dokunmatik; $('kolAc').textContent = 'Oyun kolu: ' + (kolAcik ? 'açık' : 'kapalı'); }
$('kolAc').addEventListener('click', () => { kolAcik = !kolAcik; localStorage.setItem('frtr-kol', kolAcik ? '1' : '0'); kolYaz(); });
kolYaz();
const kolOnceki = new Set(), kolHazir = new Map();
// Bazı telefonlar parmak izi okuyucusunu ya da başka bir parçasını "oyun kolu" diye gösterir (uinput-fpc, goodix…): onları sayma.
// Gerçek kol da ancak bir kez boşta (hiçbir tuşu basılı değilken) görüldükten sonra dinlenir.
function kolGecerli(kol) {
  if (!kol.connected || /uinput|fpc|goodix|finger|sensor|touch|virtual/i.test(kol.id)) return false;
  if (!kolAcik || (dokunmatik && kol.mapping !== 'standard')) return false;
  if (kolHazir.get(kol.index) === kol.id) return true;
  if (kol.buttons.some(b => b.pressed) || kol.axes.slice(0, 2).some(a => Math.abs(a) > 0.3)) return false;
  kolHazir.set(kol.index, kol.id);
  return true;
}
function kolOku() {
  if (kopyaMod) return;   // misafirin oyunu yalnız telefondan gelen tuşlarla oynanır
  const simdi = new Set();
  for (const kol of kollar()) {
    if (!kol || !kolGecerli(kol)) continue;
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

// ------------------------------------------------------------------ 11. menü
$('menuAc').addEventListener('click', () => {
  hepsiniBirak();
  // dosyasız katılan oyuncuda oyun ve kaydı ortağının bilgisayarındadır, görüntü sessiz gelir
  for (const i of ['kaydiIndir', 'kayitEtiket', 'sesSatir']) $(i).hidden = uzakIstemci;
  $('sesSatir').previousElementSibling.hidden = uzakIstemci;
  $('hizli').hidden = !tekBasina;
  $('klavyeBilgi').hidden = dokunmatik;
  $('padGoster').textContent = padGorunur() ? 'Ekran tuşlarını gizle' : 'Ekran tuşlarını göster';
  $('menu').showModal();
});
// pencerenin dışına dokununca kapansın
for (const i of ['menu', 'durumlar']) $(i).addEventListener('click', e => { if (e.target === $(i)) $(i).close(); });
function sesYaz() { $('ses').value = Math.round(sesDuzeyi * 100); $('sesYazi').textContent = sesDuzeyi ? Math.round(sesDuzeyi * 100) + '%' : 'kapalı'; }
$('ses').addEventListener('input', () => { sesDuzeyi = $('ses').value / 100; localStorage.setItem('frtr-ses', sesDuzeyi); sesYaz(); sesUygula(); });
sesYaz();
// yalnız tek başına: iki oyunun hızı farklı olursa birlikte oynanamaz
$('hizli').addEventListener('click', () => {
  const ac = $('hizli').getAttribute('aria-pressed') !== 'true';
  $('hizli').setAttribute('aria-pressed', ac); $('hizli').textContent = 'Hızlı oynat: ' + (ac ? '2 kat' : 'kapalı');
  if (Module && Module.setFastForwardMultiplier) Module.setFastForwardMultiplier(ac ? 2 : 1);
});
// oynarken telefon ekranı kararmasın
async function uyanikTut() {
  if (kopyaMod || !navigator.wakeLock || document.hidden || $('oyun').hidden) return;
  try { await navigator.wakeLock.request('screen'); } catch (e) { /* pil tasarrufu izin vermedi */ }
}
document.addEventListener('visibilitychange', uyanikTut);
$('menuKapat').addEventListener('click', () => $('menu').close());
// Tam ekran: telefonda odaya girince ve ilk dokunuşta kendiliğinden, her zaman ⛶ düğmesiyle. iPhone'da tarayıcı tam ekranı yok:
// üst çubuk gizlenir (sayfa içi tam ekran) ve "Ana Ekrana Ekle" önerilir.
const tamEkranVar = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
const tamEkranda = () => document.fullscreenElement || document.webkitFullscreenElement;
let tamEkranKapatti = false;   // kullanıcı kendisi çıktıysa zorlama
function tamEkranAc() {
  const e = document.documentElement;
  if (!tamEkranVar) { document.body.classList.add('tam'); return; }
  try { const s = (e.requestFullscreen || e.webkitRequestFullscreen).call(e, { navigationUI: 'hide' }); if (s && s.catch) s.catch(() => {}); } catch (x) { /* izin yok */ }
}
function tamEkranDene() { if (dokunmatik && !kopyaMod && !tamEkranKapatti && !tamEkranda() && !document.body.classList.contains('tam')) tamEkranAc(); }
function tamEkranDegistir() {
  if (tamEkranda()) { tamEkranKapatti = true; (document.exitFullscreen || document.webkitExitFullscreen).call(document); }
  else if (!tamEkranVar && document.body.classList.contains('tam')) { tamEkranKapatti = true; document.body.classList.remove('tam'); }
  else {
    tamEkranKapatti = false; tamEkranAc();
    if (!tamEkranVar && !navigator.standalone && !localStorage.getItem('frtr-iphone')) {
      localStorage.setItem('frtr-iphone', '1');
      bildir('Adres çubuğu da gitsin istersen: Paylaş → Ana Ekrana Ekle.');
    }
  }
}
for (const o of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(o, () => {
  document.body.classList.toggle('tam', !!tamEkranda());
  if (!tamEkranda()) tamEkranKapatti = true;
});
$('tamEkran').addEventListener('click', () => { $('menu').close(); tamEkranDegistir(); });
$('tamEkranUst').addEventListener('click', tamEkranDegistir);
$('pad').addEventListener('pointerup', tamEkranDene);
$('ekranKap').addEventListener('dblclick', tamEkranDegistir);
const padGorunur = () => getComputedStyle($('pad')).display !== 'none';
$('padGoster').addEventListener('click', () => {
  const p = $('pad'), ac = !padGorunur();
  p.classList.remove('oto'); p.hidden = !ac;
  $('menu').close();
});
// oyunu yeniden başlat (reset): kayıt silinmez, oyun başlık ekranından açılır
$('sifirla').addEventListener('click', async () => {
  $('menu').close();
  if (!await sor('Oyun yeniden başlasın mı?', 'Kaydetmediğin ilerleme gider.', 'Yeniden başlat')) return;
  if (uzakIstemci) agGonder({ t: 'uzak-reset', o: uzakOturum });
  else oyunuSifirla();
});
// giriş ekranına dön: oyun sayfadan kalkar (kayıtlar tarayıcıda kalır)
$('cikis').addEventListener('click', async () => {
  $('menu').close();
  if (!await sor('Oyundan çıkılsın mı?', 'Kaydetmediğin ilerleme gider. Önceki kayıtların durur.', 'Oyundan çık')) return;
  location.href = location.pathname;
});
$('kaydiIndir').addEventListener('click', () => {
  const s = Module && Module.getSave();
  $('menu').close();
  if (!s) return bildir('Henüz kayıt yok. Önce oyunun içinden KAYDET.');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([s]));
  a.download = 'frtr-online-' + kayitYuvasi + '.sav';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
// gerçek bir oyun kaydı mı: 128 KB ve en az bir bölümünde oyunun kayıt imzası (0x08012025) var
function kayitGecerli(b) {
  if (b.length < 0x20000 || b.length > 0x20100) return false;
  for (let i = 0xFF8; i < 0x1C000; i += 0x1000) if (b[i] === 0x25 && b[i + 1] === 0x20 && b[i + 2] === 0x01 && b[i + 3] === 0x08) return true;
  return false;
}
$('kayitYukle').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  $('menu').close();
  const b = new Uint8Array(await f.arrayBuffer());
  if (!kayitGecerli(b)) return bildir('Bu dosya bir oyun kaydı değil; kaydın değişmedi.');
  if (!await sor('Bu kayıt yüklensin mi?', 'Şu anki kaydının yerine geçer ve oyun yeniden başlar. Saklamak istersen önce “Kaydı indir” de.', 'Kaydı yükle')) return;
  kayitKilitli = true;   // yenilenene kadar emülatör eskisini üstüne yazmasın
  await depoKoy('kayit-' + kayitYuvasi, b);
  donusYaz();
  location.reload();
});

// ------------------------------------------------------------------ 11b. kayıt yerleri (anlık kayıt, 2026-12-17)
// Oyunun kendi kaydından ayrı: emülatörün o anki hâli. Bu tarayıcının deposunda (IndexedDB) durur, site verisi silinene kadar.
// Telefonda oyun dosyası yoksa oyun ortağın bilgisayarında çalışır: kayıt yerleri de orada tutulur, telefon yalnız ister.
const DURUM_SAYI = 4, DURUM_YUVA = 8, DURUM_BAYRAK = 8;   // yalnız saat: oyunun kendi kaydına (.sav) dokunmaz
const durumAnahtar = no => 'durum-' + kayitYuvasi + '-' + no;
function durumYolu() { return Module.filePaths().saveStatePath + '/frtr.ss' + DURUM_YUVA; }
async function durumListesi() {
  const l = [];
  for (let no = 1; no <= DURUM_SAYI; no++) { const d = await depoAl(durumAnahtar(no)); l.push(d ? { no, zaman: d.zaman, resim: d.resim, eski: d.rom !== romIzi } : { no }); }
  return l;
}
async function durumKaydet(no) {
  if (!Module || !oyunHazir) return 'Oyun daha açılmadı.';
  try { Module.FS.unlink(durumYolu()); } catch (e) { /* yok */ }
  Module.saveStateSlot(DURUM_YUVA, DURUM_BAYRAK);
  const veri = new Uint8Array(Module.FS.readFile(durumYolu()));
  const c = document.createElement('canvas'); c.width = 120; c.height = 80;
  const x = c.getContext('2d'); x.imageSmoothingEnabled = false;
  try { x.drawImage($('ekran'), 0, 0, 120, 80); } catch (e) { /* resimsiz */ }
  await depoKoy(durumAnahtar(no), { veri, resim: c.toDataURL('image/jpeg', 0.75), zaman: Date.now(), rom: romIzi });
  return no + '. yere kaydedildi.';
}
async function durumYukleNo(no) {
  const d = await depoAl(durumAnahtar(no));
  if (!d) return 'Bu yer boş.';
  if (!Module || !oyunHazir) return 'Oyun daha açılmadı.';
  if (d.rom !== romIzi) return 'Bu kayıt başka bir oyun dosyasıyla alınmış; yüklenemez.';
  hepsiniBirak();
  Module.FS.writeFile(durumYolu(), d.veri);
  return Module.loadStateSlot(DURUM_YUVA, DURUM_BAYRAK) ? no + '. yerden yüklendi.' : 'Yüklenemedi.';
}
async function durumSil(no) { await depoKoy(durumAnahtar(no), null); return no + '. yer silindi.'; }
const DURUM_IS = { kaydet: durumKaydet, yukle: durumYukleNo, sil: durumSil };
function cerceveDurum() { try { return uzakCerceve && uzakCerceve.contentWindow.frtrOnline.durumlar; } catch (e) { return null; } }
async function uzakDurumIs(m) {   // ana oyuncunun bilgisayarı: telefon kendi oyununun kayıt yerlerini istedi
  const d = cerceveDurum();
  if (!d) return agGonder({ t: 'uzak-durumlar', o: m.o, liste: [], mesaj: 'Oyunun daha açılmadı.' });
  let mesaj = '';
  if (DURUM_IS[m.is] && m.no >= 1 && m.no <= DURUM_SAYI) mesaj = await d.is(m.is, m.no);
  agGonder({ t: 'uzak-durumlar', o: m.o, liste: await d.liste(), mesaj });
}
function durumCiz(liste, mesaj) {
  const k = $('durumListe');
  k.textContent = '';
  for (const d of liste) {
    const r = document.createElement('div'); r.className = 'durum'; r.setAttribute('role', 'listitem');
    const res = document.createElement(d.resim ? 'img' : 'div');
    if (d.resim) { res.src = d.resim; res.alt = d.no + '. kayıt yerinin resmi'; } else res.className = 'bosResim';
    const y = document.createElement('div'); y.className = 'yazi';
    const b = document.createElement('b'); b.textContent = d.no + '. yer';
    y.append(b, d.zaman ? new Date(d.zaman).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' }) + (d.eski ? ' (eski oyun dosyası)' : '') : 'Boş');
    const dg = document.createElement('div'); dg.className = 'dugmeler';
    const dugme = (yazi, is, sinif) => { const x = document.createElement('button'); x.className = 'dugme ' + sinif; x.textContent = yazi; x.addEventListener('click', () => durumIs(is, d.no)); dg.append(x); };
    dugme('Kaydet', 'kaydet', '');
    if (d.zaman) { dugme('Yükle', 'yukle', 'ikincil'); dugme('Sil', 'sil', 'bos'); }
    r.append(res, y, dg); k.append(r);
  }
  $('durumBilgi').textContent = mesaj || '';
}
async function durumIs(is, no) {
  if (is === 'kaydet' && (await durumVarMi(no)) && !await sor(no + '. yerin üstüne yazılsın mı?', 'Oradaki eski kayıt silinir.', 'Üstüne yaz')) return;
  if (is === 'yukle' && !await sor(no + '. yer yüklensin mi?', 'Kaydetmediğin ilerleme gider.', 'Yükle')) return;
  if (is === 'sil' && !await sor(no + '. yerdeki kayıt silinsin mi?', 'Geri getirilemez.', 'Sil')) return;
  $('durumBilgi').textContent = 'Bekle…';
  if (uzakIstemci) return agGonder({ t: 'uzak-durum-is', o: uzakOturum, is, no });
  const mesaj = await DURUM_IS[is](no);
  durumCiz(await durumListesi(), mesaj);
  if (is === 'yukle' && /yüklendi/.test(mesaj)) setTimeout(() => $('durumlar').close(), 600);
}
let sonDurumListesi = [];
async function durumVarMi(no) { const l = uzakIstemci ? sonDurumListesi : await durumListesi(); return !!(l.find(d => d.no === no) || {}).zaman; }
function uzakDurumGeldi(m) { sonDurumListesi = m.liste || []; durumCiz(sonDurumListesi, m.mesaj); if (/yüklendi/.test(m.mesaj || '')) setTimeout(() => $('durumlar').close(), 600); }
$('durumAc').addEventListener('click', async () => {
  $('menu').close();
  $('durumlar').showModal();
  if (uzakIstemci) { durumCiz(sonDurumListesi, 'Kayıt yerlerin ortağının bilgisayarından getiriliyor…'); agGonder({ t: 'uzak-durum-is', o: uzakOturum, is: 'liste' }); }
  else durumCiz(await durumListesi(), '');
});
$('durumKapat').addEventListener('click', () => $('durumlar').close());

// ------------------------------------------------------------------ 11c. titreşim + tuş düzeni (2026-12-17)
function titresimYaz() { $('titresim').textContent = 'Titreşim: ' + (titresimAcik ? 'açık' : 'kapalı'); $('titresim').hidden = !dokunmatik || !navigator.vibrate; }
$('titresim').addEventListener('click', () => { titresimAcik = !titresimAcik; localStorage.setItem('frtr-titresim', titresimAcik ? '1' : '0'); titresimYaz(); });
titresimYaz();

// Her tuş grubu (yön, A/B, L, R, SELECT/START) sürüklenir ve büyür/küçülür. Telefon dik ve yan tutuluşu için ayrı saklanır.
const yanTutus = matchMedia('(orientation: landscape) and (max-height: 520px)');
const duzenAnahtar = () => 'frtr-tus-duzen-' + (yanTutus.matches ? 'yan' : 'dik');
let duzen = {}, seciliBirim = null;
function duzenOku() { try { duzen = JSON.parse(localStorage.getItem(duzenAnahtar())) || {}; } catch (e) { duzen = {}; } }
function duzenUygula() {
  document.querySelectorAll('#pad .birim').forEach(b => {
    const d = duzen[b.dataset.birim] || {};
    b.style.transform = (d.x || d.y ? `translate(${d.x || 0}px, ${d.y || 0}px) ` : '') + (d.b && d.b !== 1 ? `scale(${d.b})` : '');
  });
}
function duzenSakla() { localStorage.setItem(duzenAnahtar(), JSON.stringify(duzen)); }
function boyutYaz() { const d = seciliBirim ? duzen[seciliBirim.dataset.birim] || {} : null; $('tusBoyut').value = Math.round(100 * (d ? d.b || 1 : ortakBoyut())); }
function ortakBoyut() { const l = [...document.querySelectorAll('#pad .birim')].map(b => (duzen[b.dataset.birim] || {}).b || 1); return l.reduce((a, b) => a + b, 0) / l.length; }
duzenOku(); duzenUygula();
yanTutus.addEventListener('change', () => { duzenOku(); duzenUygula(); });
document.querySelectorAll('#pad .birim').forEach(b => {
  let bas = null;
  b.addEventListener('pointerdown', e => {
    if (!duzenModu) return;
    e.preventDefault(); e.stopPropagation();
    const d = duzen[b.dataset.birim] || {};
    bas = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: d.x || 0, dy: d.y || 0 };
    b.setPointerCapture(e.pointerId);
    document.querySelectorAll('#pad .birim.secili').forEach(x => x.classList.remove('secili'));
    b.classList.add('secili'); seciliBirim = b; boyutYaz();
  }, { capture: true });
  b.addEventListener('pointermove', e => {
    if (!duzenModu || !bas || e.pointerId !== bas.id) return;
    e.stopPropagation();
    const d = duzen[b.dataset.birim] = duzen[b.dataset.birim] || {};
    d.x = Math.round(bas.dx + e.clientX - bas.x); d.y = Math.round(bas.dy + e.clientY - bas.y);
    duzenUygula();
  }, { capture: true });
  const bitir = e => { if (duzenModu && bas && e.pointerId === bas.id) { e.stopPropagation(); bas = null; duzenSakla(); } };
  b.addEventListener('pointerup', bitir, { capture: true });
  b.addEventListener('pointercancel', bitir, { capture: true });
});
$('tusBoyut').addEventListener('input', () => {
  const v = +$('tusBoyut').value / 100;
  const hedef = seciliBirim ? [seciliBirim] : [...document.querySelectorAll('#pad .birim')];
  for (const b of hedef) { const d = duzen[b.dataset.birim] = duzen[b.dataset.birim] || {}; d.b = v; }
  duzenUygula(); duzenSakla();
});
function duzenAc() {
  $('menu').close();
  hepsiniBirak();
  const p = $('pad'); p.classList.remove('oto'); p.hidden = false;
  duzenModu = true; seciliBirim = null; document.body.classList.add('duzenle'); $('duzenCubuk').hidden = false; boyutYaz();
}
function duzenKapat() {
  duzenModu = false; document.body.classList.remove('duzenle'); $('duzenCubuk').hidden = true;
  document.querySelectorAll('#pad .birim.secili').forEach(x => x.classList.remove('secili')); seciliBirim = null; duzenSakla();
}
$('tusDuzen').addEventListener('click', duzenAc);
$('duzenBitti').addEventListener('click', duzenKapat);
$('duzenSifir').addEventListener('click', () => { duzen = {}; duzenSakla(); duzenUygula(); boyutYaz(); });

// davet: oda kodu bağlantının içinde (?oda=KOD); arkadaş açınca kod kutusu dolu gelir
async function davetPaylas() {
  if (!oda) return;
  const url = location.origin + location.pathname + '?oda=' + oda;
  const metin = 'FireRed TR online: odama gel! Kod: ' + oda;
  if (navigator.share && dokunmatik) { try { await navigator.share({ title: 'FireRed TR online', text: metin, url }); } catch (e) { /* vazgeçti */ } }
  else kopyala(metin + '\n' + url, 'Davet bağlantısı kopyalandı. Arkadaşına yapıştır.');
}
async function kopyala(yazi, tamam) {
  try { await navigator.clipboard.writeText(yazi); bildir(tamam); } catch (e) { bildir('Kopyalanamadı. Oda kodun: ' + oda); }
}
$('davetOyun').addEventListener('click', () => { $('menu').close(); davetPaylas(); });
$('davetSerit').addEventListener('click', davetPaylas);
$('kodKopya').addEventListener('click', () => kopyala(oda, 'Oda kodu kopyalandı.'));
$('bekleKapat').addEventListener('click', () => { bekleKapandi = true; ortakDurumu(); });

// ------------------------------------------------------------------ 12. başlangıç
if (!crossOriginIsolated) {
  durumYaz('Bu sayfa güvenli bağlantı ister: adres https:// ile ya da bu bilgisayarda localhost ile açılmalı.', 'hata');
}
const davetKodu = new URLSearchParams(location.search).get('oda');
const sonOda = davetKodu || localStorage.getItem('frtr-son-oda');
if (sonOda) $('kodGir').value = kodTemizle(sonOda);
if (davetKodu && !kopyaMod) { $('giris').classList.add('davetli'); $('katilKutu').append($('odaDurum')); durumYaz('Davet kodun hazır, Katıl\'a bas.'); }
if (matchMedia('(hover: hover) and (pointer: fine)').matches) $('pad').classList.add('oto');
if (navigator.standalone || matchMedia('(display-mode: standalone)').matches) document.body.classList.add('tam');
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
  izliyor: () => ortakOyun.izliyor(),
  gizli: kim => ortakOyun.gizli(kim),
  ses: v => Module && Module.setVolume(v),
  hiz: v => Module && Module.setFastForwardMultiplier && Module.setFastForwardMultiplier(v),   // yalnız deneme için
  ortak: () => ({ izliyor: ortakOyun.S.izliyor, tutuyor: ortakOyun.S.tutuyor, gelen: ortakOyun.S.gelen, sayac: ortakOyun.S.sayac, kuyruk: ortakOyun.S.kuyruk.length, giden: ortakOyun.S.giden.size }),
  // yalnız deneme için: EWRAM'e yaz, anlığı al / yükle
  yaz(adr, dizi) { const u8 = bellek(); if (u8 && ewram >= 0 && adr >= 0x02000000 && adr + dizi.length <= 0x02040000) u8.set(dizi, ewram + adr - 0x02000000); },
  devirAl: () => { const b = misafirKur === 0 && guvenliAnlik(); return b ? { b, kimlik: kimligimiOku(bellek()) } : null; },
  anlikAl: () => b64(anlikAl()),
  anlikKoy(d) { Module.FS.writeFile(anlikYolu(), Uint8Array.from(atob(d), c => c.charCodeAt(0))); return Module.loadState(YUVA); },
  calisiyor: () => oyunHazir,
  durumlar: { liste: () => durumListesi(), is: (is, no) => DURUM_IS[is](no) },   // ana sayfa misafirin kayıt yerlerini buradan yönetir
  uzakGoster: () => { const p = $('uzakPanel'); if (p) p.classList.toggle('gizli'); return !!p; },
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
    misafirKur, dunyaBekle, sonSahne, sahne: sahne && { id: sahne.id, secim: sahne.secim, boy: sahne.b.length }, ewram }),
  uzakYedekDene: () => { kareAkisiBaslat(); return !!kareZamanlayici; },   // test: yedek resim akışını elle başlat
  async uzakIst() {
    const pc = uzakPc || uzakPcAna, r = [];
    if (!pc) return r;
    (await pc.getStats()).forEach(x => { if (/rtp|media-source/.test(x.type)) r.push({ tur: x.type, cozulen: x.framesDecoded, giden: x.framesSent, kare: x.frames, bayt: x.bytesReceived || x.bytesSent, gen: x.width || x.frameWidth }); });
    return r;
  },
};
