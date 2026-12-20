// ORTAK SAVAŞ + ORTAK SAHNE (2026-12-17). Oyun tarafı: src/data/tr_ortak_savas.h, kutu: include/tr_online.h
//
// Bir oyuncu savaşa ya da hikâye sahnesine girince oyunu kutu.goster = 1 yapar. Öteki oyuncu AYNI haritada boştaysa kendi ekranında
// o oyunu görür ("izliyor"), tuşları oraya gider (kutu.kumanda / kutu.ortakTus): savaşta sırası gelince kendi POKéMON'unu kendisi yönetir.
// Sahne bitince ekran kendi oyununa döner. Öteki oyuncu başka yerdeyse ya da meşgulse savaşta yerine oyun seçer.
// Görüntü: iki oyun aynı bilgisayardaysa (telefon dosyasız katıldı) tuval doğrudan kopyalanır; iki ayrı cihazsa WebRTC.
// Savaş bitince ortağın POKéMON'larının son hâli (can, tecrübe, seviye) kendi oyununa, hikâye bayrakları ve eşyalar öteki oyuna işlenir.
export const OK = {   // kutu (include/tr_online.h)
  benimHarita: 0xB8, ozellik: 0xF9, kumanda: 0xFA, tusSahibi: 0xFB, ortakTus: 0xFC, ortakSayi: 0x100, sonuc: 0x103, paylas: 0x10A, goster: 0x10B, kayitAdr: 0x10C,
  ortakMon2: 0x110, esyaSay: 0x1DA, gelenSay: 0x1DB, esya: 0x1DC, gelenEsya: 0x1EC, gelen: 0x1FC, gelisim: 0x1FD,
};
export const IKILI = 0x3FB00;   // EWRAM: struct IkiliEk (FireRed İkili). 0x391 düello sonucu, 0x393 bütün takım istenir, 0x395 gizli ekran
const SAMPIYON_ODASI = 0x14F, SAMPIYON_YOLU = [0x150, 0x2B01];   // ŞÖHRETLER SALONU, ŞAMPİYON ARENASI
const MON = 100, BAYRAK_BOY = 0x120, DEGISKEN_BOY = 0x200, KAYIT_BOY = BAYRAK_BOY + DEGISKEN_BOY;
const TUS_BIT = { A: 1, B: 2, Select: 4, Start: 8, Right: 16, Left: 32, Up: 64, Down: 128, R: 256, L: 512 };
const u16 = (u, i) => u[i] | (u[i + 1] << 8);
const bayragaDeger = f => f >= 0x20 && (f < 0x800 || (f >= 0x820 && f <= 0x82B) || f === 0x82C || f === 0x840);
const egitmenMi = f => f >= 0x500 && f < 0x500 + 743;
const degiskenDeger = v => (v >= 0x4050 && v <= 0x40A9 && v !== 0x406F) || (v >= 0x40C0 && v <= 0x40E5) || (v >= 0x40EC && v <= 0x40F9 && v !== 0x40F1);
const kritik = v => v <= 0x40A2 || (v >= 0x40C0 && v <= 0x40CB) || (v >= 0x40F4 && v <= 0x40F9);

