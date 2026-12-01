/*
 * 六線譜：MusicXML 匯出和匯入
 *
 *   TabXML.toXML(song, METERS)         一首曲子 → MusicXML 文字。METERS 是拍號表（每個小節可以有自己的拍號 bar.m，沒有就用 song.meter）
 *   TabXML.fromXML(text, 檔名, METERS) MusicXML 文字 → { song, notes }。notes 是要告訴使用者的事（哪些東西帶不進來）
 *   TabXML.readMxl(ArrayBuffer)        壓縮的 .mxl → Promise<MusicXML 文字>
 *
 * 我們的譜記的是「每個音在第幾格開始」，MusicXML 要的是每個音多長。
 * 匯出時一個音的長度算到同一小節的下一個音為止；匯入時只取每個音開始的位置，對回最近的格子。
 * 一個音的長度不是單一種音符時（例如五個十六分音符），匯出會拆成用連結線接起來的幾段。後面那幾段前面有 <?tab-cont?>，
 * 別的軟體會忽略它；我們自己匯入時看到它就知道這不是使用者打的連音，併回前面那個音。
 * 時間的單位：一個四分音符 72 格（divisions），三十二分音符 9 格。三連音這類（小節有 d 的拍子）一格一個音符或休止符，
 * 帶 <time-modification>；匯入時每一拍找「放得下所有音的最少等分數」，不是八分或十六分就記成那一拍的等分。
 * 所以來回一趟，格數、弦、記號會一樣，但別的軟體打的譜裡跟時值有關的細節（三連音、裝飾音、多聲部）會被簡化。
 * 移調夾（song.capo）寫在 <staff-details> 的 <capo>。格數和 <pitch> 都是從移調夾算起（跟大部分吉他譜「和弦、六線譜都相對於移調夾」一樣）。
 * 一個音可以同時是連結線的後半（~）和搥弦／勾弦／滑音的起點（例如 '5~p'），兩個都會寫出去、讀回來。
 * 調弦（song.tuning）寫在 <staff-tuning>，<pitch> 照調弦算。
 * 擊板（小節的 k）寫成那一格第一個音 <technical> 裡的 <golpe/>。那一格沒有音的時候，放一個第 6 弦的悶音來帶它，前面加 <?tab-knock?>：
 * 別的軟體會看到一個有擊板記號的悶音；我們自己匯入時看到 <?tab-knock?> 就只記擊板、不留那個悶音。
 * 其他記號的寫法（匯出和匯入一樣）：
 *   自然泛音 '<12>'      <harmonic><natural/></harmonic>，<fret> 是輕碰的格數
 *   人工泛音 '2<14>'     <harmonic><artificial/></harmonic> ＋ <other-technical>AH:14</other-technical>，<fret> 是左手按的格數
 *   點弦 '12T'           <tap>T</tap>
 *   滑出 '\'、'^'         <articulations><falloff/> 或 <doit/></articulations> ＋ <other-technical>slide-down-out 或 slide-up-out</other-technical>
 *   刷弦方向（小節的 s）  那一格第一個音的 <down-bow/>（下刷）或 <up-bow/> ＋ <other-technical>strum-down 或 strum-up</other-technical>
 *   琶音的方向           <arpeggiate direction="up"/>（由低音弦往高音弦）或 "down"
 *   指法圈（小節的 f）    那一格第一個音的 <fingering>（左手 T 1 2 3 4）和 <pluck>（右手 p i m a），照順序一個字一個
 * 匯入時「AH」「sl.」這種只是重複標示技巧的文字不會變成小節上方的文字。
 * 拍號：哪一小節的拍號跟前一小節不一樣，就在那一小節寫 <time>。匯入時整首的拍號（song.meter）取用得最多的那一種，
 * 其他的小節各自記在 bar.m。不同拍號之間八分音符一樣長（速度是照整首的拍號算的）。
 */
