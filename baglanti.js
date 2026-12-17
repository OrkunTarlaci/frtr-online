// FireRed TR Online — iki oyuncuyu buluşturan bağlantı (2026-12-16).
//
// İki yol, aynı iletilerle ({t:'oda'|'ortak-geldi'|'ortak-gitti'|'veri'|'konum'|'hata', ...}):
//  - SunucuAg: sayfayı online/sunucu.js veriyorsa onun /ag WebSocket aktarıcısı (evde, aynı ağda).
//  - MqttAg:   sayfa sabit bir barındırmadaysa (GitHub Pages) herkese açık, ücretsiz MQTT aracıları (broker) üzerinden.
//              Hiçbir bilgisayarın açık kalması gerekmez. Tek aracı engellenirse ya da çökerse diye AYNI ANDA birkaç aracıya
//              bağlanır, her iletiyi hepsine yollar; gelenler (kim, sıra no) ile tekilleştirilir.
//              Konu: frtr-online/v1/<ODA>/<ana|misafir> — her taraf kendi gelen kutusunu dinler, ortağınkine yazar.
//              Oda kodu 6 karakter (32^6 ≈ 1 milyar); iletiler yalnız ad, cinsiyet, 100 baytlık POKéMON ve savaş durumu taşır.

const ARACILAR = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
// (test.mosquitto.org 2026-12-16'da bağlanmadı; açık olan 8091 kapısı parola istiyor. eclipseprojects/mqtthq de yanıt vermedi.)
const KONU = 'frtr-online/v1/';
const HARF = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const NABIZ_MS = 3000, KAYIP_MS = 15000;

function rastgele(n, alfabe) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, x => alfabe[x % alfabe.length]).join('');
}

// ------------------------------------------------------------------ evdeki sunucu (sunucu.js)
export class SunucuAg {
  constructor(alici) { this.alici = alici; this.ws = null; this.oda = null; }
  baglan() {
    return new Promise((ok, hata) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) return ok();
      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ag');
      this.ws = ws;
      ws.onopen = () => ok();
      ws.onerror = () => hata(new Error('Sunucuya bağlanılamadı.'));
      ws.onclose = () => { this.alici({ t: 'baglanti-koptu' }); if (this.oda) setTimeout(() => this.yeniden(), 2000); };
      ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'oda') this.oda = m.kod; this.alici(m); };
    });
  }
  async yeniden() {
    if (!this.oda || (this.ws && this.ws.readyState === WebSocket.OPEN)) return;
    try { await this.baglan(); this.gonder({ t: 'katil', kod: this.oda }); } catch (e) { setTimeout(() => this.yeniden(), 3000); }
  }
  async kur() { await this.baglan(); this.gonder({ t: 'kur' }); }
  async katil(kod) { await this.baglan(); this.gonder({ t: 'katil', kod }); }
  async yenidenKur(kod) { return this.katil(kod); }   // sunucu odada ana yoksa bizi ana yapar
  gonder(m) { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
}

// ortaklar arasında taşınan oyun iletileri (oda/bağlantı iletileri ayrı işlenir)
// uzak oyun (telefonda oyun dosyası yok): 'uzak-iste' telefon -> ana, 'rtc' görüntü bağlantısı kurulumu, 'kare' yedek görüntü,
// 'tus' telefonun basılı tuşları, 'uzak-durum' ana -> telefon bilgi yazısı
const GECEN = new Set(['veri', 'konum', 'kayit-iste', 'kayit-yok', 'kayit-parca', 'kayit-hata', 'uzak-iste', 'rtc', 'kare', 'tus', 'uzak-durum', 'uzak-reset',
  'goster', 'izle', 'sonuc', 'hikaye', 'tamam', 'irtc']);

