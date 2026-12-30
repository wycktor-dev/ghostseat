// Builds the installers. The name comes from web/js/brand.mjs.
import { BRAND } from '../web/js/brand.mjs';

// engine/bundle is put together by scripts/bundle-gstreamer.mjs: the engine and what it needs.
const extra = [
  { from: '../web', to: 'web' },
  { from: '../engine/bundle', to: 'engine' },
  { from: 'server.json', to: 'server.json' },
  { from: '../LICENSE', to: 'LICENSE' },
  { from: '../CREDITS.md', to: 'CREDITS.md' },
];

export default {
  appId: 'io.github.wycktor-dev.ghostseat',
  productName: BRAND.name,
  directories: { output: 'dist' },
  files: ['main.mjs', 'preload.cjs', 'engine.mjs', 'firewall.mjs', 'device.mjs', 'install.mjs', 'usage.mjs', 'sandbox.mjs', 'updates.mjs', 'logbook.mjs', 'update-key.pub', 'package.json'],
  electronLanguages: ['pt-BR', 'en-US'],
  protocols: [{ name: BRAND.name, schemes: [BRAND.scheme] }],
  publish: null,
  // Fixed names, without the version: the download link never changes (web/js/brand.mjs).
  win: { icon: 'icons/icon.ico', target: [{ target: 'nsis', arch: ['x64'] }], extraResources: extra },
  nsis: { oneClick: true, perMachine: false, artifactName: `${BRAND.name}-Setup.\${ext}`, shortcutName: BRAND.name },
  linux: { icon: 'icons/icon.png', target: [{ target: 'AppImage', arch: ['x64'] }], category: 'AudioVideo', executableName: BRAND.slug, syncDesktopName: true, extraResources: extra },
  appImage: { artifactName: `${BRAND.name}-Linux.\${ext}` },
};
