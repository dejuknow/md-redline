#!/usr/bin/env bash
# Build, sign, notarize and verify the md-redline macOS dmg, and optionally
# create a draft GitHub release for it. Never prints secrets: the notary key is
# described only by the last 4 characters of its id, and nothing runs under
# `set -x`.
set -euo pipefail

REPO_SLUG="dejuknow/md-redline"
APP_BUNDLE="md-redline.app"
TARGET_TRIPLE="universal-apple-darwin"

usage() {
  cat <<'USAGE'
Build a signed, notarized, stapled md-redline dmg for macOS.

Usage:
  release-app.sh [--draft] [--notes <file>] [--skip-notarize] [-h|--help]

Modes:
  (default)         Candidate: clean tree, any commit. Writes
                    dist-app/candidate/<short-sha>/md-redline-<version>-universal.dmg
                    and a .sha256 next to it. Use it for the signed run before a merge.
  --draft           Release: clean tree, HEAD must be on origin/main, npm must
                    already carry the minimum md-redline version. Writes
                    dist-app/md-redline-<version>-universal.dmg and a .sha256,
                    then creates a draft GitHub release and checks the upload.
  --skip-notarize   Local test only: signs with the identity, skips notarization
                    and stapling. Writes
                    dist-app/local/md-redline-<version>-universal-unnotarized.dmg.
                    Cannot be combined with --draft.

Every mode builds with the Tauri CLI that package-lock.json pins
(node_modules/.bin/tauri, so run npm ci first) into dist-app/.build, and only
one run builds at a time (dist-app/.build.lock).

Options:
  --notes <file>    Release notes for --draft (default: a short generated body).
  -h, --help        Show this help.

Environment:
  MDR_NOTARY_ENV     File setting MDR_NOTARY_KEY_PATH, MDR_NOTARY_KEY_ID and
                     MDR_NOTARY_ISSUER (default: $HOME/.config/md-redline/notary.env).
  MDR_SIGN_IDENTITY  Developer ID Application identity (default: the only one
                     in the keychain).
USAGE
}

die() {
  echo "Error: $*" >&2
  exit 1
}

