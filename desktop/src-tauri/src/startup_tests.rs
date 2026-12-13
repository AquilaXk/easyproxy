use super::{
    approval_still_current, attach_plan, claim_after_silence, consent_version_note,
    keeps_update_page, loads_dashboard_on_ready, navigate_once, return_ready_dashboard,
    shows_window, stop_after_approval, unavailable, waits_on_child, AttachPlan, ConsentState,
    Expiry, LaunchOrigin, Mode, Phase, Progress, Startup, AUTOSTART_FLAG, CHILD_START_GRACE,
    DEADLINE, PHASES, POLL,
};
use crate::claim::ClaimResult;
use crate::ownership::{Claim, Consent, Owner, Recorded};
use crate::resolve::{
    Liveness, Port, Resolution, Resolved, Status, Takeover, VersionRelation, VersionSkew,
};
use crate::runtime_stop::{self, StopResult};
use crate::tray_availability::TrayAvailability;
use std::cell::Cell;
use std::sync::atomic::Ordering;
use tokio::time::{Duration, Instant};

fn supported() -> Takeover {
    Takeover::Supported {
        protocol_version: 1,
        minimum_cli_version: "2.61.0".to_owned(),
        token: "tok".to_owned(),
    }
}

fn blocked() -> Takeover {
    Takeover::Blocked {
        reason: "managing-cli-unsupported".to_owned(),
        detail: "path uses 2.59.0".to_owned(),
    }
}

fn answer_for(takeover: Takeover) -> Resolved {
    Resolved {
        schema: "epx-resolve/1".to_owned(),
        cli_version: "2.61.0".to_owned(),
        config_home: "/sandbox/a".to_owned(),
        port: Port {
            effective: 10100,
            configured: 10100,
        },
        liveness: Liveness {
            status: Status::Live,
            pid: Some(42),
            port: Some(10100),
            hostname: None,
            version: Some("2.61.0".to_owned()),
            role: None,
        },
        ownership: Recorded::Owned {
            ownership: Claim {
                owner: Owner::Cli,
                install_id: "cli-a".to_owned(),
                consent_generation: 2,
            },
            revision: 7,
        },
        takeover,
        version_skew: None,
    }
}

fn approved_answer() -> Resolved {
    answer_for(supported())
}

fn skewed_answer(relation: VersionRelation, warning: &str) -> Resolved {
    let mut answer = approved_answer();
    answer.liveness.version = Some("2.62.0".to_owned());
    answer.version_skew = Some(VersionSkew {
        cli_version: "2.61.0".to_owned(),
        proxy_version: Some("2.62.0".to_owned()),
        skewed: true,
        relation,
        warning: Some(warning.to_owned()),
    });
    answer
}

#[test]
fn a_changed_answer_never_invokes_stop() {
    tauri::async_runtime::block_on(async {
        let approved = approved_answer();
        let mut changed = approved.clone();
        changed.ownership = Recorded::None { revision: 8 };
        let called = Cell::new(false);
        let refused = stop_after_approval(
            &approved,
            &Resolution::Answered(Box::new(changed)),
            || async {
                called.set(true);
                StopResult::Failed("called".to_owned())
            },
        )
        .await;
        assert!(refused.is_none());
        assert!(!called.get());
        let accepted = stop_after_approval(
            &approved,
            &Resolution::Answered(Box::new(approved.clone())),
            || async {
                called.set(true);
                StopResult::Failed("called".to_owned())
            },
        )
        .await;
        assert!(accepted.is_some());
        assert!(called.get());
        let mut moved = approved.clone();
        moved.liveness.pid = Some(43);
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        moved.port.effective = 10101;
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        moved.config_home = "/sandbox/b".to_owned();
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        moved.cli_version = "2.62.0".to_owned();
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        moved.liveness.hostname = Some("localhost".to_owned());
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        if let Takeover::Supported { token, .. } = &mut moved.takeover {
            *token = "changed".to_owned();
        }
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        let mut moved = approved.clone();
        moved.takeover = blocked();
        assert!(!approval_still_current(
            &approved,
            &Resolution::Answered(Box::new(moved))
        ));
        assert!(!approval_still_current(
            &approved,
            &Resolution::Unknown("unreadable".to_owned())
        ));
    });
}