export function ortakKur(e) {
  const S = { izliyor: false, tutuyor: false, gelen: null, sonGoster: 0, gosterGonderim: 0, kumandaBitis: 0, kayit: null, kuyruk: [], bekleyenSonuc: null,
    giden: new Map(), islenen: new Set(), vazgec: 0, baslangic: 0, gorulenHarita: 0, izleOnce: 0, isinla: false, ertelenen: 0, bosOda: 0, gizli: 0, sayac: {} };
  const k = () => e.kutu();
  const tuslar = () => { let m = 0; for (const [t, n] of e.basili) if (n > 0) m |= TUS_BIT[t] || 0; return m; };
  const say = ad => { S.sayac[ad] = (S.sayac[ad] || 0) + 1; };

  // kaybolmaması gereken iletiler: karşıdan "tamam" gelene kadar yinele
  function garantili(m) { const id = Math.floor(Math.random() * 1e9) + 1; S.giden.set(id, { m: { ...m, id }, zaman: 0, bas: Date.now() }); }
  function gidenBak(simdi) {
    for (const [id, g] of S.giden) {
      if (simdi - g.bas > 60000) S.giden.delete(id);
      else if (simdi - g.zaman > 1500) { g.zaman = simdi; e.gonder(g.m); }
    }
  }
  function ilkMi(m) {
    e.gonder({ t: 'tamam', id: m.id });
    if (S.islenen.has(m.id)) return false;
    S.islenen.add(m.id);
    return true;
  }

  // ---- izleme
  function izleBasla() {
    S.izliyor = true; S.baslangic = Date.now(); say('izleme');
    e.tuslariBirak();
    e.goruntuAc(S.gelen);
    izleYolla();
  }
  function izleBitir() {
    if (!S.izliyor) return;
    S.izliyor = false;
    e.gonder({ t: 'izle', d: 0, tus: 0 });
    e.goruntuKapa();
  }
  function izleYolla() { if (S.izliyor) { S.izleOnce = Date.now(); e.gonder({ t: 'izle', d: 1, tus: tuslar() }); } }

  function tik() {
    const u8 = e.bellek();
    if (!u8 || k() < 0 || !e.hazir()) return;
    const b = k(), simdi = Date.now();
    if (!(u8[b + OK.ozellik] & 1)) return;   // eski oyun dosyası
    gidenBak(simdi);
    if (S.kumandaBitis && (simdi > S.kumandaBitis || !e.bagli())) { S.kumandaBitis = 0; u8[b + OK.kumanda] = 0; u8[b + OK.ortakTus] = u8[b + OK.ortakTus + 1] = 0; }

    // benim ekranım ortağa gösterilsin mi
    const goster = u8[b + OK.goster];
    if (goster) { S.gorulenHarita = u16(u8, b + OK.benimHarita) || S.gorulenHarita; }
    if (goster !== S.sonGoster || (goster && simdi - S.gosterGonderim > 500) || (!goster && S.kumandaBitis && simdi - S.gosterGonderim > 500)) {
      S.sonGoster = goster; S.gosterGonderim = simdi;
      e.gonder({ t: 'goster', d: goster, h: u16(u8, b + OK.benimHarita), s: u8[b + 0x29] });
    }

    // ortağın ekranı bana gösterilsin mi
    const g = S.gelen, taze = g && g.d && simdi - g.zaman < 4000 && e.bagli() && simdi > S.vazgec;
    const guvenli = !!u8[b + 0xCB], serbest = !!(u8[b + OK.ozellik] & 4);
    if (S.izliyor) {
      if (!taze || goster) izleBitir();
      else if (simdi - S.izleOnce > 200) izleYolla();
    } else {
      const benim = u16(u8, b + OK.benimHarita);
      const uygun = taze && !goster && (g.h === benim || (benim === SAMPIYON_ODASI && SAMPIYON_YOLU.includes(g.h)));   // şampiyonluk sahnesinde görüntüsü kopan ortak geri dönebilsin
      const tut = uygun && serbest;
      if (tut && !S.tutuyor) { S.tutuyor = true; e.tuslariBirak(); }   // yürüyorsa adımını bitirip dursun
      else if (!tut) S.tutuyor = false;
      if (tut && guvenli) { S.tutuyor = false; izleBasla(); }
    }

    // düello: seçim yapan oyuncunun ekranı ötekine kapalı (benim ekranımda ortağım seçiyorsa)
    const gz = gizliOku(u8, b, 2);
    if (gz !== S.gizli) { S.gizli = gz; if (e.gizle) e.gizle(gz); }

    sonucBak(u8, b);
    // iki kişilik sahne sürerken savaş sonucu hemen takımıma işlenir (kendi oyunum boşta bekliyor): sahnenin sonunda gereken takım güncel olsun
    if (S.izliyor && guvenli && S.bekleyenSonuc && S.bekleyenSonuc.d === 1 && !u8[b + OK.gelen]) { S.ertelenen |= sonucIsle(u8, S.bekleyenSonuc); S.bekleyenSonuc = null; }
    // ŞAMPİYON odasında tek başıma boşta kaldım (ortağımın bağlantısı koptu): odaya baştan girerim
    if (u8[b + OK.ozellik] & 8 && guvenli && !S.izliyor && !(g && g.d && simdi - g.zaman < 4000) && u16(u8, b + OK.benimHarita) === SAMPIYON_ODASI && !S.kuyruk.length && !S.isinla) {
      if (!S.bosOda) S.bosOda = simdi;
      else if (simdi - S.bosOda > 12000 && !u8[b + OK.gelen]) { S.bosOda = 0; u8[b + OK.gelen] = 128; }
    } else S.bosOda = 0;
    hikayeBak(u8, b, guvenli);
    if (!S.izliyor && guvenli && !u8[b + OK.gelen] && !u8[b + OK.paylas]) gelenIsle(u8, b);
  }

  // ortağın i. POKéMON'unun kutuya göre yeri (4-6. yalnız FireRed İkili'de, ozellik bit 8)
  const ORTAK_MON = i => i === 0 ? 0x50 : i < 3 ? OK.ortakMon2 + (i - 1) * MON : 0x3FD58 - 0x1BE00 + (i - 3) * MON;

  const gizliOku = (u8, b, kim) => (u8[b + OK.ozellik] & 8) && u8[b + OK.tusSahibi] === kim ? u8[e.ewram() + IKILI + 0x395] : 0;

  // ---- savaş sonucu: ortağımın POKéMON'ları ona döner
  function sonucBak(u8, b) {
    const d = u8[b + OK.sonuc];
    if (!d) return;
    const n = Math.max(1, Math.min(u8[b + OK.ozellik] & 8 ? 6 : 3, u8[b + OK.ortakSayi])), mon = [];
    for (let i = 0; i < n; i++) { const o = b + ORTAK_MON(i); mon.push(Array.from(u8.slice(o, o + MON))); }
    if (S.kumandaBitis) garantili({ t: 'sonuc', d, mon });
    u8[b + OK.sonuc] = 0;
  }
  function sonucIsle(u8, m) {
    const p = e.parti(), b = k();
    let gelisim = 0;
    for (const mon of m.mon) for (let i = 0; i < 6; i++) {
      const o = p + i * MON;
      if (mon.slice(0, 8).some((x, j) => u8[o + j] !== x)) continue;   // kişilik + eğitmen no
      if (mon[0x54] > u8[o + 0x54]) gelisim |= 1 << i;
      u8.set(mon, o);
      break;
    }
    u8[b + OK.gelisim] |= gelisim;
    if (m.d === 1) {   // kazandık ama benimkilerin hepsi bayıldı: ilki 1 canla kendine gelir (oyun "POKéMON'un kalmadı" demesin)
      const can = o => u8[o + 0x56] | u8[o + 0x57] << 8, dolu = [0, 1, 2, 3, 4, 5].map(i => p + i * MON).filter(o => u8[o + 0x54]);
      if (dolu.length && !dolu.some(can)) u8[dolu[0] + 0x56] = 1;
    }
    if (m.d !== 1) S.isinla = true;   // savaş kaybedildi: ortak POKéMON MERKEZİ'nde, ben de yanına
    say('sonuc');
    return m.d === 1 ? 32 : 4;
  }

  // ---- hikâye: sahnede değişen bayrak ve değişkenler ortağın oyununa da işlenir
  function kayitOku(u8, b) {
    const a = (u8[b + OK.kayitAdr] | (u8[b + OK.kayitAdr + 1] << 8) | (u8[b + OK.kayitAdr + 2] << 16) | (u8[b + OK.kayitAdr + 3] << 24)) >>> 0;
    const o = a - 0x02000000;
    return o > 0 && o < 0x40000 - KAYIT_BOY ? e.ewram() + o : -1;
  }
  function hikayeBak(u8, b, guvenli) {
    const son = (u8[b + OK.ozellik] & 8) && u8[b + OK.paylas] === 2;   // şampiyonluk bitti: sahne sürerken gider, ortağım da kendi ŞÖHRETLER SALONU'na girer
    if (!guvenli && !son) return;
    const o = kayitOku(u8, b);
    if (o < 0) return;
    const yeni = u8.slice(o, o + KAYIT_BOY);
    if (u8[b + OK.paylas]) {
      const f = [], v = [], x = [];
      if (S.kayit) {
        for (let i = 0; i < BAYRAK_BOY; i++) { const d = yeni[i] ^ S.kayit[i]; if (d) for (let j = 0; j < 8; j++) if (d >> j & 1 && bayragaDeger(i * 8 + j)) f.push([i * 8 + j, yeni[i] >> j & 1]); }
        for (let i = 0; i < DEGISKEN_BOY; i += 2) { const a = u16(S.kayit, BAYRAK_BOY + i), c = u16(yeni, BAYRAK_BOY + i), no = 0x4000 + i / 2; if (a !== c && degiskenDeger(no)) v.push([no, a, c]); }
      }
      for (let i = 0; i < Math.min(8, u8[b + OK.esyaSay]); i++) x.push(u16(u8, b + OK.esya + i * 2));
      u8[b + OK.esyaSay] = 0; u8[b + OK.paylas] = 0;
      if (e.bagli() && (son || f.length || v.length || x.length)) { garantili({ t: 'hikaye', f, v, x, son: son ? 1 + u8[e.ewram() + IKILI + 0x391] : 0, h: u16(u8, b + OK.benimHarita) }); say('hikayeGiden'); }
    }
    S.kayit = yeni;
  }
  function hikayeIsle(u8, b, m) {
    const o = kayitOku(u8, b);
    if (o < 0) return 0;
    const oku = no => u16(u8, o + BAYRAK_BOY + (no - 0x4000) * 2);
    // ana hikâyede aynı yerde değilsek yalnız yenilen eğitmenler işlenir; kalanını kendisi yaşar
    const ayniYer = m.v.every(([no, eski, son]) => !kritik(no) || oku(no) === eski || oku(no) === son);
    let dunya = false, onemli = false;
    for (const [no, d] of m.f) {
      if (!ayniYer && !egitmenMi(no)) continue;
      const i = o + (no >> 3), bit = 1 << (no & 7);
      if (!!(u8[i] & bit) === !!d) continue;
      if (d) u8[i] |= bit; else u8[i] &= ~bit;
      if (!egitmenMi(no)) dunya = true;
    }
    if (ayniYer) for (const [no, eski, son] of m.v) if (oku(no) === eski) {
      u8[o + BAYRAK_BOY + (no - 0x4000) * 2] = son & 255; u8[o + BAYRAK_BOY + (no - 0x4000) * 2 + 1] = son >> 8;
      dunya = true; if (kritik(no)) onemli = true;
    }
    S.kayit = u8.slice(o, o + KAYIT_BOY);
    let is = 0;
    if (ayniYer && m.x.length) {
      m.x.slice(0, 8).forEach((x, i) => { u8[b + OK.gelenEsya + i * 2] = x & 255; u8[b + OK.gelenEsya + i * 2 + 1] = x >> 8; });
      u8[b + OK.gelenSay] = Math.min(8, m.x.length);
      is |= 1; onemli = true;
    }
    say('hikaye');
    const burada = m.h === u16(u8, b + OK.benimHarita);
    if (m.son && u8[b + OK.ozellik] & 8) {
      if (!m.izledim && u16(u8, b + OK.benimHarita) !== SAMPIYON_ODASI) return is | (onemli ? 8 : 0);
      u8[e.ewram() + IKILI + 0x391] = m.son - 1;
      S.isinla = false;
      return (is & 1) | 64;
    }
    if (m.izledim) { if (!burada) S.isinla = true; else if (dunya) is |= 2; }
    else if (onemli) is |= 8;
    else if (dunya && burada) is |= 2;
    return is;
  }
  function gelenIsle(u8, b) {
    let is = 0;
    if (S.ertelenen) { is = S.ertelenen; S.ertelenen = 0; }
    else if (S.bekleyenSonuc) { is |= sonucIsle(u8, S.bekleyenSonuc); S.bekleyenSonuc = null; }
    else if (S.kuyruk.length) is |= hikayeIsle(u8, b, S.kuyruk.shift());
    else if (S.isinla) { S.isinla = false; e.yaninaGit(); return; }
    if (is) u8[b + OK.gelen] = is;
  }

  return {
    S, tik,
    izliyor: () => S.izliyor,
    gizli: kim => { const u8 = e.bellek(), b = k(); return u8 && b >= 0 ? gizliOku(u8, b, kim) : 0; },   // kim seçerken ekran kapalı? (1 bu oyunun sahibi, 2 ortağı)
    tusKapali: () => S.izliyor || S.tutuyor,   // tuşlar kendi oyunuma gitmesin
    tusDegisti: izleYolla,
    vazgec(ms) { S.vazgec = Date.now() + ms; izleBitir(); },   // görüntü gelmedi: kendi oyununa dön, savaşı yapay zekâ sürdürsün
    ileti(m) {
      if (m.t === 'goster') { S.gelen = { d: m.d, h: m.h, s: m.s, zaman: Date.now() }; if (!m.d && S.izliyor) tik(); return true; }
      if (m.t === 'izle') {
        const u8 = e.bellek();
        if (!u8 || k() < 0) return true;
        if (m.d && !S.kumandaBitis) e.yayinla();
        S.kumandaBitis = m.d ? Date.now() + 1500 : 0;
        u8[k() + OK.ortakTus] = m.tus & 255; u8[k() + OK.ortakTus + 1] = m.tus >> 8 & 3;
        u8[k() + OK.kumanda] = m.d ? 1 : 0;
        return true;
      }
      if (m.t === 'tamam') { S.giden.delete(m.id); return true; }
      if (m.t === 'sonuc') { if (ilkMi(m) && (S.izliyor || Date.now() - S.izleOnce < 4000)) S.bekleyenSonuc = m; return true; }   // izlemeyen ortak o sırada kendi oyununu oynuyordu: takımı değişmesin
      if (m.t === 'hikaye') { if (ilkMi(m)) { m.izledim = S.izliyor || Date.now() - S.izleOnce < 4000; S.kuyruk.push(m); } return true; }
      return false;
    },
  };
}

