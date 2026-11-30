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
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs release-app.sh against a throwaway git repo with a local bare origin
// and fake Apple, Rust, npm, Tauri and GitHub tools on PATH. Nothing here
// needs the network, Xcode or a real signing identity, and nothing reads the
// caller's git config, git hooks or home folder.

const SCRIPT = join(__dirname, 'release-app.sh');
const KEY_ID = 'TESTKEY9876';
const ISSUER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const TAURI_CLI_VERSION = '2.11.5';

// The only variables a fake tool records, and only these: never the whole
// environment.
const RECORDED_VARS = [
  'APPLE_SIGNING_IDENTITY',
  'APPLE_API_KEY',
  'APPLE_API_ISSUER',
  'APPLE_API_KEY_PATH',
  'APPLE_ID',
  'APPLE_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'MDR_NOTARY_KEY_PATH',
  'MDR_NOTARY_KEY_ID',
  'MDR_NOTARY_ISSUER',
  'CARGO_TARGET_DIR',
];
const RECORD = `for v in ${RECORDED_VARS.join(' ')}; do if [ -n "\${!v+x}" ]; then echo "$v=\${!v}"; fi; done`;

// The fake lockfile-installed Tauri CLI (node_modules/.bin/tauri).
const FAKE_TAURI = `#!/usr/bin/env bash
echo "tauri $*" >> "$FAKE_LOG"
if [ "$1" = "--version" ]; then echo "tauri-cli \${FAKE_TAURI_VERSION:-${TAURI_CLI_VERSION}}"; exit 0; fi
{ ${RECORD}; } > "$FAKE_TMP/tauri.env"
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
echo binary > "$app/Contents/MacOS/mdr-desktop"
`;

