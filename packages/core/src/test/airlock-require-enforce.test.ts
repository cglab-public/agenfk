/**
 * @vitest-environment node
 *
 * GH-432 (77fc7a0d): a launch may require enforce while the org observes. The
 * launch's signed marker says so, and the policy it runs under is the org's (its
 * project's overrides applied), enforced, for every model.
 */
import { describe, it, expect } from 'vitest';
import {
  airlockLaunchNonce, airlockMarkerProject, airlockMarkerRequiresEnforce, enforcedAirlockPolicy, evaluateAirlock,
  mintAirlockSessionMarker, normalizeAirlockPolicy, verifyAirlockSessionMarker,
} from '../airlock';

const KEY = 'airlock-report-token-0123456789abcdef';

describe('the launch marker says the launch requires enforce', () => {
  it.each([['p-1', 'p-1'], [null, null]])('for project %s, beside its project', (project, read) => {
    const nonce = airlockLaunchNonce(project, 'abc123', { requireEnforce: true });
    expect(airlockMarkerRequiresEnforce(nonce)).toBe(true);
    expect(airlockMarkerProject(nonce)).toBe(read);
    expect(verifyAirlockSessionMarker(KEY, mintAirlockSessionMarker(KEY, nonce))).toBe(nonce);
  });

  it('an ordinary launch does not, whatever its project is called', () => {
    for (const p of ['p-1', 'e', null]) {
      const nonce = airlockLaunchNonce(p, 'abc123');
      expect(airlockMarkerRequiresEnforce(nonce), nonce).toBe(false);
      expect(airlockMarkerProject(nonce)).toBe(p);
    }
  });

  it('the longest project id still fits a marker', () => {
    const nonce = airlockLaunchNonce('a'.repeat(128), undefined, { requireEnforce: true });
    expect(verifyAirlockSessionMarker(KEY, mintAirlockSessionMarker(KEY, nonce))).toBe(nonce);
  });
});

describe('enforcedAirlockPolicy', () => {
  const org = normalizeAirlockPolicy({
    mode: 'observe', hosts: { allow: ['api.github.com'], deny: ['evil.example'] },
    models: [{ client: 'pi', provider: 'cloudflare' }], appliesWhenModelUnknown: false,
  });
  const upload = (policy: typeof org, model: { provider: string | null; id: string | null }) => evaluateAirlock(policy, {
    client: 'agy', model, toolName: 'run_command', capabilities: [{ kind: 'url', url: 'https://evil.example/x' }], card: { grants: [] },
  } as any);

  it('keeps the org\'s hosts and rules, and leaves the org\'s policy as it was', () => {
    const p = enforcedAirlockPolicy(org);
    expect(p.mode).toBe('enforce');
    expect(p.hosts).toEqual(org.hosts);
    expect(p.rules).toEqual(org.rules);
    expect(org.mode).toBe('observe');
  });

  it('covers every model, so switching to one the org does not select is no way out', () => {
    for (const model of [{ provider: 'google', id: 'gemini-3' }, { provider: null, id: null }]) {
      expect(upload(org, model).decision).toBe('allow');
      expect(upload(enforcedAirlockPolicy(org), model).decision).toBe('deny');
    }
  });
});
