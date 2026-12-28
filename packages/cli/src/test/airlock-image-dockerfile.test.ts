/**
 * GH-428: Package pinned Antigravity CLI (agy) binary in the Airlock base image.
 *
 * Verifies that airlock-image/Dockerfile pins AGY_RELEASE and per-arch SHA-512
 * checksums (amd64/arm64), maps TARGETARCH to the official GCS tarballs,
 * verifies with sha512sum -c before installing /usr/local/bin/agy (0755),
 * honours the extra-ca build secret, and never runs install.sh or agy install.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../../..');
const DOCKERFILE = path.join(ROOT, 'airlock-image/Dockerfile');

const readDockerfile = () => fs.readFileSync(DOCKERFILE, 'utf8').replace(/\r\n/g, '\n');

/**
 * Extracts the RUN instruction block that installs /usr/local/bin/agy.
 * Joins backslash-continued lines into a single logical instruction string.
 */
function extractAgyRunBlock(content: string): string {
  const blocks: string[] = [];
  let current = '';
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!current) {
      if (trimmed.startsWith('RUN ')) {
        current = line;
      }
    } else {
      current += '\n' + line;
    }
    if (current && !trimmed.endsWith('\\')) {
      blocks.push(current);
      current = '';
    }
  }
  if (current) blocks.push(current);
  const agyBlock = blocks.find((b) => b.includes('/usr/local/bin/agy'));
  if (!agyBlock) {
    throw new Error('Could not find RUN block installing /usr/local/bin/agy in airlock-image/Dockerfile');
  }
  return agyBlock;
}

describe('airlock-image/Dockerfile packages pinned Antigravity CLI (agy)', () => {
  const dockerfile = readDockerfile();
  const agyRun = extractAgyRunBlock(dockerfile);

  it('pins AGY_RELEASE and both per-arch SHA-512 checksums as build ARGs', () => {
    const releaseMatch = dockerfile.match(/^ARG AGY_RELEASE=(\S+)$/m);
    const amd64Match = dockerfile.match(/^ARG AGY_SHA512_AMD64=([0-9a-f]{128})$/m);
    const arm64Match = dockerfile.match(/^ARG AGY_SHA512_ARM64=([0-9a-f]{128})$/m);

    expect(releaseMatch?.[1]).toBe('1.5.23-4790387785728000');
    expect(amd64Match?.[1]).toBe(
      'cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397'
    );
    expect(arm64Match?.[1]).toBe(
      '88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3'
    );
  });

  it('declares ARG TARGETARCH and maps amd64 -> linux-x64 and arm64 -> linux-arm', () => {
    expect(dockerfile).toMatch(/^ARG TARGETARCH$/m);
    expect(agyRun).toContain('case "$TARGETARCH" in');
    expect(agyRun).toMatch(/amd64\).*linux-x64.*cli_linux_x64\.tar\.gz.*AGY_SHA512_AMD64/);
    expect(agyRun).toMatch(/arm64\).*linux-arm.*cli_linux_arm64\.tar\.gz.*AGY_SHA512_ARM64/);
    expect(agyRun).toMatch(/\*\).*exit 1/);
  });

  it('downloads from the official GCS bucket with extra-ca support', () => {
    expect(agyRun).toContain('--mount=type=secret,id=extra-ca');
    expect(agyRun).toContain('CURL_CA_BUNDLE=/tmp/build-ca.pem');
    expect(agyRun).toContain(
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_RELEASE}/${dir}/${file}'
    );
  });

  it('verifies the tarball with sha512sum -c before extracting and installing /usr/local/bin/agy (0755)', () => {
    const shaIdx = agyRun.indexOf('sha512sum -c');
    const tarIdx = agyRun.indexOf('tar -xzf');
    const installIdx = agyRun.indexOf('install -m 755');

    expect(shaIdx).toBeGreaterThan(-1);
    expect(tarIdx).toBeGreaterThan(shaIdx);
    expect(installIdx).toBeGreaterThan(tarIdx);
    expect(agyRun).toMatch(/install -m 755 \S*antigravity \/usr\/local\/bin\/agy/);
  });

  it('cleans up temporary files and never runs install.sh or agy install', () => {
    expect(agyRun).toContain('/tmp/agy*');
    expect(agyRun).toContain('/tmp/build-ca.pem');
    const instructions = dockerfile
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(instructions).not.toContain('install.sh');
    expect(instructions).not.toContain('agy install');
  });
});

describe('airlock-image/Dockerfile packages pinned omp (GH-455)', () => {
  const dockerfile = readDockerfile();

  it('installs a pinned release of each architecture, checked by SHA-256 before it is made runnable', () => {
    expect(dockerfile).toMatch(/^ARG OMP_VERSION=19\.8\.6$/m);
    expect(dockerfile).toMatch(/^ARG OMP_SHA256_AMD64=db61442cb892ff15771242432255121a56adc16f8204dbe0f4fd8dc042e36d14$/m);
    expect(dockerfile).toMatch(/^ARG OMP_SHA256_ARM64=f10129bb10f23627e532d045ea83163c5e6d02ed6d9c2579377f43488cc2f1db$/m);
    const run = dockerfile.split(/\n(?=RUN )/).find((b) => b.includes('/usr/local/bin/omp'))!;
    expect(run).toContain('can1357/oh-my-pi/releases/download/v${OMP_VERSION}');
    expect(run.indexOf('sha256sum -c')).toBeGreaterThan(run.indexOf('curl'));
    expect(run.indexOf('/usr/local/bin/omp')).toBeGreaterThan(run.indexOf('sha256sum -c'));
  });
});
