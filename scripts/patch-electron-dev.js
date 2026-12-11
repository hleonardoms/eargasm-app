// macOS only grants system-audio capture to apps whose Info.plist declares
// NSAudioCaptureUsageDescription. In development the responsible app is the
// Electron.app inside node_modules, so add the key there and re-sign ad hoc.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'Electron.app');
const plist = path.join(app, 'Contents', 'Info.plist');
if (!fs.existsSync(plist)) process.exit(0);

const key = 'NSAudioCaptureUsageDescription';
const current = fs.readFileSync(plist, 'utf8');
if (current.includes(key)) process.exit(0);

execFileSync('plutil', ['-replace', key, '-string',
  'Eargasm captura el audio del sistema para ecualizarlo antes de enviarlo a tu salida de audio.', plist]);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
console.log('Electron.app (desarrollo) preparado para capturar audio del sistema.');
