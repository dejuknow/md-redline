//! Pure logic for a desktop server start attempt: probing the user's shell for
//! `mdr`, diagnosing why a start failed, and coordinating overlapping attempts.

use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

pub(crate) const MIN_MDR_VERSION: &str = "0.16.0";

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum StartErrorKind {
    Missing,
    Outdated,
    NoNode,
    Failed,
}

impl StartErrorKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            StartErrorKind::Missing => "missing",
            StartErrorKind::Outdated => "outdated",
            StartErrorKind::NoNode => "no_node",
            StartErrorKind::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum StartState {
    Starting,
    Error {
        kind: StartErrorKind,
        found: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Probe {
    pub(crate) mdr: bool,
    pub(crate) node: bool,
    pub(crate) version: Option<String>,
}

/// The probe script. It has no single quotes so it can be wrapped in `sh -c '...'`.
const PROBE_SCRIPT: &str = r#"if command -v mdr >/dev/null 2>&1; then echo MDR_PROBE_MDR=1; else echo MDR_PROBE_MDR=0; fi; if command -v node >/dev/null 2>&1; then echo MDR_PROBE_NODE=1; else echo MDR_PROBE_NODE=0; fi; echo "MDR_PROBE_VERSION=$(mdr --version 2>/dev/null | tail -n 1)""#;

/// The `-c` argument for the user's login shell. POSIX shells run the script
/// directly; anything else (fish, nu, ...) hands it to `/bin/sh`.
pub(crate) fn probe_shell_arg(shell: &str) -> String {
    let name = shell.rsplit('/').next().unwrap_or(shell);
    if matches!(name, "zsh" | "bash" | "sh" | "dash") {
        PROBE_SCRIPT.to_string()
    } else {
        format!("/bin/sh -c '{PROBE_SCRIPT}'")
    }
}

/// Whether every probe marker has printed in full: each on a line of its
/// own, ended by a newline. The version line prints last, so until its
/// newline arrives the version may still be coming.
pub(crate) fn probe_complete(output: &str) -> bool {
    let ended = |marker: &str| {
        output
            .split_inclusive('\n')
            .any(|line| line.ends_with('\n') && line.trim_start().starts_with(marker))
    };
    ["MDR_PROBE_MDR=", "MDR_PROBE_NODE=", "MDR_PROBE_VERSION="]
        .into_iter()
        .all(ended)
}

/// Reads the probe markers out of whatever the shell's rc files also printed.
pub(crate) fn parse_probe(output: &str) -> Option<Probe> {
    let mut mdr = None;
    let mut node = None;
    let mut version = None;
    for line in output.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("MDR_PROBE_MDR=") {
            mdr = Some(v == "1");
        } else if let Some(v) = line.strip_prefix("MDR_PROBE_NODE=") {
            node = Some(v == "1");
        } else if let Some(v) = line.strip_prefix("MDR_PROBE_VERSION=") {
            let v = v.trim();
            version = (!v.is_empty()).then(|| v.to_string());
        }
    }
    Some(Probe {
        mdr: mdr?,
        node: node?,
        version,
    })
}

/// Finds the first `major.minor.patch` in the text, ignoring any pre-release suffix.
pub(crate) fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    text.split_whitespace().find_map(|token| {
        let token = token.trim_start_matches('v');
        let core = token.split(['-', '+']).next()?;
        let mut parts = core.split('.');
        let version = (
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        );
        parts.next().is_none().then_some(version)
    })
}

pub(crate) fn meets_floor(found: &str, min: &str) -> Option<bool> {
    Some(parse_version(found)? >= parse_version(min)?)
}

/// Explains a failed start. Always an error: the caller only asks after a start failed.
pub(crate) fn classify(probe: Option<&Probe>, min: &str) -> StartState {
    let error = |kind, found| StartState::Error { kind, found };
    let Some(probe) = probe else {
        return error(StartErrorKind::Failed, None);
    };
    if !probe.mdr {
        return error(StartErrorKind::Missing, None);
    }
    if !probe.node {
        return error(StartErrorKind::NoNode, None);
    }
    let version = probe.version.clone();
    match version.as_deref().and_then(|v| meets_floor(v, min)) {
        Some(false) => error(StartErrorKind::Outdated, version),
        Some(true) => error(StartErrorKind::Failed, version),
        None => error(StartErrorKind::Failed, None),
    }
}