// ------------------------------------------------------------------ MQTT 3.1.1 (WebSocket üzerinden, yalnız gereken kadar: QoS 0)
const yaziKod = new TextEncoder(), yaziCoz = new TextDecoder();
function uzunluk(n) { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 128; o.push(b); } while (n > 0); return o; }
function dize(s) { const b = yaziKod.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
function paket(tur, govde) { return new Uint8Array([tur, ...uzunluk(govde.length), ...govde]); }

class MqttBag {
  constructor(url, istemci, gelen, durum) {
    this.url = url; this.istemci = istemci; this.gelen = gelen; this.durum = durum;
    this.ws = null; this.hazir = false; this.konular = new Set(); this.paketNo = 1; this.tampon = new Uint8Array(0);
    this.ac();
  }
  ac() {
    let ws;
    try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { this.sonraDene(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws; this.hazir = false; this.tampon = new Uint8Array(0);
    const zaman = setTimeout(() => { if (!this.hazir) ws.close(); }, 8000);
    ws.onopen = () => {
      // CONNECT: "MQTT", seviye 4, temiz oturum, 30 sn canlı tutma
      ws.send(paket(0x10, [...dize('MQTT'), 4, 0x02, 0, 30, ...dize(this.istemci)]));
    };
    ws.onmessage = e => this.al(new Uint8Array(e.data));
    ws.onclose = () => { clearTimeout(zaman); this.hazir = false; clearInterval(this.ping); this.durum(); this.sonraDene(); };
    ws.onerror = () => {};
  }
  sonraDene() { clearTimeout(this.tekrar); this.tekrar = setTimeout(() => this.ac(), 5000); }
  al(veri) {
    const b = new Uint8Array(this.tampon.length + veri.length);
    b.set(this.tampon); b.set(veri, this.tampon.length);
    let i = 0;
    for (;;) {
      if (b.length - i < 2) break;
      let carpan = 1, uz = 0, j = i + 1, bayt;
      do { if (j >= b.length) { j = -1; break; } bayt = b[j++]; uz += (bayt & 127) * carpan; carpan *= 128; } while (bayt & 128);
      if (j < 0 || b.length < j + uz) break;
      this.isle(b[i] >> 4, b.subarray(j, j + uz));
      i = j + uz;
    }
    this.tampon = b.slice(i);
  }
  isle(tur, g) {
    if (tur === 2) {   // CONNACK
      if (g[1] !== 0) { this.ws.close(); return; }
      this.hazir = true;
      for (const k of this.konular) this.abone(k);
      clearInterval(this.ping);
      this.ping = setInterval(() => { if (this.hazir) this.ws.send(new Uint8Array([0xC0, 0])); }, 20000);
      this.durum();
    } else if (tur === 3) {   // PUBLISH (QoS 0)
      const kuz = (g[0] << 8) | g[1];
      const konu = yaziCoz.decode(g.subarray(2, 2 + kuz));
      try { this.gelen(konu, JSON.parse(yaziCoz.decode(g.subarray(2 + kuz)))); } catch (e) { /* bozuk ileti */ }
    }
  }
  abone(konu) {
    this.konular.add(konu);
    if (!this.hazir) return;
    const no = this.paketNo++ & 0xFFFF || 1;
    this.ws.send(paket(0x82, [no >> 8, no & 255, ...dize(konu), 0]));
  }
  yayinla(konu, nesne) {
    if (!this.hazir) return;
    this.ws.send(paket(0x30, [...dize(konu), ...yaziKod.encode(JSON.stringify(nesne))]));
  }
}

export class MqttAg {
  constructor(alici) {
    this.alici = alici;
    this.kim = rastgele(10, 'abcdefghijklmnopqrstuvwxyz0123456789');
    this.sira = 0; this.gorulen = new Map(); this.oda = null; this.rol = null;
    this.ortakKim = null; this.sonDuyulan = 0; this.ortakVar = false;
    this.baglar = ARACILAR.map(u => new MqttBag(u, 'frtr-' + this.kim + '-' + rastgele(4, HARF), (k, m) => this.gelen(k, m), () => {}));
    this.nabiz = setInterval(() => this.nabizAt(), NABIZ_MS);
  }
  bagliSayisi() { return this.baglar.filter(b => b.hazir).length; }
  async hazirBekle(ms = 9000) {
    const bas = Date.now();
    while (this.bagliSayisi() === 0 && Date.now() - bas < ms) await new Promise(r => setTimeout(r, 200));
    if (this.bagliSayisi() === 0) throw new Error('Bağlantı kurulamadı: internetini kontrol et ve tekrar dene.');
  }
  benimKutu() { return KONU + this.oda + '/' + this.rol; }
  ortakKutu() { return KONU + this.oda + '/' + (this.rol === 'ana' ? 'misafir' : 'ana'); }
  async kur() {
    await this.hazirBekle();
    this.basla(rastgele(6, HARF), 'ana');
  }
  async katil(kod) {
    await this.hazirBekle();
    this.basla(kod, 'misafir');
    this.yolla({ t: 'merhaba' });
  }
  async yenidenKur(kod) {   // ana oyuncu sayfayı yeniledi: aynı odayı yeniden aç
    await this.hazirBekle();
    this.basla(kod, 'ana');
    this.yolla({ t: 'merhaba' });
  }
  basla(kod, rol) {
    this.oda = kod; this.rol = rol; this.ortakKim = null; this.ortakVar = false;
    for (const b of this.baglar) b.abone(this.benimKutu());
    this.alici({ t: 'oda', kod, rol: rol === 'ana' ? 'ana' : 'katilimci' });
  }
  yolla(m) {
    if (!this.oda) return;
    const ileti = { ...m, kim: this.kim, n: ++this.sira };
    for (const b of this.baglar) b.yayinla(this.ortakKutu(), ileti);
  }
  gonder(m) { if (GECEN.has(m.t)) this.yolla(m); }
  nabizAt() {
    if (!this.oda) return;
    if (this.rol === 'misafir' && !this.ortakVar) this.yolla({ t: 'merhaba' });
    else this.yolla({ t: 'nabiz' });
    if (this.ortakVar && Date.now() - this.sonDuyulan > KAYIP_MS) {
      this.ortakVar = false;
      this.alici({ t: 'ortak-gitti' });
    }
  }
  gelen(konu, m) {
    if (konu !== this.benimKutu() || !m || typeof m.kim !== 'string' || m.kim === this.kim) return;
    // aynı ileti birkaç aracıdan gelir: (kim, n) bir kez işlenir. Aracılar iletileri farklı sırayla getirebilir, bu yüzden
    // "en büyük n" değil, son görülen n'lerin kümesi tutulur (yoksa geç gelen küçük n'li ileti kaybolur)
    if (typeof m.n !== 'number') return;
    let g = this.gorulen.get(m.kim);
    if (!g) { g = { kume: new Set(), alt: 0 }; this.gorulen.set(m.kim, g); }
    if (m.n <= g.alt || g.kume.has(m.n)) return;
    g.kume.add(m.n);
    if (g.kume.size > 400) { const en = Math.min(...g.kume); g.kume.delete(en); g.alt = Math.max(g.alt, en); }
    if (m.kime && m.kime !== this.kim) return;   // başkasına yazılmış (ör. "oda dolu")
    if (this.ortakKim && m.kim !== this.ortakKim) {
      // misafirin kutusuna yalnız ana oyuncu yazar: yeni biri = ana oyuncu sayfasını yeniledi, hemen kabul et
      if (this.rol === 'misafir') this.ortakVar = false;
      // oda dolu: başka biri. Eski ortak 15 sn'dir sessizse (sayfayı yeniledi) yenisini kabul et.
      else if (this.ortakVar) { if (this.rol === 'ana' && m.t === 'merhaba') this.yolla({ t: 'dolu', kime: m.kim }); return; }
    }
    if (m.t === 'dolu') { this.alici({ t: 'hata', mesaj: 'Oda dolu (en çok 2 kişi).' }); return; }
    this.ortakKim = m.kim;
    this.sonDuyulan = Date.now();
    if (!this.ortakVar) {
      this.ortakVar = true;
      this.alici({ t: 'ortak-geldi' });
      if (this.rol === 'ana') this.yolla({ t: 'merhaba' });
    }
    if (GECEN.has(m.t)) this.alici(m);
  }
}

// ------------------------------------------------------------------ aynı bilgisayardaki iki oyun (BroadcastChannel)
// Telefonda oyun dosyası yoksa misafirin oyunu ana oyuncunun bilgisayarında, sayfanın içindeki bir çerçevede çalışır.
// Ana oyun ile o çerçeve birbirleriyle bu kanal üzerinden, MQTT'deki gibi aynı iletilerle konuşur (internete çıkmaz).
export class YerelAg {
  constructor(alici, oda, rol) {
    this.alici = alici; this.oda = oda; this.rol = rol; this.ortakVar = false; this.sonDuyulan = 0;
    this.kanal = new BroadcastChannel('frtr-yerel-' + oda);
    this.kanal.onmessage = e => this.gelen(e.data);
    this.yolla({ t: 'merhaba' });
    this.nabiz = setInterval(() => {
      this.yolla({ t: 'nabiz' });
      if (this.ortakVar && Date.now() - this.sonDuyulan > 8000) { this.ortakVar = false; this.alici({ t: 'ortak-gitti' }); }
    }, 2000);
  }
  yolla(m) { this.kanal.postMessage({ ...m, kimden: this.rol }); }
  gonder(m) { this.yolla(m); }
  gelen(m) {
    if (!m || m.kimden === this.rol) return;
    this.sonDuyulan = Date.now();
    if (!this.ortakVar) { this.ortakVar = true; this.alici({ t: 'ortak-geldi' }); if (m.t === 'merhaba') this.yolla({ t: 'merhaba' }); }
    if (GECEN.has(m.t)) this.alici(m);
  }
  kapat() { clearInterval(this.nabiz); this.kanal.close(); }
}

// Sayfayı sunucu.js mi veriyor? (o zaman evdeki aktarıcı; değilse MQTT)
export async function agSec(alici) {
  try {
    const r = await fetch('ag-var', { cache: 'no-store' });
    if (r.ok && (await r.text()).trim() === 'sunucu') return new SunucuAg(alici);
  } catch (e) { /* yok */ }
  return new MqttAg(alici);
}
