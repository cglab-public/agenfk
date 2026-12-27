/**
 * GH-458 — put a short text on the user's clipboard from the terminal board.
 *
 * The system's clipboard tool first: it answers whether it worked. Over SSH that
 * tool belongs to the remote machine, so the terminal is asked instead (OSC 52),
 * as it is when no tool works. A terminal never confirms, hence the two answers.
 */
import { spawn } from 'child_process';

export type CopiedTo = 'system' | 'terminal';

export interface ClipboardIO {
  /** Write to the terminal. */
  write: (s: string) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Run a command with `input` on stdin; whether it succeeded. */
  run?: (argv: string[], input: string) => Promise<boolean>;
}

/** The clipboard tools worth trying here, best first. */
export function clipboardCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[][] {
  if (platform === 'darwin') return [['pbcopy']];
  if (platform === 'win32') return [['clip']];
  const out: string[][] = [];
  if (env.WSL_DISTRO_NAME) out.push(['clip.exe']);
  if (env.WAYLAND_DISPLAY) out.push(['wl-copy']);
  if (env.DISPLAY) out.push(['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']);
  return out;
}

const TIMEOUT_MS = 2000;

export function runTool(argv: string[], input: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: TIMEOUT_MS });
    child.on('error', () => resolve(false));
    // 'exit', not 'close': xclip and wl-copy leave a process behind that serves the clipboard.
    child.on('exit', code => resolve(code === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function copyText(text: string, io: ClipboardIO): Promise<CopiedTo> {
  const env = io.env ?? process.env;
  const run = io.run ?? runTool;
  if (!env.SSH_CONNECTION && !env.SSH_TTY) {
    for (const argv of clipboardCommands(io.platform ?? process.platform, env)) {
      if (await run(argv, text)) return 'system';
    }
  }
  io.write(`\u001b]52;c;${Buffer.from(text).toString('base64')}\u0007`);
  return 'terminal';
}
