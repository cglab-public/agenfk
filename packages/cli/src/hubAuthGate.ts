import chalk from 'chalk';
import type { Command } from 'commander';
import { hubBannerMessages } from './hubBanner';

/** `gh` exits 4 for "authentication required" too, so agents already read it that way. */
export const UNAUTHENTICATED_EXIT_CODE = 4;

const REASONS: Record<string, string> = {
  token_expired: 'your hub sign-in expired. Run: agenfk hub login',
  token_invalid: 'the hub revoked this machine\'s sign-in. Run: agenfk hub login',
  member_inactive: 'your hub account was deactivated. Ask a hub admin, or leave the hub with: agenfk hub logout',
};

/** The commands that fix a refused sign-in, or that run and repair the install itself. */
const EXEMPT = new Set([
  'hub', 'up', 'down', 'restart', 'kill', 'upgrade', 'health', 'mcp', 'config', 'backup', 'db',
  'integration', 'skills', 'configure-ide', 'uninstall', 'help',
]);

function needsSignIn(program: Command, action: Command): boolean {
  const names: string[] = [];
  for (let c: Command | null = action; c && c !== program; c = c.parent) names.unshift(c.name());
  // `airlock exec` is how the server runs a card's tests in the sandbox: stopped
  // here, tests that never ran would be recorded as failed.
  return names.length > 0 && !EXEMPT.has(names[0]) && names.join(' ') !== 'airlock exec';
}

/**
 * Before every command: when the hub refused this machine's key, say so and exit
 * 4 without running it. Before and not after, because an agent retries what
 * failed, and a card created on the way to a failure would be created twice.
 * `readStatus` is the local server's /internal/hub/status, or null when there is
 * no hub or no answer; an unreachable hub never sets `authRejected`.
 */
export function installHubAuthGate(program: Command, readStatus: () => Promise<unknown> | null): void {
  program.hook('preAction', (_program, action) => {
    const pending = readStatus();
    if (!pending) return undefined;
    return pending.then((status: any) => {
      const reason = REASONS[String(status?.authRejected)];
      if (reason && needsSignIn(program, action)) {
        console.error(chalk.red(`Unauthenticated: ${reason}`));
        process.exit(UNAUTHENTICATED_EXIT_CODE);
      }
      for (const message of hubBannerMessages(status)) console.error(message);
    });
  });
}
