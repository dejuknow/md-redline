import { describe, expect, it } from 'vitest';
import { fileLockKey } from './file-lock-key';
import { FileActionTracker } from './routes/file-actions';

describe('fileLockKey', () => {
  it('folds case on macOS and Windows', () => {
    expect(fileLockKey('/Docs/B.md', 'darwin')).toBe(fileLockKey('/docs/b.md', 'darwin'));
    expect(fileLockKey('C:\\Docs\\B.md', 'win32')).toBe(fileLockKey('C:\\docs\\b.md', 'win32'));
  });

  it('folds Unicode normalization on macOS and Windows', () => {
    const composed = '/docs/caf\u00e9.md';
    const decomposed = '/docs/cafe\u0301.md';
    expect(fileLockKey(composed, 'darwin')).toBe(fileLockKey(decomposed, 'darwin'));
    expect(fileLockKey(composed, 'win32')).toBe(fileLockKey(decomposed.toUpperCase(), 'win32'));
  });

  it('keeps the path exact elsewhere', () => {
    expect(fileLockKey('/docs/B.md', 'linux')).toBe('/docs/B.md');
    expect(fileLockKey('/docs/B.md', 'linux')).not.toBe(fileLockKey('/docs/b.md', 'linux'));
    expect(fileLockKey('/docs/cafe\u0301.md', 'freebsd')).toBe('/docs/cafe\u0301.md');
  });
});

describe('FileActionTracker with a folding key', () => {
  it('reads another spelling of a busy path as busy, with its generation', () => {
    const tracker = new FileActionTracker((p) => fileLockKey(p, 'darwin'));
    const end = tracker.begin(['/docs/a.md', '/docs/B.md']);
    expect(tracker.isBusy('/docs/b.md')).toBe(true);
    expect(tracker.generation('/DOCS/b.md')).toBe(tracker.clock());
    end();
    expect(tracker.isBusy('/docs/b.md')).toBe(false);
    expect(tracker.generation('/docs/b.md')).toBe(tracker.clock());
  });

  it('counts a case-only rename once', () => {
    const tracker = new FileActionTracker((p) => fileLockKey(p, 'darwin'));
    const end = tracker.begin(['/docs/a.md', '/docs/A.md']);
    end();
    expect(tracker.isBusy('/docs/a.md')).toBe(false);
  });
});