// görüntü göndericisi: bit hızı yüksek, çözünürlük düşürülmez (bağlantı zayıflarsa kare atlar ama bulanıklaşmaz)
export function keskinGonder(pc, iz, akis) {
  let tr;
  try { tr = pc.addTransceiver(iz, { direction: 'sendonly', streams: [akis], sendEncodings: [{ maxBitrate: 3000000 }] }); }
  catch (e) { return pc.addTrack(iz, akis); }
  try { const p = tr.sender.getParameters(); p.degradationPreference = 'maintain-resolution'; tr.sender.setParameters(p).catch(() => {}); } catch (e) { /* eski tarayıcı */ }
  return tr.sender;
}

// ------------------------------------------------------------------ iki ayrı cihaz: ekranı WebRTC ile göster
// Yalnız izlenirken kurulur; 8 sn'de görüntü gelmezse izleyen kendi oyununa döner (o savaşta yerine oyun seçer).
export function ekranBaglantisi(gonder, tuval, video, vazgec, perde = () => {}) {
  const BUZ = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
  let pc = null, akis = null, dongu = null, bekci = null;
  const bekle = p => p.iceGatheringState === 'complete' ? Promise.resolve() : new Promise(ok => {
    const bak = () => { if (p.iceGatheringState === 'complete') ok(); };
    p.addEventListener('icegatheringstatechange', bak); setTimeout(ok, 2500);
  });
  const canli = () => pc && (pc.connectionState === 'connected' || pc.connectionState === 'connecting');
  return {
    async yayinla() {   // ekranı gösterilen
      if (canli()) return;
      if (pc) pc.close();
      if (!akis) {
        const c = document.createElement('canvas'), x = c.getContext('2d');
        c.width = 720; c.height = 480;   // 3 kat, piksel piksel: öteki cihazda net görünsün
        dongu = setInterval(() => { if (pc) { x.imageSmoothingEnabled = false; x.drawImage(tuval(), 0, 0, 720, 480); perde(x, 720, 480); } }, 33);
        akis = c.captureStream(30);
        for (const t of akis.getVideoTracks()) t.contentHint = 'detail';
      }
      const p = pc = new RTCPeerConnection({ iceServers: BUZ });
      for (const t of akis.getVideoTracks()) keskinGonder(p, t, akis);
      await p.setLocalDescription(await p.createOffer());
      await bekle(p);
      gonder({ t: 'irtc', tur: 'teklif', sdp: p.localDescription.toJSON() });
    },
    izle() {   // izleyen
      clearTimeout(bekci);
      if (!canli()) bekci = setTimeout(() => { if (!canli() || video().readyState < 2) vazgec(); }, 8000);
    },
    birak() { clearTimeout(bekci); },
    async ileti(m) {
      try {
        if (m.tur === 'cevap') { if (pc && pc.signalingState === 'have-local-offer') await pc.setRemoteDescription(m.sdp); return; }
        if (pc) pc.close();
        const p = pc = new RTCPeerConnection({ iceServers: BUZ });
        p.ontrack = o => { const v = video(); v.srcObject = o.streams[0] || new MediaStream([o.track]); v.play().catch(() => {}); };
        await p.setRemoteDescription(m.sdp);
        await p.setLocalDescription(await p.createAnswer());
        await bekle(p);
        gonder({ t: 'irtc', tur: 'cevap', sdp: p.localDescription.toJSON() });
      } catch (x) { /* vazgec zamanlayıcısı toparlar */ }
    },
  };
}
