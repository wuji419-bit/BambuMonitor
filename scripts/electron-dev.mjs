import { pathToFileURL } from 'node:url';

export function createDevCommands() {
  return [
    { name: 'vite', command: 'npm run dev -- --host 127.0.0.1 --port 5173 --strictPort' },
    { name: 'desktop', command: 'wait-on tcp:127.0.0.1:5173 && electron .', env: { ELECTRON_START_URL: 'http://127.0.0.1:5173' } },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { default: concurrently } = await import('concurrently');
  try {
    await concurrently(createDevCommands(), { killOthersOn: ['failure', 'success'] }).result;
  } catch {
    process.exitCode = 1;
  }
}
