import { join } from 'node:path';

export interface Paths {
  /** /etc/theseus/config.json */
  configFile: string;
  /** /etc/theseus/hooks, with checkpoint.d, resume.d and abort.d inside. */
  hooksDir: string;
  /** /var/lib/theseus: on the disk, so it is in the snapshot and survives a resize. */
  stateDir: string;
  /** /run/theseus: in memory, gone after a resize. Right for anything about live processes. */
  runDir: string;
}

/** THESEUS_ROOT moves everything under another directory. The tests and the demo use it. */
export function resolvePaths(root: string = process.env['THESEUS_ROOT'] ?? ''): Paths {
  return {
    configFile: join(root, '/etc/theseus/config.json'),
    hooksDir: join(root, '/etc/theseus/hooks'),
    stateDir: join(root, '/var/lib/theseus'),
    runDir: join(root, '/run/theseus'),
  };
}
