#!/usr/bin/env node
import { runCli } from './index.js';

// First Ctrl-C (or SIGTERM) cancels cooperatively so sandbox sessions dispose their worktrees;
// a second signal exits immediately.
const controller = new AbortController();
const onSignal = (signal: NodeJS.Signals): void => {
  if (controller.signal.aborted) process.exit(130);
  process.stderr.write(
    `\nReceived ${signal}; cancelling and cleaning up (press again to force)...\n`,
  );
  controller.abort(new DOMException(`Received ${signal}`, 'AbortError'));
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

const exitCode = await runCli(process.argv.slice(2), undefined, { signal: controller.signal });
process.exit(exitCode);
