// Ad-hoc signs the packaged app (required on Apple Silicon) and installs it in /Applications.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const arch = process.arch === 'arm64' ? 'mac-arm64' : 'mac';
const app = path.join(__dirname, '..', 'dist', arch, 'Eargasm.app');
const dest = '/Applications/Eargasm.app';

execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
fs.rmSync(dest, { recursive: true, force: true });
execFileSync('cp', ['-R', app, dest]);
console.log(`Instalada en ${dest}`);

// Remove the build output so Spotlight/Launchpad only show the installed copy.
fs.rmSync(path.join(__dirname, '..', 'dist'), { recursive: true, force: true });
