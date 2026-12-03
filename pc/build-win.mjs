// Builds dist/WaveFlow-PC-win64.zip: a portable WaveFlow for Windows (unzip and double-click, no install, no admin).
// shortcut: runs on Linux or macOS (uses zip/unzip), build on Windows only if someone needs to.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const NODE = 'v22.23.5';
const DIST = path.join(HERE, 'dist');
const OUT = path.join(DIST, 'WaveFlow');
const APP = path.join(OUT, 'app');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'runtime'), { recursive: true });

// Node.js for Windows: only node.exe is needed.
const nodeZip = path.join(DIST, `node-${NODE}-win-x64.zip`);
if (!fs.existsSync(nodeZip)) {
  const r = await fetch(`https://nodejs.org/dist/${NODE}/node-${NODE}-win-x64.zip`);
  if (!r.ok) throw new Error(`Node.js download failed: ${r.status}`);
  fs.writeFileSync(nodeZip, Buffer.from(await r.arrayBuffer()));
}
run('unzip', ['-q', '-j', nodeZip, `node-${NODE}-win-x64/node.exe`, '-d', path.join(OUT, 'runtime')]);

// The app, the shared web UI and the Windows builds of its dependencies.
fs.mkdirSync(APP);
for (const f of ['server.mjs', 'pc.js', 'package.json', 'package-lock.json']) fs.copyFileSync(path.join(HERE, f), path.join(APP, f));
fs.cpSync(path.join(HERE, '../app/src/main/assets/web'), path.join(APP, 'web'), { recursive: true });
run('npm', ['ci', '--omit=dev', '--os=win32', '--cpu=x64', '--ignore-scripts', '--no-audit', '--no-fund'], APP);
// The CUDA builds add about 1 GB; the Vulkan build already uses NVIDIA, AMD and Intel graphics cards.
const llamaBins = path.join(APP, 'node_modules/@node-llama-cpp');
for (const d of fs.readdirSync(llamaBins)) if (!/^win-x64(-vulkan)?$/.test(d)) fs.rmSync(path.join(llamaBins, d), { recursive: true });
fs.rmSync(path.join(APP, 'node_modules/.bin'), { recursive: true, force: true });
if (!fs.existsSync(path.join(llamaBins, 'win-x64'))) throw new Error('The Windows llama.cpp build was not installed');

fs.writeFileSync(path.join(OUT, 'WaveFlow.cmd'), [
  '@echo off', 'title WaveFlow', 'cd /d "%~dp0"', '"runtime\\node.exe" "app\\server.mjs"', 'if errorlevel 1 pause', '',
].join('\r\n'));
fs.writeFileSync(path.join(OUT, 'README.txt'), [
  'WaveFlow for PC',
  '',
  'Start: double-click WaveFlow.cmd. WaveFlow opens in its own window.',
  'If Windows says it protected your PC, click "More info" and then "Run anyway".',
  'Keep the black WaveFlow window open (you can minimize it). Close it to quit.',
  '',
  'Models are saved in your user folder, in WaveFlow\\models. You can also copy .gguf files there.',
  'Connect your phone: Settings, then "Show a pairing code", and type the code in the WaveFlow app on your phone.',
  '',
  'Tools (MCP):',
  '- Roblox Studio: in Studio open Assistant, click ... then Manage MCP Servers, turn on "Enable Studio as MCP server".',
  '- Blender: install uv (https://docs.astral.sh/uv) and run "uvx mcp-for-blender install-addon".',
  '  In Blender enable the "MCP for Blender" add-on, open its tab in the 3D view sidebar (N) and click "Connect to MCP server".',
  '',
].join('\r\n'));

const zip = path.join(DIST, 'WaveFlow-PC-win64.zip');
fs.rmSync(zip, { force: true });
run('zip', ['-qr9', zip, 'WaveFlow'], DIST);
console.log(`Built ${zip} (${(fs.statSync(zip).size / 1e6).toFixed(0)} MB)`);