const FAKES: Record<string, string> = {
  uname: `echo "\${FAKE_UNAME:-Darwin}"`,
  rustup: `for t in $FAKE_RUST_TARGETS; do echo "$t"; done`,
  security: `
n="$FAKE_IDENTITIES"
i=1
while [ "$i" -le "$n" ]; do
  printf '  %s) %s0 "Developer ID Application: Test Co %s (ABCDE1234%s)"\\n' "$i" "0123456789ABCDEF0123456789ABCDEF012345" "$i" "$i"
  i=$((i + 1))
done
echo "     $n valid identities found"`,
  xcrun: `
case "$1 $2" in
  "notarytool history") exit 0 ;;
  "notarytool submit") printf '%s\\n' "$FAKE_NOTARY_SUBMIT_OUT"; exit "$FAKE_NOTARY_SUBMIT_EXIT" ;;
  "notarytool log") echo "NOTARY-LOG-BODY"; exit 0 ;;
  "stapler staple") exit "$FAKE_STAPLE_EXIT" ;;
  *) exit 0 ;;
esac`,
  codesign: `
if [ "$1" = "--verify" ] && [[ "$2" == *.dmg ]]; then exit "$FAKE_CODESIGN_DMG_VERIFY_EXIT"; fi
exit 0`,
  spctl: `
src="$FAKE_SPCTL_SOURCE"
case "$*" in *"--type open"*) src="$FAKE_SPCTL_OPEN_SOURCE" ;; esac
echo "$*: accepted" >&2
echo "source=$src" >&2`,
  lipo: `echo "$FAKE_LIPO_ARCHS"`,
  hdiutil: `last=""; for a in "$@"; do last="$a"; done; echo FAKEDMG > "$last"`,
  npm: `echo "$FAKE_NPM_VERSION"`,
  // The script runs the lockfile's Tauri CLI itself, never through npx.
  npx: `exit 1`,
  gh: `
case "$1 $2" in
  "auth status") exit 0 ;;
  "api repos/dejuknow/md-redline/git/ref/tags/app-v1.0.0")
    case "$FAKE_GH_TAG" in
      present) echo '{"ref":"refs/tags/app-v1.0.0"}'; exit 0 ;;
      error) echo "HTTP 502: bad gateway" >&2; exit 1 ;;
      *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
    esac ;;
  "release view")
    case " $* " in
      *" --json "*)
        target="\${FAKE_GH_TARGET:-$(cat "$FAKE_TMP/created-target")}"
        printf '{"targetCommitish":"%s","isDraft":%s}\\n' "$target" "$FAKE_GH_IS_DRAFT"
        exit 0 ;;
    esac
    if [ "$FAKE_GH_VIEW_EXIT" = "1" ]; then echo "release not found" >&2; fi
    if [ "$FAKE_GH_VIEW_EXIT" = "4" ]; then echo "HTTP 502: bad gateway" >&2; fi
    exit "$FAKE_GH_VIEW_EXIT" ;;
  "release create")
    mkdir -p "$FAKE_TMP/uploaded"
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--target" ]; then echo "$a" > "$FAKE_TMP/created-target"; fi
      case "$a" in *.dmg | *.sha256) cp "$a" "$FAKE_TMP/uploaded/" ;; esac
      prev="$a"
    done
    echo "https://github.com/example/repo/releases/tag/untagged-fake"
    exit 0 ;;
  "release download")
    dir=""; pats=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --dir) dir="$2"; shift 2 ;;
        -p) pats+=("$2"); shift 2 ;;
        *) shift ;;
      esac
    done
    for pat in "\${pats[@]}"; do
      cp "$FAKE_TMP/uploaded/$pat" "$dir/$pat"
      case "$pat" in
        *.dmg) if [ "$FAKE_GH_DOWNLOAD_CORRUPT" = "1" ]; then echo corrupt >> "$dir/$pat"; fi ;;
        *.sha256) if [ "$FAKE_GH_DOWNLOAD_CORRUPT_SUM" = "1" ]; then echo corrupt >> "$dir/$pat"; fi ;;
      esac
    done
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

// The caller's own signing, notary, git and home settings must never leak
// into a run.
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('GIT_') || k.startsWith('MDR_NOTARY_') || k === 'MDR_SIGN_IDENTITY') continue;
    if (k === 'TMPDIR' || k === 'INIT_CWD' || k === 'HOME' || k === 'ZDOTDIR') continue;
    if (k === 'ENV' || k === 'BASH_ENV' || k.startsWith('APPLE_') || k === 'CARGO_TARGET_DIR') {
      continue;
    }
    env[k] = v;
  }
  return env;
}

// Git that reads no system or global config, runs no hooks and has a home of
// its own inside the fixture. Used for the fixture's own git and the script's.
function isolatedGitEnv(tmp: string): Record<string, string> {
  return {
    HOME: join(tmp, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: join(tmp, 'no-hooks'),
  };
}

let gitTmp = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cleanEnv(),
      ...isolatedGitEnv(gitTmp),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function setup(): Fixture {
  const tmp = mkdtempSync(join(tmpdir(), 'mdr-release-'));
  gitTmp = tmp;
  mkdirSync(join(tmp, 'home'));
  mkdirSync(join(tmp, 'no-hooks'));
  const origin = join(tmp, 'origin.git');
  const repo = join(tmp, 'repo');
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  mkdirSync(join(tmp, 'stage-tmp'));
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
  writeFileSync(
    join(repo, 'package-lock.json'),
    `${JSON.stringify({ packages: { 'node_modules/@tauri-apps/cli': { version: TAURI_CLI_VERSION } } })}\n`,
  );
  writeFileSync(join(repo, '.gitignore'), 'dist-app/\nnode_modules/\n');
  mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', '.bin', 'tauri'), FAKE_TAURI);
  chmodSync(join(repo, 'node_modules', '.bin', 'tauri'), 0o755);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');

  for (const [name, body] of Object.entries(FAKES)) {
    const file = join(bin, name);
    writeFileSync(
      file,
      `#!/usr/bin/env bash\necho "${name} $*" >> "$FAKE_LOG"\n{ ${RECORD}; } > "$FAKE_TMP/env-${name}.last"\n${body}\n`,
    );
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
        ...cleanEnv(),
        ...isolatedGitEnv(fx.tmp),
        PATH: `${fx.bin}:${process.env.PATH}`,
        TMPDIR: join(fx.tmp, 'stage-tmp'),
        FAKE_CODESIGN_DMG_VERIFY_EXIT: '0',
        FAKE_SPCTL_OPEN_SOURCE: 'Notarized Developer ID',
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
        FAKE_GH_TAG: 'absent',
        FAKE_GH_IS_DRAFT: 'true',
        FAKE_GH_DOWNLOAD_CORRUPT: '0',
        FAKE_GH_DOWNLOAD_CORRUPT_SUM: '0',
        ...extra,
      },
    },
  );
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

