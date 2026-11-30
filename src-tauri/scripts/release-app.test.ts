import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs release-app.sh against a throwaway git repo with a local bare origin
// and fake Apple, Rust, npm and GitHub tools on PATH. Nothing here needs the
// network, Xcode or a real signing identity.

const SCRIPT = join(__dirname, 'release-app.sh');
const KEY_ID = 'TESTKEY9876';
const ISSUER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const FAKES: Record<string, string> = {
  uname: `echo "\${FAKE_UNAME:-Darwin}"`,
  rustup: `for t in $FAKE_RUST_TARGETS; do echo "$t"; done`,
  security: `
echo '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Test Co (ABCDE12345)"'
if [ "$FAKE_IDENTITIES" = "2" ]; then
  echo '  2) 89ABCDEF0123456789ABCDEF0123456789ABCDEF "Developer ID Application: Other Co (ZZZZZ99999)"'
fi
if [ "$FAKE_IDENTITIES" = "0" ]; then exit 0; fi
echo "     $FAKE_IDENTITIES valid identities found"`,
  xcrun: `
case "$1 $2" in
  "notarytool history") exit 0 ;;
  "notarytool submit") printf '%s\\n' "$FAKE_NOTARY_SUBMIT_OUT"; exit "$FAKE_NOTARY_SUBMIT_EXIT" ;;
  "notarytool log") echo "NOTARY-LOG-BODY"; exit 0 ;;
  "stapler staple") exit "$FAKE_STAPLE_EXIT" ;;
  *) exit 0 ;;
esac`,
  codesign: `exit 0`,
  spctl: `echo "$*: accepted" >&2; echo "source=$FAKE_SPCTL_SOURCE" >&2`,
  lipo: `echo "$FAKE_LIPO_ARCHS"`,
  hdiutil: `last=""; for a in "$@"; do last="$a"; done; echo FAKEDMG > "$last"`,
  npm: `echo "$FAKE_NPM_VERSION"`,
  npx: `
env > "$FAKE_TMP/npx.env"
app="$CARGO_TARGET_DIR/universal-apple-darwin/release/bundle/macos/md-redline.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>mdr-desktop</string>
</dict>
</plist>
PLIST
echo binary > "$app/Contents/MacOS/mdr-desktop"`,
  gh: `
case "$1 $2" in
  "auth status") exit 0 ;;
  "release view") exit "$FAKE_GH_VIEW_EXIT" ;;
  "release create")
    cp "\${@: -2:1}" "$FAKE_TMP/uploaded.dmg"
    echo "https://github.com/example/repo/releases/tag/untagged-fake"
    exit 0 ;;
  "release download")
    dir=""; pat=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --dir) dir="$2"; shift 2 ;;
        -p) pat="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    cp "$FAKE_TMP/uploaded.dmg" "$dir/$pat"
    if [ "$FAKE_GH_DOWNLOAD_CORRUPT" = "1" ]; then echo corrupt >> "$dir/$pat"; fi
    exit 0 ;;
  *) exit 0 ;;
esac`,
};

interface Fixture {
  tmp: string;
  repo: string;
  bin: string;
  calls: () => string;
}

let fx: Fixture;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function setup(): Fixture {
  const tmp = mkdtempSync(join(tmpdir(), 'mdr-release-'));
  const origin = join(tmp, 'origin.git');
  const repo = join(tmp, 'repo');
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  mkdirSync(origin);
  git(origin, 'init', '--bare', '-b', 'main');

  mkdirSync(join(repo, 'src-tauri', 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'src-tauri', 'src'), { recursive: true });
  git(repo, 'init', '-b', 'main');
  copyFileSync(SCRIPT, join(repo, 'src-tauri', 'scripts', 'release-app.sh'));
  chmodSync(join(repo, 'src-tauri', 'scripts', 'release-app.sh'), 0o755);
  writeFileSync(join(repo, 'src-tauri', 'tauri.conf.json'), '{ "version": "1.0.0" }\n');
  writeFileSync(
    join(repo, 'src-tauri', 'Cargo.toml'),
    '[package]\nname = "mdr-desktop"\nversion = "1.0.0"\n',
  );
  writeFileSync(
    join(repo, 'src-tauri', 'src', 'startup.rs'),
    'pub(crate)  const MIN_MDR_VERSION: &str = "0.16.0";\n',
  );
  writeFileSync(join(repo, '.gitignore'), 'dist-app/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');

  for (const [name, body] of Object.entries(FAKES)) {
    const file = join(bin, name);
    writeFileSync(file, `#!/usr/bin/env bash\necho "${name} $*" >> "$FAKE_LOG"\n${body}\n`);
    chmodSync(file, 0o755);
  }

  writeFileSync(join(tmp, 'key.p8'), 'not a real key\n');
  writeFileSync(
    join(tmp, 'notary.env'),
    `MDR_NOTARY_KEY_PATH=${join(tmp, 'key.p8')}\nMDR_NOTARY_KEY_ID=${KEY_ID}\nMDR_NOTARY_ISSUER=${ISSUER}\n`,
  );

  return {
    tmp,
    repo,
    bin,
    calls: () =>
      existsSync(join(tmp, 'calls.log')) ? readFileSync(join(tmp, 'calls.log'), 'utf8') : '',
  };
}

