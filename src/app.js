/* __CHESSJS__ */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  //  Single-instance guard
  // ---------------------------------------------------------------------------
  if (window.__CCSF_LOADED__) return;
  window.__CCSF_LOADED__ = true;
  if (document.documentElement.hasAttribute('data-ccsf')) return;
  document.documentElement.setAttribute('data-ccsf', '1');

  // ---------------------------------------------------------------------------
  //  Config
  // ---------------------------------------------------------------------------
  var VERSION = '2.0.0';
  var STORE_KEY = 'ccsf.settings.v2';
  var IS_EXTENSION = !!(typeof chrome !== 'undefined' && chrome.runtime &&
                      typeof chrome.runtime.getURL === 'function' && /^https?:/.test(location.protocol));
  var ENGINE_FILES_EXT = {
    js: 'engine/stockfish-19-lite-single.js',
    wasm: 'engine/stockfish-19-lite-single.wasm'
  };
  var ENGINE_SOURCES_REMOTE = [
    {
      label: 'Stockfish 19 lite (unpkg)',
      js: 'https://unpkg.com/stockfish@19.0.0/bin/stockfish-19-lite-single.js',
      wasm: 'https://unpkg.com/stockfish@19.0.0/bin/stockfish-19-lite-single.wasm'
    },
    {
      label: 'Stockfish 16 (jsDelivr)',
      js: 'https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/stockfish-nnue-16-single.js',
      wasm: 'https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/stockfish-nnue-16-single.wasm'
    }
  ];
  var LINE_COLORS = ['#22c55e', '#f59e0b', '#60a5fa'];
  var START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  var BOARD_SELECTORS = [
    'wc-chess-board', 'chess-board', '#board-single', '.board-layout-chessboard',
    '.board-board', '#board-play-computer', '#board-vs-personalities', '.board', '#board'
  ];
  var DEFAULTS = {
    enabled: true,
    depth: 14,
    multipv: 1,
    arrows: true,
    panelHidden: false
  };

  // ---------------------------------------------------------------------------
  //  Helpers
  // ---------------------------------------------------------------------------
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

  function sideOf(v) {
    if (v === 1 || v === '1' || v === 'w' || v === 'white' || v === 'WHITE') return 'w';
    if (v === 2 || v === '2' || v === 'b' || v === 'black' || v === 'BLACK') return 'b';
    return null;
  }

  function readStore(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        var v = GM_getValue(key);
        if (v !== undefined && v !== null) return v;
      }
    } catch (_) {}
    try {
      var raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return fallback;
  }

  function writeStore(key, value) {
    try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (_) {}
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
  }

  function loadSettings() {
    var saved = readStore(STORE_KEY, null);
    var out = {};
    for (var k in DEFAULTS) out[k] = DEFAULTS[k];
    if (saved && typeof saved === 'object') {
      for (var key in DEFAULTS) {
        if (saved[key] === undefined) continue;
        if (typeof DEFAULTS[key] === typeof saved[key] || typeof DEFAULTS[key] === 'number') out[key] = saved[key];
      }
    }
    out.depth = clamp(parseInt(out.depth, 10) || DEFAULTS.depth, 6, 20);
    out.multipv = clamp(parseInt(out.multipv, 10) || 1, 1, 3);
    return out;
  }

  var S = loadSettings();
  function persist() { writeStore(STORE_KEY, S); }

  // ---------------------------------------------------------------------------
  //  Engine transport
  // ---------------------------------------------------------------------------
  function fetchBytes(url, isExtensionUrl) {
    return new Promise(function (resolve, reject) {
      function fail(err) { reject(err instanceof Error ? err : new Error(String(err))); }
      if (isExtensionUrl) {
        fetch(url).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.arrayBuffer();
        }).then(resolve).catch(fail);
        return;
      }
      if (typeof GM_xmlhttpRequest === 'function') {
        try {
          GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            responseType: 'arraybuffer',
            timeout: 30000,
            onload: function (res) {
              if (res.status >= 200 && res.status < 300 && res.response) resolve(res.response);
              else fail(new Error('HTTP ' + res.status));
            },
            onerror: function () { fail(new Error('network error')); },
            ontimeout: function () { fail(new Error('timeout')); }
          });
          return;
        } catch (e) { fail(e); return; }
      }
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 30000);
      fetch(url, { credentials: 'omit', signal: ctrl ? ctrl.signal : undefined })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.arrayBuffer();
        })
        .then(function (buf) { clearTimeout(timer); resolve(buf); })
        .catch(function (err) { clearTimeout(timer); fail(err); });
    });
  }

  function Engine(onStatus) {
    this.worker = null;
    this.ready = false;
    this.failed = false;
    this.searching = false;
    this.stopPending = false;
    this.latest = null;
    this.current = null;
    this.multiPV = 1;
    this.onStatus = onStatus || function () {};
    this.onUpdate = null;
    this.onDone = null;
    this.errors = [];
    this.watchdog = null;
    this._readyResolve = null;
  }

  Engine.prototype.boot = function () {
    var self = this;
    if (IS_EXTENSION) {
      self.onStatus('Đang tải engine…');
      try {
        chrome.runtime.sendMessage({ type: 'ccsf-get-engine' }, function (res) {
          var lastErr = null;
          try { lastErr = chrome.runtime.lastError; } catch (_) {}
          if (lastErr || !res || !res.ok) {
            var reason = (res && res.error) || (lastErr && lastErr.message) || 'không có phản hồi';
            self.failed = true;
            self.errors.push('extension: ' + reason);
            self.onStatus('Không đọc được engine: ' + reason);
            return;
          }
          try {
            var bin = atob(res.wasmB64);
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            self.launch(res.js, bytes.buffer, 'Engine nội bộ');
          } catch (e) {
            self.failed = true;
            self.errors.push('extension: ' + e.message);
            self.onStatus('Không khởi tạo được engine: ' + e.message);
          }
        });
      } catch (e) {
        self.failed = true;
        self.errors.push('extension: ' + e.message);
        self.onStatus('Không gửi được yêu cầu engine: ' + e.message);
      }
      return;
    }

    var attempt = 0;
    var tryNext = function () {
      if (attempt >= ENGINE_SOURCES_REMOTE.length) {
        self.failed = true;
        self.onStatus('Không tải được Stockfish. ' + (self.errors[self.errors.length - 1] || ''));
        return;
      }
      var src = ENGINE_SOURCES_REMOTE[attempt++];
      self.onStatus('Đang tải ' + src.label + '…');
      Promise.all([fetchBytes(src.js), fetchBytes(src.wasm)]).then(function (bufs) {
        self.launch(new TextDecoder('utf-8').decode(new Uint8Array(bufs[0])), bufs[1], src.label, tryNext);
      }).catch(function (err) {
        self.errors.push(src.label + ': ' + (err && err.message || err));
        self.onStatus(src.label + ' lỗi. Thử nguồn khác…');
        tryNext();
      });
    };
    tryNext();
  };

  Engine.prototype.launch = function (jsText, wasmBuffer, label, onFatal) {
    var self = this;
    var worker;
    try {
      var wasmUrl = URL.createObjectURL(new Blob([wasmBuffer], { type: 'application/wasm' }));
      var jsUrl = URL.createObjectURL(new Blob([jsText], { type: 'text/javascript' }));
      // The single-threaded Stockfish.js builds read the wasm URL from the
      // worker location hash; ",worker" selects the dedicated-worker entry.
      worker = new Worker(jsUrl + '#' + encodeURIComponent(wasmUrl) + ',worker');
    } catch (e) {
      self.errors.push(label + ': worker: ' + e.message);
      if (onFatal) { self.onStatus('Trình duyệt chặn Web Worker (' + e.message + '). Thử nguồn khác…'); onFatal(); }
      else { self.failed = true; self.onStatus('Trình duyệt chặn Web Worker: ' + e.message); }
      return;
    }
    self.worker = worker;
    var readyTimer = setTimeout(function () {
      if (self.ready) return;
      try { worker.terminate(); } catch (_) {}
      self.worker = null;
      self.errors.push(label + ': timeout');
      if (onFatal) { self.onStatus(label + ' không phản hồi. Thử nguồn khác…'); onFatal(); }
      else { self.failed = true; self.onStatus('Engine không phản hồi (timeout).'); }
    }, 30000);

    worker.onmessage = function (ev) {
      self.handle(ev.data, function () { clearTimeout(readyTimer); });
    };
    worker.onerror = function (ev) {
      clearTimeout(readyTimer);
      if (self.ready) { self.onStatus('Engine gặp lỗi. Tải lại trang để khởi động lại.'); return; }
      try { worker.terminate(); } catch (_) {}
      self.worker = null;
      var msg = (ev && ev.message) || 'worker error';
      self.errors.push(label + ': ' + msg);
      if (onFatal) { self.onStatus(label + ' lỗi (' + msg + '). Thử nguồn khác…'); onFatal(); }
      else { self.failed = true; self.onStatus('Engine lỗi: ' + msg); }
    };
    self._readyResolve = function () {
      if (self.ready) return;
      clearTimeout(readyTimer);
      self.ready = true;
      self.failed = false;
      self.onStatus('Sẵn sàng');
      if (self.latest) self.startJob();
    };
    worker.postMessage('uci');
  };

  Engine.prototype.post = function (cmd) {
    try { if (this.worker) this.worker.postMessage(cmd); } catch (_) {}
  };

  Engine.prototype.handle = function (line, markReady) {
    if (typeof line !== 'string') return;
    if (line === 'uciok') {
      this.post('setoption name Hash value 64');
      this.post('setoption name MultiPV value ' + this.multiPV);
      this.post('isready');
      return;
    }
    if (line === 'readyok') {
      if (this._readyResolve) { var r = this._readyResolve; this._readyResolve = null; if (markReady) markReady(); r(); }
      return;
    }
    if (line.indexOf('info ') === 0 && line.indexOf(' depth ') !== -1) {
      this.info(line);
      return;
    }
    if (line.indexOf('bestmove') === 0) this.finish();
  };

  Engine.prototype.info = function (line) {
    if (!this.current) return;
    var parts = line.split(/\s+/);
    var depth = 0, multipv = 1, scoreCp = null, scoreMate = null, nodes = 0, nps = 0, time = 0;
    var pvStart = -1;
    for (var i = 1; i < parts.length; i++) {
      switch (parts[i]) {
        case 'depth': depth = parseInt(parts[++i], 10) || depth; break;
        case 'multipv': multipv = parseInt(parts[++i], 10) || 1; break;
        case 'nodes': nodes = parseInt(parts[++i], 10) || 0; break;
        case 'nps': nps = parseInt(parts[++i], 10) || 0; break;
        case 'time': time = parseInt(parts[++i], 10) || 0; break;
        case 'score':
          var kind = parts[++i];
          var val = parseInt(parts[++i], 10) || 0;
          if (kind === 'cp') scoreCp = val;
          else if (kind === 'mate') scoreMate = val;
          break;
        case 'pv':
          pvStart = i + 1;
          i = parts.length;
          break;
      }
    }
    if (!depth) return;
    if (!this.current.lines) this.current.lines = {};
    var prev = this.current.lines[multipv];
    if (prev && prev.depth > depth) return;
    var pv = pvStart > 0 ? parts.slice(pvStart) : [];
    this.current.lines[multipv] = {
      depth: depth, multipv: multipv, cp: scoreCp, mate: scoreMate,
      pv: pv, nodes: nodes, nps: nps, time: time
    };
    this.current.maxDepth = Math.max(this.current.maxDepth || 0, depth);
    var list = [];
    for (var key in this.current.lines) list.push(this.current.lines[key]);
    list.sort(function (a, b) { return a.multipv - b.multipv; });
    if (this.onUpdate) {
      this.onUpdate({
        fen: this.current.fen,
        turn: this.current.turn,
        lines: list,
        depth: this.current.maxDepth || depth,
        nodes: nodes,
        nps: nps,
        time: time
      });
    }
  };

  Engine.prototype.finish = function () {
    var wasSearching = this.searching;
    this.searching = false;
    this.stopPending = false;
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (!wasSearching) return;
    var latest = this.latest;
    var cur = this.current;
    if (!latest) { if (this.onDone) this.onDone(); return; }
    var changed = !cur || latest.fen !== cur.fen || latest.multipv !== this.multiPV || latest.depth !== cur.depth;
    if (changed) this.startJob();
    else if (this.onDone) this.onDone();
  };

  Engine.prototype.startJob = function () {
    if (!this.ready || !this.latest) return;
    var job = this.latest;
    this.current = { fen: job.fen, turn: job.turn, depth: job.depth, multipv: job.multipv, lines: {}, maxDepth: 0 };
    this.searching = true;
    this.stopPending = false;
    if (job.multipv !== this.multiPV) {
      this.multiPV = job.multipv;
      this.post('setoption name MultiPV value ' + job.multipv);
    }
    this.post('position fen ' + job.fen);
    this.post('go depth ' + job.depth);
    if (this.watchdog) clearTimeout(this.watchdog);
    var self = this;
    var cap = job.depth >= 16 ? 9000 : 7000;
    this.watchdog = setTimeout(function () {
      if (self.searching) self.post('stop');
    }, cap);
  };

  Engine.prototype.analyze = function (fen, cfg) {
    this.latest = { fen: fen, turn: fen.split(' ')[1], depth: cfg.depth, multipv: cfg.multipv };
    if (!this.ready) return;
    if (this.searching) {
      if (!this.stopPending) { this.stopPending = true; this.post('stop'); }
    } else {
      this.startJob();
    }
  };

  Engine.prototype.stop = function () {
    this.latest = null;
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (this.searching) this.post('stop');
    this.current = null;
  };

  // ---------------------------------------------------------------------------
  //  Board reading (DOM; works in isolated content-script world)
  // ---------------------------------------------------------------------------
  function getBoard() {
    for (var i = 0; i < BOARD_SELECTORS.length; i++) {
      var b = document.querySelector(BOARD_SELECTORS[i]);
      if (b) return b;
    }
    return null;
  }

  function boardRoot(board) {
    try {
      if (board.shadowRoot && board.shadowRoot.querySelectorAll('.piece').length > 0) return board.shadowRoot;
    } catch (_) {}
    return board;
  }

  var PIECE_CLASS = {
    wp: 'P', wr: 'R', wn: 'N', wb: 'B', wq: 'Q', wk: 'K',
    bp: 'p', br: 'r', bn: 'n', bb: 'b', bq: 'q', bk: 'k'
  };

  function parsePieceElement(el) {
    var cls = el.classList;
    if (!cls) return null;
    if (cls.contains('ghost') || cls.contains('dragging')) return null;
    for (var i = 0; i < cls.length; i++) {
      var code = PIECE_CLASS[cls[i]];
      if (code) return { code: code, color: code === code.toUpperCase() ? 'w' : 'b' };
    }
    return null;
  }

  function parseSquareClass(el) {
    var cls = el.classList;
    if (!cls) return null;
    for (var i = 0; i < cls.length; i++) {
      var m = /^square-(\d)(\d)$/.exec(cls[i]);
      if (m) return { file: +m[1] - 1, rank: +m[2] - 1 };
    }
    return null;
  }

  function isDraggingPiecePresent(board) {
    try {
      var root = boardRoot(board);
      if (board.querySelector('.piece.dragging, .piece.ghost, .dragging, .ui-draggable-dragging')) return true;
      if (root !== board && root.querySelector('.piece.dragging, .piece.ghost, .dragging, .ui-draggable-dragging')) return true;
    } catch (_) {}
    return false;
  }

  // --- Castling / en-passant / move-counter tracking -------------------------
  var track = {
    lastPlacement: null,
    initialised: false,
    castling: { wK: true, wQ: true, bK: true, bQ: true },
    ep: '-',
    plies: 0,
    lastUrl: ''
  };

  function parseGrid(placement) {
    var grid = [];
    var rows = placement.split('/');
    for (var r = 0; r < 8; r++) {
      var row = [];
      var str = rows[r] || '';
      for (var i = 0; i < str.length; i++) {
        var ch = str[i];
        if (/\d/.test(ch)) { for (var k = 0; k < +ch; k++) row.push(''); }
        else row.push(ch);
      }
      while (row.length < 8) row.push('');
      grid.push(row);
    }
    return grid;
  }

  function resetTrack() {
    track.lastPlacement = null;
    track.initialised = false;
    track.castling = { wK: true, wQ: true, bK: true, bQ: true };
    track.ep = '-';
    track.plies = 0;
  }

  function detectEp(prevGrid, curGrid) {
    try {
      for (var f = 0; f < 8; f++) {
        // white pawn: rank 2 (row 6) -> rank 4 (row 4)
        if (prevGrid[6][f] === 'P' && curGrid[4][f] === 'P' && !curGrid[6][f] && !prevGrid[4][f]) {
          return String.fromCharCode(97 + f) + '3';
        }
        // black pawn: rank 7 (row 1) -> rank 5 (row 3)
        if (prevGrid[1][f] === 'p' && curGrid[3][f] === 'p' && !curGrid[1][f] && !prevGrid[3][f]) {
          return String.fromCharCode(97 + f) + '6';
        }
      }
    } catch (_) {}
    return '-';
  }

  function updateTrack(placement, grid) {
    var prevPlacement = track.lastPlacement;
    if (placement === prevPlacement) return;

    if (!prevPlacement) {
      // First position seen in this page: initialise from what is on the board.
      track.initialised = true;
      track.castling = {
        wK: grid[7][4] === 'K' && grid[7][7] === 'R',
        wQ: grid[7][4] === 'K' && grid[7][0] === 'R',
        bK: grid[0][4] === 'k' && grid[0][7] === 'r',
        bQ: grid[0][4] === 'k' && grid[0][0] === 'r'
      };
      if (placement === START_PLACEMENT) {
        track.castling = { wK: true, wQ: true, bK: true, bQ: true };
        track.plies = 0;
      }
      track.ep = '-';
    } else {
      var prevGrid = parseGrid(prevPlacement);
      if (placement === START_PLACEMENT && prevPlacement !== START_PLACEMENT) {
        // new game / analysis reset
        track.castling = { wK: true, wQ: true, bK: true, bQ: true };
        track.plies = 0;
        track.ep = '-';
      } else {
        track.plies++;
        track.ep = detectEp(prevGrid, grid);
        if (grid[7][4] !== 'K') { track.castling.wK = false; track.castling.wQ = false; }
        if (grid[7][7] !== 'R') track.castling.wK = false;
        if (grid[7][0] !== 'R') track.castling.wQ = false;
        if (grid[0][4] !== 'k') { track.castling.bK = false; track.castling.bQ = false; }
        if (grid[0][7] !== 'r') track.castling.bK = false;
        if (grid[0][0] !== 'r') track.castling.bQ = false;
      }
    }
    track.lastPlacement = placement;
  }

  // --- Turn detection --------------------------------------------------------
  function visibleClockTurn() {
    var w = document.querySelector('.clock-white.running, .clock-component.white.running, .clock-component.clock-white.running, .clock-white.clock-player-turn');
    var b = document.querySelector('.clock-black.running, .clock-component.black.running, .clock-component.clock-black.running, .clock-black.clock-player-turn');
    if (w && !b) return 'w';
    if (b && !w) return 'b';
    if (w && b) { /* both (premove edge) — fall through */ }
    try {
      var els = document.querySelectorAll('.clock-player-turn');
      for (var i = 0; i < els.length; i++) {
        var s = (els[i].className || '');
        if (/\bwhite\b/.test(s)) return 'w';
        if (/\bblack\b/.test(s)) return 'b';
      }
    } catch (_) {}
    return null;
  }

  function lastMoveHighlightTurn(board, root) {
    try {
      var scope = root || board;
      var marks = scope.querySelectorAll('.highlight, [data-test-element="highlight"], [class*="highlight"]');
      for (var i = marks.length - 1; i >= 0; i--) {
        var el = marks[i];
        if (!el.classList) continue;
        var sq = null;
        for (var j = 0; j < el.classList.length; j++) {
          var m = /^square-(\d)(\d)$/.exec(el.classList[j]);
          if (m) { sq = m[1] + m[2]; break; }
        }
        if (!sq) continue;
        var pc = scope.querySelector('.piece.square-' + sq) || board.querySelector('.piece.square-' + sq);
        if (!pc) continue;
        var parsed = parsePieceElement(pc);
        if (parsed) return parsed.color === 'w' ? 'b' : 'w';
      }
    } catch (_) {}
    return null;
  }

  function moveListTurn() {
    try {
      var nodes = document.querySelectorAll('.move-list-component .node, vertical-move-list .node, wc-move-list .node, .play-controller-moves .node, .move-list .move-node');
      if (nodes.length) {
        var maxPly = -1;
        for (var i = 0; i < nodes.length; i++) {
          var attr = nodes[i].getAttribute && nodes[i].getAttribute('data-ply');
          if (attr && /^\d+$/.test(attr)) maxPly = Math.max(maxPly, +attr);
        }
        if (maxPly >= 0) return maxPly % 2 === 0 ? 'w' : 'b';
        return nodes.length % 2 === 0 ? 'w' : 'b';
      }
      var plies = document.querySelectorAll('[data-ply]');
      if (plies.length) {
        var max = -1;
        for (var j = 0; j < plies.length; j++) max = Math.max(max, +plies[j].getAttribute('data-ply') || 0);
        return max % 2 === 0 ? 'w' : 'b';
      }
    } catch (_) {}
    return null;
  }

  function detectTurn(board, root) {
    var t = visibleClockTurn();
    if (t) return t;
    t = lastMoveHighlightTurn(board, root);
    if (t) return t;
    t = moveListTurn();
    if (t) return t;
    return 'w';
  }

  function isGameOverUi() {
    try {
      var sel = '.game-over-dialog-component, .modal-game-over-component, .game-over-modal-component, [data-cy="game-over-modal"], .game-over-buttons-component';
      var els = document.querySelectorAll(sel);
      for (var i = 0; i < els.length; i++) {
        var r = els[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
    } catch (_) {}
    return false;
  }

  function placementFromDom(board) {
    var root = boardRoot(board);
    if (isDraggingPiecePresent(board)) return null;
    var pieces = root.querySelectorAll('.piece');
    if (!pieces.length) return null;
    var grid = [];
    for (var r = 0; r < 8; r++) { grid.push([]); for (var f = 0; f < 8; f++) grid[r].push(''); }
    var kingW = false, kingB = false, conflict = false;

    for (var i = 0; i < pieces.length; i++) {
      var el = pieces[i];
      var pc = parsePieceElement(el);
      if (!pc) continue;
      var sq = parseSquareClass(el);
      if (!sq) continue;
      if (sq.file < 0 || sq.file > 7 || sq.rank < 0 || sq.rank > 7) continue;
      // square-xy: x = file (1..8), y = rank (1..8)
      var row = 8 - (sq.rank + 1);
      var col = sq.file;
      var existing = grid[row][col];
      if (existing && existing !== pc.code) { conflict = true; break; }
      grid[row][col] = pc.code;
      if (pc.code === 'K') kingW = true;
      if (pc.code === 'k') kingB = true;
    }
    if (conflict || !kingW || !kingB) return null;

    var placement = '';
    for (var rank = 0; rank < 8; rank++) {
      var empty = 0;
      for (var file = 0; file < 8; file++) {
        var c = grid[rank][file];
        if (!c) { empty++; continue; }
        if (empty) { placement += empty; empty = 0; }
        placement += c;
      }
      if (empty) placement += empty;
      if (rank < 7) placement += '/';
    }
    if (placement.split('/').length !== 8) return null;
    return { placement: placement, grid: grid };
  }

  function readFen(board) {
    if (!board) return null;
    try {
      var href = location.href;
      if (track.lastUrl && track.lastUrl !== href) resetTrack();
      track.lastUrl = href;
    } catch (_) {}

    var parsed = placementFromDom(board);
    if (!parsed) return null;
    updateTrack(parsed.placement, parsed.grid);

    var root = boardRoot(board);
    var turn = detectTurn(board, root);

    var c = track.castling;
    var rights = (c.wK ? 'K' : '') + (c.wQ ? 'Q' : '') + (c.bK ? 'k' : '') + (c.bQ ? 'q' : '');
    if (!rights) rights = '-';
    var fullmove = Math.floor(track.plies / 2) + 1;
    return parsed.placement + ' ' + turn + ' ' + rights + ' ' + track.ep + ' 0 ' + fullmove;
  }

  // ---------------------------------------------------------------------------
  //  SAN conversion + eval formatting
  // ---------------------------------------------------------------------------
  function lineToSan(fen, pv, limit) {
    if (typeof Chess !== 'function' || !pv || !pv.length) return null;
    try {
      var c = new Chess(fen);
      var out = [];
      for (var i = 0; i < pv.length && out.length < limit; i++) {
        var u = pv[i];
        var move = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
        if (!move) return null;
        out.push(move.san);
        if (c.game_over && c.game_over()) break;
      }
      return out;
    } catch (_) { return null; }
  }

  function evalToWhite(score, turn) {
    if (!score) return null;
    var sign = turn === 'b' ? -1 : 1;
    if (score.mate !== null && score.mate !== undefined) return { mate: sign * score.mate };
    if (score.cp !== null && score.cp !== undefined) return { cp: sign * score.cp };
    return null;
  }

  function evalLabel(ev) {
    if (!ev) return '–';
    if (ev.mate !== undefined && ev.mate !== null) {
      return ev.mate === 0 ? '#' : (ev.mate > 0 ? 'M' + ev.mate : '-M' + Math.abs(ev.mate));
    }
    var pawns = ev.cp / 100;
    return (pawns >= 0 ? '+' : '') + pawns.toFixed(2);
  }

  function barPercent(ev) {
    if (!ev) return 50;
    if (ev.mate !== undefined && ev.mate !== null) return ev.mate > 0 ? 100 : 0;
    var cp = clamp(ev.cp, -1200, 1200);
    return 100 / (1 + Math.exp(-cp / 250));
  }

  // ---------------------------------------------------------------------------
  //  Arrow overlay
  // ---------------------------------------------------------------------------
  var overlay = null;
  var currentLines = [];

  function ensureOverlay() {
    if (overlay) return overlay;
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'ccsf-arrow-svg';
    svg.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483000;overflow:visible;';
    svg.innerHTML = '<defs>' + LINE_COLORS.map(function (c, i) {
      return '<marker id="ccsf-head-' + i + '" markerWidth="4" markerHeight="4" refX="3.1" refY="2" orient="auto">' +
        '<path d="M0,0 L0,4 L4,2 z" fill="' + c + '"/></marker>';
    }).join('') + '</defs>';
    document.body.appendChild(svg);
    overlay = svg;
    return svg;
  }

  function isBoardFlipped(board) {
    try {
      if (board.classList.contains('flipped')) return true;
      if (board.getAttribute('flipped') === 'true' || board.hasAttribute('flipped')) return true;
      var shell = board.closest('.board-layout-main, .board-layout-chessboard, .board-container');
      if (shell && shell.classList.contains('flipped')) return true;
    } catch (_) {}
    return false;
  }

  function boardRect() {
    var b = getBoard();
    return b ? b.getBoundingClientRect() : null;
  }

  function syncOverlay() {
    if (!overlay) return;
    var r = boardRect();
    if (!r || r.width < 40) { overlay.style.width = '0px'; overlay.style.height = '0px'; return; }
    overlay.style.left = r.left + 'px';
    overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';
    overlay.setAttribute('viewBox', '0 0 ' + r.width + ' ' + r.height);
  }

  function squarePoint(sq, flip, r) {
    var file = sq.charCodeAt(0) - 97;
    var rank = +sq[1] - 1;
    var col = flip ? 7 - file : file;
    var row = flip ? rank : 7 - rank;
    var cellW = r.width / 8;
    var cellH = r.height / 8;
    return { x: (col + 0.5) * cellW, y: (row + 0.5) * cellH, cell: Math.min(cellW, cellH) };
  }

  function clearArrows() {
    if (!overlay) return;
    var paths = overlay.querySelectorAll('.ccsf-arrow');
    for (var i = 0; i < paths.length; i++) paths[i].remove();
  }

  function drawArrows(lines, fen) {
    if (!S.arrows) { clearArrows(); return; }
    var svg = ensureOverlay();
    var r = boardRect();
    if (!r) return;
    syncOverlay();
    clearArrows();
    var flip = isBoardFlipped(getBoard());
    for (var i = 0; i < lines.length && i < 3; i++) {
      var line = lines[i];
      if (!line || !line.pv || !line.pv.length) continue;
      var u = line.pv[0];
      if (!/^[a-h][1-8][a-h][1-8]/.test(u)) continue;
      var from = squarePoint(u.slice(0, 2), flip, r);
      var to = squarePoint(u.slice(2, 4), flip, r);
      var dx = to.x - from.x, dy = to.y - from.y;
      var len = Math.sqrt(dx * dx + dy * dy) || 1;
      var width = Math.max(from.cell * 0.11, 4);
      var shorten = width * 2.2;
      var ex = to.x - (dx / len) * shorten;
      var ey = to.y - (dy / len) * shorten;
      var ln = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      ln.setAttribute('class', 'ccsf-arrow');
      ln.setAttribute('x1', from.x.toFixed(1));
      ln.setAttribute('y1', from.y.toFixed(1));
      ln.setAttribute('x2', ex.toFixed(1));
      ln.setAttribute('y2', ey.toFixed(1));
      ln.setAttribute('stroke', LINE_COLORS[i % LINE_COLORS.length]);
      ln.setAttribute('stroke-width', width.toFixed(1));
      ln.setAttribute('stroke-linecap', 'round');
      ln.setAttribute('marker-end', 'url(#ccsf-head-' + (i % LINE_COLORS.length) + ')');
      ln.setAttribute('opacity', i === 0 ? '0.95' : '0.62');
      svg.appendChild(ln);
    }
  }

  // ---------------------------------------------------------------------------
  //  UI
  // ---------------------------------------------------------------------------
  var ui = null;

  function buildUi() {
    var host = document.createElement('div');
    host.id = 'ccsf-host';
    host.style.cssText = 'position:fixed;inset:0;width:0;height:0;z-index:2147483001;';
    var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    shadow.innerHTML = [
      '<style>',
      ':host{all:initial;}',
      '.wrap{position:fixed;left:0;top:0;width:300px;max-width:calc(100vw - 12px);',
      'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial;',
      'font-size:12.5px;line-height:1.35;color:#e7ecf3;}',
      '.panel{background:rgba(13,17,23,.95);border:1px solid rgba(255,255,255,.10);border-radius:14px;',
      'box-shadow:0 18px 50px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.35);overflow:hidden;',
      'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);}',
      '.head{display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:pointer;user-select:none;}',
      '.dot{width:8px;height:8px;border-radius:50%;background:#22c55e;box-shadow:0 0 8px rgba(34,197,94,.8);flex:none;}',
      '.dot.wait{background:#f59e0b;box-shadow:0 0 8px rgba(245,158,11,.8);}',
      '.dot.err{background:#ef4444;box-shadow:0 0 8px rgba(239,68,68,.8);}',
      '.title{font-weight:650;letter-spacing:.2px;font-size:13px;white-space:nowrap;}',
      '.sub{color:#8b97a8;font-size:11px;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.chev{color:#8b97a8;font-size:15px;padding:2px 6px;border-radius:6px;}',
      '.chev:hover{background:rgba(255,255,255,.08);color:#c9d4e3;}',
      '.body{padding:0 12px 10px;}',
      '.panel.min .body{display:none;}',
      '.evalrow{display:flex;align-items:baseline;gap:10px;margin-top:4px;}',
      '.eval{font:600 26px/1.1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#f4f7fb;letter-spacing:-.5px;}',
      '.eval.pos{color:#86efac;} .eval.neg{color:#fca5a5;}',
      '.turn{color:#94a3b8;font-size:11px;flex:1;text-align:right;}',
      '.bar{height:5px;border-radius:3px;background:#1f2937;margin:8px 0 7px;overflow:hidden;}',
      '.barfill{height:100%;width:50%;border-radius:3px;background:linear-gradient(90deg,#64748b,#e2e8f0);transition:width .18s ease;}',
      '.lines{display:flex;flex-direction:column;gap:3px;min-height:20px;max-height:96px;overflow:auto;padding-right:2px;}',
      '.line{display:flex;gap:7px;align-items:baseline;color:#cbd5e1;}',
      '.badge{width:6px;height:6px;border-radius:50%;flex:none;transform:translateY(4px);}',
      '.san{font:500 12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#e2e8f0;',
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;}',
      '.lev{font:500 11.5px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#93a3b8;flex:none;}',
      '.empty{color:#748196;font-size:11.5px;}',
      '.controls{border-top:1px solid rgba(255,255,255,.07);margin-top:9px;padding-top:8px;display:flex;flex-direction:column;gap:7px;}',
      '.row{display:flex;align-items:center;gap:8px;color:#9aa8bb;font-size:11.5px;}',
      '.row label{display:flex;align-items:center;gap:5px;white-space:nowrap;}',
      '.row input[type=range]{flex:1;min-width:0;accent-color:#22c55e;height:22px;touch-action:none;}',
      '.row select{background:#111827;color:#dbe3ee;border:1px solid rgba(255,255,255,.12);border-radius:6px;padding:3px 5px;font-size:11.5px;outline:none;}',
      '.row input[type=checkbox]{accent-color:#22c55e;margin:0;width:16px;height:16px;}',
      '.num{color:#dbe3ee;font:600 11.5px ui-monospace,Menlo,monospace;width:16px;text-align:right;}',
      '.spacer{flex:1;}',
      '.foot{display:flex;align-items:center;gap:8px;margin-top:8px;}',
      '.status{color:#7d8b9f;font-size:11px;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.btn{background:rgba(34,197,94,.14);border:1px solid rgba(34,197,94,.35);color:#86efac;',
      'font:650 11px/1 ui-sans-serif,system-ui;padding:7px 9px;border-radius:7px;cursor:pointer;white-space:nowrap;}',
      '.btn:hover{background:rgba(34,197,94,.22);}',
      '.btn:active{transform:translateY(1px);}',
      '.errb{color:#fca5a5;} .ok{color:#86efac;}',
      '</style>',
      '<div class="wrap">',
      '<div class="panel">',
      '<div class="head" title="Stockfish · chess.com (Alt+S ẩn/hiện, Alt+A phân tích lại)">',
      '<span class="dot"></span><span class="title">Stockfish 19</span><span class="sub">chess.com · ' + VERSION + '</span><span class="chev">▾</span>',
      '</div>',
      '<div class="body">',
      '<div class="evalrow"><span class="eval">–</span><span class="turn">lượt: –</span></div>',
      '<div class="bar"><div class="barfill"></div></div>',
      '<div class="lines"><div class="empty">Chưa có phân tích.</div></div>',
      '<div class="controls">',
      '<div class="row"><label>Độ sâu</label><input class="depth" type="range" min="6" max="20" step="1"><span class="num depthn">14</span></div>',
      '<div class="row"><label><input class="arrows" type="checkbox"> Mũi tên</label><label><input class="enable" type="checkbox"> Phân tích</label><span class="spacer"></span><label>Số biến</label><select class="multipv"><option>1</option><option>2</option><option>3</option></select></div>',
      '<div class="foot"><span class="status">…</span><button class="btn refresh">Phân tích</button></div>',
      '</div>',
      '</div>',
      '</div>',
      '</div>'
    ].join('');
    document.body.appendChild(host);

    var q = function (sel) { return shadow.querySelector(sel); };
    ui = {
      host: host, shadow: shadow, panel: q('.panel'), wrap: q('.wrap'),
      dot: q('.dot'), chev: q('.chev'), eval: q('.eval'), turn: q('.turn'),
      bar: q('.barfill'), lines: q('.lines'), depth: q('.depth'), depthN: q('.depthn'),
      multipv: q('.multipv'), arrows: q('.arrows'), enable: q('.enable'),
      status: q('.status'), refresh: q('.refresh')
    };

    ui.depth.value = S.depth;
    ui.depthN.textContent = S.depth;
    ui.multipv.value = String(S.multipv);
    ui.arrows.checked = S.arrows;
    ui.enable.checked = S.enabled;
    if (S.panelHidden) { ui.panel.classList.add('min'); ui.chev.textContent = '▸'; }

    q('.head').addEventListener('click', function () {
      var min = ui.panel.classList.toggle('min');
      ui.chev.textContent = min ? '▸' : '▾';
      S.panelHidden = min;
      persist();
      syncOverlay();
      positionPanel();
    });

    ui.depth.addEventListener('input', function () {
      S.depth = clamp(parseInt(ui.depth.value, 10) || 14, 6, 20);
      ui.depthN.textContent = S.depth;
      persist();
    });
    ui.depth.addEventListener('change', function () { reanalyze(); });
    ui.multipv.addEventListener('change', function () {
      S.multipv = clamp(parseInt(ui.multipv.value, 10) || 1, 1, 3);
      persist();
      reanalyze();
    });
    ui.arrows.addEventListener('change', function () {
      S.arrows = !!ui.arrows.checked;
      persist();
      if (!S.arrows) clearArrows();
      else if (currentLines.length) drawArrows(currentLines, lastFen);
    });
    ui.enable.addEventListener('change', function () {
      S.enabled = !!ui.enable.checked;
      persist();
      if (!S.enabled) {
        engine.stop();
        clearArrows();
        currentLines = [];
        lastFen = null;
        setStatus('Đã tắt phân tích');
        setEval(null);
        ui.lines.innerHTML = '<div class="empty">Đã tắt.</div>';
        setDot('off');
      } else {
        lastFen = null;
        setDot('wait');
        tick();
      }
    });
    ui.refresh.addEventListener('click', function () { forceRefresh(); });
    ui.host.style.display = 'none';

    if (typeof ResizeObserver === 'function') {
      try { new ResizeObserver(positionPanel).observe(ui.panel); } catch (_) {}
    }
    return ui;
  }

  function positionPanel() {
    if (!ui || !ui.wrap) return;
    var vv = window.visualViewport;
    var vw = vv ? vv.width : window.innerWidth;
    var vh = vv ? vv.height : window.innerHeight;
    var ox = vv ? vv.offsetLeft : 0;
    var oy = vv ? vv.offsetTop : 0;
    var width = Math.min(300, Math.max(200, vw - 16));
    ui.wrap.style.width = width + 'px';
    var h = ui.panel ? ui.panel.getBoundingClientRect().height : 220;
    if (!h || h < 30) h = 220;
    var left = ox + vw - width - 8;
    var top = oy + vh - h - 8;
    if (left < ox + 4) left = ox + 4;
    if (top < oy + 4) top = oy + 4;
    ui.wrap.style.left = left + 'px';
    ui.wrap.style.top = top + 'px';
  }

  function setStatus(text, cls) {
    if (!ui) return;
    ui.status.textContent = text;
    ui.status.title = text;
    ui.status.className = 'status' + (cls ? ' ' + cls : '');
  }

  function setDot(state) {
    if (!ui) return;
    ui.dot.className = 'dot' + (state === 'wait' ? ' wait' : state === 'err' ? ' err' : '');
  }

  function setEval(ev, turn) {
    if (!ui) return;
    ui.eval.textContent = evalLabel(ev);
    ui.eval.className = 'eval' + (ev && ((ev.cp !== undefined && ev.cp > 0) || (ev.mate !== undefined && ev.mate > 0)) ? ' pos' :
      ev && ((ev.cp !== undefined && ev.cp < 0) || (ev.mate !== undefined && ev.mate < 0)) ? ' neg' : '');
    ui.turn.textContent = 'lượt: ' + (turn === 'b' ? 'Đen' : 'Trắng');
    ui.bar.style.width = barPercent(ev).toFixed(1) + '%';
  }

  function renderLines(lines, fen) {
    if (!ui) return;
    if (!lines || !lines.length) {
      ui.lines.innerHTML = '<div class="empty">Đang tính…</div>';
      return;
    }
    var turn = fen.split(' ')[1];
    var frag = document.createDocumentFragment();
    for (var i = 0; i < lines.length && i < 3; i++) {
      var ln = lines[i];
      var san = lineToSan(fen, ln.pv, 10);
      if (!san) san = ln.pv ? ln.pv.slice(0, 8) : [];
      var text = san.join(' ');
      if (!text) continue;
      var ev = evalToWhite({ cp: ln.cp, mate: ln.mate }, turn);
      var row = document.createElement('div');
      row.className = 'line';
      var badge = document.createElement('span');
      badge.className = 'badge';
      badge.style.background = LINE_COLORS[i % LINE_COLORS.length];
      var sanEl = document.createElement('span');
      sanEl.className = 'san';
      sanEl.textContent = (i === 0 ? '★ ' : '') + text;
      var lev = document.createElement('span');
      lev.className = 'lev';
      lev.textContent = evalLabel(ev);
      row.appendChild(badge);
      row.appendChild(sanEl);
      row.appendChild(lev);
      frag.appendChild(row);
    }
    ui.lines.innerHTML = '';
    if (!frag.childNodes.length) {
      ui.lines.innerHTML = '<div class="empty">Đang tính…</div>';
      return;
    }
    ui.lines.appendChild(frag);
  }

  function updateStats(r) {
    var bits = [];
    if (r.depth) bits.push('d' + r.depth);
    if (r.nodes) bits.push((r.nodes >= 1e6 ? (r.nodes / 1e6).toFixed(1) + 'M' : Math.round(r.nodes / 1e3) + 'k') + ' nút');
    if (r.nps) bits.push(Math.round(r.nps / 1e3) + 'k n/s');
    setStatus(bits.join(' · ') || 'Đang tính…', ' ok');
  }

  // ---------------------------------------------------------------------------
  //  Analysis loop
  // ---------------------------------------------------------------------------
  var lastFen = null;
  var lastResult = null;
  var engine = null;

  function applyResult(r) {
    lastResult = r;
    var turn = r.turn;
    var top = r.lines && r.lines[0];
    var ev = top ? evalToWhite({ cp: top.cp, mate: top.mate }, turn) : null;
    setEval(ev, turn);
    currentLines = r.lines || [];
    renderLines(currentLines, r.fen);
    updateStats(r);
    if (S.arrows) drawArrows(currentLines, r.fen);
    setDot('ok');
  }

  function requestAnalyse(fen) {
    if (!engine || !engine.ready || !fen) return;
    setDot('wait');
    setStatus('Đang tính…');
    engine.analyze(fen, { depth: S.depth, multipv: S.multipv });
  }

  function forceRefresh() {
    if (!S.enabled) return;
    var board = getBoard();
    if (!board) return;
    var fen = readFen(board);
    if (!fen) return;
    lastFen = fen;
    requestAnalyse(fen);
  }

  function reanalyze() {
    if (!S.enabled) return;
    if (!lastFen) { tick(); return; }
    if (!engine || !engine.ready) return;
    requestAnalyse(lastFen);
  }

  function tick() {
    if (!ui) return;
    var board = getBoard();
    if (!board) {
      ui.host.style.display = 'none';
      clearArrows();
      return;
    }
    ui.host.style.display = '';
    positionPanel();
    syncOverlay();
    if (!S.enabled) return;

    if (isGameOverUi()) {
      setStatus('Ván đã kết thúc');
      return;
    }

    var fen = readFen(board);
    if (!fen) {
      if (ui.status.textContent.indexOf('Đang tải') === -1 && ui.status.textContent.indexOf('Đang tính') === -1 &&
          ui.status.textContent.indexOf('Không') === -1 && ui.status.textContent.indexOf('lỗi') === -1) {
        setStatus('Chờ bàn cờ…');
      }
      clearArrows();
      return;
    }

    if (fen === lastFen) return;
    lastFen = fen;
    if (!engine || !engine.ready) {
      if (!engine || !engine.failed) setStatus('Đang tải engine…');
      return;
    }
    requestAnalyse(fen);
  }

  // ---------------------------------------------------------------------------
  //  Boot
  // ---------------------------------------------------------------------------
  function boot() {
    if (!document.body) return;
    buildUi();
    engine = new Engine(function (text) {
      var isErr = /không|lỗi|thất bại|chặn|timeout/i.test(text);
      setStatus(text, isErr ? 'errb' : '');
      if (isErr) setDot('err');
      if (/Sẵn sàng/.test(text)) {
        setDot('ok');
        var board = getBoard();
        if (board) {
          var fen = readFen(board);
          if (fen) { lastFen = fen; requestAnalyse(fen); }
        }
      }
    });
    engine.onUpdate = applyResult;
    engine.onDone = function () {};
    engine.boot();

    setInterval(tick, 280);
    window.addEventListener('resize', function () { positionPanel(); syncOverlay(); });
    window.addEventListener('scroll', function () { positionPanel(); syncOverlay(); }, true);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', function () { positionPanel(); });
      window.visualViewport.addEventListener('scroll', function () { positionPanel(); });
    }
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) tick();
      else if (engine && engine.searching) engine.stop();
    });

    window.addEventListener('keydown', function (e) {
      if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        ui.panel.classList.toggle('min');
        ui.chev.textContent = ui.panel.classList.contains('min') ? '▸' : '▾';
        S.panelHidden = ui.panel.classList.contains('min');
        persist();
        positionPanel();
        syncOverlay();
      }
      if (e.altKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        forceRefresh();
      }
    }, true);

    tick();
  }

  function safeBoot() {
    try { boot(); }
    catch (err) {
      try { document.documentElement.setAttribute('data-ccsf-error', String(err && err.stack || err)); } catch (_) {}
      try { console.error('[ccsf] boot error', err); } catch (_) {}
    }
  }
  var booted = false;
  function startOnce() { if (booted) return; booted = true; safeBoot(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startOnce, { once: true });
    // safety net in case we were injected right at the boundary
    setTimeout(startOnce, 800);
    window.addEventListener('load', startOnce, { once: true });
  } else {
    startOnce();
  }
})();
