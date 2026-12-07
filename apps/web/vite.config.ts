import { readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// MSW's worker must never reach a production build.
function dropMockWorker(mockMode: boolean): Plugin {
  // This build's own folder: browser tests build several copies at once, some with the mock.
  let outDir = 'dist';
  return {
    name: 'vt-drop-mock-worker',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      if (!mockMode)
        await rm(resolve(import.meta.dirname, outDir, 'mockServiceWorker.js'), { force: true });
    },
  };
}

// Client and sign-in screens work offline. Tailor, admin and study code never reaches a client's phone.
const ONLINE_ONLY =
  /^assets\/(Tailor|Client(List|Detail)|NewClientCode|ProfileDetail|OrderQueue|NewOrder|OrderDetail|OrderSheet|Conflicts|Audit|Admin|Study|BusinessDirectory|DirectoryListing)/;

function precacheList(): Plugin {
  return {
    name: 'vt-precache-list',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = Object.keys(bundle)
        .filter((name) => name.startsWith('assets/') && !ONLINE_ONLY.test(name))
        .sort()
        .map((name) => `/${name}`);
      // The voice clips and the sheet must work offline (A3). Public files are not in the bundle.
      const publicDir = resolve(import.meta.dirname, 'public');
      for (const locale of ['en', 'sw']) {
        for (const clip of readdirSync(resolve(publicDir, 'audio', locale)).sort()) {
          files.push(`/audio/${locale}/${clip}`);
        }
      }
      files.push('/vt-measuring-sheet-A4.pdf', '/vision-manifest.json');
      const vision = (
        JSON.parse(readFileSync(resolve(publicDir, 'vision-manifest.json'), 'utf8')) as {
          version: string;
        }
      ).version;
      const version = createHash('sha256').update(files.join()).digest('hex').slice(0, 12);
      const worker = bundle['sw.js'];
      if (worker?.type === 'chunk') {
        worker.code = worker.code
          .replace('__VT_PRECACHE__', [version, ...files].join())
          .replace('__VT_VISION__', vision);
      }
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const envDir = resolve(import.meta.dirname, '../..');
  const mockMode =
    mode === 'mock' ||
    loadEnv(mode, envDir, 'VITE_').VITE_API_MODE === 'mock' ||
    process.env.VITE_API_MODE === 'mock';
  // A flag is on when set to 'true', or in dev and mock builds unless set to 'false' (D27, A4, D25).
  const env = loadEnv(mode, envDir, 'VITE_');
  const flag = (name: string) =>
    env[name] === 'true' || ((command === 'serve' || mode === 'mock') && env[name] !== 'false');
  return {
    envDir,
    define: {
      __VT_DIRECTORY__: JSON.stringify(flag('VITE_FEATURE_DIRECTORY')),
      __VT_FRONT_CAMERA__: JSON.stringify(flag('VITE_FEATURE_FRONT_CAMERA')),
      __VT_TORCH_CUE__: JSON.stringify(flag('VITE_FEATURE_TORCH_CUE')),
    },
    plugins: [react(), tailwindcss(), dropMockWorker(mockMode), precacheList()],
    server: {
      // VT_API_PROXY=stack sends /api to the Docker stack's Caddy on 127.0.0.1 (self-signed certificate, routed by
      // the site name, which this machine may not resolve). Any other value is used as the target as it is.
      proxy: {
        '/api':
          process.env.VT_API_PROXY === 'stack'
            ? {
                target: { protocol: 'https:', host: '127.0.0.1', port: Number(process.env.VT_HTTPS_PORT || 8443), servername: 'vt.localhost' },
                headers: { Host: 'vt.localhost' },
                secure: false,
              }
            : { target: process.env.VT_API_PROXY ?? 'http://localhost:8000', secure: false, changeOrigin: !!process.env.VT_API_PROXY },
      },
    },
    build: {
      rollupOptions: {
        input: {
          main: resolve(import.meta.dirname, 'index.html'),
          sw: resolve(import.meta.dirname, 'src/sw/service-worker.ts'),
        },
        output: {
          entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
        },
      },
    },
    test: {
      include: ['tests/unit/**/*.test.{ts,tsx}'],
    },
  };
});
