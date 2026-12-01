/*
 * 六線譜：發聲（撥弦、搥勾滑、悶音、拍點）
 *
 *   Guitar.midi(弦 0–5, 格)                         第 1 弦是 0
 *   Guitar.sound.pluck(midi, 延遲秒數, 力度, 弦, 軟)    撥弦。給了弦，那條弦上還在響的音會被這個音接掉（一條弦一次只響一個音）。
 *                                                    「軟」是起音柔一點（滑音很短的起點用）
 *   Guitar.sound.slur(midi, 延遲, 弦, 'h'|'p'|'/', 力度) 搥弦、勾弦、滑音的目標音，不重撥：
 *                                                    搥勾是左手把弦敲響或勾響（起音軟、跟前一個音緊緊接著），
 *                                                    滑音是前一個音的後半段平順地滑到目標的音高，再接上起音軟的目標音。那條弦已經沒在響就當成一般撥弦
 *   Guitar.sound.slideIn(midi 起點, midi 目的地, 延遲, 幾秒滑到, 力度, 弦)  滑進去：只撥一次，音高從起點馬上滑到目的地、停在那裡
 *   Guitar.sound.harm(midi, 延遲, 力度, 弦)            泛音：比較純、像鐘、響得比較久。midi 給泛音實際的音高（可以不是整數）
 *   Guitar.sound.tap(midi, 延遲, 力度, 弦)             點弦：跟搥弦一樣起音軟，但那條弦前面沒有音也照樣響
 *   Guitar.sound.slideOut(弦, 延遲, 往上嗎)            滑出：那條弦正在響的音往下（或往上）滑走，邊滑邊消失
 *   Guitar.sound.ringing(弦, 延遲)                    那條弦到時候還在響嗎（連音用：還在響就不重撥）
 *   Guitar.sound.thud(midi, 延遲, 弦)                 悶音。給了弦，也會止住那條弦
 *   Guitar.sound.knock(延遲)                          擊板：手敲在琴身上的一聲。不會止住弦，正在響的音照樣響
 *   Guitar.sound.tick(延遲, 是否重拍)                  節拍器
 *   Guitar.sound.hush()                              所有還在響、或已經排好還沒響的聲音很快淡掉（按停止時用）
 *   Guitar.sound.now()                               聲音的時鐘（秒）
 *   Guitar.sound.clock(T)                            接下來的呼叫，「延遲」改成從時間 T 算起（不是從現在）。排一格的音之前設、排完用 clock(null) 還原。
 *                                                    這樣同一格的音一定排在同一個時間；各自讀現在的時間再加延遲的話，中間被打斷就會差幾毫秒
 *   Guitar.sound.lag()                               排在時間 T 的音，實際從喇叭出來是 T + lag()（秒）。畫面要跟聽到的聲音對齊就用 now() - lag()
 *   Guitar.sound.prepare([midi, …])                  先把這些音高的弦聲算好（開始播之前用，第一個和弦才不會因為邊算邊排而晚到）
 *   Guitar.sound.ready()                             回傳 Promise<能不能播>。要播一串音之前先等它，不然手機上第一個音會沒聲音
 *
 * 音色用 Karplus-Strong（模擬一條弦來回振動、慢慢變弱）：每個音高第一次用到時先算好一段幾秒長的聲音存起來，之後直接播。
 * 每個音會一直響到自然消失，或同一條弦彈了下一個音、打了悶音、按了停止為止，所以音和音之間是連著的。
 */