/// JS for the loading page: stores the state, then renders it if the page is ready.
pub(crate) fn start_state_script(state: &StartState) -> String {
    let value = match state {
        StartState::Starting => serde_json::json!({ "state": "starting" }),
        StartState::Error { kind, found } => serde_json::json!({
            "state": "error",
            "kind": kind.as_str(),
            "found": found,
            "min": MIN_MDR_VERSION,
        }),
    };
    let json = serde_json::to_string(&value)
        .unwrap_or_default()
        .replace('<', "\\u003c");
    format!(
        "window.__mdrStartPending = {json}; if (typeof window.__mdrStartState === 'function') window.__mdrStartState(window.__mdrStartPending);"
    )
}

/// `exit` is the launcher's `try_wait` result: `None` while it still runs,
/// `Some(None)` when a signal killed it.
pub(crate) fn launcher_gave_up(exit: Option<Option<i32>>) -> bool {
    match exit {
        None => false,
        Some(Some(code)) => code != 0,
        Some(None) => true,
    }
}

/// A launcher that fails sooner than this never got to start a server: no
/// mdr exits 127 in milliseconds, and an mdr without `--no-open` exits 1 at
/// once. Later, a failure is the CLI's own 15s start timeout, and the server
/// it detached may still be booting.
pub(crate) const EARLY_EXIT: Duration = Duration::from_secs(10);
/// How long a server is still looked for after an early failure, in case
/// one was started another way.
pub(crate) const EXIT_GRACE: Duration = Duration::from_secs(2);

/// How long to keep looking for a server once the launcher has exited
/// `exited_after` into the attempt: `Some(grace)` after an early failure,
/// `None` to look on until the attempt's own deadline. `exit` is as in
/// `launcher_gave_up`.
pub(crate) fn exit_grace(exit: Option<Option<i32>>, exited_after: Duration) -> Option<Duration> {
    (launcher_gave_up(exit) && exited_after < EARLY_EXIT).then_some(EXIT_GRACE)
}

/// True only for the app's own loading page: the bundled one at
/// tauri://localhost, or under `tauri dev` the same page on the CLI's dev
/// server, `dev_url` (the caller passes it only in debug builds).
pub(crate) fn is_bundled_page(url: &url::Url, dev_url: Option<&url::Url>) -> bool {
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "" | "/" | "/index.html");
    let bundled =
        url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none();
    let dev = dev_url.is_some_and(|dev| {
        url.scheme() == dev.scheme()
            && url.host_str().is_some()
            && url.host_str() == dev.host_str()
            && url.port_or_known_default() == dev.port_or_known_default()
    });
    plain && (bundled || dev)
}

/// The loading page's Retry: refused (an error, so the page puts its error
/// back) unless it came from the loading page while that is still showing
/// and no attempt is running. A Retry that joined a running attempt as it
/// published its failure would be kept for a later attempt, and the page
/// would show "starting" with nothing behind it.
pub(crate) fn check_retry(
    on_loading_page: bool,
    navigated: bool,
    running: bool,
) -> Result<(), String> {
    if !on_loading_page || navigated {
        Err("retry is only available on the loading page".into())
    } else if running {
        Err("a start attempt is already running".into())
    } else {
        Ok(())
    }
}

/// A bare activation (no target) adds nothing once a batch has a real target.
/// A batch of only bare activations collapses to the first one.
pub(crate) fn drop_bare_when_targeted<X>(batch: Vec<(Option<X>, bool)>) -> Vec<(Option<X>, bool)> {
    if batch.iter().any(|(target, _)| target.is_some()) {
        batch
            .into_iter()
            .filter(|(target, _)| target.is_some())
            .collect()
    } else {
        batch.into_iter().take(1).collect()
    }
}

/// Opens waiting on a start attempt. One caller owns the attempt at a time.
pub(crate) struct StartQueue<T> {
    pending: Vec<T>,
    running: bool,
}

impl<T> StartQueue<T> {
    pub(crate) const fn new() -> Self {
        Self {
            pending: Vec::new(),
            running: false,
        }
    }

    /// Returns true when the caller now owns a new attempt.
    pub(crate) fn enqueue_all(&mut self, items: Vec<T>) -> bool {
        self.pending.extend(items);
        !std::mem::replace(&mut self.running, true)
    }

