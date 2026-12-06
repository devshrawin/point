import { defineConfig, type Plugin } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Writes the list of built files into dist/sw.js (precache manifest + content-hash version).
function swPrecache(): Plugin {
  let outDir = 'dist';
  return {
    name: 'point-sw-precache',
    apply: 'build',
    configResolved: (c) => void (outDir = c.build.outDir),
    writeBundle() {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const f of readdirSync(d)) {
          const p = join(d, f);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(outDir, p).split('\\').join('/'));
        }
      };
      walk(outDir);
      const urls = files.filter((f) => f !== 'sw.js' && !f.endsWith('.map')).sort();
      const hash = createHash('sha256');
      for (const f of urls) hash.update(f).update(readFileSync(join(outDir, f)));
      const swPath = join(outDir, 'sw.js');
      const sw = readFileSync(swPath, 'utf8')
        .replace("['__PRECACHE__']", JSON.stringify(urls.map((u) => './' + u)))
        .replace('__VERSION__', hash.digest('hex').slice(0, 12));
      writeFileSync(swPath, sw);
    },
  };
}

// Dev server uses a self-signed cert so phones on the LAN get a secure context
// (required for camera, geolocation and device orientation). e2e sets POINT_NO_SSL
// because http://localhost is already a secure context.
const useSsl = !process.env.POINT_NO_SSL;

export default defineConfig({
  base: './',
  plugins: [...(useSsl ? [basicSsl()] : []), swPrecache()],
  server: { host: true, port: 5173 },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: (id: string) => (id.includes('node_modules/maplibre-gl') ? 'maplibre' : undefined),
      },
    },
  },
  test: { include: ['src/**/*.test.ts'] },
});
