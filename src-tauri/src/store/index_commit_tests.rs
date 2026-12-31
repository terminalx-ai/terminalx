use super::super::{file_path, get, load, load_file, save, update, update_session, TEST_WRITES};
use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Barrier;

fn session(id: &str) -> SessionEntry {
    serde_json::from_value(json!({ "id": id, "projectPath": "/repo", "cwd": format!("/repo/{id}"), "title": id, "created": "now", "modified": "now" })).unwrap()
}

fn saves_during(work: impl FnOnce()) -> u64 {
    let before = super::super::revision();
    work();
    super::super::revision() - before
}

fn rename_together(count: usize) {
    let start = Barrier::new(count);
    std::thread::scope(|scope| {
        for i in 0..count {
            let start = &start;
            scope.spawn(move || {
                start.wait();
                update_session(&format!("s{i}"), |session| { session.title = format!("renamed {i}"); Ok(()) }).unwrap();
                // On the disk by the time it returns, not only in memory.
                let bytes = std::fs::read(file_path().unwrap()).unwrap();
                assert!(String::from_utf8(bytes).unwrap().contains(&format!("\"renamed {i}\"")));
            });
        }
    });
}

#[test]
fn changes_that_arrive_together_share_saves_and_none_is_lost() {
    let _home = crate::store::temp_home();
    save(&(0..50).map(|i| session(&format!("s{i}"))).collect::<Vec<_>>()).unwrap();
    let saves = saves_during(|| rename_together(50));
    let sessions = load().unwrap();
    assert!((0..50).all(|i| sessions[i].title == format!("renamed {i}")));
    assert!(saves < 25, "50 changes at once took {saves} saves");
}

#[test]
fn a_change_that_fails_or_panics_in_a_shared_commit_takes_nothing_from_the_others() {
    let _home = crate::store::temp_home();
    save(&(0..24).map(|i| session(&format!("s{i}"))).collect::<Vec<_>>()).unwrap();
    for _ in 0..20 {
        let start = Barrier::new(24);
        std::thread::scope(|scope| {
            for i in 0..24 {
                let start = &start;
                scope.spawn(move || {
                    start.wait();
                    let id = format!("s{i}");
                    match i % 6 {
                        0 => assert!(update_session(&id, |session| -> Result<()> { session.title = "half done".into(); bail!("refused") }).is_err()),
                        1 => assert!(update(|sessions| -> Result<()> { sessions.clear(); bail!("refused") }).is_err()),
                        2 => assert!(catch_unwind(|| update_session(&id, |session| -> Result<()> { session.title = "half done".into(); panic!("fixture") })).is_err()),
                        3 => assert!(catch_unwind(|| update(|sessions| -> Result<()> { sessions.clear(); panic!("fixture") })).is_err()),
                        4 => update(|sessions| { let session = sessions.iter_mut().find(|session| session.id == id).unwrap(); session.title.push('+'); Ok(()) }).unwrap(),
                        _ => update_session(&id, |session| { session.title.push('+'); Ok(()) }).unwrap(),
                    }
                });
            }
        });
    }
    let sessions = load().unwrap();
    assert_eq!(sessions.len(), 24);
    for (i, session) in sessions.iter().enumerate() {
        let expected = if i % 6 >= 4 { format!("s{i}{}", "+".repeat(20)) } else { format!("s{i}") };
        assert_eq!(session.title, expected);
    }
}

#[test]
fn one_change_reads_what_the_change_before_it_did() {
    let _home = crate::store::temp_home();
    save(&[session("s0")]).unwrap();
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| for _ in 0..50 {
                update_session("s0", |session| {
                    let count = session.title.strip_prefix('s').unwrap().parse::<u32>().unwrap();
                    session.title = format!("s{}", count + 1);
                    Ok(())
                }).unwrap();
            });
        }
    });
    assert_eq!(get("s0").unwrap().title, "s400");
}

