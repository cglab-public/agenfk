import * as readline from 'readline';

/**
 * Whether the person accepts a Hub that DNS named. DNS says who answers on this
 * network, not who runs the company's Hub, and signing in sends this machine's
 * activity there. null when there is no terminal to ask on.
 */
export async function confirmDiscoveredHub(url: string): Promise<boolean | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(`Sign in to ${url}, found in your email domain's DNS? [y/N] `, resolve));
    return /^y(es)?$/i.test(answer.trim());
  } finally { rl.close(); }
}
