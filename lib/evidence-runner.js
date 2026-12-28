// Child entry point. Explicit file names avoid granting directory enumeration
// rights to Node's glob-based CLI discovery.
import { run } from 'node:test';
import { tap } from 'node:test/reporters';

run({ files: process.argv.slice(2), isolation: 'none' })
  .on('test:fail', () => { process.exitCode = 1; })
  .compose(tap).pipe(process.stdout);