// Release-named files directly in dist-app (the --draft output folder).
function releaseFilesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith('md-redline-'));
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
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('refuses a dirty tree before building', () => {
    writeFileSync(join(fx.repo, 'junk.txt'), 'x');
    const r = run([]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not clean');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('refuses a missing Rust target before building', () => {
    const r = run([], { FAKE_RUST_TARGETS: 'aarch64-apple-darwin' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('x86_64-apple-darwin');
    expect(fx.calls()).not.toContain('tauri build');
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

  it('--skip-notarize never calls notarytool and passes no API-key vars to tauri', () => {
    const r = run(['--skip-notarize'], {
      FAKE_SPCTL_SOURCE: 'Developer ID',
      APPLE_API_KEY: 'stale-key',
    });
    expect(r.status, r.out).toBe(0);
    expect(fx.calls()).not.toContain('notarytool');
    expect(fx.calls()).not.toContain('stapler');
    const env = readFileSync(join(fx.tmp, 'tauri.env'), 'utf8');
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
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft refuses a commit not on origin/main', () => {
    writeFileSync(join(fx.repo, 'extra.txt'), 'x');
    git(fx.repo, 'add', '-A');
    git(fx.repo, 'commit', '-m', 'local only');
    const r = run(['--draft']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not on origin/main');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft refuses when npm is below the floor', () => {
    const r = run(['--draft'], { FAKE_NPM_VERSION: '0.15.0' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('below the app');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft refuses an existing tag', () => {
    git(fx.repo, 'tag', 'app-v1.0.0');
    const r = run(['--draft']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('app-v1.0.0 already exists');
    expect(fx.calls()).not.toContain('tauri build');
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
    // Uploaded from the stage, before anything is promoted into dist-app.
    expect(create).toContain(`${join(fx.tmp, 'stage-tmp')}/`);
    expect(create).not.toContain('dist-app/');
    expect(create).toMatch(/\/md-redline-1\.0\.0-universal\.dmg /);
    expect(create).toMatch(/\/md-redline-1\.0\.0-universal\.dmg\.sha256$/);
    const calls = fx.calls();
    expect(calls).toContain(
      'gh release view app-v1.0.0 --repo dejuknow/md-redline --json targetCommitish,isDraft',
    );
    const download = calls.split('\n').find((l) => l.startsWith('gh release download'));
    expect(download).toContain('-p md-redline-1.0.0-universal.dmg ');
    expect(download).toContain('-p md-redline-1.0.0-universal.dmg.sha256');
    expect(r.out).toContain(sha);
    const dmg = join(fx.repo, 'dist-app', 'md-redline-1.0.0-universal.dmg');
    expect(releaseFilesIn(join(fx.repo, 'dist-app')).sort()).toEqual([
      'md-redline-1.0.0-universal.dmg',
      'md-redline-1.0.0-universal.dmg.sha256',
    ]);
    const hash = createHash('sha256').update(readFileSync(dmg)).digest('hex');
    expect(readFileSync(`${dmg}.sha256`, 'utf8')).toBe(`${hash}  md-redline-1.0.0-universal.dmg\n`);
  });

  it('--draft fails when the downloaded dmg differs and promotes nothing', () => {
    const r = run(['--draft'], { FAKE_GH_DOWNLOAD_CORRUPT: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('differs');
    expect(r.out).toContain('gh release view app-v1.0.0 --repo dejuknow/md-redline');
    expect(r.out).toContain('gh release delete');
    expect(releaseFilesIn(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('--draft fails when the downloaded checksum differs and promotes nothing', () => {
    const r = run(['--draft'], { FAKE_GH_DOWNLOAD_CORRUPT_SUM: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('checksum');
    expect(r.out).toContain('gh release delete');
    expect(releaseFilesIn(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('--draft stops when the draft does not target the commit', () => {
    const r = run(['--draft'], { FAKE_GH_TARGET: 'f'.repeat(40) });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('targets');
    expect(r.out).toContain('gh release delete');
    expect(fx.calls()).not.toContain('gh release download');
    expect(releaseFilesIn(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('--draft stops when the release it created is not a draft', () => {
    const r = run(['--draft'], { FAKE_GH_IS_DRAFT: 'false' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not a draft');
    expect(releaseFilesIn(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('never prints the key id, issuer or key path; clears APPLE_ID and APPLE_PASSWORD for tauri', () => {
    const r = run([], { APPLE_ID: 'someone@example.com', APPLE_PASSWORD: 'app-pass' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(KEY_ID);
    expect(r.out).not.toContain(ISSUER);
    expect(r.out).not.toContain('key.p8');
    expect(r.out).toContain('9876');
    const env = readFileSync(join(fx.tmp, 'tauri.env'), 'utf8');
    expect(env).not.toContain('APPLE_ID=');
    expect(env).not.toContain('APPLE_PASSWORD=');
    expect(env).toContain(`APPLE_API_KEY=${KEY_ID}`);
  });

  it('--draft refuses when a release for the tag already exists', () => {
    const r = run(['--draft'], { FAKE_GH_VIEW_EXIT: '0' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('already exists');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft fails closed when gh release view fails for another reason', () => {
    const r = run(['--draft'], { FAKE_GH_VIEW_EXIT: '4' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('could not tell');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft refuses a tag that exists on dejuknow/md-redline', () => {
    const r = run(['--draft'], { FAKE_GH_TAG: 'present' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('already exists on dejuknow/md-redline');
    expect(fx.calls()).toContain('gh api repos/dejuknow/md-redline/git/ref/tags/app-v1.0.0');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft checks the tag on dejuknow/md-redline, not on origin', () => {
    // A tag on origin (a fork, say) does not block the release.
    git(fx.repo, 'tag', 'app-v1.0.0');
    git(fx.repo, 'push', '-q', 'origin', 'app-v1.0.0');
    git(fx.repo, 'tag', '-d', 'app-v1.0.0');
    const r = run(['--draft']);
    expect(r.status, r.out).toBe(0);
  });

  it('--draft stops when the tag lookup fails for another reason', () => {
    const r = run(['--draft'], { FAKE_GH_TAG: 'error' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('could not tell whether tag app-v1.0.0 exists');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('--draft compares npm versions numerically (0.9.0 is below 0.16.0)', () => {
    const r = run(['--draft'], { FAKE_NPM_VERSION: '0.9.0' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('below the app');
  });

  it('a dmg Gatekeeper rejection leaves no release-named file', () => {
    const r = run([], { FAKE_SPCTL_OPEN_SOURCE: 'Unnotarized Developer ID' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('dmg is not notarized');
    expect(dmgsUnder(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('a failing final codesign --verify leaves no release-named file', () => {
    const r = run([], { FAKE_CODESIGN_DMG_VERIFY_EXIT: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("dmg's code signature");
    expect(dmgsUnder(join(fx.repo, 'dist-app'))).toEqual([]);
  });

  it('a failed run removes an older release-named file and cleans its stage', () => {
    expect(run([]).status).toBe(0);
    const short = git(fx.repo, 'rev-parse', '--short=7', 'HEAD');
    const dir = join(fx.repo, 'dist-app', 'candidate', short);
    expect(readdirSync(dir).sort()).toEqual([
      'md-redline-1.0.0-universal.dmg',
      'md-redline-1.0.0-universal.dmg.sha256',
    ]);
    const r = run([], { FAKE_STAPLE_EXIT: '1' });
    expect(r.status).not.toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    expect(readdirSync(join(fx.tmp, 'stage-tmp'))).toEqual([]);
  });

  it('refuses zero Developer ID identities and refuses two', () => {
    const none = run([], { FAKE_IDENTITIES: '0' });
    expect(none.status).not.toBe(0);
    expect(none.out).toContain('no Developer ID');
    const two = run([], { FAKE_IDENTITIES: '2' });
    expect(two.status).not.toBe(0);
    expect(two.out).toContain('several');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('keeps exported notary values out of every child process', () => {
    const r = run([], {
      MDR_NOTARY_KEY_PATH: join(fx.tmp, 'key.p8'),
      MDR_NOTARY_KEY_ID: KEY_ID,
      MDR_NOTARY_ISSUER: ISSUER,
    });
    expect(r.status, r.out).toBe(0);
    for (const f of ['tauri.env', 'env-hdiutil.last', 'env-security.last', 'env-codesign.last']) {
      expect(readFileSync(join(fx.tmp, f), 'utf8'), f).not.toMatch(
        /MDR_NOTARY_(KEY_PATH|KEY_ID|ISSUER)/,
      );
    }
  });

  it('keeps notary values out of children when the env file exports them', () => {
    writeFileSync(
      join(fx.tmp, 'notary.env'),
      `export MDR_NOTARY_KEY_PATH=${join(fx.tmp, 'key.p8')}\nexport MDR_NOTARY_KEY_ID=${KEY_ID}\nexport MDR_NOTARY_ISSUER=${ISSUER}\n`,
    );
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    for (const f of ['tauri.env', 'env-hdiutil.last', 'env-xcrun.last']) {
      expect(readFileSync(join(fx.tmp, f), 'utf8'), f).not.toMatch(
        /MDR_NOTARY_(KEY_PATH|KEY_ID|ISSUER)/,
      );
    }
  });

  it('--notes is resolved to an absolute path', () => {
    writeFileSync(join(fx.tmp, 'notes.md'), 'hello\n');
    const r = run(['--draft', '--notes', '../notes.md']);
    expect(r.status, r.out).toBe(0);
    expect(fx.calls()).toMatch(/--notes-file \//);
  });

  it('builds into dist-app/.build with the lockfile Tauri CLI and releases the lock', () => {
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    const env = readFileSync(join(fx.tmp, 'tauri.env'), 'utf8');
    // The caller's CARGO_TARGET_DIR (fx.tmp/target in run()) is not used.
    expect(env).toContain(`CARGO_TARGET_DIR=${realpathSync(fx.repo)}/dist-app/.build\n`);
    const calls = fx.calls();
    expect(calls).toContain('tauri --version');
    expect(calls).toContain('tauri build --target universal-apple-darwin');
    expect(existsSync(join(fx.repo, 'dist-app', '.build.lock'))).toBe(false);
  });

  it('refuses to build while another run holds the build lock', () => {
    mkdirSync(join(fx.repo, 'dist-app', '.build.lock'), { recursive: true });
    const r = run([]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('another release build');
    expect(r.out).toContain('dist-app/.build.lock');
    expect(fx.calls()).not.toContain('tauri build');
    // Not this run's lock, so it is left alone.
    expect(existsSync(join(fx.repo, 'dist-app', '.build.lock'))).toBe(true);
  });

  it('refuses a missing lockfile Tauri CLI', () => {
    rmSync(join(fx.repo, 'node_modules', '.bin', 'tauri'));
    const r = run([]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('Tauri CLI');
    expect(r.out).toContain('npm ci');
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('refuses a Tauri CLI whose version differs from package-lock.json', () => {
    const r = run([], { FAKE_TAURI_VERSION: '2.10.0' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('2.10.0');
    expect(r.out).toContain(TAURI_CLI_VERSION);
    expect(fx.calls()).not.toContain('tauri build');
  });

  it('no tool but the Tauri build sees an APPLE_ variable, even ones the caller exported', () => {
    const r = run([], {
      APPLE_ID: 'someone@example.com',
      APPLE_PASSWORD: 'app-pass',
      APPLE_TEAM_ID: 'TEAM123',
      APPLE_API_KEY: 'stale-key',
      APPLE_SIGNING_IDENTITY: 'Stale Identity',
      APPLE_CERTIFICATE: 'stale-cert',
    });
    expect(r.status, r.out).toBe(0);
    const tools = ['uname', 'rustup', 'security', 'xcrun', 'codesign', 'spctl', 'lipo', 'hdiutil'];
    for (const tool of tools) {
      expect(readFileSync(join(fx.tmp, `env-${tool}.last`), 'utf8'), tool).not.toMatch(/^APPLE_/m);
    }
    const env = readFileSync(join(fx.tmp, 'tauri.env'), 'utf8');
    expect(env).toContain(
      'APPLE_SIGNING_IDENTITY=Developer ID Application: Test Co 1 (ABCDE12341)',
    );
    expect(env).toContain(`APPLE_API_KEY=${KEY_ID}\n`);
    expect(env).not.toMatch(/^APPLE_(ID|PASSWORD|TEAM_ID|CERTIFICATE)=/m);
  });

  it('fixture git reads no config outside the fixture', () => {
    // Only the repo's own config (a relative path) and the hooksPath override.
    const origins = git(fx.repo, 'config', '--list', '--show-origin')
      .split('\n')
      .map((l) => l.split('\t')[0]);
    expect(origins).toContain('command line:');
    for (const origin of origins) {
      expect(['command line:', 'file:.git/config'], origin).toContain(origin);
    }
    expect(git(fx.repo, 'config', 'core.hooksPath')).toBe(join(fx.tmp, 'no-hooks'));
  });

  it('--notes resolves a relative path against INIT_CWD, where npm was run', () => {
    // npm runs the script from the package root and records the caller's
    // folder in INIT_CWD.
    const caller = join(fx.tmp, 'caller');
    mkdirSync(caller);
    writeFileSync(join(caller, 'notes.md'), 'hello\n');
    const r = run(['--draft', '--notes', 'notes.md'], { INIT_CWD: caller });
    expect(r.status, r.out).toBe(0);
    expect(fx.calls()).toContain(`--notes-file ${join(caller, 'notes.md')}`);
  });
});
