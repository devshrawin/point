import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// Dev server uses a self-signed cert so phones on the LAN get a secure context
// (required for camera, geolocation and device orientation). e2e sets POINT_NO_SSL
// because http://localhost is already a secure context.
const useSsl = !process.env.POINT_NO_SSL;

export default defineConfig({
  base: './',
  plugins: useSsl ? [basicSsl()] : [],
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
