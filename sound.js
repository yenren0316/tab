/*
 * 六線譜：發聲（撥弦、悶音、拍點）
 *
 *   Guitar.midi(弦 0–5, 格)                 第 1 弦是 0
 *   Guitar.sound.pluck(midi, 延遲秒數, 力度) / thud(midi, 延遲) / tick(延遲, 是否重拍)
 *   Guitar.sound.ready()                    回傳 Promise。要播一串音之前先等它，不然手機上第一個音會沒聲音
 */
(function () {
  'use strict';

  var OPEN = [64, 59, 55, 50, 45, 40];                 /* 第 1 弦到第 6 弦的空弦音 */
  function midi(s, f) { return OPEN[s] + f; }
  function hz(m) { return 440 * Math.pow(2, (m - 69) / 12); }

  /* ---------- 聲音 ---------- */
  var ctx = null, master = null;
  function newMaster() {
    master = ctx.createGain(); master.gain.value = 0.9;
    var comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
  }
  function audio() {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC(); newMaster();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  /* 聲音真的開始跑了才算好。手機上第一次按的時候 AudioContext 還在暫停，resume 要等一下才生效；
     在那之前排進去的音會被吃掉（第一個音沒聲音），所以要播一串音之前先等這個 */
  function ready() {
    if (!audio()) return Promise.resolve(false);
    if (ctx.state === 'running') return Promise.resolve(true);
    return Promise.resolve(ctx.resume()).then(function () { return true; }, function () { return true; });
  }
  /* 單獨點一個音時也一樣：還沒開始跑就等好了再發聲 */
  function whenRunning(fn, retried) {
    if (!audio()) return false;
    if (ctx.state === 'running' || retried) return true;
    ready().then(fn);
    return false;
  }
  /* 撥弦：三角波加一點鋸齒波，低通濾波器往下掃 */
  function pluck(m, delay, vel, retried) {
    if (!whenRunning(function () { pluck(m, delay, vel, true); }, retried)) return;
    var t = ctx.currentTime + (delay || 0), f = hz(m), peak = 0.26 * (vel || 0.75);
    var o1 = ctx.createOscillator(), o2 = ctx.createOscillator(), g2 = ctx.createGain(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    o1.type = 'triangle'; o1.frequency.value = f;
    o2.type = 'sawtooth'; o2.frequency.value = f; o2.detune.value = 3.5; g2.gain.value = 0.28;
    lp.type = 'lowpass'; lp.Q.value = 1.2;
    lp.frequency.setValueAtTime(Math.min(4200, f * 6.5), t);
    lp.frequency.exponentialRampToValueAtTime(Math.max(380, f * 1.4), t + 0.65);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(peak * 0.42, t + 0.18);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.5);
    o1.connect(lp); o2.connect(g2); g2.connect(lp); lp.connect(g); g.connect(master);
    o1.start(t); o2.start(t); o1.stop(t + 1.55); o2.stop(t + 1.55);
  }
  function click(t, accent) {
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = accent ? 1320 : 880;
    g.gain.setValueAtTime(accent ? 0.2 : 0.11, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.06);
  }
  /* 悶音：很短、很悶的一下 */
  function thud(m, delay, retried) {
    if (!whenRunning(function () { thud(m, delay, true); }, retried)) return;
    var t = ctx.currentTime + (delay || 0), o = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    o.type = 'triangle'; o.frequency.value = hz(m);
    lp.type = 'lowpass'; lp.frequency.value = 500;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.3, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    o.connect(lp); lp.connect(g); g.connect(master); o.start(t); o.stop(t + 0.1);
  }
  function tick(delay, accent, retried) { if (whenRunning(function () { tick(delay, accent, true); }, retried)) click(ctx.currentTime + (delay || 0) + 0.005, accent); }

  window.Guitar = { midi: midi, sound: { pluck: pluck, thud: thud, tick: tick, ready: ready } };
})();