DRAFT=false
SKIP_NOTARIZE=false
NOTES_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --draft)
      DRAFT=true
      shift
      ;;
    --skip-notarize)
      SKIP_NOTARIZE=true
      shift
      ;;
    --notes)
      [[ $# -ge 2 ]] || die "--notes needs a file"
      # npm runs scripts from the package root and keeps the caller's folder
      # in INIT_CWD, so a relative path is the caller's.
      case "$2" in
        /*) NOTES_FILE="$2" ;;
        *) NOTES_FILE="${INIT_CWD:-$PWD}/$2" ;;
      esac
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

if $SKIP_NOTARIZE && $DRAFT; then
  die "--skip-notarize cannot be combined with --draft: an unnotarized build never becomes a release"
fi
if [[ -n "$NOTES_FILE" ]] && ! $DRAFT; then
  die "--notes only applies to --draft"
fi

# Notary values stay out of every child process, including ones inherited from
# the caller's environment; they only travel as notarytool arguments and as the
# Tauri build's own APPLE_* variables.
export -n MDR_NOTARY_KEY_PATH MDR_NOTARY_KEY_ID MDR_NOTARY_ISSUER
# No APPLE_* variable from the caller reaches any tool. The Tauri build gets its
# own, exported only in the subshell that runs it.
while IFS= read -r apple_var; do
  unset "$apple_var"
done < <(compgen -v APPLE_ || true)

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Compare numeric major.minor.patch only; ignore any prerelease suffix.
version_at_least() {
  node -e '
    const parse = (v) => String(v).split("-")[0].split("+")[0].split(".").map((n) => parseInt(n, 10) || 0);
    const a = parse(process.argv[1]);
    const b = parse(process.argv[2]);
    for (let i = 0; i < 3; i++) {
      if ((a[i] || 0) > (b[i] || 0)) process.exit(0);
      if ((a[i] || 0) < (b[i] || 0)) process.exit(1);
    }
    process.exit(0);
  ' "$1" "$2"
}

# ---------------------------------------------------------------- preflight

[[ "$(uname -s)" == "Darwin" ]] || die "the desktop release runs on macOS only"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [[ -n "$(git status --porcelain)" ]]; then
  die "the git tree is not clean; commit or remove local changes first"
fi
HEAD_SHA="$(git rev-parse HEAD)"
SHORT_SHA="$(git rev-parse --short=7 HEAD)"

CONF="$REPO_ROOT/src-tauri/tauri.conf.json"
CARGO_TOML="$REPO_ROOT/src-tauri/Cargo.toml"
STARTUP_RS="$REPO_ROOT/src-tauri/src/startup.rs"

VERSION="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version || ""))' "$CONF")"
CARGO_VERSION="$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$CARGO_TOML" | head -1)"
MIN_MDR_VERSION="$(sed -n 's/.*MIN_MDR_VERSION[^"]*"\([0-9][^"]*\)".*/\1/p' "$STARTUP_RS" | head -1)"

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "tauri.conf.json has no usable version (got '$VERSION')"
[[ "$VERSION" == "$CARGO_VERSION" ]] || die "version mismatch: tauri.conf.json says $VERSION, Cargo.toml says ${CARGO_VERSION:-nothing}"
[[ -n "$MIN_MDR_VERSION" ]] || die "could not read MIN_MDR_VERSION from src-tauri/src/startup.rs"

TAG="app-v$VERSION"

# The Tauri CLI package-lock.json pins, run directly: npx could pick up another.
TAURI="$REPO_ROOT/node_modules/.bin/tauri"
[[ -x "$TAURI" ]] || die "the Tauri CLI is missing from node_modules/.bin/tauri; run npm ci"
LOCKED_TAURI="$(node -e '
  const lock = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const cli = (lock.packages || {})["node_modules/@tauri-apps/cli"];
  process.stdout.write(String((cli && cli.version) || ""));
' "$REPO_ROOT/package-lock.json")" || die "could not read package-lock.json"
[[ -n "$LOCKED_TAURI" ]] || die "package-lock.json does not pin @tauri-apps/cli"
tauri_out="$("$TAURI" --version 2>/dev/null)" || die "the Tauri CLI in node_modules/.bin/tauri does not run; run npm ci"
TAURI_VERSION="$(printf '%s\n' "$tauri_out" | head -1 | awk '{print $NF}')"
[[ "$TAURI_VERSION" == "$LOCKED_TAURI" ]] ||
  die "node_modules has Tauri CLI ${TAURI_VERSION:-unknown}, but package-lock.json pins $LOCKED_TAURI; run npm ci"

installed_targets="$(rustup target list --installed 2>/dev/null || true)"
for t in aarch64-apple-darwin x86_64-apple-darwin; do
  grep -qx "$t" <<<"$installed_targets" || die "Rust target $t is not installed (rustup target add $t)"
done

if [[ -n "${MDR_SIGN_IDENTITY:-}" ]]; then
  IDENTITY="$MDR_SIGN_IDENTITY"
else
  identities="$(security find-identity -v -p codesigning | grep 'Developer ID Application' || true)"
  count="$(printf '%s' "$identities" | grep -c . || true)"
  if [[ "$count" -eq 0 ]]; then
    die "no Developer ID Application identity in the keychain (or set MDR_SIGN_IDENTITY)"
  elif [[ "$count" -gt 1 ]]; then
    die "several Developer ID Application identities found; set MDR_SIGN_IDENTITY to pick one"
  fi
  IDENTITY="$(printf '%s' "$identities" | sed -n 's/.*"\(Developer ID Application[^"]*\)".*/\1/p' | head -1)"
  [[ -n "$IDENTITY" ]] || die "could not read the Developer ID Application identity name"
fi

NOTARY_AUTH=()
if ! $SKIP_NOTARIZE; then
  NOTARY_ENV="${MDR_NOTARY_ENV:-$HOME/.config/md-redline/notary.env}"
  if [[ -z "${MDR_NOTARY_KEY_PATH:-}" || -z "${MDR_NOTARY_KEY_ID:-}" || -z "${MDR_NOTARY_ISSUER:-}" ]]; then
    [[ -f "$NOTARY_ENV" ]] || die "notary credentials not found: create $NOTARY_ENV with MDR_NOTARY_KEY_PATH, MDR_NOTARY_KEY_ID and MDR_NOTARY_ISSUER"
    # shellcheck disable=SC1090
    source "$NOTARY_ENV"
  fi
  [[ -n "${MDR_NOTARY_KEY_PATH:-}" && -n "${MDR_NOTARY_KEY_ID:-}" && -n "${MDR_NOTARY_ISSUER:-}" ]] ||
    die "the notary env must set MDR_NOTARY_KEY_PATH, MDR_NOTARY_KEY_ID and MDR_NOTARY_ISSUER"
  [[ -r "$MDR_NOTARY_KEY_PATH" ]] || die "the notary key file is not readable"
  # Keep the values out of every child process; they only travel as notarytool
  # arguments and as the Tauri build's own APPLE_* variables.
  export -n MDR_NOTARY_KEY_PATH MDR_NOTARY_KEY_ID MDR_NOTARY_ISSUER
  NOTARY_AUTH=(--key "$MDR_NOTARY_KEY_PATH" --key-id "$MDR_NOTARY_KEY_ID" --issuer "$MDR_NOTARY_ISSUER")
  echo "Notary: API key ending in ${MDR_NOTARY_KEY_ID: -4}"
  xcrun notarytool history "${NOTARY_AUTH[@]}" >/dev/null 2>&1 ||
    die "notarytool could not authenticate with the configured API key"
fi

if $DRAFT; then
  git fetch --quiet --no-tags origin || die "git fetch origin failed"
  git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null || die "origin/main not found"
  git merge-base --is-ancestor "$HEAD_SHA" refs/remotes/origin/main ||
    die "HEAD is not on origin/main; land the change first, then release from main"

  npm_version="$(npm view md-redline version 2>/dev/null || true)"
  [[ -n "$npm_version" ]] || die "could not read the published md-redline version from npm"
  version_at_least "$npm_version" "$MIN_MDR_VERSION" ||
    die "npm has md-redline $npm_version, below the app's minimum $MIN_MDR_VERSION; publish the npm release first"

  gh auth status >/dev/null 2>&1 || die "gh is not authenticated (gh auth login)"
  if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
    die "tag $TAG already exists locally"
  fi
  # On the repo the release goes to, whatever origin points at.
  tag_rc=0
  tag_err="$(gh api "repos/$REPO_SLUG/git/ref/tags/$TAG" 2>&1 >/dev/null)" || tag_rc=$?
  if [[ "$tag_rc" -eq 0 ]]; then
    die "tag $TAG already exists on $REPO_SLUG"
  fi
  grep -q 'HTTP 404' <<<"$tag_err" ||
    die "could not tell whether tag $TAG exists on $REPO_SLUG (gh api failed: ${tag_err:-no output})"
  view_rc=0
  view_err="$(gh release view "$TAG" --repo "$REPO_SLUG" 2>&1 >/dev/null)" || view_rc=$?
  if [[ "$view_rc" -eq 0 ]]; then
    die "a release for $TAG already exists. Inspect it with: gh release view $TAG --repo $REPO_SLUG ; remove it with: gh release delete $TAG --repo $REPO_SLUG --cleanup-tag"
  fi
  grep -qi 'release not found' <<<"$view_err" ||
    die "could not tell whether a release for $TAG exists (gh release view failed: ${view_err:-no output})"
  if [[ -n "$NOTES_FILE" && ! -f "$NOTES_FILE" ]]; then
    die "notes file not found: $NOTES_FILE"
  fi
fi

# ----------------------------------------------------------- mode and output

if $SKIP_NOTARIZE; then
  MODE="local, unnotarized"
  OUT_DIR="$REPO_ROOT/dist-app/local"
  DMG_NAME="md-redline-$VERSION-universal-unnotarized.dmg"
elif $DRAFT; then
  MODE="draft release"
  OUT_DIR="$REPO_ROOT/dist-app"
  DMG_NAME="md-redline-$VERSION-universal.dmg"
else
  MODE="candidate"
  OUT_DIR="$REPO_ROOT/dist-app/candidate/$SHORT_SHA"
  DMG_NAME="md-redline-$VERSION-universal.dmg"
fi
echo "md-redline $VERSION at $SHORT_SHA ($MODE)"

BUILD_DIR="$REPO_ROOT/dist-app/.build"
BUILD_LOCK="$REPO_ROOT/dist-app/.build.lock"
LOCK_HELD=false

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/mdr-release.XXXXXX")"
cleanup() {
  rm -rf "$STAGE"
  # Only a lock this run took.
  if $LOCK_HELD; then
    rmdir "$BUILD_LOCK" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# One run at a time builds in dist-app/.build, from before the build until the
# verified app is copied into this run's stage.
mkdir -p "$REPO_ROOT/dist-app"
mkdir "$BUILD_LOCK" 2>/dev/null ||
  die "another release build is running (dist-app/.build.lock exists). If none is, remove the lock: rmdir $BUILD_LOCK"
LOCK_HELD=true

# A failed run must never leave an older or partial release-named file behind.
rm -f "$OUT_DIR/$DMG_NAME" "$OUT_DIR/$DMG_NAME.sha256" "$OUT_DIR/.$DMG_NAME.partial" "$OUT_DIR/.$DMG_NAME.sha256.partial"

# --------------------------------------------------------------------- build

# A bundle left by an earlier build never stands in for this one.
rm -rf "$BUILD_DIR/$TARGET_TRIPLE/release/bundle"

echo "Building the universal app with Tauri $TAURI_VERSION"
# The signing and notary values are exported in this subshell alone, so only
# the build sees them, and never travel as command-line arguments.
(
  export CARGO_TARGET_DIR="$BUILD_DIR"
  export APPLE_SIGNING_IDENTITY="$IDENTITY"
  if ! $SKIP_NOTARIZE; then
    export APPLE_API_KEY="$MDR_NOTARY_KEY_ID"
    export APPLE_API_ISSUER="$MDR_NOTARY_ISSUER"
    export APPLE_API_KEY_PATH="$MDR_NOTARY_KEY_PATH"
  fi
  exec "$TAURI" build --target "$TARGET_TRIPLE"
) || die "tauri build failed"

[[ "$(git rev-parse HEAD)" == "$HEAD_SHA" ]] || die "HEAD moved during the build"
[[ -z "$(git status --porcelain)" ]] || die "the build left the git tree dirty"

APP="$BUILD_DIR/$TARGET_TRIPLE/release/bundle/macos/$APP_BUNDLE"
[[ -d "$APP" ]] || die "the built app is missing: $APP"

# ------------------------------------------------- stage and verify the app

# Verify the copy that ships, not the build output.
DMG_ROOT="$STAGE/dmg-root"
mkdir -p "$DMG_ROOT"
if command -v ditto >/dev/null 2>&1; then
  ditto "$APP" "$DMG_ROOT/$APP_BUNDLE"
else
  cp -Rp "$APP" "$DMG_ROOT/$APP_BUNDLE"
fi
ln -s /Applications "$DMG_ROOT/Applications"
SHIP_APP="$DMG_ROOT/$APP_BUNDLE"

PLIST="$SHIP_APP/Contents/Info.plist"
[[ -f "$PLIST" ]] || die "the built app has no Info.plist"
EXE_NAME="$(tr -d '\n' <"$PLIST" | sed -n 's/.*<key>CFBundleExecutable<\/key>[[:space:]]*<string>\([^<]*\)<\/string>.*/\1/p')"
[[ -n "$EXE_NAME" ]] || die "could not read CFBundleExecutable from Info.plist"
EXE="$SHIP_APP/Contents/MacOS/$EXE_NAME"
[[ -f "$EXE" ]] || die "the app executable is missing: Contents/MacOS/$EXE_NAME"

archs="$(lipo -archs "$EXE")" || die "lipo could not read the architectures of $EXE_NAME"
for a in x86_64 arm64; do
  case " $archs " in
    *" $a "*) ;;
    *) die "the app executable is not universal (found: ${archs:-none}); both x86_64 and arm64 are required" ;;
  esac
done

codesign --verify --deep --strict --verbose=2 "$SHIP_APP" || die "the app's code signature does not verify"
if ! $SKIP_NOTARIZE; then
  app_assess="$(spctl --assess --type execute -vv "$SHIP_APP" 2>&1)" || die "Gatekeeper rejects the app: $app_assess"
  grep -q 'source=Notarized Developer ID' <<<"$app_assess" || die "the app is not notarized (Gatekeeper source is not Notarized Developer ID)"
  xcrun stapler validate "$SHIP_APP" >/dev/null || die "the app has no valid stapled ticket"
fi

# The verified app is in the stage; the build folder is free for another run.
rmdir "$BUILD_LOCK"
LOCK_HELD=false

# ------------------------------------------------------------- build the dmg

DMG="$STAGE/$DMG_NAME"
hdiutil create -volname md-redline -srcfolder "$DMG_ROOT" -ov -format UDZO "$DMG" >/dev/null ||
  die "hdiutil could not create the dmg"
[[ -f "$DMG" ]] || die "the dmg was not created"

codesign --force --timestamp --sign "$IDENTITY" "$DMG" || die "signing the dmg failed"

if ! $SKIP_NOTARIZE; then
  echo "Submitting the dmg for notarization (this waits for Apple)"
  submit_rc=0
  submit_out="$(xcrun notarytool submit "$DMG" --wait --output-format json "${NOTARY_AUTH[@]}")" || submit_rc=$?
  parsed="$(printf '%s' "$submit_out" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const j = JSON.parse(s);
        process.stdout.write(String(j.status || "") + "|" + String(j.id || ""));
      } catch {
        process.stdout.write("|");
      }
    });
  ')"
  n_status="${parsed%%|*}"
  n_id="${parsed#*|}"
  if [[ "$n_status" != "Accepted" || "$submit_rc" -ne 0 ]]; then
    echo "Notarization did not succeed (status: ${n_status:-unreadable}, exit: $submit_rc)." >&2
    if [[ -n "$n_id" ]]; then
      echo "Notary log for submission $n_id:" >&2
      xcrun notarytool log "$n_id" "${NOTARY_AUTH[@]}" >&2 || true
    else
      echo "The notary reply had no submission id, so there is no log to fetch." >&2
    fi
    exit 1
  fi
  echo "Notarization accepted"

  xcrun stapler staple "$DMG" || die "stapling the dmg failed"
  xcrun stapler validate "$DMG" >/dev/null || die "the stapled dmg does not validate"

  dmg_assess="$(spctl --assess --type open --context context:primary-signature -vv "$DMG" 2>&1)" ||
    die "Gatekeeper rejects the dmg: $dmg_assess"
  grep -q 'source=Notarized Developer ID' <<<"$dmg_assess" || die "the dmg is not notarized (Gatekeeper source is not Notarized Developer ID)"