(function () {
  'use strict';

  var OPEN = [64, 59, 55, 50, 45, 40];                 /* 第 1 弦到第 6 弦的空弦音 */
  function midi(s, f) { return OPEN[s] + f; }
  function hz(m) { return 440 * Math.pow(2, (m - 69) / 12); }

  /* ---------- 聲音 ---------- */
  var ctx = null, master = null;
  var voices = [null, null, null, null, null, null];  /* 每條弦現在響著（或已經排好要響）的那個音 */
  var live = [];                                     /* 所有還沒結束的聲音，按停止時一起淡掉 */
  var bufs = {};                                     /* 算好的弦聲。key 是音高，後面加音色：s 是搥勾點弦用的軟起音，h 是泛音 */

  function quiet(p) { if (p && p.catch) p.catch(function () {}); }
  function build() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC(); bufs = {}; hiss = null; voices = [null, null, null, null, null, null]; live = [];
    master = ctx.createGain(); master.gain.value = LOUD;
    /* 琴身：低頻共鳴多一點、太亮的高頻收一點 */
    var body = ctx.createBiquadFilter(); body.type = 'peaking'; body.frequency.value = 110; body.Q.value = 1.1; body.gain.value = 3;
    var air = ctx.createBiquadFilter(); air.type = 'highshelf'; air.frequency.value = 5000; air.gain.value = -4;
    /* 很多弦一起響的時候不要破音：最後一關把超過的尖峰圓滑地壓平（軟削波），小於 CLIP 的聲音完全不動。
       不要換成壓縮器（DynamicsCompressor）：壓縮器是聽到大聲就把「整體」音量拉低、過一下再放開，
       悶音、擊板、刷弦這種又短又大聲的音一來，還在響的弦就跟著凹一下，聽起來像背景裡有東西跟著節奏在敲 */
    var mix = ctx.createGain(), pre = ctx.createGain(), clip = ctx.createWaveShaper(), n = 4097, curve = new Float32Array(n), top = 0.92, R = 2;
    for (var i = 0; i < n; i++) {             /* 曲線橫軸是輸入 −R 到 R；CLIP 以下是直線，以上用 tanh 慢慢貼近 top */
      var x = (i / (n - 1) * 2 - 1) * R, a = Math.abs(x);
      curve[i] = (a <= CLIP ? a : CLIP + (top - CLIP) * Math.tanh((a - CLIP) / (top - CLIP))) * (x < 0 ? -1 : 1);
    }
    pre.gain.value = 1 / R; clip.curve = curve; clip.oversample = '2x';
    master.connect(body); body.connect(air); air.connect(mix); mix.connect(pre); pre.connect(clip); clip.connect(ctx.destination);
    /* 一點點房間的殘響，音和音之間不會乾乾地斷開 */
    var rev = ctx.createConvolver(), wet = ctx.createGain(); rev.buffer = room(); wet.gain.value = 0.16;
    air.connect(rev); rev.connect(wet); wet.connect(mix);
    return true;
  }
  /* 整體音量，和開始壓平尖峰的高度（1 是滿）。各種聲音的大小是配好的：一個撥弦的尖峰大約 0.1（乘 LOUD 之前），
     一個悶音跟它差不多，擊板大約一倍半。要調大小聲改 LOUD，不要個別去放大某一種聲音 */
  var LOUD = 2.2, CLIP = 0.6;
  /* 殘響：兩聲道、1.4 秒、越後面越悶的雜訊 */
  function room() {
    var sr = ctx.sampleRate, len = Math.floor(sr * 1.4), b = ctx.createBuffer(2, len, sr);
    for (var ch = 0; ch < 2; ch++) {
      var d = b.getChannelData(ch), seed = ch ? 7919 : 104729, lp = 0;
      for (var i = 0; i < len; i++) {
        var t = i / sr; seed = (seed * 16807) % 2147483647;
        lp += (seed / 1073741823.5 - 1 - lp) * (0.75 - 0.5 * t / 1.4);
        d[i] = lp * Math.exp(-t * 4.2) * Math.min(1, i / (sr * 0.012));
      }
    }
    return b;
  }
  function audio() {
    if (!ctx && !build()) return null;
    if (ctx.state !== 'running' && ctx.state !== 'closed') quiet(ctx.resume());
    return ctx;
  }
  /* 聲音真的開始跑了才算好。手機上第一次按的時候 AudioContext 還在暫停，resume 要等一下才生效；
     在那之前排進去的音會被吃掉（第一個音沒聲音），所以要播一串音之前先等這個。
     iPhone 被別的 App、來電打斷之後，有時候怎麼叫都叫不醒：等 1.5 秒還不行就丟掉，回傳 false，
     下一次按的時候會重新建一個（要在使用者按下去的那一刻建，手機才肯讓它出聲） */
  function ready() {
    if (!audio()) return Promise.resolve(false);
    if (ctx.state === 'running') return Promise.resolve(true);
    var c = ctx;
    return new Promise(function (done) {
      var over = false;
      function end(ok) { if (!over) { over = true; done(ok); } }
      function stuck() {
        if (over) return;
        if (c === ctx) { try { quiet(c.close()); } catch (e) {} ctx = null; }
        end(false);
      }
      Promise.resolve(c.resume()).then(function () { end(true); }, stuck);
      setTimeout(function () { if (c.state !== 'running') stuck(); }, 1500);
    });
  }
  /* 從背景回來時叫醒一次（被打斷時 iPhone 會停在 interrupted） */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && ctx && ctx.state !== 'running' && ctx.state !== 'closed') quiet(ctx.resume());
  });
  /* 單獨點一個音時：聲音已經在跑就直接發聲，還沒就等好了再發 */
  function later(fn) {
    if (!audio()) return;
    if (ctx.state === 'running') fn(); else ready().then(function (ok) { if (ok && ctx) fn(); });
  }

  /* ---------- 弦聲（Karplus-Strong） ----------
     一段雜訊在「一個週期長」的迴路裡一直繞，每繞一圈經過一次低通、變弱一點，就會變成越來越圓、越來越小聲的弦聲。
     迴路總長 = 延遲 N 個樣本 + 低通的 S 個樣本 + 全通濾波器的 d 個樣本，剛好等於一個週期，音才會準 */
  var SR = 32000;                                                   /* 吉他用不到更高的頻率，省記憶體 */
  function decay(m) { return 7 * Math.pow(2, -(m - 40) / 28); }     /* 降 60 dB 要幾秒：第 6 弦空弦 7 秒，越高越短 */
  function strand(m, tone) {                          /* tone：''（撥弦）、's'（軟起音）、'h'（泛音） */
    tone = tone === true ? 's' : tone || '';
    var key = m + tone, soft = tone === 's';
    if (bufs[key]) return bufs[key];
    var f = hz(m), t60 = decay(m) * (tone === 'h' ? 1.6 : 1), len = Math.floor(SR * (Math.min(4.5, t60 * 0.9) + 0.1));
    var b = ctx.createBuffer(1, len, SR), out = b.getChannelData(0), i;
    /* 每繞一圈基音要剩 g 倍，t60 秒後才會剛好降 60 dB。低通（S = 0.5 時是兩點平均）本身也會吃掉一點基音：
       吃得比 g 少就用 rho 補足；高音吃得太多就把 S 調小（高頻衰減慢一點），不然高音一下就沒了 */
    var w = 2 * Math.PI * f / SR, g = Math.pow(0.001, 1 / (t60 * f)), x = (1 - g * g) / (2 * (1 - Math.cos(w)));
    var S = x < 0.25 ? (1 - Math.sqrt(1 - 4 * x)) / 2 : 0.5;
    var H = Math.sqrt(1 - 2 * S * (1 - S) * (1 - Math.cos(w))), rho = Math.min(1, g / H);
    var p = SR / f, N = Math.floor(p - S - 0.1), d = p - S - N, C = (1 - d) / (1 + d);
    /* 激發：一個週期長的波形，放進迴路當作弦剛被撥開的樣子。第 k 個泛音的大小照「在離琴橋 1/7 的地方撥」算：
       sin(kπ/7) / k^1.5（軟起音用 k^2.2，比較悶；泛音用 k^3，幾乎只剩基音，所以聽起來純），相位隨機。不用純雜訊，因為雜訊的基音大小每個音高都不一樣，旋律會忽大忽小；
       這樣算每個音高的基音都一樣大 */
    var dl = new Float32Array(N), K = Math.floor(N / 2), pw = tone === 'h' ? 3 : soft ? 2.2 : 1.5, amp = [], ph = [], seed = Math.floor(m * 977) + (tone === 'h' ? 61 : soft ? 31 : 1), j;
    for (j = 1; j <= K; j++) { seed = (seed * 16807) % 2147483647; amp[j] = Math.sin(j * Math.PI / 7) / Math.pow(j, pw) / Math.sin(Math.PI / 7); ph[j] = seed / 2147483647 * 2 * Math.PI; }
    for (i = 0; i < N; i++) { var e = 0; for (j = 1; j <= K; j++) e += amp[j] * Math.sin(2 * Math.PI * j * i / N + ph[j]); dl[i] = e; }
    /* 繞迴路。最後 0.25 秒淡出，避免聲音檔結束的地方喀一聲 */
    var k = 0, prev = 0, ax = 0, ay = 0, fade = Math.floor(SR * 0.25);
    for (i = 0; i < len; i++) {
      var v = dl[k], l = (1 - S) * v + S * prev, y = C * l + ax - C * ay;
      prev = v; ax = l; ay = y; dl[k] = y * rho; if (++k === N) k = 0;
      out[i] = i > len - fade ? v * (len - i) / fade : v;
    }
    /* 起音：開頭一小段從 0 升上來（撥弦 2 毫秒，泛音 4 毫秒，軟起音 12 毫秒）。做在聲音檔裡，不要用音量的排程做，原因見 voice() */
    var rise = Math.floor(SR * (soft ? 0.012 : tone === 'h' ? 0.004 : 0.002));
    for (i = 0; i < rise; i++) out[i] *= i / rise;
    bufs[key] = b;
    return b;
  }

  /* ---------- 每條弦的音 ---------- */
  function track(src, g, end, s) {
    var v = { src: src, g: g, end: end, s: s, cut: null };
    live.push(v);
    src.onended = function () { var i = live.indexOf(v); if (i >= 0) live.splice(i, 1); if (s != null && voices[s] === v) voices[s] = null; };
    return v;
  }
  /* 讓一個聲音從 t 開始淡掉（tc 越小停得越快）。還沒開始響的，直接不讓它響 */
  function damp(v, t, tc) {
    if (v.cut !== null && v.cut <= t) return;
    v.cut = t; v.end = Math.min(v.end, t + tc * 4);
    if (v.at >= t) {
      try { v.g.gain.cancelScheduledValues(0); v.g.gain.value = 0; } catch (e) {}
      try { v.src.stop(t); } catch (e2) {}
      return;
    }
    v.g.gain.cancelScheduledValues(t); v.g.gain.setTargetAtTime(0, t, tc);
    try { v.src.stop(t + tc * 8); } catch (e3) {}
  }
  function free(s, t, tc) { if (s == null) return; var v = voices[s]; voices[s] = null; if (v) damp(v, t, tc); }
  function voice(m, t, vel, s, tone) {
    tone = tone === true ? 's' : tone || '';
    var b = strand(m, tone), src = ctx.createBufferSource(), g = ctx.createGain();
    /* 音量「直接設成」這個音的大小（gain.value），不要排 setValueAtTime／ramp 讓它從 0 升上來，起音做在聲音檔裡。
       原因：聲音還在播的時候去幫音量排新的變化（同一條弦被接掉時的淡出），瀏覽器偶爾會有一個取樣點（有的瀏覽器是一小段）
       不照排程、改用 gain.value 播出來。gain.value 沒設過就是 1，比正常的音量大十幾倍，聽起來就是跟著旋律出現的「叩」一聲。
       設成正常的音量之後，就算漏出來也是對的值 */
    g.gain.value = 0.08 * (vel == null ? 0.75 : vel);
    src.buffer = b;
    src.connect(g); g.connect(master); src.start(t);
    var v = track(src, g, t + b.duration, s);
    v.m = m; v.rate = 1; v.at = t;
    if (s != null) voices[s] = v;
    return v;
  }
  /* 幾秒後的時間（有 clock(T) 就從 T 算起），而且至少在 10 毫秒以後：排在「現在」的話，等聲音那邊真的處理到，時間已經過了 */
  var base = null;
  function clock(T) { base = T == null ? null : T; }
  function when(delay) { var soon = ctx.currentTime + 0.01; return Math.max(soon, (base === null ? ctx.currentTime : base) + (delay || 0)); }
  function pluckAt(t, m, vel, s, soft) { free(s, t, 0.012); voice(m, t, vel, s, !!soft); }
  function pluck(m, delay, vel, s, soft) { later(function () { pluckAt(when(delay), m, vel, s, soft); }); }
  function harm(m, delay, vel, s) { later(function () { var t = when(delay); free(s, t, 0.012); voice(m, t, vel, s, 'h'); }); }
  function tap(m, delay, vel, s) { later(function () { var t = when(delay); free(s, t, 0.008); voice(m, t, (vel == null ? 0.75 : vel) * 0.75, s, 's'); }); }
  function slideOut(s, delay, up) {
    later(function () {
      var t = when(delay), v = voices[s];
      if (!ringingAt(s, t)) return;
      /* 往上滑四格、往下滑五格，一格一格走（一格 45 毫秒），同時很快變小聲 */
      var n = up ? 4 : 5, i;
      for (i = 1; i <= n; i++) v.src.playbackRate.setValueAtTime(v.rate * Math.pow(2, (up ? i : -i) / 12), t + i * 0.045);
      voices[s] = null; damp(v, t + 0.05, 0.06);
    });
  }
  /* 滑進去：只撥一次，音高從 m0 幾乎馬上開始滑，secs 秒後到 m1，然後停在 m1。聽起來是一個音，不是兩個。
     用的是 m1 的弦聲，開頭放慢（往下滑就是放快）到 m0 的音高，再平順地回到正常的速度。
     音量：滑的時候小聲（IN_LOW 成），最後三成的時間才升上來，到目的地剛好是全部（一般力道的 IN_GAIN 倍）——主角是目的地，滑只是帶過。
     想讓滑的聲音更小就調小 IN_LOW，想讓目的地更大聲就調大 IN_GAIN */
  var IN_LOW = 0.25, IN_GAIN = 1.1;
  function slideIn(m0, m1, delay, secs, vel, s) {
    later(function () {
      var t = when(delay); free(s, t, 0.012);
      var v = voice(m1, t, (vel == null ? 0.75 : vel) * IN_GAIN, s, false), r0 = hz(m0) / hz(m1), hold = Math.min(0.03, secs * 0.2), full = v.g.gain.value;
      v.src.playbackRate.setValueAtTime(r0, t);
      v.src.playbackRate.setValueAtTime(r0, t + hold);
      v.src.playbackRate.exponentialRampToValueAtTime(1, t + secs);
      /* 這裡的音量變化是在聲音開始之前就排好的，而且 gain.value 留在「到了之後」的大小，
         所以之後這個音被接掉時就算漏出 gain.value 也是對的值（原因見 voice()） */
      v.g.gain.setValueAtTime(full * IN_LOW, t);
      v.g.gain.setValueAtTime(full * IN_LOW, t + secs * 0.7);
      v.g.gain.linearRampToValueAtTime(full, t + secs);
    });
  }
  function ringingAt(s, t) { var v = voices[s]; return !!v && v.cut === null && v.end > t + 0.05; }
  function ringing(s, delay) { return !!ctx && ringingAt(s, (base === null ? ctx.currentTime : base) + (delay || 0)); }
  /* 滑音：GLIDE 是滑過去那一段最長幾秒（實際是起點那個音長度的一半，不超過這個數字）。
     起點太短、來不及滑的時候，改成目標音開頭偏 SCOOP 個半音、在 SCOOP_T 秒內滑進準確的音高 */
  var GLIDE = 0.12, SCOOP = 0.7, SCOOP_T = 0.04;
  function slur(m, delay, s, kind, vel) {
    later(function () {
      var now = ctx.currentTime, t = when(delay), v = voices[s];
      vel = vel == null ? 0.75 : vel;
      if (!ringingAt(s, t)) { pluckAt(t, m, vel, s); return; }
      if (kind === '/') {
        /* 滑音：前一個音（起點）在後半段「平順地」滑到目標的音高，剛好在目標音的時間到；到了就換成一個起音軟的新音，
           兩個音高一樣，所以接得起來。起點要多輕是 index.html 的 sound() 決定的（很快就滑走的起點只是帶過，彈得輕）。
           試過三種都不好，不要改回去：
           一、只把舊的音拉到新的音高、目標音不另外發聲 → 目標音沒有自己的聲音，起點按久了再滑會小到幾乎聽不見；
           二、舊的音一格一格跳過去 → 有階梯感，聽起來「咕溜」一聲，很突兀；
           三、完全不滑、只讓目標音開頭偏一點 → 聽不出是滑音 */
        var r = v.rate * hz(m) / hz(v.m), from = Math.max(now + 0.005, t - Math.min(GLIDE, (t - v.at) * 0.5));
        if (from < t - 0.012) {
          v.src.playbackRate.setValueAtTime(v.rate, from);
          v.src.playbackRate.exponentialRampToValueAtTime(r, t);
          free(s, t, 0.014);
          voice(m, t, vel * 0.9, s, true);
        } else {
          free(s, t, 0.012);
          var nv = voice(m, t, vel * 0.9, s, true), up = hz(m) > hz(v.m);
          nv.src.playbackRate.setValueAtTime(Math.pow(2, (up ? -SCOOP : SCOOP) / 12), t);
          nv.src.playbackRate.linearRampToValueAtTime(1, t + SCOOP_T);
        }
        return;
      }
      /* 搥弦、勾弦：新的音起音軟、小聲一點，前一個音很快讓位 */
      free(s, t, 0.008);
      voice(m, t, vel * (kind === 'p' ? 0.7 : 0.62), s, true);
    });
  }
  /* 撥一下就停的聲音（悶音、節拍器）也要記著，按停止時才停得掉 */
  function blip(o, head, g, t, len) { head.connect(g); g.connect(master); o.start(t); o.stop(t + len); track(o, g, t + len, null).at = t; }
  /* 短聲音用的音量節點：gain.value 先設成 0 再排變化（原因同 voice()：漏出來的時候是 0，不是 1） */
  function hushed() { var g = ctx.createGain(); g.gain.value = 0; return g; }
  /* 悶音：很短、很悶的一下，順便止住那條弦 */
  function thud(m, delay, s) {
    later(function () {
      var t = when(delay), o = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = hushed();
      free(s, t, 0.006);
      o.type = 'triangle'; o.frequency.value = hz(m);
      lp.type = 'lowpass'; lp.frequency.value = 500;
      /* 音量跟一個撥弦差不多。刷弦悶音是好幾條弦一起，太大聲的話會蓋過其他聲音 */
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.11, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      o.connect(lp); blip(o, lp, g, t, 0.1);
    });
  }
  /* 擊板：琴身的共鳴（一低一高兩個很快掉下去的音）加上手碰到面板那一下很短的雜訊 */
  var hiss = null;
  function noise() {
    if (hiss) return hiss;
    var len = Math.floor(ctx.sampleRate * 0.08), d, seed = 4649;
    hiss = ctx.createBuffer(1, len, ctx.sampleRate); d = hiss.getChannelData(0);
    for (var i = 0; i < len; i++) { seed = (seed * 16807) % 2147483647; d[i] = seed / 1073741823.5 - 1; }
    return hiss;
  }
  function knock(delay) {
    later(function () {
      var t = when(delay);
      /* [開始的頻率, 結束的頻率, 音量, 消失的快慢（秒，越小越快）, 波形]：低的是琴身的「咚」，高的是面板的「叩」 */
      [[105, 85, 0.1, 0.035, 'sine'], [270, 215, 0.13, 0.02, 'triangle']].forEach(function (b) {
        var o = ctx.createOscillator(), g = hushed();
        o.type = b[4]; o.frequency.setValueAtTime(b[0], t); o.frequency.exponentialRampToValueAtTime(b[1], t + b[3] * 3);
        g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(b[2], t + 0.002); g.gain.setTargetAtTime(0, t + 0.002, b[3]);
        blip(o, o, g, t, b[3] * 8);
      });
      /* 手碰到面板那一下：很短的雜訊 */
      var n = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g2 = hushed();
      n.buffer = noise(); bp.type = 'bandpass'; bp.frequency.value = 2500; bp.Q.value = 0.7;
      g2.gain.setValueAtTime(0, t); g2.gain.linearRampToValueAtTime(0.33, t + 0.001); g2.gain.setTargetAtTime(0, t + 0.001, 0.01);
      n.connect(bp); blip(n, bp, g2, t, 0.075);
    });
  }
  function tick(delay, accent) {
    later(function () {
      var t = when(delay) + 0.005, o = ctx.createOscillator(), g = hushed();
      o.frequency.value = accent ? 1320 : 880;
      g.gain.setValueAtTime(accent ? 0.2 : 0.11, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
      blip(o, o, g, t, 0.06);
    });
  }
  function hush() {
    if (!ctx) return;
    var t = ctx.currentTime;
    live.slice().forEach(function (v) { damp(v, t, 0.05); });
    voices = [null, null, null, null, null, null];
  }
  function now() { return ctx ? ctx.currentTime : 0; }
  /* 聲音排在時鐘上的某個時間，真的從喇叭出來還要再晚一點：裝置的輸出延遲（手機喇叭幾十毫秒，藍牙耳機可以到 0.2 秒以上）。
     瀏覽器有的直接給（outputLatency），有的要從 getOutputTimestamp 推：
     它說「performanceTime 那一刻，喇叭正在放時鐘上 contextTime 的聲音」，跟現在的時鐘一比就知道晚多少 */
  function lag() {
    if (!ctx) return 0;
    var l = 0;
    if (ctx.outputLatency > 0) l = ctx.outputLatency;
    else if (ctx.getOutputTimestamp) {
      try { var ts = ctx.getOutputTimestamp(); if (ts && ts.performanceTime > 0) l = ctx.currentTime - (ts.contextTime + (performance.now() - ts.performanceTime) / 1000); } catch (e) {}
    }
    if (!(l > 0)) l = ctx.baseLatency > 0 ? ctx.baseLatency : 0;
    return Math.min(0.6, l);
  }
  function prepare(list) { if (ctx) list.forEach(function (m) { strand(m, false); }); }

  window.Guitar = { midi: midi, sound: { pluck: pluck, slur: slur, slideIn: slideIn, harm: harm, tap: tap, slideOut: slideOut, ringing: ringing, thud: thud, knock: knock, tick: tick, hush: hush, now: now, clock: clock, lag: lag, prepare: prepare, ready: ready } };
})();