#[test]
fn terminal_stop_results_never_invoke_claim_after_silence() {
    tauri::async_runtime::block_on(async {
        let approved = approved_answer();
        let answer = Resolution::Answered(Box::new(approved.clone()));
        let called = Cell::new(false);
        for result in [
            StopResult::ApprovalChanged("moved".to_owned()),
            StopResult::ManagerStillActive("active".to_owned()),
            runtime_stop::read(Some(1), b"{", b""),
            StopResult::Failed("the bundled CLI timed out".to_owned()),
        ] {
            let stopped = stop_after_approval(&approved, &answer, || async { result })
                .await
                .expect("matching answer");
            assert!(!stopped.may_check_silence());
            let claimed = claim_after_silence(&stopped, true, || async {
                called.set(true);
                ClaimResult::Failed("called".to_owned())
            })
            .await;
            assert!(claimed.is_none());
            assert!(!called.get());
        }
        let history = StopResult::HistoryIncomplete("history-incomplete".to_owned());
        let claimed = claim_after_silence(&history, true, || async {
            called.set(true);
            ClaimResult::Failed("called".to_owned())
        })
        .await;
        assert!(matches!(claimed, Some(ClaimResult::Failed(_))));
        assert!(called.get());
    });
}

#[test]
fn a_retry_drops_a_prompt_the_run_is_still_waiting_on() {
    // The waiting run reads the dropped sender as declined, so a stale prompt can never
    // pair a decision meant for it with the retried sequence.
    let startup = Startup::new();
    let mut receiver = startup.await_consent().expect("no terminal state yet");
    startup.restart();
    assert!(matches!(
        receiver.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Closed)
    ));
}

#[test]
fn an_ask_only_arises_when_the_takeover_can_be_taken() {
    // Held and Refuse never ask, whatever the CLI reported about compatibility.
    assert!(matches!(
        attach_plan(Consent::Held, &answer_for(supported()), Mode::Launch),
        AttachPlan::Guest(_)
    ));
    assert!(matches!(
        attach_plan(Consent::Refuse, &answer_for(supported()), Mode::Launch),
        AttachPlan::Guest(_)
    ));
    assert!(matches!(
        attach_plan(
            Consent::AskFirstTime,
            &answer_for(supported()),
            Mode::Launch
        ),
        AttachPlan::Ask
    ));
    match attach_plan(Consent::AskAgain, &answer_for(blocked()), Mode::Launch) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("managing-cli-unsupported: path uses 2.59.0"))
        }
        AttachPlan::Ask => panic!("a blocked takeover is not an offer"),
    }
}

#[test]
fn a_newer_runtime_is_never_offered_a_downgrade() {
    // A takeover replaces what listens with the bundled runtime; offering it against a
    // NEWER listener is an approval prompt for a downgrade.
    for consent in [Consent::AskFirstTime, Consent::AskAgain] {
        match attach_plan(
            consent,
            &skewed_answer(VersionRelation::ProxyNewer, "skew"),
            Mode::Launch,
        ) {
            AttachPlan::Guest(detail) => {
                assert!(detail.contains("newer EasyProxy"));
                assert!(detail.contains("downgrade"));
                assert!(detail.contains("2.62.0"));
                assert!(detail.contains(" (skew)"));
            }
            AttachPlan::Ask => panic!("a newer runtime must not be offered a downgrade"),
        }
    }
    // Recover mode already stays a guest; the proxy-newer rule keeps it so.
    match attach_plan(
        Consent::AskFirstTime,
        &skewed_answer(VersionRelation::ProxyNewer, "skew"),
        Mode::Recover,
    ) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("downgrade"));
            assert!(detail.contains(" (skew)"));
        }
        AttachPlan::Ask => panic!("a recovery must not prompt"),
    }
}

#[test]
fn the_consent_note_reports_an_uncomparable_version() {
    // A fake or missing version yields no skew warning, but the consent panel must not
    // ask for a takeover with the version row silently empty.
    let mut answer = approved_answer();
    answer.version_skew = Some(VersionSkew {
        cli_version: "2.61.0".to_owned(),
        proxy_version: None,
        skewed: false,
        relation: VersionRelation::Incomparable,
        warning: None,
    });
    assert_eq!(
        consent_version_note(&answer).as_deref(),
        Some("the listening runtime's version could not be compared")
    );
    // A comparable version without a warning needs no extra line.
    answer.version_skew = Some(VersionSkew {
        cli_version: "2.61.0".to_owned(),
        proxy_version: Some("2.61.0".to_owned()),
        skewed: false,
        relation: VersionRelation::Match,
        warning: None,
    });
    assert_eq!(consent_version_note(&answer), None);
    // A real warning always wins over the fallback.
    let warned = skewed_answer(VersionRelation::CliNewer, "CLI 2.61.0 does not match");
    assert_eq!(
        consent_version_note(&warned).as_deref(),
        Some("CLI 2.61.0 does not match")
    );
}

