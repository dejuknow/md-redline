// Loaded with `node --import` before the server (session-restart.test.ts):
// what is under a folder named "asleep" answers only once the file
// TEST_WAKE_FILE names exists.
import fsp, { access } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const isAwake = () =>
  access(process.env.TEST_WAKE_FILE).then(
    () => true,
    () => false,
  );

for (const name of ['realpath', 'readFile', 'stat', 'lstat', 'open', 'readdir']) {
  const real = fsp[name];
  fsp[name] = async (path, ...rest) => {
    if (String(path).includes('asleep')) {
      while (!(await isAwake())) await new Promise((r) => setTimeout(r, 25));
    }
    return real(path, ...rest);
  };
}
syncBuiltinESMExports();
