import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/**
 * Copies standalone unbundled ONNX Runtime Web WASM + pthread bootstrap files into `dist/ort/`
 * during production builds. Keeping `ort-wasm-simd-threaded.mjs` external prevents Emscripten's
 * `new Worker(import.meta.url)` from recursively spawning the bundled `anonymizer.worker.js`.
 */
function copyOrtExternPlugin(): Plugin {
  return {
    name: 'ycsm-copy-ort-extern',
    apply: 'build',
    closeBundle() {
      const ortDist = path.resolve(
        import.meta.dirname,
        'node_modules/onnxruntime-web/dist',
      );
      const outDir = path.resolve(import.meta.dirname, 'dist/ort');
      fs.mkdirSync(outDir, { recursive: true });

      const files = [
        'ort-wasm-simd-threaded.mjs',
        'ort-wasm-simd-threaded.wasm',
      ];
      for (const file of files) {
        fs.copyFileSync(path.join(ortDist, file), path.join(outDir, file));
      }
    },
  };
}

export default defineConfig(({ command }) => {
  const isBuild = command === 'build';

  return {
    base: process.env.VITE_BASE_PATH ?? '/',
    plugins: [react(), tailwindcss(), copyOrtExternPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, 'src'),
        ...(isBuild
          ? {
              'onnxruntime-web/wasm': path.resolve(
                import.meta.dirname,
                'node_modules/onnxruntime-web/dist/ort.wasm.min.mjs',
              ),
            }
          : {}),
      },
    },
    server: {
      port: 5173,
      headers: isolationHeaders,
    },
    preview: {
      port: 4173,
      headers: isolationHeaders,
    },
    worker: {
      format: 'es',
    },
    optimizeDeps: {
      exclude: ['onnxruntime-web'],
    },
    build: {
      target: 'es2022',
      sourcemap: false,
    },
  };
});