#[test]
fn a_save_that_fails_fails_every_change_in_it_and_keeps_none() {
    let _home = crate::store::temp_home();
    save(&(0..12).map(|i| session(&format!("s{i}"))).collect::<Vec<_>>()).unwrap();
    // A folder where the new file is written first: nothing can be saved.
    let blocker = file_path().unwrap().with_extension(format!("tmp.{}", std::process::id()));
    std::fs::create_dir(&blocker).unwrap();
    let start = Barrier::new(12);
    std::thread::scope(|scope| {
        for i in 0..12 {
            let start = &start;
            scope.spawn(move || {
                start.wait();
                assert!(update_session(&format!("s{i}"), |session| { session.title = "lost".into(); Ok(()) }).is_err());
            });
        }
    });
    assert!(load().unwrap().iter().all(|session| session.title != "lost"), "what was not saved is not shown either");
    std::fs::remove_dir(&blocker).unwrap();
    rename_together(12);
}

#[test]
fn a_file_another_program_replaced_is_what_the_next_change_builds_on() {
    let _home = crate::store::temp_home();
    save(&[session("s0"), session("s1")]).unwrap();
    update_session("s0", |session| { session.title = "aa".into(); Ok(()) }).unwrap();
    // The same length, so only the content tells the two apart.
    let path = file_path().unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, text.replace("\"title\":\"s1\"", "\"title\":\"zz\"")).unwrap();
    update_session("s0", |session| { session.title = "bb".into(); Ok(()) }).unwrap();
    let titles: Vec<_> = load_file().unwrap().sessions.into_iter().map(|session| session.title).collect();
    assert_eq!(titles, ["bb", "zz"]);
}

#[test]
fn a_change_to_a_session_that_is_not_there_writes_nothing() {
    let _home = crate::store::temp_home();
    save(&[session("s0")]).unwrap();
    let before = TEST_WRITES.with(|writes| writes.get());
    assert!(update_session("gone", |_| Ok(())).unwrap_err().to_string().contains("gone not found"));
    assert_eq!(TEST_WRITES.with(|writes| writes.get()), before);
}

#[test]
fn a_caller_that_cannot_get_its_turn_in_time_changes_nothing() {
    let _home = crate::store::temp_home();
    save(&[session("s0")]).unwrap();
    let path = file_path().unwrap();
    let lock = path.with_extension("lock");
    let (inside, entered) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel::<()>();
    std::thread::scope(|scope| {
        scope.spawn(move || update_session("s0", |session| { inside.send(()).unwrap(); released.recv().unwrap(); session.title = "slow".into(); Ok(()) }).unwrap());
        entered.recv().unwrap();
        let late = one(&path, &lock, Duration::from_millis(30), "s0", |_| -> Result<()> { panic!("a change that timed out must not run") });
        assert!(late.unwrap_err().to_string().contains("timed out"));
        release.send(()).unwrap();
    });
    assert_eq!(get("s0").unwrap().title, "slow");
}

#[test]
fn callers_that_give_up_waiting_never_strand_the_change_of_another() {
    let _home = crate::store::temp_home();
    save(&(0..16).map(|i| session(&format!("s{i}"))).collect::<Vec<_>>()).unwrap();
    let path = file_path().unwrap();
    let lock = path.with_extension("lock");
    let saved = AtomicUsize::new(0);
    let gave_up = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for i in 0..16 {
            let (path, lock, saved, gave_up) = (&path, &lock, &saved, &gave_up);
            // A fast disk may answer all of the first rounds in time: then it goes on until somebody gave up.
            scope.spawn(move || for _ in (0..5_000).take_while(|round| *round < 60 || gave_up.load(Ordering::SeqCst) == 0) {
                // Hardly any patience: many give up just as a commit is left to them.
                match one(path, lock, Duration::from_micros(300), &format!("s{i}"), |session| { session.title.push('+'); Ok(()) }) {
                    Ok(done) => { done.unwrap(); saved.fetch_add(1, Ordering::SeqCst); }
                    Err(error) => { assert!(error.to_string().contains("timed out"), "{error:#}"); gave_up.fetch_add(1, Ordering::SeqCst); }
                }
            });
        }
    });
    let kept: usize = load().unwrap().iter().map(|session| session.title.matches('+').count()).sum();
    assert_eq!(kept, saved.into_inner(), "exactly the changes that were reported as made are there");
    assert!(gave_up.into_inner() > 0, "nobody gave up, so this showed nothing");
}