function run(args: string[], extra: Record<string, string> = {}) {
  const res = spawnSync(
    'bash',
    [join(fx.repo, 'src-tauri', 'scripts', 'release-app.sh'), ...args],
    {
      cwd: fx.repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fx.bin}:${process.env.PATH}`,
        FAKE_LOG: join(fx.tmp, 'calls.log'),
        FAKE_TMP: fx.tmp,
        CARGO_TARGET_DIR: join(fx.tmp, 'target'),
        MDR_NOTARY_ENV: join(fx.tmp, 'notary.env'),
        FAKE_UNAME: 'Darwin',
        FAKE_RUST_TARGETS: 'aarch64-apple-darwin x86_64-apple-darwin',
        FAKE_IDENTITIES: '1',
        FAKE_NOTARY_SUBMIT_OUT: '{"id":"sub-123","status":"Accepted"}',
        FAKE_NOTARY_SUBMIT_EXIT: '0',
        FAKE_STAPLE_EXIT: '0',
        FAKE_SPCTL_SOURCE: 'Notarized Developer ID',
        FAKE_LIPO_ARCHS: 'x86_64 arm64',
        FAKE_NPM_VERSION: '0.16.0',
        FAKE_GH_VIEW_EXIT: '1',
        FAKE_GH_DOWNLOAD_CORRUPT: '0',
        ...extra,
      },
    },
  );
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

function dmgsUnder(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.dmg')) found.push(p);
    }
  };
  walk(dir);
  return found;
}

beforeEach(() => {
  fx = setup();
});

afterEach(() => {
  rmSync(fx.tmp, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('release-app.sh', () => {
  it('--help exits 0 and lists --draft, --notes, --skip-notarize', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--draft');
    expect(r.out).toContain('--notes');
    expect(r.out).toContain('--skip-notarize');
  });

  it('refuses to run off macOS', () => {
    const r = run([], { FAKE_UNAME: 'Linux' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('macOS only');
    expect(fx.calls()).not.toContain('npx');
  });

  it('refuses a dirty tree before building', () => {
    writeFileSync(join(fx.repo, 'junk.txt'), 'x');
    const r = run([]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not clean');
    expect(fx.calls()).not.toContain('npx');
  });

  it('refuses a missing Rust target before building', () => {
    const r = run([], { FAKE_RUST_TARGETS: 'aarch64-apple-darwin' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('x86_64-apple-darwin');
    expect(fx.calls()).not.toContain('npx');
  });

  it('candidate: Accepted → dmg and checksum under candidate/<sha>', () => {
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    const short = git(fx.repo, 'rev-parse', '--short=7', 'HEAD');
    const dir = join(fx.repo, 'dist-app', 'candidate', short);
    const dmg = join(dir, 'md-redline-1.0.0-universal.dmg');
    expect(existsSync(dmg)).toBe(true);
    const hash = createHash('sha256').update(readFileSync(dmg)).digest('hex');
    expect(readFileSync(`${dmg}.sha256`, 'utf8')).toBe(`${hash}  md-redline-1.0.0-universal.dmg\n`);
    const calls = fx.calls();
    expect(calls).toContain('xcrun notarytool submit');
    expect(calls).toContain('xcrun stapler staple');
    expect(calls).toContain('spctl --assess --type open --context context:primary-signature -vv');
    expect(calls).not.toContain('gh release create');
    // The executable name comes from Info.plist, not the bundle name.
    expect(calls).toContain('lipo -archs');
    expect(calls).toContain('Contents/MacOS/mdr-desktop');
  });

  it('Invalid with exit 0 fails, prints the notary log, leaves no dmg', () => {
    const r = run([], { FAKE_NOTARY_SUBMIT_OUT: '{"id":"bad-id","status":"Invalid"}' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('NOTARY-LOG-BODY');
    expect(fx.calls()).toContain('notarytool log bad-id');
    expect(fx.calls()).not.toContain('stapler staple');
    expect(dmgsUnder(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('malformed notary JSON fails and leaves no dmg', () => {
    const r = run([], { FAKE_NOTARY_SUBMIT_OUT: 'this is not json' });
    expect(r.status).not.toBe(0);
    expect(fx.calls()).not.toContain('stapler staple');
    expect(dmgsUnder(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('a failed staple fails and leaves no dmg', () => {
    const r = run([], { FAKE_STAPLE_EXIT: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('stapling the dmg failed');
    expect(dmgsUnder(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('a single-arch executable fails before hdiutil', () => {
    const r = run([], { FAKE_LIPO_ARCHS: 'arm64' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not universal');
    expect(fx.calls()).not.toContain('hdiutil');
  });

  it('--skip-notarize never calls notarytool and passes no API-key vars to npx', () => {
    const r = run(['--skip-notarize'], {
      FAKE_SPCTL_SOURCE: 'Developer ID',
      APPLE_API_KEY: 'stale-key',
    });
    expect(r.status, r.out).toBe(0);
    expect(fx.calls()).not.toContain('notarytool');
    expect(fx.calls()).not.toContain('stapler');
    const env = readFileSync(join(fx.tmp, 'npx.env'), 'utf8');
    expect(env).toContain('APPLE_SIGNING_IDENTITY=');
    expect(env).not.toContain('APPLE_API_KEY');
    expect(env).not.toContain('APPLE_API_ISSUER');
    expect(env).not.toContain('APPLE_API_KEY_PATH');
    expect(
      existsSync(join(fx.repo, 'dist-app', 'local', 'md-redline-1.0.0-universal-unnotarized.dmg')),
    ).toBe(true);
  });

  it('--skip-notarize --draft is refused', () => {
    const r = run(['--skip-notarize', '--draft']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('cannot be combined');
    expect(fx.calls()).not.toContain('npx');
  });

  it('--draft refuses a commit not on origin/main', () => {
    writeFileSync(join(fx.repo, 'extra.txt'), 'x');
    git(fx.repo, 'add', '-A');
    git(fx.repo, 'commit', '-m', 'local only');
    const r = run(['--draft']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not on origin/main');
    expect(fx.calls()).not.toContain('npx');
  });

  it('--draft refuses when npm is below the floor', () => {
    const r = run(['--draft'], { FAKE_NPM_VERSION: '0.15.0' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('below the app');
    expect(fx.calls()).not.toContain('npx');
  });

  it('--draft refuses an existing tag', () => {
    git(fx.repo, 'tag', 'app-v1.0.0');
    const r = run(['--draft']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('app-v1.0.0 already exists');
    expect(fx.calls()).not.toContain('npx');
  });

  it('--draft success: gh release create gets --repo, --target <sha>, --draft, --latest=false, dmg and checksum', () => {
    const r = run(['--draft']);
    expect(r.status, r.out).toBe(0);
    const sha = git(fx.repo, 'rev-parse', 'HEAD');
    const create = fx
      .calls()
      .split('\n')
      .find((l) => l.startsWith('gh release create'));
    expect(create).toBeDefined();
    expect(create).toContain('app-v1.0.0');
    expect(create).toContain('--repo dejuknow/md-redline');
    expect(create).toContain(`--target ${sha}`);
    expect(create).toContain('--draft');
    expect(create).toContain('--latest=false');
    expect(create).toContain('dist-app/md-redline-1.0.0-universal.dmg');
    expect(create).toContain('dist-app/md-redline-1.0.0-universal.dmg.sha256');
    expect(fx.calls()).toContain('gh release download app-v1.0.0');
    expect(r.out).toContain(sha);
    expect(existsSync(join(fx.repo, 'dist-app', 'md-redline-1.0.0-universal.dmg'))).toBe(true);
  });

  it('--draft fails when the downloaded asset hash differs', () => {
    const r = run(['--draft'], { FAKE_GH_DOWNLOAD_CORRUPT: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('differs');
    expect(r.out).toContain('gh release delete');
  });

  it('never prints the key id, issuer or key path; clears APPLE_ID and APPLE_PASSWORD for npx', () => {
    const r = run([], { APPLE_ID: 'someone@example.com', APPLE_PASSWORD: 'app-pass' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(KEY_ID);
    expect(r.out).not.toContain(ISSUER);
    expect(r.out).not.toContain('key.p8');
    expect(r.out).toContain('9876');
    const env = readFileSync(join(fx.tmp, 'npx.env'), 'utf8');
    expect(env).not.toContain('APPLE_ID=');
    expect(env).not.toContain('APPLE_PASSWORD=');
    expect(env).toContain(`APPLE_API_KEY=${KEY_ID}`);
  });
});
