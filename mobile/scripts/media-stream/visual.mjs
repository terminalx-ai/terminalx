import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
const local = (path) => fileURLToPath(new URL(path, import.meta.url));
const server = await createServer({
  configFile: false,
  root: local('./visual'),
  resolve: { alias: [
    { find: /^react-native$/, replacement: local('../../node_modules/react-native-web/dist/index.js') },
    { find: /^expo-file-system$/, replacement: local('./visual/native.ts') },
    { find: /^expo-crypto$/, replacement: local('./visual/native.ts') },
    { find: /^expo$/, replacement: local('./visual/native.ts') },
    { find: /^@react-native-async-storage\/async-storage$/, replacement: local('./visual/native.ts') },
  ], dedupe: ['react', 'react-dom'] },
  esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 18849, strictPort: true, fs: { allow: [local('../../..')] } },
});
await server.listen();
console.log('Media controls fixture: http://127.0.0.1:18849');
