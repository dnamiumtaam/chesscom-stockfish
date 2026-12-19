'use strict';
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const ext = path.resolve(__dirname, '../extension');
const profile = '/tmp/ccsf-profile-' + Date.now();
const ART = '/tmp/ccsf-e2e';
fs.mkdirSync(ART, { recursive: true });

function mockHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mock chess.com</title>
<style>
  html,body{margin:0;padding:0;background:#262421;font-family:sans-serif;color:#eee}
  #wrap{margin:10px auto;width:min(94vw,420px)}
  wc-chess-board{position:relative;display:block;width:100%;aspect-ratio:1/1;background:#b58863;
    background-image:linear-gradient(45deg,#7a5533 25%,transparent 25%,transparent 75%,#7a5533 75%),linear-gradient(45deg,#7a5533 25%,transparent 25%,transparent 75%,#7a5533 75%);
    background-size:25% 25%;background-position:0 0,12.5% 12.5%}
  .piece{position:absolute;width:12.5%;height:12.5%;display:flex;align-items:center;justify-content:center;font-size:min(8vw,40px);line-height:1;user-select:none}
  .wp,.wn,.wb,.wr,.wq,.wk{color:#fff;text-shadow:0 0 2px #000}
  .bp,.bn,.bb,.br,.bq,.bk{color:#111}
  .clock{display:inline-block;padding:4px 8px;margin:4px;border:1px solid #555;border-radius:4px}
  .clock.running{background:#2e7d32}
</style></head><body>
<div id="wrap"><wc-chess-board id="board"></wc-chess-board></div>
<div id="clocks"><span id="cw" class="clock clock-component clock-white running">1:00</span><span id="cb" class="clock clock-component clock-black">1:00</span></div>
<script>
  var GLYPH = {p:'\\u265F',n:'\\u265E',b:'\\u265D',r:'\\u265C',q:'\\u265B',k:'\\u265A'};
  window.__state = { placement: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', turn: 'w' };
  window.__render = function () {
    var board = document.getElementById('board');
    board.querySelectorAll('.piece').forEach(function (e) { e.remove(); });
    var rows = window.__state.placement.split('/');
    rows.forEach(function (row, ri) {
      var file = 0;
      for (var i = 0; i < row.length; i++) {
        var ch = row[i];
        if (/\\d/.test(ch)) { file += +ch; continue; }
        var el = document.createElement('div');
        var color = ch === ch.toUpperCase() ? 'w' : 'b';
        el.className = 'piece ' + color + ch.toLowerCase() + ' square-' + (file + 1) + (8 - ri);
        el.style.left = (file * 12.5) + '%';
        el.style.top = (ri * 12.5) + '%';
        el.textContent = GLYPH[ch.toLowerCase()];
        board.appendChild(el);
        file++;
      }
    });
    document.getElementById('cw').className = 'clock clock-component clock-white' + (window.__state.turn === 'w' ? ' running' : '');
    document.getElementById('cb').className = 'clock clock-component clock-black' + (window.__state.turn === 'b' ? ' running' : '');
  };
  window.__render();
</script></body></html>`;
}

(async () => {
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: { width: 412, height: 860 },
    args: [
      '--headless=new', '--no-sandbox',
      '--disable-extensions-except=' + ext,
      '--load-extension=' + ext
    ]
  });
  const page = await ctx.newPage();
  page.on('console', m => { console.log('[console]', m.type(), m.text().slice(0, 200)); });
  page.on('pageerror', e => console.log('[pageerror]', e.message));

  await page.route('https://www.chess.com/**', route => {
    if (route.request().resourceType() === 'document') {
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:" }, body: mockHtml() });
    } else {
      route.continue();
    }
  });
  await page.goto('https://www.chess.com/game/live/123456');
  console.log('url after goto:', page.url(), 'title:', await page.title());

  const host = await page.waitForFunction(() => !!document.getElementById('ccsf-host'), null, { timeout: 15000 }).catch(() => null);
  console.log('host present:', !!host);
  if (!host) { await ctx.close(); process.exit(1); }

  const readState = () => page.evaluate(() => {
    const h = document.getElementById('ccsf-host');
    const sh = h && h.shadowRoot;
    const wrap = sh && sh.querySelector('.wrap');
    const r = wrap ? wrap.getBoundingClientRect() : null;
    return {
      status: sh && sh.querySelector('.status') ? sh.querySelector('.status').textContent : null,
      eval: sh && sh.querySelector('.eval') ? sh.querySelector('.eval').textContent : null,
      turn: sh && sh.querySelector('.turn') ? sh.querySelector('.turn').textContent : null,
      lines: sh && sh.querySelector('.lines') ? sh.querySelector('.lines').innerText : null,
      arrows: Array.from(document.querySelectorAll('#ccsf-arrow-svg .ccsf-arrow')).map(x => ({
        x1: x.getAttribute('x1'), y1: x.getAttribute('y1'), x2: x.getAttribute('x2'), y2: x.getAttribute('y2'), stroke: x.getAttribute('stroke')
      })),
      panel: r ? { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width) } : null,
      viewport: { w: window.visualViewport ? Math.round(window.visualViewport.width) : innerWidth, h: window.visualViewport ? Math.round(window.visualViewport.height) : innerHeight }
    };
  });

  // Wait for engine analysis
  let state = null;
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(400);
    state = await readState();
    if (state && state.arrows && state.arrows.length && /d\d+/.test(state.status || '')) break;
  }
  console.log('ANALYSIS:', JSON.stringify(state, null, 1));
  console.log('RECTS:', await page.evaluate(()=>{const b=document.querySelector('wc-chess-board').getBoundingClientRect(); const sv=document.getElementById('ccsf-arrow-svg'); const l=document.querySelector('#ccsf-arrow-svg .ccsf-arrow'); return {board:{l:b.left,t:b.top,w:b.width,h:b.height}, svg: sv?{l:sv.getBoundingClientRect().left,t:sv.getBoundingClientRect().top,w:sv.getBoundingClientRect().width,h:sv.getBoundingClientRect().height}:null, line: l&&l.outerHTML.slice(0,200)};}));
  await page.screenshot({ path: ART + '/mobile-initial.png' });

  // Make a move: e2-e4, turn -> black
  await page.evaluate(() => {
    window.__state.placement = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR';
    window.__state.turn = 'b';
    window.__render();
  });
  let state2 = null;
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(400);
    state2 = await readState();
    if (state2 && state2.turn && state2.turn.includes('Đen') && /d\d+/.test(state2.status || '')) break;
  }
  console.log('AFTER MOVE:', JSON.stringify({ eval: state2.eval, turn: state2.turn, status: state2.status, lines: state2.lines, arrows: state2.arrows, panel: state2.panel, viewport: state2.viewport }, null, 1));
  await page.screenshot({ path: ART + '/mobile-after-move.png' });

  // Resize to desktop and screenshot
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(800);
  const state3 = await readState();
  console.log('DESKTOP PANEL:', JSON.stringify(state3.panel), 'lines:', state3.lines);
  await page.screenshot({ path: ART + '/desktop.png' });

  await ctx.close();
})();