#[test]
fn an_older_runtime_still_asks_with_the_skew_visible() {
    // The same supported takeover stays offerable when it upgrades the listener; the
    // warning is what the consent panel shows.
    let answer = skewed_answer(VersionRelation::CliNewer, "CLI 2.61.0 does not match");
    assert!(matches!(
        attach_plan(Consent::AskFirstTime, &answer, Mode::Launch),
        AttachPlan::Ask
    ));
    assert_eq!(answer.skew_warning(), Some("CLI 2.61.0 does not match"));
}

#[test]
fn guest_details_carry_the_skew_warning() {
    // Held and Refuse stay guests either way, but the phase detail must name the
    // mismatch instead of hiding it in the proxy's own log.
    let answer = skewed_answer(
        VersionRelation::ProxyNewer,
        "CLI 2.61.0 does not match the running proxy 2.62.0",
    );
    match attach_plan(Consent::Held, &answer, Mode::Launch) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("does not match the running proxy"))
        }
        AttachPlan::Ask => panic!("held consent never asks"),
    }
    match attach_plan(
        Consent::AskAgain,
        &{
            let mut blocked_answer = skewed_answer(
                VersionRelation::ProxyNewer,
                "CLI 2.61.0 does not match the running proxy 2.62.0",
            );
            blocked_answer.takeover = blocked();
            blocked_answer
        },
        Mode::Launch,
    ) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("managing-cli-unsupported"));
            assert!(detail.contains("does not match the running proxy"));
        }
        AttachPlan::Ask => panic!("a blocked takeover is not an offer"),
    }
}

#[test]
fn a_recovery_never_asks_and_attaches_as_a_guest() {
    // Nobody is looking at a recovery: a prompt would show a window nobody asked for.
    for consent in [Consent::AskFirstTime, Consent::AskAgain] {
        match attach_plan(consent, &answer_for(supported()), Mode::Recover) {
            AttachPlan::Guest(detail) => assert!(detail.contains("guest")),
            AttachPlan::Ask => panic!("a recovery must not prompt"),
        }
        // A launch still asks.
        assert!(matches!(
            attach_plan(consent, &answer_for(supported()), Mode::Launch),
            AttachPlan::Ask
        ));
    }
    let startup = Startup::new();
    assert_eq!(startup.mode(), Mode::Launch);
    startup.recovering.store(true, Ordering::SeqCst);
    assert_eq!(startup.mode(), Mode::Recover);
}

#[test]
fn not_having_started_is_not_a_step_of_the_run() {
    // A checklist row for it would be a step that never completes, and resolving it out of a
    // published id would name a phase the page has nowhere to draw.
    assert!(!PHASES.contains(&Phase::NotStarted));
    assert_eq!(Phase::from_id(Phase::NotStarted.id()), None);
    for phase in PHASES {
        assert_eq!(Phase::from_id(phase.id()), Some(phase));
    }
}

#[test]
fn a_sequence_that_has_not_run_says_so() {
    // Seeding the state with Registering made "has not started" render exactly like "started,
    // and registering" — on the one surface whose job is to tell those apart.
    let startup = Startup::new();
    assert_eq!(startup.latest().phase, Phase::NotStarted.id());
    assert!(!startup.latest().can_retry);
    assert!(!startup.settled());
}

#[test]
fn the_snapshot_never_answers_with_nothing() {
    // The page returns early on a falsy progress, so answering None here was a window frozen
    // on its own markup with no diagnostic in it and no event coming.
    let progress = unavailable();
    assert_eq!(progress.phase, Phase::Failed.id());
    assert!(progress.can_retry);
    assert!(progress.detail.is_some());
    assert!(progress
        .diagnostic
        .is_some_and(|text| text.contains("reason:")));
}

#[test]
fn only_a_terminal_state_settles_a_run() {
    // This is what stops the deadline guard from overwriting a run that already reported, and
    // what makes it speak for one that never did.
    let startup = Startup::new();
    let mut running = Progress::new(Phase::Waiting, 1);
    startup.publish(&mut running, None);
    assert!(!startup.settled());
    let mut done = Progress::new(Phase::Ready, 2);
    startup.publish(&mut done, None);
    assert!(startup.settled());
}