    pub(crate) fn take(&mut self) -> Vec<T> {
        std::mem::take(&mut self.pending)
    }

    /// Returns true when more opens arrived and the owner should loop again.
    pub(crate) fn finish(&mut self, ok: bool) -> bool {
        if ok && !self.pending.is_empty() {
            return true;
        }
        self.running = false;
        false
    }

    pub(crate) fn is_running(&self) -> bool {
        self.running
    }
}

fn lock<T>(queue: &Mutex<StartQueue<T>>) -> MutexGuard<'_, StartQueue<T>> {
    queue.lock().unwrap_or_else(|e| e.into_inner())
}

/// The owner's hold on an attempt. Dropped without finishing (a callback
/// panicked), it finishes the attempt as failed so the next open can start one.
struct Owner<'a, T> {
    queue: &'a Mutex<StartQueue<T>>,
    done: bool,
}

impl<T> Owner<'_, T> {
    /// `StartQueue::finish`, remembering when the attempt is over.
    fn finish(&mut self, ok: bool) -> bool {
        let again = lock(self.queue).finish(ok);
        self.done = !again;
        again
    }
}

impl<T> Drop for Owner<'_, T> {
    fn drop(&mut self) {
        if !self.done {
            lock(self.queue).finish(false);
        }
    }
}

