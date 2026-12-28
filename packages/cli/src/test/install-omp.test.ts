/**
 * GH-455: omp (Oh My Pi, a pi fork) is installed as a client of its own.
 *
 * omp loads extensions from ~/.omp/agent/extensions and never reads ~/.pi, so a
 * machine with only omp got no enforcement at all. These run the real installer
 * and uninstaller against a throwaway HOME.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runInstall, runUninstall, cleanupHome, makeHome, REPO_ROOT } from './helpers/runInstaller';
import { fakeBin } from './helpers/fakeBin';
import { OMP_DELEGATES } from '../enforcement';

const TIMEOUT = 180_000;
const EXT = ['agent', 'extensions', 'agenfk.ts'];
const shipped = fs.readFileSync(path.join(REPO_ROOT, 'bin', 'agenfk-pi-extension.ts'), 'utf8');

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) cleanupHome(d); });

function home(...clients: string[]): string {
  const h = makeHome('agenfk-omp');
  dirs.push(h);
  for (const c of clients) fs.mkdirSync(path.join(h, c), { recursive: true });
  return h;
}
const read = (h: string, client: string) => {
  const file = path.join(h, client, ...EXT);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};

describe('installing omp', () => {
  it('puts the extension where omp loads it, with the scripts it calls, and leaves pi alone', () => {
    const h = home('.omp');
    const r = runInstall(['--only=omp'], h);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(h, '.omp')).toBe(shipped);
    for (const script of OMP_DELEGATES) {
      expect(fs.existsSync(path.join(h, '.agenfk', 'bin', script)), script).toBe(true);
    }
    expect(fs.existsSync(path.join(h, '.pi'))).toBe(false);
  }, TIMEOUT);

  it('finds an omp that is on PATH and has never been started', () => {
    const h = home();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-omp-bin-'));
    dirs.push(bin);
    const env = fakeBin(bin, { stubs: { npm: '', omp: 'console.log("omp/19.8.6")' } }).env();
    const r = runInstall(['--only=omp'], h, undefined, env as Record<string, string>);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(h, '.omp')).toBe(shipped);
  }, TIMEOUT);

  it('creates nothing for omp on a machine without it, and says so', () => {
    const h = home('.pi');
    const r = runInstall(['--only=omp'], h);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(h, '.omp'))).toBe(false);
    expect(read(h, '.pi')).toBeNull();
    expect(r.stdout).toMatch(/omp not found/);
    expect(r.stdout).not.toMatch(/integration installed/);
  }, TIMEOUT);

  it('is not installed by asking for pi', () => {
    const h = home('.pi', '.omp');
    const r = runInstall(['--only=pi'], h);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(h, '.pi')).toBe(shipped);
    expect(read(h, '.omp')).toBeNull();
  }, TIMEOUT);
});

describe('uninstalling', () => {
  const both = () => {
    const h = home('.pi', '.omp');
    for (const c of ['.pi', '.omp']) {
      fs.mkdirSync(path.join(h, c, 'agent', 'extensions'), { recursive: true });
      fs.writeFileSync(path.join(h, c, ...EXT), shipped);
      fs.writeFileSync(path.join(h, c, 'agent', 'extensions', 'mine.ts'), 'mine');
    }
    return h;
  };

  it('omp removes its extension only', () => {
    const h = both();
    runUninstall(['--only=omp', '--yes'], h);
    expect(read(h, '.omp')).toBeNull();
    expect(read(h, '.pi')).toBe(shipped);
    expect(fs.existsSync(path.join(h, '.omp', 'agent', 'extensions', 'mine.ts'))).toBe(true);
  }, TIMEOUT);

  it('pi leaves omp enforced', () => {
    const h = both();
    runUninstall(['--only=pi', '--yes'], h);
    expect(read(h, '.pi')).toBeNull();
    expect(read(h, '.omp')).toBe(shipped);
  }, TIMEOUT);

  it('everything removes both', () => {
    const h = both();
    runUninstall(['--yes'], h);
    expect(read(h, '.omp')).toBeNull();
    expect(read(h, '.pi')).toBeNull();
  }, TIMEOUT);
});
