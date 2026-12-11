// Compiles RNNoise and the Swift audio engine (requires Xcode Command Line Tools).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const build = path.join(root, 'native', 'build');
const src = path.join(root, 'native', 'EargasmEngine.swift');
const bridge = path.join(root, 'native', 'rnnoise-bridge.h');
const out = path.join(build, 'eargasm-engine');
const rnnoiseDir = path.join(root, 'vendor', 'rnnoise');
const rnnoiseLib = path.join(build, 'rnnoise', 'librnnoise.a');
const RNNOISE_SOURCES = ['denoise', 'rnn', 'pitch', 'kiss_fft', 'celt_lpc', 'nnet', 'nnet_default',
  'parse_lpcnet_weights', 'rnnoise_data', 'rnnoise_tables'];

const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const target = `${arch}-apple-macos14.2`;
const mtime = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0);

function buildRnnoise() {
  if (fs.existsSync(rnnoiseLib)) return false;
  console.log('Compilando RNNoise…');
  const objDir = path.dirname(rnnoiseLib);
  fs.mkdirSync(objDir, { recursive: true });
  const objects = RNNOISE_SOURCES.map((name) => {
    const obj = path.join(objDir, `${name}.o`);
    execFileSync('clang', ['-c', '-O3', '-target', target, '-w', '-DRNNOISE_BUILD',
      '-I', path.join(rnnoiseDir, 'include'), '-I', path.join(rnnoiseDir, 'src'),
      '-I', path.join(root, 'native', 'rnnoise-shim'),
      path.join(rnnoiseDir, 'src', `${name}.c`), '-o', obj], { stdio: 'inherit' });
    return obj;
  });
  execFileSync('ar', ['rcs', rnnoiseLib, ...objects], { stdio: 'inherit' });
  return true;
}

const rebuiltLib = buildRnnoise();
if (!rebuiltLib && mtime(out) >= Math.max(mtime(src), mtime(bridge), mtime(rnnoiseLib))) process.exit(0);

console.log('Compilando motor de audio…');
execFileSync('swiftc', [
  '-O', '-swift-version', '5',
  '-target', target,
  '-import-objc-header', bridge,
  src, '-o', out,
  rnnoiseLib,
  '-framework', 'CoreAudio', '-framework', 'AudioToolbox', '-framework', 'Accelerate',
], { stdio: 'inherit' });