/// Runs a start attempt if none is running, otherwise just queues the items for
/// the owner. The queue lock is never held while a callback runs.
pub(crate) fn run_start<T>(
    queue: &Mutex<StartQueue<T>>,
    items: Vec<T>,
    mut on_starting: impl FnMut(),
    mut start: impl FnMut() -> Option<u16>,
    mut on_failure: impl FnMut(),
    mut deliver: impl FnMut(u16, Vec<T>),
) {
    if !lock(queue).enqueue_all(items) {
        return;
    }
    let mut owner = Owner { queue, done: false };
    loop {
        on_starting();
        match start() {
            Some(port) => {
                let batch = lock(queue).take();
                deliver(port, batch);
                if !owner.finish(true) {
                    break;
                }
            }
            None => {
                // Still the owner here, so nothing else can start while we publish.
                on_failure();
                owner.finish(false);
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_runs_directly_in_posix_shells_and_through_sh_elsewhere() {
        for sh in [
            "/bin/zsh",
            "/bin/bash",
            "/bin/sh",
            "/bin/dash",
            "/opt/homebrew/bin/bash",
        ] {
            let arg = probe_shell_arg(sh);
            assert!(arg.starts_with("if command -v mdr"), "{sh}: {arg}");
        }
        let fish = probe_shell_arg("/opt/homebrew/bin/fish");
        assert!(
            fish.starts_with("/bin/sh -c '")
                && fish.ends_with('\'')
                && fish.matches('\'').count() == 2
        );
        for marker in ["MDR_PROBE_MDR=", "MDR_PROBE_NODE=", "MDR_PROBE_VERSION="] {
            assert!(fish.contains(marker));
        }
    }

    #[test]
    fn probe_script_really_runs_in_sh() {
        // Runs the POSIX form under /bin/sh with an empty PATH: no mdr, no node.
        // No startup file runs: the shell is neither login nor interactive,
        // and ENV and BASH_ENV are cleared.
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &probe_shell_arg("/bin/sh")])
            .env("PATH", "/nonexistent")
            .env_remove("ENV")
            .env_remove("BASH_ENV")
            .output()
            .unwrap();
        assert_eq!(
            parse_probe(&String::from_utf8_lossy(&out.stdout)),
            Some(Probe {
                mdr: false,
                node: false,
                version: None
            })
        );
    }

    #[test]
    fn parse_probe_reads_markers_out_of_rc_noise() {
        let out = "Welcome\nnvm: using node 20\nMDR_PROBE_MDR=1\nMDR_PROBE_NODE=1\nMDR_PROBE_VERSION=0.15.0\nbye\n";
        assert_eq!(
            parse_probe(out),
            Some(Probe {
                mdr: true,
                node: true,
                version: Some("0.15.0".into())
            })
        );
        assert_eq!(parse_probe("zsh: command not found: whatever\n"), None);
    }

    #[test]
    fn probe_is_complete_once_every_marker_line_has_ended() {
        let all = "rc noise\nMDR_PROBE_MDR=1\nMDR_PROBE_NODE=1\nMDR_PROBE_VERSION=0.16.0\n";
        assert!(probe_complete(all));
        assert!(probe_complete(
            "MDR_PROBE_MDR=0\nMDR_PROBE_NODE=0\nMDR_PROBE_VERSION=\nmore\n"
        ));
        // The version line may still be arriving.
        assert!(!probe_complete(
            "MDR_PROBE_MDR=1\nMDR_PROBE_NODE=1\nMDR_PROBE_VERSION=0.1"
        ));
        assert!(!probe_complete("MDR_PROBE_MDR=1\nMDR_PROBE_NODE=1\n"));
        assert!(!probe_complete(
            "echo MDR_PROBE_MDR=1 MDR_PROBE_NODE=1 MDR_PROBE_VERSION=1\n"
        ));
        assert!(!probe_complete(""));
    }

    #[test]
    fn version_floor_compares_numbers_only() {
        assert_eq!(meets_floor("0.15.0", "0.16.0"), Some(false));
        assert_eq!(meets_floor("0.16.0", "0.16.0"), Some(true));
        assert_eq!(meets_floor("0.16.0-rc.1", "0.16.0"), Some(true));
        assert_eq!(meets_floor("0.9.10", "0.16.0"), Some(false));
        assert_eq!(meets_floor("1.2.3", "0.16.0"), Some(true));
        assert_eq!(meets_floor("garbage", "0.16.0"), None);
        assert_eq!(parse_version("md-redline 0.16.2\n"), Some((0, 16, 2)));
    }

    #[test]
    fn classify_covers_each_kind() {
        let p = |mdr, node, v: Option<&str>| Probe {
            mdr,
            node,
            version: v.map(String::from),
        };
        let err = |kind, found: Option<&str>| StartState::Error {
            kind,
            found: found.map(String::from),
        };
        assert_eq!(
            classify(Some(&p(false, false, None)), MIN_MDR_VERSION),
            err(StartErrorKind::Missing, None)
        );
        assert_eq!(
            classify(Some(&p(true, false, None)), MIN_MDR_VERSION),
            err(StartErrorKind::NoNode, None)
        );
        assert_eq!(
            classify(Some(&p(true, true, Some("0.15.0"))), MIN_MDR_VERSION),
            err(StartErrorKind::Outdated, Some("0.15.0"))
        );
        assert_eq!(
            classify(Some(&p(true, true, Some("0.16.0"))), MIN_MDR_VERSION),
            err(StartErrorKind::Failed, Some("0.16.0"))
        );
        assert_eq!(
            classify(Some(&p(true, true, Some("??"))), MIN_MDR_VERSION),
            err(StartErrorKind::Failed, None)
        );
        assert_eq!(
            classify(None, MIN_MDR_VERSION),
            err(StartErrorKind::Failed, None)
        );
    }

    #[test]
    fn start_state_script_stores_then_renders_and_escapes_lt() {
        let s = start_state_script(&StartState::Error {
            kind: StartErrorKind::Outdated,
            found: Some("0.15.0</script>".into()),
        });
        assert!(s.starts_with("window.__mdrStartPending = {"));
        assert!(s.ends_with("if (typeof window.__mdrStartState === 'function') window.__mdrStartState(window.__mdrStartPending);"));
        assert!(s.contains(r#""kind":"outdated""#) && s.contains(r#""min":"0.16.0""#));
        assert!(s.contains(r"0.15.0\u003c/script>") && !s.contains("</script>"));
        assert!(start_state_script(&StartState::Starting).contains(r#"{"state":"starting"}"#));
    }

    #[test]
    fn launcher_gave_up_only_on_nonzero_or_signal() {
        assert!(!launcher_gave_up(None) && !launcher_gave_up(Some(Some(0))));
        assert!(
            launcher_gave_up(Some(Some(1)))
                && launcher_gave_up(Some(Some(127)))
                && launcher_gave_up(Some(None))
        );
    }

    #[test]
    fn an_early_failure_stops_the_wait_soon_and_a_late_one_does_not() {
        let s = Duration::from_secs;
        let ms = Duration::from_millis;
        // Still running, or exited 0 and handing over: wait to the deadline.
        assert_eq!(exit_grace(None, s(0)), None);
        assert_eq!(exit_grace(Some(Some(0)), ms(50)), None);
        // No mdr (127 in milliseconds), an mdr without --no-open (1 at once),
        // or a signal: a short grace for a server started another way.
        assert_eq!(exit_grace(Some(Some(127)), ms(30)), Some(EXIT_GRACE));
        assert_eq!(exit_grace(Some(Some(1)), ms(200)), Some(EXIT_GRACE));
        assert_eq!(exit_grace(Some(None), s(3)), Some(EXIT_GRACE));
        assert_eq!(exit_grace(Some(Some(1)), s(9)), Some(EXIT_GRACE));
        // The CLI's own 15s start timeout: the server may still be booting.
        assert_eq!(exit_grace(Some(Some(1)), s(10)), None);
        assert_eq!(exit_grace(Some(Some(1)), s(16)), None);
        assert_eq!(EXIT_GRACE, s(2));
    }

    #[test]
    fn under_tauri_dev_the_dev_servers_loading_page_counts_too() {
        let dev = url::Url::parse("http://127.0.0.1:1430").unwrap();
        let ok = |s: &str| is_bundled_page(&url::Url::parse(s).unwrap(), Some(&dev));
        assert!(
            ok("http://127.0.0.1:1430")
                && ok("http://127.0.0.1:1430/")
                && ok("http://127.0.0.1:1430/index.html")
                && ok("tauri://localhost/")
        );
        for bad in [
            "http://127.0.0.1:1431/",
            "http://localhost:1430/",
            "https://127.0.0.1:1430/",
            "http://127.0.0.1:1430/other.html",
            "http://127.0.0.1:1430/?x=1",
            "http://127.0.0.1:1430/#a",
            "http://u:p@127.0.0.1:1430/",
            "http://127.0.0.1:6373/",
        ] {
            assert!(!ok(bad), "{bad}");
        }
        let localhost = url::Url::parse("http://localhost:1430/").unwrap();
        assert!(is_bundled_page(
            &url::Url::parse("http://localhost:1430/index.html").unwrap(),
            Some(&localhost)
        ));
    }

    #[test]
    fn a_refused_retry_is_an_error() {
        assert_eq!(check_retry(true, false, false), Ok(()));
        assert!(check_retry(false, false, false).is_err());
        assert!(check_retry(true, true, false).is_err());
        // An attempt still running (one publishing its failure, say) would
        // keep the Retry's opens for later and leave the page spinning.
        assert!(check_retry(true, false, true).is_err());
    }

    #[test]
    fn bundled_page_is_exact() {
        let ok = |s: &str| is_bundled_page(&url::Url::parse(s).unwrap(), None);
        assert!(
            ok("tauri://localhost")
                && ok("tauri://localhost/")
                && ok("tauri://localhost/index.html")
        );
        for bad in [
            "http://127.0.0.1:6373/",
            "tauri://localhost/other.html",
            "tauri://evil/",
            "tauri://localhost/?x=1",
            "tauri://localhost/#a",
            "tauri://u:p@localhost/",
            "tauri://localhost:8080/",
            "http://tauri.localhost/",
        ] {
            assert!(!ok(bad), "{bad}");
        }
    }

    #[test]
    fn bare_activations_drop_out_of_a_targeted_batch() {
        assert_eq!(
            drop_bare_when_targeted(vec![(None, false), (Some("r"), false), (None, false)]),
            vec![(Some("r"), false)]
        );
        assert_eq!(
            drop_bare_when_targeted::<&str>(vec![(None, false), (None, false)]),
            vec![(None, false)]
        );
    }

    #[test]
    fn queue_keeps_failed_opens_in_order() {
        let mut q = StartQueue::new();
        assert!(q.enqueue_all(vec!["finder-a", "finder-b"]));
        assert!(!q.enqueue_all(vec!["dock"]));
        assert!(!q.finish(false) && !q.is_running());
        assert!(q.enqueue_all(vec!["retry"]));
        assert_eq!(q.take(), vec!["finder-a", "finder-b", "dock", "retry"]);
        assert!(!q.enqueue_all(vec!["late"]));
        assert!(q.finish(true));
        assert_eq!(q.take(), vec!["late"]);
        assert!(!q.finish(true) && !q.is_running());
    }

    #[test]
    fn run_start_owns_the_attempt_until_the_failure_is_published() {
        // The owner's probe (on_failure) blocks; a Dock click and a Retry arrive meanwhile.
        use std::sync::{mpsc, Arc, Mutex};
        let q = Arc::new(Mutex::new(StartQueue::new()));
        let starts = Arc::new(Mutex::new(0));
        let (in_probe_tx, in_probe_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let owner = {
            let (q, starts) = (q.clone(), starts.clone());
            std::thread::spawn(move || {
                run_start(
                    &q,
                    vec!["finder"],
                    || {},
                    || {
                        *starts.lock().unwrap() += 1;
                        None
                    },
                    || {
                        in_probe_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                    },
                    |_, _| panic!("no server"),
                )
            })
        };
        in_probe_rx.recv().unwrap();
        run_start(
            &q,
            vec!["dock"],
            || {},
            || panic!("second attempt"),
            || panic!(),
            |_, _| panic!(),
        );
        run_start(
            &q,
            vec!["retry"],
            || {},
            || panic!("second attempt"),
            || panic!(),
            |_, _| panic!(),
        );
        assert!(q.lock().unwrap().is_running());
        release_tx.send(()).unwrap();
        owner.join().unwrap();
        assert_eq!(*starts.lock().unwrap(), 1);
        // Next Retry succeeds and gets every open, in order, outside the lock.
        let got = Arc::new(Mutex::new(vec![]));
        {
            let (g, q2) = (got.clone(), q.clone());
            run_start(
                &q,
                vec!["retry2"],
                || {},
                || Some(6400),
                || panic!(),
                move |port, batch| {
                    assert_eq!(port, 6400);
                    assert!(q2.try_lock().is_ok());
                    g.lock().unwrap().extend(batch)
                },
            );
        }
        assert_eq!(
            *got.lock().unwrap(),
            vec!["finder", "dock", "retry", "retry2"]
        );
        assert!(!q.lock().unwrap().is_running());
    }

    #[test]
    fn run_start_loops_again_for_opens_that_arrive_during_deliver() {
        use std::cell::{Cell, RefCell};
        let q = Mutex::new(StartQueue::new());
        let (starting, starts) = (Cell::new(0), Cell::new(0));
        let delivered = RefCell::new(vec![]);
        run_start(
            &q,
            vec!["first"],
            || starting.set(starting.get() + 1),
            || {
                starts.set(starts.get() + 1);
                Some(6400)
            },
            || panic!("no failure"),
            |_, batch| {
                if delivered.borrow().is_empty() {
                    // Another open arrives while the first batch is delivered.
                    run_start(
                        &q,
                        vec!["late"],
                        || panic!(),
                        || panic!(),
                        || panic!(),
                        |_, _| panic!(),
                    );
                }
                delivered.borrow_mut().push(batch);
            },
        );
        assert_eq!(*delivered.borrow(), vec![vec!["first"], vec!["late"]]);
        assert_eq!((starting.get(), starts.get()), (2, 2));
        assert!(!q.lock().unwrap().is_running());
    }

    #[test]
    fn a_panicking_attempt_does_not_leave_the_queue_running() {
        use std::panic::{catch_unwind, AssertUnwindSafe};
        let q = Mutex::new(StartQueue::new());
        let r = catch_unwind(AssertUnwindSafe(|| {
            run_start(&q, vec![1], || {}, || panic!("start"), || {}, |_, _| {})
        }));
        assert!(r.is_err());
        assert!(!lock(&q).is_running());
        let r = catch_unwind(AssertUnwindSafe(|| {
            run_start(
                &q,
                vec![10],
                || {},
                || None,
                || panic!("on_failure"),
                |_, _| {},
            )
        }));
        assert!(r.is_err());
        assert!(!lock(&q).is_running());
        let r = catch_unwind(AssertUnwindSafe(|| {
            run_start(
                &q,
                vec![2],
                || {},
                || Some(6400),
                || {},
                |_, _| panic!("deliver"),
            )
        }));
        assert!(r.is_err());
        assert!(!lock(&q).is_running());
        // And the next open owns a fresh attempt.
        let mut got = vec![];
        run_start(
            &q,
            vec![3],
            || {},
            || Some(6400),
            || {},
            |_, batch| got.extend(batch),
        );
        assert_eq!(got, vec![3]); // 1, 10 and 2 went to the deliver that panicked
    }
}