#[test]
fn only_the_autostart_argument_marks_a_login_launch() {
    let user = ["/Applications/EasyProxy.app".to_owned()];
    assert_eq!(
        LaunchOrigin::from_args(user.into_iter()),
        LaunchOrigin::User
    );
    let login = [
        "/Applications/EasyProxy.app".to_owned(),
        AUTOSTART_FLAG.to_owned(),
    ];
    assert_eq!(
        LaunchOrigin::from_args(login.into_iter()),
        LaunchOrigin::Autostart
    );
}

#[test]
fn a_manual_launch_always_shows_the_window() {
    assert!(shows_window(
        LaunchOrigin::User,
        TrayAvailability::Available
    ));
    assert!(shows_window(
        LaunchOrigin::User,
        TrayAvailability::Unavailable
    ));
}

#[test]
fn only_a_hidden_login_launch_defers_the_full_dashboard() {
    assert!(loads_dashboard_on_ready(LaunchOrigin::User, false, false));
    assert!(loads_dashboard_on_ready(LaunchOrigin::User, true, false));
    assert!(loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        true,
        false
    ));
    assert!(!loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        false,
        false
    ));
    // An open that arrived during startup counts even if the queued show has not landed yet.
    assert!(loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        false,
        true
    ));
}

#[test]
fn a_recovery_leaves_the_update_page_where_it_is() {
    // A failed install brings the runtime back while the page shows why the install failed.
    assert!(keeps_update_page(Mode::Recover, true));
    // Anywhere else a recovery reloads the dashboard, and a launch always moves on.
    assert!(!keeps_update_page(Mode::Recover, false));
    assert!(!keeps_update_page(Mode::Launch, true));
    assert!(!keeps_update_page(Mode::Launch, false));
}

#[test]
fn a_run_waits_on_a_child_still_starting_and_not_on_one_that_never_will() {
    // The app tracks no child: nothing to wait on.
    assert!(!waits_on_child(None));
    // A child spawned moments ago, or one still inside the slowest good start, is waited on.
    assert!(waits_on_child(Some(Duration::ZERO)));
    assert!(waits_on_child(Some(Duration::from_secs(65))));
    // Past the grace it is wedged, or its exit event is held up: a start goes ahead.
    assert!(!waits_on_child(Some(CHILD_START_GRACE)));
}

#[test]
fn explicit_dashboard_navigation_is_consumed_once_per_run() {
    let startup = Startup::new();
    let mut navigations = Vec::new();
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |url| {
            navigations.push(url.to_string());
            true
        }
    ));
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |url| {
            navigations.push(url.to_string());
            true
        }
    ));
    assert_eq!(
        navigations,
        vec!["http://127.0.0.1:10100/#/usage".to_string()]
    );

    startup.restart();
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10101/#/usage",
        |_| true
    ));
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10101/#/usage",
        |_| true
    ));
}

#[test]
fn a_refused_dashboard_navigation_is_retried_on_the_next_open() {
    let startup = Startup::new();
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| false
    ));
    let mut attempts = 0;
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| {
            attempts += 1;
            true
        }
    ));
    assert_eq!(attempts, 1);
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| true
    ));
}

#[test]
fn an_open_during_startup_is_remembered_until_the_run_restarts() {
    let startup = Startup::new();
    assert!(!startup.dashboard_requested());
    assert_eq!(startup.ready_dashboard(), None);
    startup.request_dashboard();
    assert!(startup.dashboard_requested());
    startup.restart();
    assert!(!startup.dashboard_requested());
}

#[test]
fn settings_page_return_opens_a_ready_dashboard_and_retries_refused_navigation() {
    assert_eq!(
        return_ready_dashboard(Some("http://127.0.0.1:10100/#/usage"), |_| false).unwrap_err(),
        "dashboard could not be opened"
    );
    let mut visited = None;
    assert!(
        return_ready_dashboard(Some("http://127.0.0.1:10100/#/usage"), |url| {
            visited = Some(url.to_owned());
            true
        })
        .is_ok()
    );
    assert_eq!(visited.as_deref(), Some("http://127.0.0.1:10100/#/usage"));
}

