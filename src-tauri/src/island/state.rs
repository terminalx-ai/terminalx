//! What the island does with news and with the pointer. A plain state machine: AppKit tells it what happened, and it
//! says what to show and which clocks to run.

use std::time::{Duration, Instant};

use super::model::View;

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
    /// The card that was folded away or went by itself; it does not open again.
    closed: Option<String>,
}

impl Default for Machine {
    fn default() -> Self {
        Machine { view: View::default(), shown: Shown::Rest, pointer: false, closed: None }
    }
}

impl Machine {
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
            // Someone reading the list keeps it while there is one.
            if self.shown == Shown::List && self.view.list.is_some() {
                return vec![Effect::Show(Shown::List)];
            }
            let small = self.small();
            return vec![Effect::Stop(Clock::Card), Effect::Stop(Clock::Dwell), self.show(small)];
        };
        let is_new = before.as_ref() != Some(&id);
        // News does not take the list from under a pointer; it opens when the reader is done with it.
        if self.shown == Shown::List && self.pointer {
            return vec![Effect::Show(Shown::List)];
        }
        let mut effects = vec![Effect::Stop(Clock::Dwell), Effect::Stop(Clock::Leave), self.show(Shown::Card)];
        if is_new {
            effects.push(Effect::Stop(Clock::Card));
        }
        if let (true, false, Some(ms)) = (is_new, self.pointer, leaves) {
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
            (Clock::Leave, Shown::List) if !self.pointer => self.close_list(),
            (Clock::Card, Shown::Card) if !self.pointer => match self.open_card().map(|card| card.id.clone()) {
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

    /// The reader put it away.
    pub fn fold(&mut self) -> Vec<Effect> {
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
                vec![Effect::Stop(Clock::Leave), self.show(Shown::Folded)]
            }
            _ => Vec::new(),
        }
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
}
