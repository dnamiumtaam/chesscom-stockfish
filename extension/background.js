'use strict';

// The content script cannot fetch chrome-extension:// resources while chess.com's
// CSP restricts connect-src, so the service worker reads the bundled engine and
// hands it over as text + base64 wasm.
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || msg.type !== 'ccsf-get-engine') return;
  var jsUrl = chrome.runtime.getURL('engine/stockfish-19-lite-single.js');
  var wasmUrl = chrome.runtime.getURL('engine/stockfish-19-lite-single.wasm');
  Promise.all([
    fetch(jsUrl).then(function (r) { if (!r.ok) throw new Error('js HTTP ' + r.status); return r.text(); }),
    fetch(wasmUrl).then(function (r) { if (!r.ok) throw new Error('wasm HTTP ' + r.status); return r.arrayBuffer(); })
  ]).then(function (bufs) {
    var bytes = new Uint8Array(bufs[1]);
    var binary = '';
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    sendResponse({ ok: true, js: bufs[0], wasmB64: btoa(binary) });
  }).catch(function (err) {
    sendResponse({ ok: false, error: String(err && err.message || err) });
  });
  return true;
});