#[test]
fn settings_page_return_without_a_ready_dashboard_opens_the_bundled_startup_page() {
    assert_eq!(
        return_ready_dashboard(None, |_| false).unwrap_err(),
        "dashboard could not be opened"
    );
    let mut visited = None;
    assert!(return_ready_dashboard(None, |url| {
        visited = Some(url.to_owned());
        true
    })
    .is_ok());
    let expected = if cfg!(target_os = "windows") {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };
    assert_eq!(visited.as_deref(), Some(expected));
}

#[test]
fn a_login_launch_hides_only_where_there_is_a_tray_to_hide_in() {
    assert!(!shows_window(
        LaunchOrigin::Autostart,
        TrayAvailability::Available
    ));
    assert!(shows_window(
        LaunchOrigin::Autostart,
        TrayAvailability::Unavailable
    ));
}

#[test]
fn registration_runs_before_the_runtime_is_touched() {
    let order: Vec<&str> = PHASES.iter().map(|phase| phase.id()).collect();
    let registering = order.iter().position(|id| *id == "registering").unwrap();
    for later in ["resolving", "probing", "starting", "waiting"] {
        assert!(registering < order.iter().position(|id| *id == later).unwrap());
    }
}

#[test]
fn every_phase_has_a_distinct_identifier_and_a_label() {
    let mut ids: Vec<&str> = PHASES.iter().map(|phase| phase.id()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), PHASES.len());
    assert!(PHASES.iter().all(|phase| !phase.label().is_empty()));
    assert_eq!(PHASES.iter().filter(|phase| phase.is_terminal()).count(), 2);
    assert!(PHASES.contains(&Phase::Ready));
}

#[test]
fn the_whole_sequence_is_bounded_well_under_the_minute_it_used_to_take() {
    let budgets = [DEADLINE, POLL];
    assert!(budgets
        .iter()
        .all(|budget| *budget <= Duration::from_secs(45)));
    assert!(POLL < DEADLINE);
}

#[test]
fn an_expired_run_publishes_failed_in_the_same_step() {
    // The expiry decision and the terminal publish share one critical section: an expired
    // deadline with no prompt up fails the run, and the failure is already there when the
    // call returns.
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    match startup.expire_run(
        tokio::time::Instant::now() - Duration::from_secs(60),
        1,
        "expired".to_owned(),
    ) {
        Expiry::Fired(progress) => {
            assert_eq!(progress.phase, Phase::Failed.id());
            assert!(progress.can_retry);
        }
        _ => panic!("an expired deadline with no consent must fire"),
    }
    assert!(startup.settled());
    // A second expiry for the same run says nothing.
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "again".to_owned()),
        Expiry::Dead
    ));
}

#[test]
fn a_pending_prompt_blocks_expiry_and_the_prompt_still_resolves() {
    // The losing side of the race the guard used to win: the prompt is up while the
    // deadline sits in the past. Expiry must yield, and the user's answer must still
    // reach the waiting run.
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    let mut receiver = startup.await_consent().expect("no terminal state yet");
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Blocked
    ));
    startup.decide_takeover(true);
    assert_eq!(receiver.try_recv(), Ok(true));
    // The answer was consumed but the extension has not landed yet: still not expirable.
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Blocked
    ));
    // Once the run publishes the moved ceiling the guard waits on it instead of firing.
    startup.resolve_consent(tokio::time::Instant::now() + Duration::from_secs(60), false);
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Waiting(_)
    ));
}

#[test]
fn approved_windows_takeover_has_one_bounded_extended_deadline() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    let deadline = Instant::now() - Duration::from_secs(5);
    assert_eq!(startup.resolve_consent(deadline, false), deadline);
    let extended = startup.resolve_consent(deadline, true);
    if cfg!(target_os = "windows") {
        assert_eq!(extended - deadline, Duration::from_secs(60));
        assert!(matches!(
            startup.expire_run(deadline - DEADLINE, 1, "expired".to_owned()),
            Expiry::Waiting(_)
        ));
    } else {
        assert_eq!(extended, deadline);
    }
    startup.resolve_consent(Instant::now() - Duration::from_secs(95), true);
    assert!(matches!(
        startup.expire_run(deadline - DEADLINE, 1, "expired".to_owned()),
        Expiry::Fired(_)
    ));
}

#[test]
fn a_terminal_run_posts_no_prompt() {
    // The other half of the race: the failure already landed, so the ask path must not
    // register a prompt that would wait on a decision nobody can see.
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    let mut terminal = Progress::new(Phase::Failed, 1);
    startup.publish(&mut terminal, None);
    assert!(startup.await_consent().is_none());
    // And the consent state stays idle, so a later run is not shadowed by a stale prompt.
    assert!(matches!(startup.live().consent, ConsentState::Idle));
}

