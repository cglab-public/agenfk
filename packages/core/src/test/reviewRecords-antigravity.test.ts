import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readTranscriptIdentity, transcriptRoot } from '../reviewRecords';

describe('Antigravity CLI transcript support in reviewRecords', () => {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-agy-transcript-'));
    process.env.HOME = process.env.USERPROFILE = home;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writeAgyTranscript(
    conversationId: string,
    records: Array<Record<string, unknown>>,
    filename = 'transcript.jsonl',
  ): string {
    const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, filename);
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return file;
  }

  it('reads a valid read-only Antigravity subagent transcript and tracks startedAt from latest prompt', () => {
    const convId = 'c782a752-eb55-4816-a42f-950eb113cbb5';
    const file = writeAgyTranscript(convId, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T00:55:32Z',
        content: 'You are an independent read-only reviewer.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T00:56:00Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [{ name: 'read_file', args: { Path: '"/repo/web/src/repos.ts"' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T00:59:00Z',
        content: 'Please re-verify the 4 fixes.',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T00:59:32Z',
        model: 'gemini-4-neon-medium',
      },
    ]);

    const root = transcriptRoot(file);
    expect(root?.client).toBe('antigravity');

    const id = readTranscriptIdentity(file);
    expect(id.client).toBe('antigravity');
    expect(id.sessionId).toBe(convId);
    expect(id.agentId).toBeNull();
    expect(id.startedAt).toBe('2026-12-05T00:59:00Z');
    expect(id.lastAt).toBe('2026-12-05T00:59:32Z');
    expect(id.edits).toEqual([]);
    expect(id.advancedCards).toBe(false);
  });

  it('detects file edits (edit_file/write_file) and card-advancing commands (run_command) with JSON-quoted args', () => {
    const convId = '11111111-2222-3333-4444-555555555555';
    const file = writeAgyTranscript(convId, [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T01:00:00Z',
        content: 'Review this.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T01:00:10Z',
        tool_calls: [
          { name: 'edit_file', args: { Path: '"/repo/web/src/repos.ts"' } },
          { name: 'run_command', args: { CommandLine: '"agenfk verify abc123 --evidence done"' } },
        ],
      },
    ]);

    const id = readTranscriptIdentity(file);
    expect(id.edits).toEqual(['/repo/web/src/repos.ts']);
    expect(id.advancedCards).toBe(true);
  });

  it('rejects invalid layout, empty files, and symlink escapes outside brain/', () => {
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const wrongName = writeAgyTranscript(
      convId,
      [{ step_index: 0, source: 'USER', created_at: '2026-12-05T01:00:00Z', content: 'hi' }],
      'other.jsonl',
    );
    expect(() => readTranscriptIdentity(wrongName)).toThrow(/layout does not match/);

    const emptyFile = writeAgyTranscript('bbbbbbbb-cccc-dddd-eeee-ffffffffffff', []);
    expect(() => readTranscriptIdentity(emptyFile)).toThrow(/names no session/);

    const outside = path.join(home, 'outside.jsonl');
    fs.writeFileSync(outside, '{"step_index":0,"created_at":"2026-12-05T01:00:00Z"}\n', 'utf8');
    const escapeDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'cccccccc-dddd-eeee-ffff-000000000000', '.system_generated', 'logs');
    fs.mkdirSync(escapeDir, { recursive: true });
    const escapeLink = path.join(escapeDir, 'transcript.jsonl');
    fs.symlinkSync(outside, escapeLink);
    expect(() => readTranscriptIdentity(escapeLink)).toThrow(/not a transcript in a harness session folder/);
  });
});