fi
codesign --verify "$DMG" || die "the dmg's code signature does not verify"

DMG_HASH="$(sha256_of "$DMG")"
SUM="$DMG.sha256"
printf '%s  %s\n' "$DMG_HASH" "$DMG_NAME" >"$SUM"
SUM_HASH="$(sha256_of "$SUM")"

# ------------------------------------------------------------ draft release

# Uploaded from the stage, and read back, before anything reaches dist-app.
if $DRAFT; then
  if [[ -n "$NOTES_FILE" ]]; then
    NOTES="$NOTES_FILE"
  else
    NOTES="$STAGE/notes.md"
    cat >"$NOTES" <<NOTES_EOF
Download $DMG_NAME, open it and drag md-redline to Applications.

Requires md-redline $MIN_MDR_VERSION or later from npm (npm install -g md-redline), Node.js 20 or later, and macOS 11 or later.

Commit: $HEAD_SHA
SHA-256: $DMG_HASH
NOTES_EOF
  fi

  INSPECT="The draft is left for inspection: gh release view $TAG --repo $REPO_SLUG ; remove it with: gh release delete $TAG --repo $REPO_SLUG --cleanup-tag"

  release_url="$(gh release create "$TAG" --repo "$REPO_SLUG" --target "$HEAD_SHA" --draft --latest=false \
    --title "md-redline for macOS $VERSION" --notes-file "$NOTES" \
    "$DMG" "$SUM")" ||
    die "gh release create failed. Check for a partial draft: gh release view $TAG --repo $REPO_SLUG ; remove it with: gh release delete $TAG --repo $REPO_SLUG --cleanup-tag"

  view_json="$(gh release view "$TAG" --repo "$REPO_SLUG" --json targetCommitish,isDraft)" ||
    die "could not read the new release back. $INSPECT"
  draft_info="$(printf '%s' "$view_json" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const j = JSON.parse(s);
        process.stdout.write(String(j.targetCommitish || "") + "|" + String(j.isDraft === true));
      } catch {
        process.stdout.write("|false");
      }
    });
  ')"
  draft_target="${draft_info%%|*}"
  draft_flag="${draft_info#*|}"
  [[ "$draft_flag" == "true" ]] || die "the release for $TAG is not a draft. $INSPECT"
  [[ "$draft_target" == "$HEAD_SHA" ]] ||
    die "the draft targets ${draft_target:-nothing}, not $HEAD_SHA. $INSPECT"

  mkdir -p "$STAGE/download"
  gh release download "$TAG" --repo "$REPO_SLUG" -p "$DMG_NAME" -p "$DMG_NAME.sha256" --dir "$STAGE/download" ||
    die "could not download the draft's assets back. $INSPECT"
  downloaded_hash="$(sha256_of "$STAGE/download/$DMG_NAME")"
  [[ "$downloaded_hash" == "$DMG_HASH" ]] ||
    die "the draft's dmg hash ($downloaded_hash) differs from the local one ($DMG_HASH). $INSPECT"
  [[ "$(sha256_of "$STAGE/download/$DMG_NAME.sha256")" == "$SUM_HASH" ]] ||
    die "the draft's checksum file differs from the local one. $INSPECT"
fi

# ---------------------------------------------------------------- promote

# Only a fully verified dmg leaves the staging folder, its checksum first, so
# a release-named dmg never sits there without one.
mkdir -p "$OUT_DIR"
mv -f "$SUM" "$OUT_DIR/.$DMG_NAME.sha256.partial"
mv -f "$DMG" "$OUT_DIR/.$DMG_NAME.partial"
mv -f "$OUT_DIR/.$DMG_NAME.sha256.partial" "$OUT_DIR/$DMG_NAME.sha256"
mv -f "$OUT_DIR/.$DMG_NAME.partial" "$OUT_DIR/$DMG_NAME"
echo "Wrote $OUT_DIR/$DMG_NAME"
echo "SHA-256: $DMG_HASH"

if $DRAFT; then
  echo "Draft release: $release_url"
  echo "Commit: $HEAD_SHA"
  echo "After publishing the release, update the README download links to point at $TAG."
fi