#[test]
fn a_terminal_state_is_not_moved_by_a_late_report() {
    // The expiry lands while the run is still inside a probe; the probe then resumes and
    // reports. Neither the snapshot nor the consent gate may move: the terminal state is
    // the page's promise that it stopped changing, and a report that could undo it would
    // also reopen the prompt the terminal state just ruled out.
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    match startup.expire_run(
        tokio::time::Instant::now() - Duration::from_secs(60),
        1,
        "expired".to_owned(),
    ) {
        Expiry::Fired(progress) => assert_eq!(progress.phase, Phase::Failed.id()),
        _ => panic!("an expired deadline with no consent must fire"),
    }
    let mut late = Progress::new(Phase::Probing, 2);
    assert!(!startup.publish(&mut late, None));
    assert_eq!(startup.latest().phase, Phase::Failed.id());
    assert!(startup.await_consent().is_none());
    // A second terminal report is refused as well: the first ending stands.
    let mut ready = Progress::new(Phase::Ready, 3);
    assert!(!startup.publish(&mut ready, None));
    assert_eq!(startup.latest().phase, Phase::Failed.id());
}

#[test]
fn expiry_waits_for_an_accepted_report_to_be_dispatched() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(Instant::now() - Duration::from_secs(60));
    let events = std::sync::Mutex::new(Vec::new());
    let (checked_tx, checked_rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        startup.with_reporting(|| {
            let mut progress = Progress::new(Phase::Probing, 1);
            assert!(startup.publish(&mut progress, None));
            let startup = &startup;
            let events = &events;
            scope.spawn(move || {
                // The report was accepted but has not dispatched yet. Expiry cannot
                // overtake it, even though the state mutex itself is no longer held.
                assert!(matches!(
                    startup.reporting.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                ));
                checked_tx.send(()).unwrap();
                startup.with_reporting(|| {
                    match startup.expire_run(Instant::now(), 1, "expired".to_owned()) {
                        Expiry::Fired(progress) => events.lock().unwrap().push(progress.phase),
                        _ => panic!("the unblocked expiry must publish failure"),
                    }
                });
            });
            checked_rx.recv().unwrap();
            events.lock().unwrap().push(progress.phase);
        });
    });
    assert_eq!(
        *events.lock().unwrap(),
        vec![Phase::Probing.id(), Phase::Failed.id()]
    );
}

#[test]
fn a_superseded_guard_reports_nothing() {
    // A retry bumped the generation: the old guard's expiry is dead even with the
    // deadline in the past.
    let startup = Startup::new();
    startup.generation.store(2, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Dead
    ));
}

#[test]
fn finish_consumes_pending_deep_link_into_dashboard_fragment() {
    let pending = crate::deep_link::PendingDeepLink::default();
    assert_eq!(
        super::finish_dashboard_path("sess-1", Some(&pending)),
        "/?desktop_session=sess-1#/usage"
    );

    let fragment = "providers?import=epx%3A%2F%2Fprovider%3Fname%3Ddemo".to_owned();
    pending.set_pending(fragment.clone());
    assert_eq!(
        super::finish_dashboard_path("sess-1", Some(&pending)),
        format!("/?desktop_session=sess-1#{fragment}")
    );
    // Consumed once: a later run without another deep link opens the default route.
    assert_eq!(pending.take_pending(), None);
    assert_eq!(
        super::finish_dashboard_path("sess-1", Some(&pending)),
        "/?desktop_session=sess-1#/usage"
    );
}

#[test]
fn finish_replaces_default_fragment_when_deep_link_lands_during_emit() {
    let pending = crate::deep_link::PendingDeepLink::default();
    let default_url = "http://127.0.0.1:10100/?desktop_session=sess-1#/usage".to_owned();
    assert_eq!(
        super::apply_pending_deep_link(default_url.clone(), Some(&pending)),
        default_url
    );

    pending.set_pending("providers?import=epx%3A%2F%2Fimport%3Fk%3Dv".to_owned());
    assert_eq!(
        super::apply_pending_deep_link(default_url, Some(&pending)),
        "http://127.0.0.1:10100/?desktop_session=sess-1#providers?import=epx%3A%2F%2Fimport%3Fk%3Dv"
    );
    assert_eq!(pending.take_pending(), None);
}
