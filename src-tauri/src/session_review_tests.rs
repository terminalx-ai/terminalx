//! Real per-launch hook credentials without starting an agent process.
use super::*;

impl SessionManager {
    /// The tab's agent is in a turn, as far as its runtime knows.
    pub(crate) fn open_turn_for_test(&self, session: &str, tab: &str) {
        self.runtime(session, tab).unwrap().lock().unwrap().turn_open = true;
    }

    /// Claude Code's `SessionStart` hook, for a stand-in that has none: the tab's CLI is up.
    pub(crate) fn mark_cli_ready_for_test(&self, session: &str, tab: &str) {
        if let Ok(rt) = self.runtime(session, tab) {
            if let Engine::Cli(cli) = &rt.lock().unwrap().engine {
                cli.ready.mark();
            }
        }
    }

    /// The person approved a secret this tab's agent asked for.
    pub(crate) fn approve_secret_for_test(&self, session: &str, tab: &str, request: &str) {
        let now = crate::enterprise_secrets::current_unix_ms();
        let mut injection = crate::enterprise_secrets::ChildEnvInjection::new();
        injection.insert("ORDERS_KEY", crate::enterprise_secrets::RedactedSecret::new(format!("sk_{request}_000111"))).unwrap();
        let approved = self.secret_handles.store_injection(request, "op://Shop/Orders/key", "ORDERS_KEY", "1password-cli", injection, now, 300_000);
        self.secret_handles.bind_handle_to_scope(&approved.handle_id, request, session, Some(tab), now).unwrap();
    }

    /// The tab's agent runs over pipes, as in the chats a person opens, started with `token`.
    pub(crate) fn install_review_test_pipes(&self, session: &str, tab: &str, token: &str) {
        self.structured_chat.install_for_tests(session, tab, token);
        self.runtime(session, tab).unwrap().lock().unwrap().engine = Engine::StructuredStdio(crate::structured_chat::TabStructuredState {
            session_key: crate::structured_chat::tab_key(session, tab),
            provider: crate::structured_chat::provider::ProviderKind::Claude,
            provider_session_id: None,
        });
    }

    pub(crate) fn install_review_test_cli(&self, session: &str, tab: &str, token: &str) {
        self.runtime(session, tab).unwrap().lock().unwrap().engine = Engine::Cli(CliTab {
            usage_account: None,
            harness: CliKind::Claude,
            mode: "default".into(),
            pane_id: format!("{session}-{tab}"),
            generation: 0,
            launched_at: Instant::now(),
            restart_when_idle: false,
            settings_asked_at: None,
            launched_for: None,
            status_names_model: false,
            status_context_max: None,
            settings_command_is_ours: false,
            ready: Arc::new(tui::Ready::new(true)),
            recorded: false,
            tail: Arc::new(tui::Tail::opening(
                PathBuf::new(),
                claude::transcript::decode_line,
                Default::default(),
            )),
            echoed: Default::default(),
            lapsed: Default::default(),
            awaiting_delivery: None,
            delivery_sent_at: None,
            accept_by: None,
            nudge_by: None,
            nudges_left: 0,
            entered_at: None,
            held: Vec::new(),
            prompts: RecordedPrompts::default(),
            input: InputBox::default(),
            resend_after_abort: None,
            codex_interrupt_hooks_owed: 0,
            codex_prompt_starts_turn: false,
            decisions: HashMap::new(),
            turn_tail: Default::default(),
            transcript_turn: None,
            transcript_end_owed: false,
            command: "claude".into(),
            origin: Origin {
                token: token.to_owned(),
                transcript_root: PathBuf::new(),
                conversation: None,
            },
            by_hand: None,
        });
    }
}
