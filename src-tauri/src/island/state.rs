//! What the island does with news and with the pointer. A plain state machine: AppKit tells it what happened, and it
//! says what to show and which clocks to run.

use std::time::{Duration, Instant};

use super::model::{Action, View};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shown {
    /// Nothing to say. The window goes away.
    Rest,
    Folded,
    /// The first answer to the pointer, before the list opens.
    Swell,
    List,
    Card,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Clock {
    /// The pointer has rested on the folded island.
    Dwell,
    /// The pointer has left the open list.
    Leave,
    /// The card's own time is up.
    Card,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Show(Shown),
    Start(Clock, u32),
    Stop(Clock),
    /// The card went by itself: the window is told, so it does not send it again.
    Left(String),
    /// The reader folded a request away.
    Folded(String),
}

pub const DWELL_MS: u32 = 140;
pub const LEAVE_MS: u32 = 280;
/// A card that opened under a pointer must not catch the press meant for what was there before.
pub const GUARD: Duration = Duration::from_millis(400);

/// Which card is open, and since when: a press counts only once that very card has been there for a moment. A request
/// that takes the place of another looks the same and stands in the same place, so only its id tells them apart.
#[derive(Default)]
pub struct Guard {
    card: Option<(String, Instant)>,
}

impl Guard {
    /// Say what is open now. True for a card that was not open before: it is then drawn and read out as a new one.
    pub fn shows(&mut self, card: Option<&str>, now: Instant) -> bool {
        if self.card.as_ref().map(|(id, _)| id.as_str()) == card {
            return false;
        }
        self.card = card.map(|id| (id.to_owned(), now));
        self.card.is_some()
    }

    /// Whether a press is taken. The list is not guarded: it opens because the reader points at it.
    pub fn takes_press(&self, now: Instant) -> bool {
        self.card.as_ref().is_none_or(|(_, since)| now.duration_since(*since) >= GUARD)
    }
}

pub struct Machine {
    pub view: View,
    pub shown: Shown,
    pointer: bool,
    /// Open because the reader pressed the island's system-wide shortcut, taking keyboard shortcuts until closed.
    keyboard: bool,
    /// The card that was folded away or went by itself; it does not open again.
    closed: Option<String>,
}

impl Default for Machine {
    fn default() -> Self {
        Machine { view: View::default(), shown: Shown::Rest, pointer: false, keyboard: false, closed: None }
    }
}

impl Machine {
    pub fn is_keyboard(&self) -> bool {
        self.keyboard
    }

    fn small(&self) -> Shown {
        if self.view.mark.is_some() { Shown::Folded } else { Shown::Rest }
    }

    fn open_card(&self) -> Option<&super::model::Card> {
        self.view.card.as_ref().filter(|card| self.closed.as_deref() != Some(card.id.as_str()))
    }

    fn show(&mut self, shown: Shown) -> Effect {
        self.shown = shown;
        Effect::Show(shown)
    }

    pub fn tell(&mut self, view: View) -> Vec<Effect> {
        if view == self.view {
            return Vec::new();
        }
        let before = self.view.card.as_ref().map(|card| card.id.clone());
        self.view = view;
        if self.view.card.as_ref().map(|card| &card.id) != self.closed.as_ref() {
            self.closed = None;
        }
        let Some((id, leaves)) = self.open_card().map(|card| (card.id.clone(), card.leaves_after_ms)) else {
            // Someone reading the list keeps it while there is one, or while opened via the keyboard shortcut.
            if self.shown == Shown::List && (self.view.list.is_some() || self.keyboard) {
                return vec![Effect::Show(Shown::List)];
            }
            self.keyboard = false;
            let small = self.small();
            return vec![Effect::Stop(Clock::Card), Effect::Stop(Clock::Dwell), self.show(small)];
        };
        let is_new = before.as_ref() != Some(&id);
        // News does not take the list from under a pointer or keyboard reader; it opens when they are done with it.
        if self.shown == Shown::List && (self.pointer || self.keyboard) {
            return vec![Effect::Show(Shown::List)];
        }
        let mut effects = vec![Effect::Stop(Clock::Dwell), Effect::Stop(Clock::Leave), self.show(Shown::Card)];
        if is_new {
            effects.push(Effect::Stop(Clock::Card));
        }
        if let (true, false, Some(ms)) = (is_new, self.pointer || self.keyboard, leaves) {
            effects.push(Effect::Start(Clock::Card, ms));
        }
        effects
    }

    /// Where the pointer really is. The island shrinks away from under it without anyone being told that it left, and
    /// opens under one that has not moved, so this is asked before each step.
    pub fn sees_pointer(&mut self, inside: bool) {
        self.pointer = inside;
    }

    /// The card that is open, by its id.
    pub fn card_shown(&self) -> Option<&str> {
        (self.shown == Shown::Card).then(|| self.open_card().map(|card| card.id.as_str())).flatten()
    }

    pub fn pointer_in(&mut self) -> Vec<Effect> {
        self.pointer = true;
        match self.shown {
            Shown::Folded if self.view.list.is_some() => vec![self.show(Shown::Swell), Effect::Start(Clock::Dwell, DWELL_MS)],
            Shown::List => vec![Effect::Stop(Clock::Leave)],
            Shown::Card => vec![Effect::Stop(Clock::Card)],
            _ => Vec::new(),
        }
    }

    pub fn pointer_out(&mut self) -> Vec<Effect> {
        self.pointer = false;
        if self.keyboard {
            return Vec::new();
        }
        match self.shown {
            Shown::Swell => {
                let small = self.small();
                vec![Effect::Stop(Clock::Dwell), self.show(small)]
            }
            Shown::List => vec![Effect::Start(Clock::Leave, LEAVE_MS)],
            Shown::Card => match self.open_card().and_then(|card| card.leaves_after_ms) {
                Some(ms) => vec![Effect::Start(Clock::Card, ms)],
                None => Vec::new(),
            },
            _ => Vec::new(),
        }
    }

    pub fn rang(&mut self, clock: Clock) -> Vec<Effect> {
        match (clock, self.shown) {
            (Clock::Dwell, Shown::Swell) => vec![self.show(Shown::List)],
            (Clock::Leave, Shown::List) if !self.pointer && !self.keyboard => self.close_list(),
            (Clock::Card, Shown::Card) if !self.pointer && !self.keyboard => match self.open_card().map(|card| card.id.clone()) {
                Some(id) => {
                    self.closed = Some(id.clone());
                    let small = self.small();
                    vec![self.show(small), Effect::Left(id)]
                }
                None => Vec::new(),
            },
            _ => Vec::new(),
        }
    }

    fn close_list(&mut self) -> Vec<Effect> {
        let waiting = self.open_card().and_then(|card| card.leaves_after_ms.map(|ms| (true, ms)).or(Some((false, 0))));
        match waiting {
            Some((leaves, ms)) => {
                let mut effects = vec![self.show(Shown::Card)];
                if leaves {
                    effects.push(Effect::Start(Clock::Card, ms));
                }
                effects
            }
            None => {
                let small = self.small();
                vec![self.show(small)]
            }
        }
    }

    /// Opened or closed by the reader's system-wide shortcut.
    /// `allow_empty_list` is false in `"nothing"` mode so pressing the shortcut does not open an
    /// empty list that contradicts the folded mark/count pill.
    pub fn toggle_keyboard(&mut self, allow_empty_list: bool) -> Vec<Effect> {
        if self.keyboard && matches!(self.shown, Shown::List | Shown::Card) {
            return self.fold();
        }
        if self.shown == Shown::Card && self.open_card().is_some() {
            self.keyboard = true;
            return vec![Effect::Stop(Clock::Card), self.show(Shown::Card)];
        }
        if self.view.list.is_some() {
            self.keyboard = true;
            return vec![Effect::Stop(Clock::Dwell), Effect::Stop(Clock::Leave), self.show(Shown::List)];
        }
        if self.open_card().is_some() {
            self.keyboard = true;
            return vec![Effect::Stop(Clock::Dwell), Effect::Stop(Clock::Leave), Effect::Stop(Clock::Card), self.show(Shown::Card)];
        }
        if allow_empty_list && self.view.mark.is_none() {
            self.keyboard = true;
            return vec![Effect::Stop(Clock::Dwell), Effect::Stop(Clock::Leave), self.show(Shown::List)];
        }
        Vec::new()
    }

    /// The keyboard-opened panel lost focus because the reader clicked outside it.
    pub fn resign_keyboard(&mut self) -> Vec<Effect> {
        if !self.keyboard {
            return Vec::new();
        }
        self.keyboard = false;
        match self.shown {
            Shown::List => self.close_list(),
            Shown::Card => match self.open_card().and_then(|card| card.leaves_after_ms) {
                Some(ms) if !self.pointer => vec![Effect::Start(Clock::Card, ms)],
                _ => Vec::new(),
            },
            _ => Vec::new(),
        }
    }

    /// The reader put it away.
    pub fn fold(&mut self) -> Vec<Effect> {
        self.keyboard = false;
        match self.shown {
            Shown::Card => {
                let id = self.open_card().map(|card| card.id.clone());
                self.closed = id.clone();
                let small = self.small();
                let mut effects = vec![Effect::Stop(Clock::Card), self.show(small)];
                effects.extend(id.map(Effect::Folded));
                effects
            }
            Shown::List => {
                self.pointer = false;
                let small = self.small();
                vec![Effect::Stop(Clock::Leave), self.show(small)]
            }
            _ => Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyInput {
    Escape,
    Up,
    Down,
    Enter,
    Digit(u8),
    Char(char),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyOutcome {
    Fold,
    SelectRow(usize),
    Trigger(Action),
    Ignored,
}

/// Clamp a keyboard selection index when the list shrinks, clearing it when empty.
pub fn clamp_selected(selected: Option<usize>, len: usize) -> Option<usize> {
    if len == 0 {
        None
    } else {
        selected.map(|index| index.min(len - 1))
    }
}

/// Map a macOS key event into a `KeyInput`, rejecting Command, Control, and Option chords so
/// system or app shortcuts like Cmd+A or Cmd+D never trigger island actions.
pub fn decode_key(key_code: u16, chars: Option<&str>, shift: bool, has_command_modifier: bool) -> Option<KeyInput> {
    if has_command_modifier {
        return None;
    }
    match key_code {
        53 => Some(KeyInput::Escape),
        126 => Some(KeyInput::Up),
        125 => Some(KeyInput::Down),
        36 | 76 => Some(KeyInput::Enter),
        48 => Some(if shift { KeyInput::Up } else { KeyInput::Down }),
        _ => {
            let ch = chars?.chars().next()?;
            if let Some(digit) = ch.to_digit(10).filter(|&d| (1..=9).contains(&d)) {
                Some(KeyInput::Digit(digit as u8))
            } else if ch.is_ascii_alphabetic() {
                Some(KeyInput::Char(ch))
            } else {
                None
            }
        }
    }
}

/// What a key press does on the open island panel. Pure so every platform tests it.
/// `card_ready` reflects `Guard::takes_press`: while false, card actions are ignored so a newly
/// shown or swapped permission card cannot catch an input meant for what was there moments earlier.
pub fn handle_key(shown: Shown, view: &View, selected: Option<usize>, key: KeyInput, card_ready: bool) -> KeyOutcome {
    if key == KeyInput::Escape && matches!(shown, Shown::List | Shown::Card) {
        return KeyOutcome::Fold;
    }
    match shown {
        Shown::List => {
            let rows = view.list.as_ref().map_or(&[][..], |list| list.rows.as_slice());
            let selected = clamp_selected(selected, rows.len());
            match key {
                KeyInput::Digit(d @ 1..=9) => rows
                    .get((d - 1) as usize)
                    .map_or(KeyOutcome::Ignored, |row| KeyOutcome::Trigger(Action { card: None, action: row.id.clone() })),
                KeyInput::Down if !rows.is_empty() => KeyOutcome::SelectRow(selected.map_or(0, |index| (index + 1) % rows.len())),
                KeyInput::Up if !rows.is_empty() => KeyOutcome::SelectRow(selected.map_or(rows.len() - 1, |index| (index + rows.len() - 1) % rows.len())),
                KeyInput::Enter => rows
                    .get(selected.unwrap_or(0))
                    .map_or(KeyOutcome::Ignored, |row| KeyOutcome::Trigger(Action { card: None, action: row.id.clone() })),
                KeyInput::Char('o' | 'O') => KeyOutcome::Trigger(Action { card: None, action: "overview".into() }),
                KeyInput::Char('n' | 'N') => KeyOutcome::Trigger(Action { card: None, action: "newSession".into() }),
                _ => KeyOutcome::Ignored,
            }
        }
        Shown::Card => {
            if !card_ready {
                return KeyOutcome::Ignored;
            }
            let Some(card) = &view.card else { return KeyOutcome::Ignored };
            if matches!(key, KeyInput::Char('o' | 'O')) {
                return KeyOutcome::Trigger(Action { card: Some(card.id.clone()), action: "open".into() });
            }
            if card.sending.is_some() {
                return KeyOutcome::Ignored;
            }
            match key {
                KeyInput::Digit(d @ 1..=9) if card.stacked => card
                    .buttons
                    .get((d - 1) as usize)
                    .map_or(KeyOutcome::Ignored, |button| KeyOutcome::Trigger(Action { card: Some(card.id.clone()), action: button.id.clone() })),
                KeyInput::Enter => card
                    .buttons
                    .iter()
                    .find(|button| button.solid)
                    .or_else(|| (card.buttons.len() == 1).then(|| &card.buttons[0]))
                    .map_or(KeyOutcome::Ignored, |button| KeyOutcome::Trigger(Action { card: Some(card.id.clone()), action: button.id.clone() })),
                KeyInput::Char('a' | 'A') => card
                    .buttons
                    .iter()
                    .find(|button| button.id == "allow")
                    .map_or(KeyOutcome::Ignored, |button| KeyOutcome::Trigger(Action { card: Some(card.id.clone()), action: button.id.clone() })),
                KeyInput::Char('d' | 'D') => card
                    .buttons
                    .iter()
                    .find(|button| button.id == "deny")
                    .map_or(KeyOutcome::Ignored, |button| KeyOutcome::Trigger(Action { card: Some(card.id.clone()), action: button.id.clone() })),
                _ => KeyOutcome::Ignored,
            }
        }
        _ => KeyOutcome::Ignored,
    }
}

#[cfg(test)]
mod tests {
    use super::super::model::{Card, List, Tone};
    use super::*;

    fn card(id: &str, leaves_after_ms: Option<u32>) -> Card {
        Card {
            id: id.into(), tone: Tone::Waiting, word: "Needs you".into(), note: None, agent: "codex".into(), title: "Run a command?".into(),
            detail: String::new(), command: None, buttons: Vec::new(), stacked: false, sending: None, leaves_after_ms,
        }
    }

    fn view(mark: Option<Tone>, card: Option<Card>) -> View {
        View { mark, count: 1, card, list: Some(List { word: "1 needs you".into(), tone: Tone::Waiting, note: None, rows: Vec::new() }) }
    }

    fn shows(effects: &[Effect]) -> Option<Shown> {
        effects.iter().rev().find_map(|effect| if let Effect::Show(shown) = effect { Some(*shown) } else { None })
    }

    #[test]
    fn the_same_view_twice_does_nothing_at_all() {
        let mut island = Machine::default();
        let news = view(Some(Tone::Waiting), Some(card("a", None)));
        assert_eq!(shows(&island.tell(news.clone())), Some(Shown::Card));
        assert!(island.tell(news).is_empty());
    }

    #[test]
    fn a_request_folded_away_stays_folded_until_another_one_comes() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Waiting), Some(card("a", None))));
        let effects = island.fold();
        assert_eq!(shows(&effects), Some(Shown::Folded));
        assert!(effects.contains(&Effect::Folded("a".into())));
        let mut same = view(Some(Tone::Waiting), Some(card("a", None)));
        same.count = 3;
        assert_eq!(shows(&island.tell(same)), Some(Shown::Folded));
        assert_eq!(shows(&island.tell(view(Some(Tone::Waiting), Some(card("b", None))))), Some(Shown::Card));
    }

    #[test]
    fn news_goes_by_itself_but_never_from_under_the_pointer() {
        let mut island = Machine::default();
        let effects = island.tell(view(Some(Tone::Working), Some(card("done", Some(5000)))));
        assert!(effects.contains(&Effect::Start(Clock::Card, 5000)));
        assert_eq!(island.pointer_in(), vec![Effect::Stop(Clock::Card)]);
        assert!(island.rang(Clock::Card).is_empty(), "a clock that rang while the pointer arrived changes nothing");
        assert_eq!(island.pointer_out(), vec![Effect::Start(Clock::Card, 5000)]);
        assert!(island.rang(Clock::Card).contains(&Effect::Left("done".into())));
        assert_eq!(island.shown, Shown::Folded);
    }

    #[test]
    fn a_request_does_not_go_by_itself() {
        let mut island = Machine::default();
        let effects = island.tell(view(Some(Tone::Waiting), Some(card("a", None))));
        assert!(!effects.iter().any(|effect| matches!(effect, Effect::Start(..))));
        island.pointer_in();
        assert!(island.pointer_out().is_empty());
    }

    #[test]
    fn pointing_swells_at_once_and_opens_the_list_after_a_moment() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Working), None));
        assert_eq!(island.pointer_in(), vec![Effect::Show(Shown::Swell), Effect::Start(Clock::Dwell, DWELL_MS)]);
        assert_eq!(shows(&island.rang(Clock::Dwell)), Some(Shown::List));
        assert_eq!(island.pointer_out(), vec![Effect::Start(Clock::Leave, LEAVE_MS)]);
        island.pointer_in();
        assert!(island.rang(Clock::Leave).is_empty(), "back in time: it stays");
        island.pointer_out();
        assert_eq!(shows(&island.rang(Clock::Leave)), Some(Shown::Folded));
    }

    #[test]
    fn passing_over_it_on_the_way_to_a_menu_opens_nothing() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Working), None));
        island.pointer_in();
        assert_eq!(shows(&island.pointer_out()), Some(Shown::Folded));
        assert!(island.rang(Clock::Dwell).is_empty());
    }

    #[test]
    fn a_request_waits_for_a_reader_of_the_list_and_opens_when_they_leave() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Working), None));
        island.pointer_in();
        island.rang(Clock::Dwell);
        assert_eq!(shows(&island.tell(view(Some(Tone::Waiting), Some(card("a", None))))), Some(Shown::List));
        island.pointer_out();
        assert_eq!(shows(&island.rang(Clock::Leave)), Some(Shown::Card));
    }

    #[test]
    fn a_request_that_replaces_another_takes_no_press_until_it_has_been_there_for_a_moment() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut guard = Guard::default();
        assert!(guard.shows(Some("a"), at(0)));
        assert!(!guard.takes_press(at(100)) && guard.takes_press(at(400)));
        // The same card, now busy: nothing new, and nothing to wait for.
        assert!(!guard.shows(Some("a"), at(1000)) && guard.takes_press(at(1000)));
        // The second press of a double press on Allow falls on the next request.
        assert!(guard.shows(Some("b"), at(1100)));
        assert!(!guard.takes_press(at(1200)) && guard.takes_press(at(1500)));
        // Folded and opened again it is a new card, and the list between them takes presses at once.
        assert!(!guard.shows(None, at(2000)) && guard.takes_press(at(2000)));
        assert!(guard.shows(Some("b"), at(2100)) && !guard.takes_press(at(2200)));
    }

    #[test]
    fn news_after_a_card_that_closed_under_the_pointer_still_goes_by_itself() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Waiting), Some(card("a", None))));
        island.pointer_in();
        // Answered: the island shrinks, and nobody says that the pointer is outside it now.
        island.tell(view(Some(Tone::Working), None));
        island.sees_pointer(false);
        let effects = island.tell(view(Some(Tone::Working), Some(card("done", Some(5000)))));
        assert!(effects.contains(&Effect::Start(Clock::Card, 5000)));
    }

    #[test]
    fn the_card_that_is_shown_is_the_one_a_press_is_about() {
        let mut island = Machine::default();
        assert_eq!(island.card_shown(), None);
        island.tell(view(Some(Tone::Waiting), Some(card("a", None))));
        assert_eq!(island.card_shown(), Some("a"));
        island.fold();
        assert_eq!(island.card_shown(), None);
    }

    #[test]
    fn with_nothing_left_to_say_it_goes_away() {
        let mut island = Machine::default();
        island.tell(view(Some(Tone::Waiting), Some(card("a", None))));
        assert_eq!(shows(&island.tell(View::default())), Some(Shown::Rest));
    }

    #[test]
    fn keyboard_toggle_opens_the_list_even_from_rest_and_stays_open_when_the_pointer_leaves() {
        let mut island = Machine::default();
        assert_eq!(shows(&island.toggle_keyboard(true)), Some(Shown::List));
        assert!(island.is_keyboard());
        assert!(island.pointer_out().is_empty());
        assert_eq!(shows(&island.toggle_keyboard(true)), Some(Shown::Rest));
        assert!(!island.is_keyboard());

        island.tell(view(Some(Tone::Working), None));
        assert_eq!(shows(&island.toggle_keyboard(true)), Some(Shown::List));
        assert_eq!(shows(&island.resign_keyboard()), Some(Shown::Folded));
        assert!(!island.is_keyboard());
    }

    #[test]
    fn keyboard_toggle_does_not_open_an_empty_list_when_nothing_mode_hides_session_names() {
        let mut island = Machine::default();
        island.tell(View { mark: Some(Tone::Working), count: 2, card: None, list: None });
        assert!(island.toggle_keyboard(false).is_empty());
        assert!(!island.is_keyboard());
        assert_eq!(island.shown, Shown::Folded);
        // Even with allow_empty_list=true, an active mark without a list must not show "No active sessions".
        assert!(island.toggle_keyboard(true).is_empty());
        assert_eq!(island.shown, Shown::Folded);

        // A privacy-redacted card in "nothing" mode still takes keyboard focus when toggled.
        island.tell(View { mark: Some(Tone::Waiting), count: 1, card: Some(card("c1", None)), list: None });
        assert_eq!(shows(&island.toggle_keyboard(false)), Some(Shown::Card));
        assert!(island.is_keyboard());
    }

    #[test]
    fn keyboard_selection_clamps_when_rows_shrink_and_modifier_chords_are_ignored() {
        use super::super::model::Row;
        let row = |id: &str| Row { id: id.into(), agent: "codex".into(), title: id.into(), project: "app".into(), state: "Working".into(), tone: Tone::Working, since: None };
        let shrunk = View {
            mark: Some(Tone::Working),
            count: 2,
            card: None,
            list: Some(List { word: "2 working".into(), tone: Tone::Working, note: None, rows: vec![row("s1"), row("s2")] }),
        };
        assert_eq!(clamp_selected(Some(4), 2), Some(1));
        assert_eq!(clamp_selected(Some(0), 0), None);
        assert_eq!(handle_key(Shown::List, &shrunk, Some(4), KeyInput::Enter, true), KeyOutcome::Trigger(Action { card: None, action: "s2".into() }));
        assert_eq!(handle_key(Shown::List, &shrunk, Some(4), KeyInput::Down, true), KeyOutcome::SelectRow(0));
        assert_eq!(handle_key(Shown::List, &shrunk, Some(4), KeyInput::Up, true), KeyOutcome::SelectRow(0));

        // Command, Control, and Option chords are rejected before reaching handle_key.
        assert_eq!(decode_key(0, Some("a"), false, true), None);
        assert_eq!(decode_key(2, Some("d"), false, true), None);
        assert_eq!(decode_key(18, Some("1"), false, true), None);
        assert_eq!(decode_key(53, None, false, true), None);
        assert_eq!(decode_key(0, Some("a"), false, false), Some(KeyInput::Char('a')));
        assert_eq!(decode_key(18, Some("1"), false, false), Some(KeyInput::Digit(1)));
        assert_eq!(decode_key(48, None, true, false), Some(KeyInput::Up));
    }

    #[test]
    fn keyboard_card_actions_respect_the_anti_accidental_approval_guard() {
        use super::super::model::Button;
        let start = Instant::now();
        let mut guard = Guard::default();
        guard.shows(Some("c1"), start);

        let mut approval = card("c1", None);
        approval.buttons = vec![Button { id: "deny".into(), label: "Deny".into(), solid: false }, Button { id: "allow".into(), label: "Allow".into(), solid: true }];
        let card_view = View { mark: Some(Tone::Waiting), count: 1, card: Some(approval), list: None };

        // Inside the 400ms guard window: Allow, Deny, and Open are ignored, while Escape still folds.
        let too_soon = guard.takes_press(start + Duration::from_millis(100));
        assert!(!too_soon);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Enter, too_soon), KeyOutcome::Ignored);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Char('a'), too_soon), KeyOutcome::Ignored);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Char('d'), too_soon), KeyOutcome::Ignored);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Char('o'), too_soon), KeyOutcome::Ignored);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Escape, too_soon), KeyOutcome::Fold);

        // Once the guard window elapses, keyboard card actions proceed normally.
        let ready = guard.takes_press(start + GUARD);
        assert!(ready);
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Enter, ready), KeyOutcome::Trigger(Action { card: Some("c1".into()), action: "allow".into() }));
    }

    #[test]
    fn keyboard_shortcuts_open_rows_navigate_and_answer_cards() {
        use super::super::model::{Button, Row};
        let row = |id: &str| Row { id: id.into(), agent: "codex".into(), title: id.into(), project: "app".into(), state: "Working".into(), tone: Tone::Working, since: None };
        let list_view = View {
            mark: Some(Tone::Working),
            count: 2,
            card: None,
            list: Some(List { word: "2 working".into(), tone: Tone::Working, note: None, rows: vec![row("s1"), row("s2")] }),
        };
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Digit(1), true), KeyOutcome::Trigger(Action { card: None, action: "s1".into() }));
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Digit(2), true), KeyOutcome::Trigger(Action { card: None, action: "s2".into() }));
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Digit(3), true), KeyOutcome::Ignored);
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Down, true), KeyOutcome::SelectRow(0));
        assert_eq!(handle_key(Shown::List, &list_view, Some(0), KeyInput::Down, true), KeyOutcome::SelectRow(1));
        assert_eq!(handle_key(Shown::List, &list_view, Some(1), KeyInput::Enter, true), KeyOutcome::Trigger(Action { card: None, action: "s2".into() }));
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Char('o'), true), KeyOutcome::Trigger(Action { card: None, action: "overview".into() }));
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Char('n'), true), KeyOutcome::Trigger(Action { card: None, action: "newSession".into() }));
        assert_eq!(handle_key(Shown::List, &list_view, None, KeyInput::Escape, true), KeyOutcome::Fold);

        let mut approval = card("c1", None);
        approval.buttons = vec![Button { id: "deny".into(), label: "Deny".into(), solid: false }, Button { id: "allow".into(), label: "Allow".into(), solid: true }];
        let card_view = View { mark: Some(Tone::Waiting), count: 1, card: Some(approval), list: None };
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Enter, true), KeyOutcome::Trigger(Action { card: Some("c1".into()), action: "allow".into() }));
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Char('d'), true), KeyOutcome::Trigger(Action { card: Some("c1".into()), action: "deny".into() }));
        assert_eq!(handle_key(Shown::Card, &card_view, None, KeyInput::Char('o'), true), KeyOutcome::Trigger(Action { card: Some("c1".into()), action: "open".into() }));

        let mut stacked = card("c2", None);
        stacked.stacked = true;
        stacked.buttons = vec![Button { id: "0".into(), label: "First".into(), solid: false }, Button { id: "1".into(), label: "Second".into(), solid: false }];
        let stacked_view = View { mark: Some(Tone::Waiting), count: 1, card: Some(stacked), list: None };
        assert_eq!(handle_key(Shown::Card, &stacked_view, None, KeyInput::Digit(2), true), KeyOutcome::Trigger(Action { card: Some("c2".into()), action: "1".into() }));
    }
}
