export type ShutdownHandler = () => void | Promise<void>;

const handlers = new Set<ShutdownHandler>();
let shuttingDown = false;
let installed = false;

/**
 * Register cleanup to run on Ctrl-C. Returns an unregister function, so a
 * resource closed normally does not get closed twice.
 */
export function onShutdown(h: ShutdownHandler): () => void {
  handlers.add(h);
  return () => handlers.delete(h);
}

/**
 * Run every registered cleanup, then exit.
 *
 * A second interrupt exits immediately: if cleanup is itself wedged -- a player
 * not answering, a socket not closing -- the user must still be able to get out.
 * The timeout does the same thing for the case where they wait instead.
 */
export async function shutdown(code = 130): Promise<void> {
  if (shuttingDown) process.exit(code);
  shuttingDown = true;

  const force = setTimeout(() => process.exit(code), 4000);
  force.unref();

  // Reverse order: tear down in the opposite order to construction, so the
  // terminal is restored last and any message stays readable.
  for (const h of [...handlers].reverse()) {
    try {
      await h();
    } catch {
      // A failing cleanup must not prevent the rest from running.
    }
  }
  clearTimeout(force);
  process.exit(code);
}

export function isShuttingDown(): boolean { return shuttingDown; }

/**
 * Catch SIGINT/SIGTERM. Note this covers only the cooked-mode case: with the
 * terminal in raw mode Ctrl-C is delivered as a keystroke, not a signal, so the
 * TUI installs its own always-on listener as well.
 */
export function installSignalHandlers(): void {
  if (installed) return;
  installed = true;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => { void shutdown(sig === 'SIGINT' ? 130 : 143); });
  }
}