#[test]
fn an_answer_that_rests_on_a_change_that_was_not_saved_is_an_error() {
    let _home = crate::store::temp_home();
    save(&[session("s")]).unwrap();
    let path = file_path().unwrap();
    let lock = path.with_extension("lock");
    let blocker = path.with_extension(format!("tmp.{}", std::process::id()));
    std::fs::create_dir(&blocker).unwrap();
    // The first removes the session; the second waits for its turn meanwhile and
    // finds, in the same commit, nothing to do because of it. On a busy machine
    // it may come too late for that commit, and is asked again.
    let shared = (0..200).any(|_| {
        let (inside, entered) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let first = scope.spawn(|| whole(&path, &lock, super::super::TRANSACTION_TIMEOUT, |file| {
                file.sessions.clear();
                inside.send(()).unwrap();
                while queue(&path).state().waiting == 0 { std::thread::yield_now(); }
                Ok(())
            }));
            entered.recv().unwrap();
            let mut gone = false;
            let looked = part(&path, &lock, super::super::TRANSACTION_TIMEOUT, |open| {
                gone = open.file.sessions.is_empty();
                Ok(((), Touched { delta: SerializeDelta::NOTHING, ports: None, reset_logs: false }))
            });
            assert!(first.join().unwrap().is_err());
            assert_eq!(looked.is_err(), gone, "nobody is told of a change that never happened");
            gone
        })
    });
    std::fs::remove_dir(&blocker).unwrap();
    assert!(shared, "the two never shared a commit");
    assert_eq!(load().unwrap().len(), 1);
}

#[test]
fn a_change_that_finds_nothing_to_do_saves_nothing() {
    let _home = crate::store::temp_home();
    save(&[session("s")]).unwrap();
    assert_eq!(saves_during(|| { super::super::shell_became_tab("none", "none").unwrap(); super::super::forget_shell_tabs().unwrap(); }), 0);
}

#[test]
fn a_caller_does_not_wait_forever_for_somebody_elses_change() {
    let _home = crate::store::temp_home();
    save(&[session("s")]).unwrap();
    let path = &file_path().unwrap();
    let lock = &path.with_extension("lock");
    // On a busy machine the second comes too late for the first one's commit,
    // which then has nothing to wait for, and both are asked again.
    let gave_up = (0..200).any(|_| {
        let (inside, entered) = std::sync::mpsc::channel();
        let (go, held) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let first = scope.spawn(move || whole(path, lock, super::super::TRANSACTION_TIMEOUT, |file| {
                file.sessions[0].title = "first".into();
                inside.send(()).unwrap();
                while queue(path).state().waiting == 0 { std::thread::yield_now(); }
                Ok(())
            }));
            entered.recv().unwrap();
            // This one takes long, as if it waited for a lock that the first holds.
            let second = scope.spawn(move || whole(path, lock, super::super::TRANSACTION_TIMEOUT, move |_| { let _ = held.recv_timeout(Duration::from_secs(20)); Ok(()) }));
            let first = first.join().unwrap();
            go.send(()).unwrap();
            second.join().unwrap().unwrap();
            first.is_err_and(|error| format!("{error:#}").contains("not known yet"))
        })
    });
    assert!(gave_up, "the first never gave up");
    assert_eq!(load().unwrap()[0].title, "first");
}