(function () {
  'use strict';

  var OPEN = [64, 59, 55, 50, 45, 40];                 /* 第 1 弦到第 6 弦 */
  var STEPS = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
  var STEP_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  /* 長度（單位是三十二分音符）→ 音符種類和附點 */
  var KINDS = [[32, 'whole', 0], [24, 'half', 1], [16, 'half', 0], [12, 'quarter', 1], [8, 'quarter', 0], [6, 'eighth', 1], [4, 'eighth', 0], [3, '16th', 1], [2, '16th', 0], [1, '32nd', 0]];
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  /* 一格的內容，跟 index.html 的 parse() 一樣：{ v: 格數或 x, nat: 自然泛音, ah: 人工泛音輕碰的格數, t: 連音 '~' 或 '', tap: 點弦, m: 'h' 'p' '/' '\\' '^' 或 '' } */
  function parseCell(v) {
    var m = /^(x|\d*)(?:<(\d+)>)?([~T]?)([hp\/\\^]?)$/.exec(v || ''); if (!m || (m[1] === '' && !m[2]) || (m[1] === 'x' && m[2])) return null;
    return { v: m[1] === '' ? m[2] : m[1], nat: m[1] === '', ah: m[1] !== '' && m[2] ? m[2] : '', t: m[3] === '~' ? '~' : '', tap: m[3] === 'T', m: m[4] };
  }
  var Q = 72, S32 = 9;                                /* 四分音符和三十二分音符各幾格 */
  /* 連音的寫法：[音符種類, 實際幾個, 原本幾個]。sub 是一拍幾個八分音符（2 = 一般的拍，3 = 6/8 這類） */
  function tupletOf(sub, k) {
    if (sub === 2) return k === 3 ? ['eighth', 3, 2] : k === 6 ? ['16th', 3, 2] : null;
    return k === 2 ? ['eighth', 2, 3] : k === 4 ? ['16th', 4, 6] : k === 9 ? ['16th', 3, 2] : null;
  }
  function gcd(a, b) { return b ? gcd(b, a % b) : a; }
  function pieces(d) { var out = []; KINDS.forEach(function (k) { while (d >= k[0]) { out.push(k); d -= k[0]; } }); return out; }

  /* ================= 匯出 ================= */
  function toXML(song, METERS) {
    var wholeId = METERS[song.meter] ? song.meter : '4/4', prevId = null;

    /* 先走一遍，找出跨音的關係：哪個音是搥弦／勾弦／滑音的目標，哪個音後面接著連音 */
    var incoming = {}, tieOut = {}, last = [null, null, null, null, null, null];
    song.bars.forEach(function (bar, b) {
      for (var c = 0; c < bar.n; c++) for (var s = 0; s < 6; s++) {
        var q = parseCell(bar.c[c + ',' + s]); if (!q) continue;
        var key = b + ':' + c + ':' + s, pv = last[s];
        if (pv) { if (q.t) tieOut[pv.key] = true; else if (pv.m && 'hp/'.indexOf(pv.m) >= 0) incoming[key] = pv.m; }
        last[s] = { key: key, m: q.m };
      }
    });

    var open = Array.isArray(song.tuning) && song.tuning.length === 6 ? song.tuning : OPEN;
    function noteXml(o) {
      /* o：{ rest, cont, carrier, chord, s, f, mute, dur（格）, kind, tm（連音）, tieStart, tieStop, mark, inc, roll, rollDir, hold, knock,
              nat, ah, tap, strum（'d' 'u'）, fing（指法圈的字） } */
      var x = '      ' + (o.cont ? '<?tab-cont?>' : '') + (o.carrier ? '<?tab-knock?>' : '') + '<note>';
      if (o.rest) x += '<rest/>';
      else {
        var m = open[o.s] + o.f, st = STEPS[m % 12];
        if (o.chord) x += '<chord/>';
        x += '<pitch><step>' + st[0] + '</step>' + (st[1] ? '<alter>1</alter>' : '') + '<octave>' + (Math.floor(m / 12) - 1) + '</octave></pitch>';
      }
      x += '<duration>' + o.dur + '</duration>';
      if (o.tieStop) x += '<tie type="stop"/>';
      if (o.tieStart) x += '<tie type="start"/>';
      x += '<voice>1</voice><type>' + o.kind[1] + '</type>' + (o.kind[2] ? '<dot/>' : '');
      if (o.tm) x += '<time-modification><actual-notes>' + o.tm[1] + '</actual-notes><normal-notes>' + o.tm[2] + '</normal-notes></time-modification>';
      if (o.rest) return x + '</note>\n';
      if (o.mute) x += '<notehead>x</notehead>';
      var n = '';
      if (o.tieStop) n += '<tied type="stop"/>';
      if (o.tieStart) n += '<tied type="start"/>';
      if (o.inc === 'h' || o.inc === 'p') n += '<slur type="stop" number="1"/>';
      if (o.mark === 'h' || o.mark === 'p') n += '<slur type="start" number="1"/>';
      if (o.inc === '/') n += '<slide type="stop" number="1"/>';
      if (o.mark === '/') n += '<slide type="start" number="1" line-type="solid"/>';
      var t = '<string>' + (o.s + 1) + '</string><fret>' + o.f + '</fret>';
      if (o.inc === 'h') t += '<hammer-on type="stop" number="1"/>';
      if (o.inc === 'p') t += '<pull-off type="stop" number="1"/>';
      if (o.mark === 'h') t += '<hammer-on type="start" number="1">H</hammer-on>';
      if (o.mark === 'p') t += '<pull-off type="start" number="1">P</pull-off>';
      if (o.knock) t += '<golpe/>';
      if (o.nat) t += '<harmonic><natural/></harmonic>';
      if (o.ah) t += '<harmonic><artificial/></harmonic><other-technical>AH:' + o.ah + '</other-technical>';
      if (o.tap) t += '<tap>T</tap>';
      (o.fing || '').split('').forEach(function (ch) { t += /[pima]/.test(ch) ? '<pluck>' + ch + '</pluck>' : '<fingering>' + esc(ch) + '</fingering>'; });
      if (o.strum) t += (o.strum === 'd' ? '<down-bow/>' : '<up-bow/>') + '<other-technical>strum-' + (o.strum === 'd' ? 'down' : 'up') + '</other-technical>';
      if (o.mark === '\\') t += '<other-technical>slide-down-out</other-technical>';
      if (o.mark === '^') t += '<other-technical>slide-up-out</other-technical>';
      n += '<technical>' + t + '</technical>';
      if (o.mark === '\\') n += '<articulations><falloff/></articulations>';
      if (o.mark === '^') n += '<articulations><doit/></articulations>';
      if (o.roll) n += o.rollDir ? '<arpeggiate direction="' + (o.rollDir === 'd' ? 'up' : 'down') + '"/>' : '<arpeggiate/>';
      if (o.hold) n += '<fermata/>';
      return x + '<notations>' + n + '</notations></note>\n';
    }
    function words(text, where) { return '      <direction placement="' + where + '"><direction-type><words>' + esc(text) + '</words></direction-type></direction>\n'; }

    var out = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n' +
      '<score-partwise version="3.1">\n  <work><work-title>' + esc(song.title || '未命名') + '</work-title></work>\n' +
      '  <identification><encoding><software>六線譜</software></encoding></identification>\n' +
      '  <part-list><score-part id="P1"><part-name>Guitar</part-name></score-part></part-list>\n  <part id="P1">\n';

    var inVolta = false;
    song.bars.forEach(function (bar, b) {
      /* 這一小節的拍號：一拍、一小節各幾格 */
      var mid = METERS[bar.m] ? bar.m : wholeId, meter = METERS[mid], compound = meter.sub === 3;
      var beatT = compound ? Q * 1.5 : Q, barT = meter.beats * beatT;
      var timeXml = '<time><beats>' + (compound ? meter.beats * 3 : meter.beats) + '</beats><beat-type>' + (compound ? 8 : 4) + '</beat-type></time>';
      var r = bar.r || {}, hold = bar.h || {}, f = bar.f || {}, kn = bar.k || {}, sd = bar.s || {}, per = bar.n / meter.beats, colT = barT / bar.n;
      out += '    <measure number="' + (b + 1) + '">\n';
      if (b > 0 && mid !== prevId) out += '      <attributes>' + timeXml + '</attributes>\n';   /* 中途換拍號 */
      prevId = mid;
      if (b === 0) {
        out += '      <attributes><divisions>' + Q + '</divisions><key><fifths>0</fifths></key>' + timeXml +
          '<clef><sign>TAB</sign><line>5</line></clef><staff-details><staff-lines>6</staff-lines>' +
          [5, 4, 3, 2, 1, 0].map(function (sn, i) { var tn = open[sn], ts = STEPS[tn % 12]; return '<staff-tuning line="' + (i + 1) + '"><tuning-step>' + ts[0] + '</tuning-step>' + (ts[1] ? '<tuning-alter>1</tuning-alter>' : '') + '<tuning-octave>' + (Math.floor(tn / 12) - 1) + '</tuning-octave></staff-tuning>'; }).join('') +
          (song.capo ? '<capo>' + song.capo + '</capo>' : '') +
          '</staff-details></attributes>\n';
        var dotted = METERS[wholeId].sub === 3, qpm = Math.round(song.bpm * (dotted ? 1.5 : 1));   /* 速度照整首的拍號算 */
        out += '      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>' + (dotted ? '<beat-unit-dot/>' : '') + '<per-minute>' + song.bpm + '</per-minute></metronome></direction-type><sound tempo="' + qpm + '"/></direction>\n';
      }
      if (bar.rs || bar.v) {
        if (bar.v) inVolta = true;
        out += '      <barline location="left">' + (bar.v ? '<ending number="' + parseInt(bar.v, 10) + '" type="start">' + esc(bar.v) + '</ending>' : '') + (bar.rs ? '<bar-style>heavy-light</bar-style><repeat direction="forward"/>' : '') + '</barline>\n';
      }
      if (bar.tag) out += words(bar.tag, 'above');

      var has = function (c) { if (kn[c]) return true; for (var s = 0; s < 6; s++) if (parseCell(bar.c[c + ',' + s])) return true; return false; };   /* 只有擊板的格子也要寫出去 */
      /* 一格（或一個和弦）寫成幾個 <note>。ps 是長度拆出來的幾段，tm 是連音 */
      function emit(c, ps, tm) {
        var mem = r[c] ? (r[c] === 1 || r[c] === true ? '012345' : String(r[c])) : '';
        var notes = [];
        for (var s = 5; s >= 0; s--) { var q = parseCell(bar.c[c + ',' + s]); if (q) notes.push({ s: s, q: q, key: b + ':' + c + ':' + s }); }
        var carrier = !notes.length;                    /* 只有擊板、沒有音：放一個悶音帶著它 */
        if (carrier) notes.push({ s: 5, q: { v: 'x', t: '', m: '' }, key: '' });
        var ring = notes.filter(function (nt) { return nt.q.v !== 'x'; });   /* 悶音不延續：後面幾段只留有音高的音，都沒有就放休止符 */
        ps.forEach(function (k, pi) {
          var firstP = pi === 0, lastP = pi === ps.length - 1, list = firstP ? notes : ring;
          if (!list.length) { out += noteXml({ rest: true, dur: k[0], kind: k, tm: tm }); return; }
          list.forEach(function (nt, ni) {
            var mute = nt.q.v === 'x';
            out += noteXml({ cont: !firstP, carrier: carrier, knock: firstP && ni === 0 && !!kn[c], chord: ni > 0, s: nt.s, f: mute ? 0 : Number(nt.q.v), mute: mute, dur: k[0], kind: k, tm: tm,
              tieStop: !firstP || !!nt.q.t, tieStart: !mute && (!lastP || !!tieOut[nt.key]),
              mark: lastP || mute ? nt.q.m : '', inc: firstP ? incoming[nt.key] : '',
              roll: firstP && mem.indexOf(nt.s) >= 0, rollDir: sd[c] || '', hold: (lastP || mute) && !!hold[c],
              nat: firstP && nt.q.nat, ah: firstP ? nt.q.ah : '', tap: firstP && nt.q.tap,
              strum: firstP && ni === 0 && !carrier && !mem ? sd[c] || '' : '', fing: firstP && ni === 0 && !carrier ? f[c] || '' : '' });
          });
        });
      }
      function span(ticks) { return pieces(ticks / S32).map(function (k) { return [k[0] * S32, k[1], k[2]]; }); }
      /* 一段普通的拍子（八分、十六分、三十二分）：每個音的長度算到下一個音或這一段結束 */
      function plain(c0, c1) {
        var cols = []; for (var c = c0; c < c1; c++) if (has(c)) cols.push(c);
        if (!cols.length) { span((c1 - c0) * colT).forEach(function (k) { out += noteXml({ rest: true, dur: k[0], kind: k }); }); return; }
        if (cols[0] > c0) span((cols[0] - c0) * colT).forEach(function (k) { out += noteXml({ rest: true, dur: k[0], kind: k }); });
        cols.forEach(function (c, i) { emit(c, span(((i + 1 < cols.length ? cols[i + 1] : c1) - c) * colT)); });
      }
      var dv = [], bi, anyNote = false;
      for (bi = 0; bi < meter.beats; bi++) dv.push(bar.d && bar.d[bi] ? bar.d[bi] : per);
      for (var cc = 0; cc < bar.n; cc++) if (has(cc)) anyNote = true;
      if (!anyNote) out += '      <note><rest measure="yes"/><duration>' + barT + '</duration><voice>1</voice></note>\n';
      else {
        var from = 0;                                   /* 還沒寫出去的普通拍子從哪一格開始 */
        for (bi = 0; bi < meter.beats; bi++) {
          var tp = tupletOf(meter.sub, dv[bi]);
          if (!tp) continue;
          if (bi * per > from) plain(from, bi * per);
          for (var j = 0; j < dv[bi]; j++) {            /* 連音的拍子：一格一個音符或休止符 */
            var cj = bi * per + j * per / dv[bi], kind = [beatT / dv[bi], tp[0], 0];
            if (has(cj)) emit(cj, [kind], tp); else out += noteXml({ rest: true, dur: kind[0], kind: kind, tm: tp });
          }
          from = (bi + 1) * per;
        }
        if (from < bar.n) plain(from, bar.n);
      }
      if (bar.re || (inVolta && (bar.re || b === song.bars.length - 1 || (song.bars[b + 1] && song.bars[b + 1].v)))) {
        var endV = inVolta && (bar.re || b === song.bars.length - 1 || (song.bars[b + 1] && song.bars[b + 1].v));
        out += '      <barline location="right">' + (bar.re ? '<bar-style>light-heavy</bar-style>' : '') + (endV ? '<ending number="1" type="' + (bar.re ? 'stop' : 'discontinue') + '"/>' : '') + (bar.re ? '<repeat direction="backward"/>' : '') + '</barline>\n';
        if (endV) inVolta = false;
      }
      out += '    </measure>\n';
    });
    return out + '  </part>\n</score-partwise>\n';
  }

  /* ================= 匯入 ================= */
  function kids(el, name) { var out = []; for (var i = 0; el && i < el.children.length; i++) if (el.children[i].localName === name) out.push(el.children[i]); return out; }
  function kid(el, name) { return kids(el, name)[0] || null; }
  function txt(el, name) { var k = kid(el, name); return k ? k.textContent.trim() : ''; }
  function deep(el, name) { return el ? el.getElementsByTagName(name) : []; }

  function fromXML(text, fileName, METERS) {
    var doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('xml');
    var root = doc.documentElement;
    if (root.localName === 'score-timewise') throw new Error('timewise');
    if (root.localName !== 'score-partwise') throw new Error('not-musicxml');
    var parts = kids(root, 'part'); if (!parts.length) throw new Error('empty');
    var notes = [];

    /* 選有六線譜資料（<fret>）的那一軌；都沒有就用第一軌，弦和格數照音高推 */
    var part = null, i;
    for (i = 0; i < parts.length && !part; i++) if (deep(parts[i], 'fret').length) part = parts[i];
    var hasFret = !!part; if (!part) part = parts[0];
    if (parts.length > 1) notes.push('檔案裡有 ' + parts.length + ' 軌，只匯入' + (hasFret ? '有六線譜的那一軌' : '第一軌'));
    if (!hasFret) notes.push('檔案裡沒有六線譜的弦和格數，是照音高推算的，把位可能跟原本不一樣');

    var title = txt(kid(root, 'work'), 'work-title') || txt(root, 'movement-title') || String(fileName || '').replace(/\.(musicxml|xml|mxl)$/i, '') || '匯入的譜';
    var song = { id: 's' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36), title: title, bpm: 80, at: Date.now(), bars: [] };

    var div = 1, curId = null, meter = null, octShift = 0, chrom = 0, bpmSet = false;   /* curId：現在這一小節的拍號 */
    /* 移調夾：格數本來就是從移調夾算起，記下夾在第幾格，播放時才會升高 */
    var capoEl = deep(part, 'capo')[0], capo = capoEl ? Math.round(Number(capoEl.textContent)) : 0;
    if (capo >= 1 && capo <= 12) song.capo = capo;
    /* 調弦：<staff-tuning line="1"> 是第 6 弦。六條都讀得到、又不是標準調弦才記 */
    var open = OPEN, tun = [], tunEls = deep(part, 'staff-tuning');
    for (i = 0; i < tunEls.length && i < 6; i++) {
      var ln = Number(tunEls[i].getAttribute('line')), tm0 = (Number(txt(tunEls[i], 'tuning-octave')) + 1) * 12 + STEP_PC[txt(tunEls[i], 'tuning-step')] + (Number(txt(tunEls[i], 'tuning-alter')) || 0);
      if (ln >= 1 && ln <= 6 && tm0 >= 20 && tm0 <= 90) tun[6 - ln] = tm0;
    }
    if (tun.length === 6 && [0, 1, 2, 3, 4, 5].every(function (k) { return tun[k] === Math.round(tun[k]); })) { open = tun; if (tun.join() !== OPEN.join()) song.tuning = tun; }
    var xmark = 0, ahOdd = 0;
    var grace = 0, snapped = 0, dropped = 0, badMeter = '', pendingVolta = '';
    kids(part, 'measure').forEach(function (ms, mi) {
      var pos = 0, lastStart = 0, raw = [], bar = { n: 8, tag: '', c: {} }, rolls = {}, holds = {}, knocks = {}, strums = {}, rdirs = {}, fings = {};
      var cont = false, onlyKnock = false;
      for (var j = 0; j < ms.childNodes.length; j++) {
        var el = ms.childNodes[j];
        if (el.nodeType === 7 && el.target === 'tab-cont') { cont = true; continue; }
        if (el.nodeType === 7 && el.target === 'tab-knock') { onlyKnock = true; continue; }
        if (el.nodeType !== 1) continue;
        var nm = el.localName, isCont = cont && nm === 'note', isCarrier = onlyKnock && nm === 'note'; cont = false; onlyKnock = false;
        if (nm === 'attributes') {
          if (txt(el, 'divisions')) div = Number(txt(el, 'divisions')) || 1;
          var tm = kid(el, 'time');
          if (tm) {
            var id = txt(tm, 'beats') + '/' + txt(tm, 'beat-type');
            if (METERS[id]) curId = id; else { curId = '4/4'; badMeter = id; }   /* 不支援的拍號當成 4/4，匯入完會講 */
          }
          var tr = kid(el, 'transpose'); if (tr) { octShift = Number(txt(tr, 'octave-change')) || 0; chrom = Number(txt(tr, 'chromatic')) || 0; }
        }
        else if (nm === 'backup') pos -= Number(txt(el, 'duration')) || 0;
        else if (nm === 'forward') pos += Number(txt(el, 'duration')) || 0;
        else if (nm === 'direction') {
          var w = deep(el, 'words')[0];   /* 「AH」「sl.」只是把技巧再標一次，不當成小節上方的文字 */
          if (w && !bar.tag && w.textContent.trim() && !/^(AH|sl\.?)$/i.test(w.textContent.trim())) bar.tag = w.textContent.trim().slice(0, 28);
          var sd = kid(el, 'sound');
          if (sd && sd.getAttribute('tempo') && !bpmSet) { song._qpm = Number(sd.getAttribute('tempo')); bpmSet = true; }
        }
        else if (nm === 'barline') {
          var rp = kid(el, 'repeat'), en = kid(el, 'ending');
          if (rp && rp.getAttribute('direction') === 'forward') bar.rs = true;
          if (rp && rp.getAttribute('direction') === 'backward') bar.re = true;
          if (en && en.getAttribute('type') === 'start') { var num = parseInt(en.getAttribute('number'), 10); if (num === 1 || num === 2) bar.v = num + '.'; }
        }
        else if (nm === 'note') {
          if (kid(el, 'grace')) { grace++; continue; }
          var dur = Number(txt(el, 'duration')) || 0, isChord = !!kid(el, 'chord'), start = isChord ? lastStart : pos;
          if (!isChord) { lastStart = pos; pos += dur; }
          if (kid(el, 'rest')) continue;
          var tech = deep(el, 'technical')[0], fr = tech ? txt(tech, 'fret') : '', stg = tech ? txt(tech, 'string') : '';
          if (hasFret && fr === '') continue;                     /* 同一個音在五線譜那一行的分身 */
          var s, f;
          if (fr !== '' && stg !== '') { s = Number(stg) - 1; f = Number(fr); }
          else {
            var p = kid(el, 'pitch'); if (!p) continue;
            var m = (Number(txt(p, 'octave')) + 1) * 12 + STEP_PC[txt(p, 'step')] + (Number(txt(p, 'alter')) || 0) + octShift * 12 + chrom;
            s = -1; f = 99;
            for (var k = 0; k < 6; k++) { var ff = m - open[k]; if (ff >= 0 && ff < f) { f = ff; s = k; } }
            if (s < 0) { dropped++; continue; }
          }
          if (!(s >= 0 && s < 6) || !(f >= 0 && f <= 24)) { dropped++; continue; }
          var ties = kids(el, 'tie').map(function (t) { return t.getAttribute('type'); });
          /* 連音（接前面）和搥勾滑（接後面）分開記，兩個可以同時有。接續段的連結線是拆音符拆出來的，不算連音 */
          var tie = ties.indexOf('stop') >= 0 && !isCont ? '~' : '', mark = '';
          if (tech && [].some.call(kids(tech, 'hammer-on'), function (t) { return t.getAttribute('type') === 'start'; })) mark = 'h';
          else if (tech && [].some.call(kids(tech, 'pull-off'), function (t) { return t.getAttribute('type') === 'start'; })) mark = 'p';
          else if ([].some.call(deep(el, 'slide'), function (t) { return t.getAttribute('type') === 'start'; })) mark = '/';
          var others = tech ? kids(tech, 'other-technical').map(function (t) { return t.textContent.trim(); }) : [];
          if (!mark) mark = deep(el, 'falloff').length || others.indexOf('slide-down-out') >= 0 ? '\\' : deep(el, 'doit').length || others.indexOf('slide-up-out') >= 0 ? '^' : '';
          var head = txt(el, 'notehead');
          if (head === 'x' && (tie || mark)) xmark++;
          /* 泛音：自然泛音的 <fret> 就是輕碰的格數；人工泛音的 <fret> 是按的格數，輕碰的格數看 AH:n，沒寫就是高 12 格 */
          var num = String(f), hmc = tech ? kid(tech, 'harmonic') : null;
          if (hmc && kid(hmc, 'artificial')) {
            var node = f + 12; others.forEach(function (o) { var am = /^AH:(\d+)$/.exec(o); if (am) node = Number(am[1]); });
            if (node <= f) ahOdd++;
            num = f + '<' + node + '>';
          } else if (hmc) num = '<' + f + '>';
          var isTap = !!(tech && kid(tech, 'tap'));
          var sdir = tech && (kid(tech, 'down-bow') || others.indexOf('strum-down') >= 0) ? 'd' : tech && (kid(tech, 'up-bow') || others.indexOf('strum-up') >= 0) ? 'u' : '';
          var arp = deep(el, 'arpeggiate')[0], fg = '';
          if (tech) for (var ti = 0; ti < tech.children.length; ti++) {   /* 指法圈：左手 <fingering>、右手 <pluck>，照檔案裡的順序 */
            var tc = tech.children[ti];
            if (tc.localName === 'fingering') fg += tc.textContent.replace(/[^T1-4]/g, '');
            else if (tc.localName === 'pluck') fg += tc.textContent.toLowerCase().replace(/[^pima]/g, '');
          }
          if (isCarrier) { raw.push({ start: start, s: -1, knock: true, hold: deep(el, 'fermata').length > 0 }); continue; }   /* 我們自己放來帶擊板的悶音：只記擊板（和延長） */
          if (isCont) {   /* 我們自己拆出來的接續段：記號和延長記回前面那個音，這一段不另外算一個音 */
            for (var h2 = raw.length - 1; h2 >= 0; h2--) if (raw[h2].s === s && raw[h2].start < start) {
              if (mark) raw[h2].m = mark;
              if (deep(el, 'fermata').length) raw[h2].hold = true;
              break;
            }
            continue;
          }
          raw.push({ start: start, s: s, v: head === 'x' ? 'x' : num, t: head === 'x' ? '' : tie || (isTap ? 'T' : ''), m: head === 'x' ? '' : mark, roll: !!arp, hold: deep(el, 'fermata').length > 0, knock: !!(tech && kid(tech, 'golpe')),
            strum: sdir, rdir: arp && arp.getAttribute('direction') === 'up' ? 'd' : arp && arp.getAttribute('direction') === 'down' ? 'u' : '', fing: fg });
        }
      }
      if (!curId) curId = '4/4';
      bar.m = curId;                                          /* 先每一小節都記，全部讀完再把用得最多的那一種當成整首的拍號 */
      meter = METERS[curId]; var base = meter.beats * meter.sub, sub = meter.sub;
      /* 每一拍找「放得下這一拍所有音的最少等分數」（最細到三十二分音符）。都放不下（五連音之類）就擠進十六分音符的格子 */
      var beatLen = div * (sub === 3 ? 1.5 : 1), order = sub === 3 ? [3, 6, 2, 4, 9, 12] : [2, 4, 3, 6, 8], ks = [], bi;
      raw.forEach(function (r) { r.beat = Math.floor(r.start / beatLen + 1e-6); r.frac = (r.start - r.beat * beatLen) / beatLen; });
      for (bi = 0; bi < meter.beats; bi++) {
        var mine = raw.filter(function (r) { return r.beat === bi; }), pick = 0;
        for (var oi = 0; oi < order.length && !pick; oi++) if (mine.every(function (r) { var x = r.frac * order[oi]; return Math.abs(x - Math.round(x)) < 0.02; })) pick = order[oi];
        if (!pick) { pick = sub * 2; mine.forEach(function (r) { var x = r.frac * pick; if (Math.abs(x - Math.round(x)) >= 0.02) snapped++; }); }
        ks.push(pick);
      }
      var per = ks.reduce(function (a, x) { return a * x / gcd(a, x); }, 1);
      if (ks.every(function (x) { return x === sub; })) per = sub;
      else if (ks.every(function (x) { return x === sub || x === sub * 2; })) per = sub * 2;
      else bar.d = ks;
      bar.n = meter.beats * per;
      raw.forEach(function (r) {
        if (r.beat < 0 || r.beat >= meter.beats) { dropped++; return; }
        var k = ks[r.beat], c = r.beat * per + Math.min(k - 1, Math.round(r.frac * k)) * (per / k);
        if (r.knock) knocks[c] = 1;
        if (r.s < 0) { if (r.hold) holds[c] = 1; return; }         /* 只有擊板的格子 */
        if (r.strum) strums[c] = r.strum;
        if (r.rdir) rdirs[c] = r.rdir;
        if (r.fing) fings[c] = ((fings[c] || '') + r.fing).slice(0, 5);
        var key = c + ',' + r.s; if (bar.c[key]) return;           /* 同一格同一弦只留第一個 */
        bar.c[key] = r.v + r.t + r.m;
        if (r.roll) rolls[c] = (rolls[c] || '') + r.s;
        if (r.hold) holds[c] = 1;
      });
      Object.keys(rolls).forEach(function (c) { (bar.r || (bar.r = {}))[c] = rolls[c].split('').sort().join(''); });
      if (Object.keys(holds).length) bar.h = holds;
      if (Object.keys(knocks).length) bar.k = knocks;
      /* 方向：琶音的格子用琶音箭頭的方向，其他格子用刷弦的方向 */
      var dirs = {};
      Object.keys(strums).forEach(function (c) { if (!rolls[c]) dirs[c] = strums[c]; });
      Object.keys(rdirs).forEach(function (c) { if (rolls[c]) dirs[c] = rdirs[c]; });
      if (Object.keys(dirs).length) bar.s = dirs;
      if (Object.keys(fings).length) bar.f = fings;
      song.bars.push(bar);
    });
    if (!song.bars.length) throw new Error('empty');

    /* 整首的拍號：用得最多的那一種（一樣多就取先出現的）。其他小節留著自己的 bar.m */
    var tally = {}, meterId = '4/4', most = 0;
    song.bars.forEach(function (bar) { tally[bar.m] = (tally[bar.m] || 0) + 1; });
    song.bars.forEach(function (bar) { if (tally[bar.m] > most) { most = tally[bar.m]; meterId = bar.m; } });
    song.bars.forEach(function (bar) { if (bar.m === meterId) delete bar.m; });
    if (meterId !== '4/4') song.meter = meterId;
    var m2 = METERS[meterId];
    if (song._qpm) song.bpm = Math.max(30, Math.min(200, Math.round(song._qpm / (m2.sub === 3 ? 1.5 : 1))));
    delete song._qpm;
    /* 連音是「這個音延長、不重彈」：前面同一條弦沒有音可以接的就當成一般的音 */
    var seen = [0, 0, 0, 0, 0, 0];
    song.bars.forEach(function (bar) { for (var c = 0; c < bar.n; c++) for (var s = 0; s < 6; s++) { var q = parseCell(bar.c[c + ',' + s]); if (!q) continue; if (q.t && !seen[s]) bar.c[c + ',' + s] = q.v + q.m; seen[s] = 1; } });

    if (badMeter) notes.push('拍號 ' + badMeter + ' 還不支援，當成 4/4 匯入，小節裡放不下的音被丟掉了');
    if (snapped) notes.push(snapped + ' 個音的節奏這裡還放不下（例如五連音、六十四分音符），移到最近的十六分音符格子');
    if (grace) notes.push(grace + ' 個裝飾音沒有匯入');
    if (ahOdd) notes.push(ahOdd + ' 個人工泛音輕碰的格數不在按弦那一格的後面（例如按第 7 格、輕碰第 12 格），播放時當成高八度，請對一下原譜');
    if (xmark) notes.push(xmark + ' 個悶音上的搥弦、勾弦、滑音或連結線沒有匯入（悶音不能加記號）');
    if (dropped) notes.push(dropped + ' 個音放不進格子或六條弦，沒有匯入');
    return { song: song, notes: notes };
  }

  /* ================= .mxl（zip） ================= */
  function inflate(bytes) { return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer(); }
  function readMxl(buf) {
    var u8 = new Uint8Array(buf), dv = new DataView(buf), eocd = -1, i;
    for (i = u8.length - 22; i >= 0 && i > u8.length - 66000; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return Promise.reject(new Error('zip'));
    var count = dv.getUint16(eocd + 10, true), p = dv.getUint32(eocd + 16, true), files = {}, order = [], dec = new TextDecoder();
    for (i = 0; i < count && dv.getUint32(p, true) === 0x02014b50; i++) {
      var method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
      var name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      files[name] = { method: method, csize: csize, off: off }; order.push(name);
      p += 46 + nlen + xlen + clen;
    }
    function get(name) {
      var f = files[name]; if (!f) return Promise.reject(new Error('zip'));
      var start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true), data = u8.subarray(start, start + f.csize);
      if (f.method === 0) return Promise.resolve(dec.decode(data));
      if (f.method !== 8 || !window.DecompressionStream) return Promise.reject(new Error('zip'));
      return inflate(data).then(function (b) { return dec.decode(b); });
    }
    var pick = function () { return order.filter(function (n) { return !/^META-INF\//.test(n) && /\.(xml|musicxml)$/i.test(n); })[0]; };
    if (!files['META-INF/container.xml']) return get(pick());
    return get('META-INF/container.xml').then(function (c) { var m = /full-path="([^"]+)"/.exec(c); return get(m && files[m[1]] ? m[1] : pick()); });
  }

  window.TabXML = { toXML: toXML, fromXML: fromXML, readMxl: readMxl };
})();
