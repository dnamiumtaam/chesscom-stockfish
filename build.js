'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const header = fs.readFileSync(path.join(root, 'src/header.txt'), 'utf8');
const chess = fs.readFileSync(path.join(root, 'src/vendor/chess-0.10.3.min.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');

// Also copy the engine assets into the extension.
const engineDir = path.join(root, 'extension/engine');
fs.mkdirSync(engineDir, { recursive: true });
fs.copyFileSync(path.join(root, 'src/vendor/stockfish-19-lite-single.js'), path.join(engineDir, 'stockfish-19-lite-single.js'));
fs.copyFileSync(path.join(root, 'src/vendor/stockfish-19-lite-single.wasm'), path.join(engineDir, 'stockfish-19-lite-single.wasm'));

// 1) Standalone userscript (engine fetched from CDN).
const userscript = header + '\n' + chess + '\n' + app;
fs.writeFileSync(path.join(root, 'chesscom-stockfish.user.js'), userscript);

// 2) Chrome MV3 extension content script (engine bundled).
const content = '/* Chess.com · Stockfish 19 — bundled content script */\n' + chess + '\n' + app;
fs.writeFileSync(path.join(root, 'extension/content.js'), content);

console.log('userscript:', (userscript.length / 1024).toFixed(1), 'KiB');
console.log('extension content:', (content.length / 1024).toFixed(1), 'KiB');