/// Whatever is written out anew, and whatever is taken over from the last
/// write, the file holds what the list holds, and so does every lookup.
#[test]
fn a_part_that_is_written_never_differs_from_the_whole() {
    use super::super::{close_tab, forget_shell_tabs, load, reopen_tab, save, set_parked, set_tab_layout, set_tabs_unread, shell_became_tab, update, update_session, update_tab, IndexFile, TabLayout, UnreadTab, INDEX_CACHE};
    let _home = crate::store::temp_home();
    let home = crate::store::root().unwrap();
    let with_tabs = |id: &str| -> SessionEntry {
        serde_json::from_value(serde_json::json!({
            "id": id, "projectPath": "/repo", "cwd": home.join(id), "title": id, "created": "now", "modified": "now", "futureField": { "deep": id },
            "tabs": [{ "id": format!("{id}-1"), "harness": "claude", "created": "now" }, { "id": format!("{id}-2"), "harness": "codex", "created": "now" }]
        })).unwrap()
    };
    save(&(0..12).map(|n| with_tabs(&format!("s{n}"))).collect::<Vec<_>>()).unwrap();
    let path = file_path().unwrap();
    // The same steps every time, in an order that mixes them.
    let mut seed = 7_u64;
    let mut next = |below: u64| { seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407); (seed >> 33) % below };
    for step in 0..400 {
        let id = format!("s{}", next(12));
        let tab = format!("{id}-{}", next(2) + 1);
        match next(12) {
            0 | 1 => { let _ = update_tab(&id, &tab, |t| { t.context_max = Some(step); Ok(()) }); }
            2 => { let _ = update_session(&id, |s| { s.title = format!("title {step} \u{e9}\""); Ok(()) }); }
            3 => { let _ = update_session(&id, |s| { s.cwd = home.join(format!("moved-{step}")).to_string_lossy().into_owned(); Ok(()) }); }
            4 => set_parked(&id, &tab, step % 2 == 0).unwrap(),
            5 => { let _ = set_tabs_unread(&[UnreadTab { session_id: id.clone(), tab_id: tab.clone() }], step % 3 == 0); }
            6 => { let _ = close_tab(&id, &tab, step % 4 != 0); }
            7 => { let _ = reopen_tab(&id, &tab); }
            8 => { set_tab_layout("/repo", TabLayout { order: vec![format!("agent:{tab}"), format!("terminal:{step}")], ..Default::default() }).unwrap(); }
            9 => { shell_became_tab(&step.saturating_sub(1).to_string(), &tab).unwrap(); if step % 5 == 0 { forget_shell_tabs().unwrap(); } }
            10 => { let _ = workspace_ports::ports(&home.join(&id).to_string_lossy()).unwrap(); }
            _ => update(|sessions| {
                if there_is(sessions, &id) { sessions.retain(|s| s.id != id); } else { sessions.insert(0, with_tabs(&id)); }
                Ok(())
            }).unwrap(),
        }
        let bytes = std::fs::read(&path).unwrap();
        let read: IndexFile = serde_json::from_slice(&bytes).unwrap();
        let cache = INDEX_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let cached = cache.as_ref().unwrap();
        assert_eq!(serde_json::to_value(&read).unwrap(), serde_json::to_value(&*cached.file).unwrap(), "step {step}");
        assert_eq!(serde_json::to_vec(&*cached.file).unwrap(), bytes, "step {step}");
        assert_eq!(cached.by_id.len(), read.sessions.len(), "step {step}");
        for (at, session) in read.sessions.iter().enumerate() { assert_eq!(cached.by_id.get(&session.id), Some(&at), "step {step}"); }
        if let Some(ports) = cached.workspace_ports_index.get() { assert!(ports.agrees_with(&read), "step {step}"); }
    }
    assert!(!load().unwrap().is_empty());
}

fn there_is(sessions: &[SessionEntry], id: &str) -> bool {
    sessions.iter().any(|session| session.id == id)
}
