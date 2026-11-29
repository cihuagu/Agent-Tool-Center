import { fork } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

// A bounded supervisor returns only fixed exit codes to the visible launcher.
// Preserve the manager's 20s budget plus two 3.5s owned cleanups and 1s IPC/supervision.
export function launchManager({forkWorker = fork, timeoutMs = 28000} = {}) {
  return new Promise(resolve => {
    let child, timer, settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.removeAllListeners('message');
      if (child?.connected) child.disconnect();
      child?.unref();
      resolve(code);
    };
    try {
      child = forkWorker(fileURLToPath(new URL('./multi-chat-manager.mjs', import.meta.url)), [],
        {detached:true, windowsHide:true, stdio:['ignore','ignore','ignore','ipc']});
      timer = setTimeout(() => finish(2), timeoutMs);
      child.on('message', message => {
        if (!message || Array.isArray(message) || Object.keys(message).length !== 1 ||
          !['shown','user_closed','unconfirmed'].includes(message.display)) return finish(2);
        finish(message.display === 'unconfirmed' ? 2 : 0);
      });
      child.once('error', () => finish(2));
      child.once('exit', () => finish(2));
    } catch { finish(2); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await launchManager();
}
