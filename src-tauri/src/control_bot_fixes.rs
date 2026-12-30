//! `terminalx bots fix log`, `terminalx bots fixes list|dismiss|apply`.
//!
//! Bots log recurring friction and suggested fixes from their own sessions;
//! the owner reviews, dismisses, or applies them from the Bots → Fixes tab
//! or the CLI.

use serde_json::{json, Value};

use super::{optional_string, required_string, Caller, ControlError, ControlService};

impl ControlService {
    pub(super) fn bot_fixes(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, fixes::{self, BotFixState, LogInput}, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new(
                "bots_off",
                bots::off_message(),
                Some("Ask the person to turn Bots on; do not edit settings.json for them.".into()),
            ));
        }
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;

        match command {
            "bots.fixes.list" => {
                if caller.verified_bot().is_none() && caller.bot.is_some() {
                    return Err(ControlError::new(
                        "unauthorized",
                        "This command says it runs in a bot's session, but its tab could not prove it.",
                        Some("Run it from the bot's own session as TerminalX started it.".into()),
                    ));
                }
                let state_filter = match optional_string(&params, "state") {
                    Some(raw) => Some(parse_fix_state(&raw)?),
                    None => None,
                };
                let project_filter = optional_string(&params, "project").map(|p| p.trim().to_ascii_lowercase());
                let include_all = params.get("all").and_then(Value::as_bool).unwrap_or(false);
                let listed = fixes::listing().map_err(failed)?;
                let filtered: Vec<_> = listed
                    .fixes
                    .into_iter()
                    .filter(|fix| match state_filter {
                        Some(want) => fix.state == want,
                        None => include_all || fix.state != BotFixState::Dismissed,
                    })
                    .filter(|fix| match project_filter.as_deref() {
                        Some(want) if !want.is_empty() => fix.project.as_deref().is_some_and(|p| p.eq_ignore_ascii_case(want)),
                        _ => true,
                    })
                    .collect();
                Ok(json!({
                    "revision": listed.revision,
                    "fixes": filtered,
                    "unreadable": listed.unreadable,
                }))
            }
            "bots.fixes.log" => {
                let bot_name = match (caller.verified_bot(), caller.bot.as_deref()) {
                    (Some(own), _) => {
                        caller.refuse_while_paused("log fixes")?;
                        let own_bot = bots::get(&own).map_err(failed)?;
                        if let Some(named) = optional_string(&params, "bot") {
                            let same = named.eq_ignore_ascii_case(&own_bot.id)
                                || named.eq_ignore_ascii_case(&own_bot.slug)
                                || named.eq_ignore_ascii_case(&own_bot.name);
                            if !same {
                                return Err(caller.forbidden("log a fix for another bot"));
                            }
                        }
                        Some(own_bot.name)
                    }
                    (None, Some(_)) => {
                        return Err(ControlError::new(
                            "unauthorized",
                            "This command says it runs in a bot's session, but its tab could not prove it.",
                            Some("Run it from the bot's own session as TerminalX started it.".into()),
                        ));
                    }
                    (None, None) => match optional_string(&params, "bot") {
                        Some(selector) => match bots::named(&selector).map_err(failed)? {
                            Named::One(bot) => Some(bot.name),
                            Named::Several => {
                                return Err(ControlError::new(
                                    "ambiguous_selector",
                                    bots::several_named(&selector),
                                    Some("Use the id from `terminalx bots list --json`.".into()),
                                ));
                            }
                            Named::Nobody => Some(selector),
                        },
                        None => None,
                    },
                };
                let title = required_string(&params, "title")?;
                let summary = required_string(&params, "summary")?;
                let minutes_lost = match params.get("minutes").and_then(Value::as_u64) {
                    Some(0) => return Err(ControlError::invalid("minutes must be a positive whole number.")),
                    Some(value) => Some(u32::try_from(value).unwrap_or(u32::MAX)),
                    None => None,
                };
                let files_changed = params
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                    .unwrap_or_default();
                let state = match optional_string(&params, "state") {
                    Some(raw) => {
                        if caller.verified_bot().is_some() || caller.bot.is_some() {
                            return Err(caller.forbidden("set a fix's state"));
                        }
                        Some(parse_fix_state(&raw)?)
                    }
                    None => None,
                };
                let fix = fixes::log(
                    self.sink.as_ref(),
                    LogInput {
                        title,
                        summary,
                        project: optional_string(&params, "project"),
                        bot: bot_name,
                        minutes_lost,
                        diff_preview: optional_string(&params, "diff"),
                        files_changed,
                        pr_url: optional_string(&params, "prUrl"),
                        state,
                    },
                )
                .map_err(failed)?;
                Ok(json!({
                    "fix": fix,
                    "message": "Logged fix. Your owner sees it under Bots → Fixes.",
                }))
            }
            "bots.fixes.dismiss" | "bots.fixes.apply" => {
                if caller.verified_bot().is_some() || caller.bot.is_some() {
                    return Err(caller.forbidden("dismiss or apply a fix"));
                }
                let id = required_string(&params, "id")?;
                let fix = if command == "bots.fixes.dismiss" {
                    fixes::dismiss(self.sink.as_ref(), &id).map_err(failed)?
                } else {
                    let pr_url = optional_string(&params, "prUrl");
                    let mark_applied = params.get("markApplied").and_then(Value::as_bool).unwrap_or(false);
                    fixes::apply(self.sink.as_ref(), &id, pr_url.as_deref(), mark_applied).map_err(failed)?
                };
                Ok(json!({"fix": fix}))
            }
            other => Err(ControlError::invalid(format!("Unknown bot fixes command {other}."))),
        }
    }
}

fn parse_fix_state(raw: &str) -> Result<crate::bots::fixes::BotFixState, ControlError> {
    use crate::bots::fixes::BotFixState;
    match raw.trim() {
        "needs_you" => Ok(BotFixState::NeedsYou),
        "suggested" => Ok(BotFixState::Suggested),
        "in_review" => Ok(BotFixState::InReview),
        "applied" => Ok(BotFixState::Applied),
        "dismissed" => Ok(BotFixState::Dismissed),
        other => Err(ControlError::invalid(format!(
            "Unknown fix state {other}. Use needs_you, suggested, in_review, applied or dismissed."
        ))),
    }
}
