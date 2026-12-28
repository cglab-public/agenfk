import { execFile } from 'child_process';

/**
 * Opens a URL the HUB gave us (a device-flow verification URI) in the browser.
 *
 * Never through a shell: the URL is the hub's to choose, and `exec("open \"…\"")`
 * runs `$(…)` and backticks inside double quotes, so a malicious or intercepted
 * hub could run commands on the admin's machine (CGLAB-702 review). The opener
 * gets the URL as one argument, and only an http(s) URL is opened at all.
 *
 * Windows uses rundll32's URL handler rather than `cmd /c start`, which would
 * parse `&` and `^` in the URL as cmd syntax.
 *
 * Returns false (and opens nothing) for a URL it will not open; the caller has
 * already printed the URL, so the person can open it themselves.
 */
function opener(url: string, platform: NodeJS.Platform): [string, string[]] | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const href = parsed.href;
  return platform === 'darwin' ? ['open', [href]]
    : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]]
    : ['xdg-open', [href]];
}

export function openUrlInBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const run = opener(url, platform);
  if (!run) return false;
  execFile(run[0], run[1], { windowsHide: true }, () => { /* best-effort: the URL is printed */ });
  return true;
}

/**
 * The same, for a caller with another way in: false when the opener is missing or
 * fails. One still running after `waitMs` counts as opened, since xdg-open can stay
 * for as long as the browser does.
 */
export function openUrlInBrowserChecked(url: string, platform: NodeJS.Platform = process.platform, waitMs = 3000): Promise<boolean> {
  const run = opener(url, platform);
  if (!run) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), waitMs);
    execFile(run[0], run[1], { windowsHide: true }, (err) => { clearTimeout(timer); resolve(!err); });
  });
}
