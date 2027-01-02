//! Where everything on an open island stands. Plain numbers again: the platform only measures text and draws.

use super::model::{age, Card, List, Tone};
use super::shape::{CARD_WIDTH, LIST_WIDTH};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    fn new(x: f64, y: f64, w: f64, h: f64) -> Rect {
        Rect { x, y, w, h }
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Font {
    /// The state beside the mark, 12.
    Word,
    /// What is asked or what happened, 15.
    Title,
    /// A row's name, 14.
    Name,
    /// What explains it, 12.5.
    Small,
    /// A command, 12.5, in the code font.
    Code,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ink {
    Strong,
    Muted,
    Tone(Tone),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Solid,
    Filled,
    Plain,
    /// An answer in a stack: filled, with its words at the start of the line.
    Choice,
    /// A whole row that opens its session.
    Row,
    Fold,
    Open,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    Text { text: String, font: Font, ink: Ink, wraps: bool, at_end: bool },
    Agent(String),
    Dots(Tone),
    Dot(Tone),
    /// A small keycap badge (e.g. `1`–`9`) indicating a row's keyboard shortcut.
    Keycap(String),
    /// The quiet ground a command stands on.
    Ground,
    Button { id: String, label: String, look: Look, busy: bool, off: bool, shortcut: Option<String>, selected: bool },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub frame: Rect,
    pub kind: Kind,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScrollArea {
    /// Viewport frame inside the panel, capped at [`VISIBLE_ROWS`] tall.
    pub frame: Rect,
    /// Total height of the scrolled content inside the viewport.
    pub content_height: f64,
    /// Items laid out inside the scrolled content, with `y` starting at `0.0`.
    pub items: Vec<Item>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Panel {
    pub width: f64,
    pub height: f64,
    pub items: Vec<Item>,
    pub scroll: Option<ScrollArea>,
}

/// Text sizes, as the platform measures them.
pub trait Measure {
    fn height(&self, text: &str, font: Font, width: f64) -> f64;
    fn width(&self, text: &str, font: Font) -> f64;
}

const EDGE: f64 = 14.0;
const TEXT_X: f64 = 52.0;
const PRESS: f64 = 36.0;
/// Maximum rows shown at once in the open island list before the list scrolls.
pub const VISIBLE_ROWS: usize = 5;
const ROW_HEIGHT: f64 = 48.0;

fn text(frame: Rect, text: &str, font: Font, ink: Ink) -> Item {
    Item { frame, kind: Kind::Text { text: text.into(), font, ink, wraps: false, at_end: false } }
}

fn press(frame: Rect, id: &str, label: &str, look: Look) -> Item {
    Item { frame, kind: Kind::Button { id: id.into(), label: label.into(), look, busy: false, off: false, shortcut: None, selected: false } }
}

fn press_with_shortcut(frame: Rect, id: &str, label: &str, look: Look, shortcut: Option<String>) -> Item {
    Item { frame, kind: Kind::Button { id: id.into(), label: label.into(), look, busy: false, off: false, shortcut, selected: false } }
}

/// The line beside the notch. `notch` is the width nothing can be seen in.
fn head(items: &mut Vec<Item>, width: f64, bar: f64, notch: f64, word: &str, tone: Tone, note: Option<&str>) {
    let wing = (width - notch) / 2.0;
    let y = (bar - 16.0) / 2.0;
    items.push(text(Rect::new(42.0, y, (wing - 46.0).max(0.0), 16.0), word, Font::Word, Ink::Tone(tone)));
    let fold = 24.0;
    items.push(press(Rect::new(width - 14.0 - fold, (bar - fold) / 2.0, fold, fold), "fold", "Fold", Look::Fold));
    if let Some(note) = note {
        let x = width - wing + 4.0;
        items.push(Item {
            frame: Rect::new(x, y, (width - 14.0 - fold - 4.0 - x).max(0.0), 16.0),
            kind: Kind::Text { text: note.into(), font: Font::Word, ink: Ink::Muted, wraps: false, at_end: true },
        });
    }
}

pub fn card(card: &Card, bar: f64, notch: f64, measure: &dyn Measure) -> Panel {
    let width = CARD_WIDTH;
    let mut items = Vec::new();
    head(&mut items, width, bar, notch, &card.word, card.tone, card.note.as_deref());
    let mut y = bar + 12.0;

    let beside = card.command.is_none() && !card.stacked && card.buttons.len() == 1;
    let tail = if beside { (measure.width(&card.buttons[0].label, Font::Name) + 46.0).max(76.0) } else { 32.0 };
    let text_width = width - TEXT_X - tail - 12.0 - 20.0;
    // What is answered here is read whole first: a question, or a request that may name the folder it runs in. The title
    // of anything else is a name, and may end in an ellipsis.
    let whole = card.stacked || card.command.is_some();
    let title_height = if whole { measure.height(&card.title, Font::Title, text_width).max(20.0) } else { 20.0 };
    let who = title_height + if card.detail.is_empty() { 0.0 } else { 18.0 };
    let line = who.max(32.0);
    items.push(Item { frame: Rect::new(20.0, y + (line - 20.0) / 2.0, 20.0, 20.0), kind: Kind::Agent(card.agent.clone()) });
    let top = y + (line - who) / 2.0;
    items.push(Item {
        frame: Rect::new(TEXT_X, top, text_width, title_height),
        kind: Kind::Text { text: card.title.clone(), font: Font::Title, ink: Ink::Strong, wraps: whole, at_end: false },
    });
    if !card.detail.is_empty() {
        items.push(text(Rect::new(TEXT_X, top + title_height, text_width, 18.0), &card.detail, Font::Small, Ink::Muted));
    }
    let end = Rect::new(width - 20.0 - tail, y + (line - 32.0) / 2.0, tail, 32.0);
    if beside {
        let button = &card.buttons[0];
        items.push(press_with_shortcut(end, &button.id, &button.label, if button.solid { Look::Solid } else { Look::Filled }, Some("↵".into())));
    } else {
        items.push(press(end, "open", "Open session", Look::Open));
    }
    y += line;

    if let Some(command) = &card.command {
        let inner = width - 2.0 * EDGE - 28.0;
        let height = measure.height(command, Font::Code, inner).max(19.0);
        let ground = Rect::new(EDGE, y + 12.0, width - 2.0 * EDGE, height + 22.0);
        items.push(Item { frame: ground, kind: Kind::Ground });
        items.push(Item {
            frame: Rect::new(EDGE + 14.0, ground.y + 11.0, inner, height),
            kind: Kind::Text { text: command.clone(), font: Font::Code, ink: Ink::Strong, wraps: true, at_end: false },
        });
        y = ground.bottom();
    }
    if !beside && !card.buttons.is_empty() {
        let sent = card.sending.as_deref();
        let mut add = |frame: Rect, button: &super::model::Button, look: Look, shortcut: Option<String>| {
            let busy = sent == Some(button.id.as_str());
            items.push(Item {
                frame,
                kind: Kind::Button { id: button.id.clone(), label: button.label.clone(), look, busy, off: sent.is_some() && !busy, shortcut, selected: false },
            });
        };
        if card.stacked {
            y += 12.0;
            for (index, button) in card.buttons.iter().enumerate() {
                let hint = (index < 9).then(|| (index + 1).to_string());
                add(Rect::new(EDGE, y, width - 2.0 * EDGE, PRESS), button, Look::Choice, hint);
                y += PRESS + 6.0;
            }
            y -= 6.0;
        } else {
            y += 10.0;
            let count = card.buttons.len() as f64;
            let each = (width - 2.0 * EDGE - 8.0 * (count - 1.0)) / count;
            for (index, button) in card.buttons.iter().enumerate() {
                let x = EDGE + index as f64 * (each + 8.0);
                let hint = if button.solid { Some("↵".into()) } else if button.id == "deny" { Some("D".into()) } else { None };
                add(Rect::new(x, y, each, PRESS), button, if button.solid { Look::Solid } else { Look::Filled }, hint);
            }
            y += PRESS;
        }
    }
    Panel { width, height: y + EDGE, items, scroll: None }
}

const KEYCAP: f64 = 20.0;

fn push_row(items: &mut Vec<Item>, row: &super::model::Row, index: usize, selected: bool, y: f64, now: i64, measure: &dyn Measure) {
    let width = LIST_WIDTH;
    let frame = Rect::new(8.0, y, width - 16.0, ROW_HEIGHT);
    let label = if index < 9 {
        format!("{}, {}, {}, shortcut {}", row.title, row.project, row.state, index + 1)
    } else {
        format!("{}, {}, {}", row.title, row.project, row.state)
    };
    items.push(Item {
        frame,
        kind: Kind::Button { id: row.id.clone(), label, look: Look::Row, busy: false, off: false, shortcut: None, selected },
    });
    items.push(Item { frame: Rect::new(20.0, y + 14.0, 20.0, 20.0), kind: Kind::Agent(row.agent.clone()) });
    let keycap_x = width - 20.0 - KEYCAP;
    if index < 9 {
        items.push(Item { frame: Rect::new(keycap_x, y + 14.0, KEYCAP, KEYCAP), kind: Kind::Keycap((index + 1).to_string()) });
    }
    let time_x = keycap_x - 6.0 - 30.0;
    items.push(Item {
        frame: Rect::new(time_x, y + 15.0, 30.0, 18.0),
        kind: Kind::Text { text: age(row.since, now), font: Font::Small, ink: Ink::Muted, wraps: false, at_end: true },
    });
    let state_width = measure.width(&row.state, Font::Small).ceil() + 2.0;
    let state_x = time_x - 7.0 - state_width;
    items.push(text(Rect::new(state_x, y + 15.0, state_width, 18.0), &row.state, Font::Small, Ink::Strong));
    let sign = if row.tone == Tone::Working { (Rect::new(state_x - 21.0, y + 17.0, 14.0, 14.0), Kind::Dots(row.tone)) } else { (Rect::new(state_x - 13.0, y + 21.0, 6.0, 6.0), Kind::Dot(row.tone)) };
    let name_width = (sign.0.x - 10.0 - TEXT_X).max(0.0);
    items.push(Item { frame: sign.0, kind: sign.1 });
    items.push(text(Rect::new(TEXT_X, y + 5.0, name_width, 19.0), &row.title, Font::Name, Ink::Strong));
    items.push(text(Rect::new(TEXT_X, y + 24.0, name_width, 18.0), &row.project, Font::Small, Ink::Muted));
}

pub fn list(list: &List, now: i64, bar: f64, notch: f64, selected: Option<usize>, measure: &dyn Measure) -> Panel {
    let width = LIST_WIDTH;
    let mut items = Vec::new();
    head(&mut items, width, bar, notch, &list.word, list.tone, list.note.as_deref());
    let mut y = bar + 8.0;
    let scroll = if list.rows.is_empty() {
        items.push(text(Rect::new(20.0, y + 10.0, width - 40.0, 20.0), "No active sessions", Font::Small, Ink::Muted));
        y += 40.0;
        None
    } else if list.rows.len() > VISIBLE_ROWS {
        let viewport_height = VISIBLE_ROWS as f64 * ROW_HEIGHT;
        let mut scrolled = Vec::with_capacity(list.rows.len() * 8);
        let mut row_y = 0.0;
        for (index, row) in list.rows.iter().enumerate() {
            push_row(&mut scrolled, row, index, selected == Some(index), row_y, now, measure);
            row_y += ROW_HEIGHT;
        }
        let area = ScrollArea {
            frame: Rect::new(0.0, y, width, viewport_height),
            content_height: row_y,
            items: scrolled,
        };
        y += viewport_height;
        Some(area)
    } else {
        for (index, row) in list.rows.iter().enumerate() {
            push_row(&mut items, row, index, selected == Some(index), y, now, measure);
            y += ROW_HEIGHT;
        }
        None
    };
    y += 8.0;
    let overview = measure.width("Open Overview", Font::Name).ceil() + 46.0;
    let start = measure.width("New session", Font::Name).ceil() + 46.0;
    items.push(press_with_shortcut(Rect::new(12.0, y, overview, 32.0), "overview", "Open Overview", Look::Plain, Some("O".into())));
    items.push(press_with_shortcut(Rect::new(width - 12.0 - start, y, start, 32.0), "newSession", "New session", Look::Filled, Some("N".into())));
    Panel { width, height: y + 32.0 + 12.0, items, scroll }
}

#[cfg(test)]
mod tests {
    use super::super::model::{Button, Row};
    use super::super::shape::WINDOW;
    use super::*;

    /// Seven and a half points to a letter: close to the code font at this size, wider than the interface font.
    struct Ruler;
    impl Measure for Ruler {
        fn height(&self, text: &str, _font: Font, width: f64) -> f64 {
            text.split('\n').map(|line| (line.chars().count() as f64 * 7.5 / width).ceil().max(1.0)).sum::<f64>() * 19.0
        }
        fn width(&self, text: &str, _font: Font) -> f64 {
            text.chars().count() as f64 * 7.5
        }
    }

    fn button(id: &str, solid: bool) -> Button {
        Button { id: id.into(), label: id.into(), solid }
    }

    fn ask(command: &str) -> Card {
        Card {
            id: "a".into(), tone: Tone::Waiting, word: "Needs you".into(), note: Some("1 of 2".into()), agent: "codex".into(), title: "Run a command?".into(),
            detail: "Fix cart drawer focus trap · storefront".into(), command: Some(command.into()), buttons: vec![button("deny", false), button("allow", true)],
            stacked: false, sending: None, leaves_after_ms: None,
        }
    }

    fn overlaps(a: &Rect, b: &Rect) -> bool {
        a.x < b.x + b.w - 0.01 && b.x < a.x + a.w - 0.01 && a.y < b.bottom() - 0.01 && b.y < a.bottom() - 0.01
    }

    fn buttons(panel: &Panel) -> Vec<(&str, Look, Rect)> {
        panel.items.iter().filter_map(|item| if let Kind::Button { id, look, .. } = &item.kind { Some((id.as_str(), *look, item.frame)) } else { None }).collect()
    }

    #[test]
    fn the_whole_command_has_room_above_allow_however_long_it_is() {
        // The longest that `askInPlace` lets anyone answer in place: 240 characters, or four lines.
        for command in ["pnpm vitest run cart-drawer".to_string(), "x".repeat(240), format!("a\nb\n{}\nd", "y".repeat(200))] {
            let panel = card(&ask(&command), 32.0, 185.0, &Ruler);
            let shown = panel.items.iter().find(|item| matches!(&item.kind, Kind::Text { font: Font::Code, wraps: true, .. })).unwrap();
            assert!(shown.frame.h >= Ruler.height(&command, Font::Code, shown.frame.w));
            let allow = buttons(&panel).into_iter().find(|(id, ..)| *id == "allow").unwrap().2;
            assert!(shown.frame.bottom() < allow.y);
            assert!(allow.bottom() < panel.height && panel.height < WINDOW.1);
        }
    }

    #[test]
    fn the_folder_a_command_runs_in_is_never_cut_from_the_title() {
        let mut one = ask(&"x".repeat(240));
        // As long as `askInPlace` lets a title be.
        one.title = format!("Run a command in /{}?", "deep/".repeat(43));
        let panel = card(&one, 32.0, 185.0, &Ruler);
        let title = panel.items.iter().find(|item| matches!(&item.kind, Kind::Text { font: Font::Title, .. })).unwrap();
        assert!(matches!(&title.kind, Kind::Text { text, wraps: true, .. } if *text == one.title));
        assert!(title.frame.h >= Ruler.height(&one.title, Font::Title, title.frame.w));
        assert!(panel.height < WINDOW.1);
    }

    #[test]
    fn nothing_stands_on_anything_it_should_not_and_nothing_leaves_the_card() {
        let mut question = ask("");
        question.command = None;
        question.stacked = true;
        question.title = "Which of these totals should the coupon apply to when an order has more than one shipment?".into();
        question.buttons = (0..4).map(|index| button(&format!("answer {index}"), false)).collect();
        let mut plan = question.clone();
        plan.stacked = false;
        plan.buttons = vec![button("Review", true)];
        for (one, notch) in [(ask("ls"), 185.0), (question, 0.0), (plan, 210.0)] {
            let panel = card(&one, 32.0, notch, &Ruler);
            let solid: Vec<&Item> = panel.items.iter().filter(|item| !matches!(item.kind, Kind::Ground)).collect();
            for (index, item) in solid.iter().enumerate() {
                assert!(item.frame.x >= 0.0 && item.frame.x + item.frame.w <= panel.width && item.frame.bottom() <= panel.height, "{item:?}");
                for other in &solid[index + 1..] {
                    assert!(!overlaps(&item.frame, &other.frame), "{item:?} and {other:?}");
                }
            }
        }
    }

    #[test]
    fn words_beside_the_notch_are_never_behind_it() {
        for notch in [185.0, 220.0] {
            let panel = card(&ask("ls"), 32.0, notch, &Ruler);
            let hidden = Rect::new((panel.width - notch) / 2.0, 0.0, notch, 32.0);
            assert!(panel.items.iter().all(|item| !overlaps(&item.frame, &hidden)));
        }
    }

    #[test]
    fn while_an_answer_is_on_its_way_its_button_keeps_its_place_and_the_other_is_off() {
        let calm = card(&ask("ls"), 32.0, 185.0, &Ruler);
        let mut sent = ask("ls");
        sent.sending = Some("allow".into());
        let busy = card(&sent, 32.0, 185.0, &Ruler);
        assert_eq!(buttons(&calm), buttons(&busy));
        let state = |wanted: &str| busy.items.iter().find_map(|item| match &item.kind { Kind::Button { id, busy, off, .. } if id == wanted => Some((*busy, *off)), _ => None }).unwrap();
        assert_eq!((state("allow"), state("deny")), ((true, false), (false, true)));
    }

    #[test]
    fn a_long_name_makes_way_for_its_state() {
        let row = |title: &str, tone| Row { id: title.into(), agent: "claude".into(), title: title.into(), project: "storefront".into(), state: "Needs approval".into(), tone, since: Some(0) };
        let sessions = List { word: "1 needs you".into(), tone: Tone::Waiting, note: Some("3 working".into()), rows: vec![row(&"long ".repeat(30), Tone::Waiting), row("b", Tone::Working)] };
        let panel = list(&sessions, 41 * 60_000, 32.0, 185.0, None, &Ruler);
        let marks: Vec<&Item> = panel.items.iter().filter(|item| matches!(item.kind, Kind::Text { font: Font::Name, .. } | Kind::Dot(_) | Kind::Dots(_))).collect();
        assert!(!overlaps(&marks[0].frame, &marks[1].frame));
        assert!(panel.scroll.is_none());
        assert_eq!(panel.items.iter().filter(|item| matches!(&item.kind, Kind::Button { look: Look::Row, .. })).count(), 2);
        let keycaps: Vec<&str> = panel.items.iter().filter_map(|item| if let Kind::Keycap(k) = &item.kind { Some(k.as_str()) } else { None }).collect();
        assert_eq!(keycaps, vec!["1", "2"]);
    }

    #[test]
    fn a_list_beyond_five_rows_scrolls_inside_a_five_row_viewport_with_fixed_footer() {
        let row = |index: usize| Row {
            id: format!("r{index}"),
            agent: "claude".into(),
            title: format!("Session {index}"),
            project: "storefront · dev-server".into(),
            state: "Needs approval".into(),
            tone: Tone::Waiting,
            since: Some(0),
        };
        let five = list(
            &List { word: "5 need you".into(), tone: Tone::Waiting, note: None, rows: (0..5).map(row).collect() },
            60_000,
            32.0,
            185.0,
            None,
            &Ruler,
        );
        assert!(five.scroll.is_none());
        assert_eq!(five.items.iter().filter(|item| matches!(&item.kind, Kind::Button { look: Look::Row, .. })).count(), 5);

        let nine = list(
            &List { word: "9 need you".into(), tone: Tone::Waiting, note: None, rows: (0..10).map(row).collect() },
            60_000,
            32.0,
            185.0,
            Some(1),
            &Ruler,
        );
        let scroll = nine.scroll.as_ref().expect("lists above VISIBLE_ROWS must use a scroll area");
        assert_eq!(scroll.frame.h, VISIBLE_ROWS as f64 * ROW_HEIGHT);
        assert_eq!(scroll.content_height, 10.0 * ROW_HEIGHT);
        assert_eq!(scroll.items.iter().filter(|item| matches!(&item.kind, Kind::Button { look: Look::Row, .. })).count(), 10);
        // Only the first nine rows receive digit keycap badges.
        assert_eq!(scroll.items.iter().filter(|item| matches!(&item.kind, Kind::Keycap(_))).count(), 9);
        assert_eq!(nine.items.iter().filter(|item| matches!(&item.kind, Kind::Button { look: Look::Row, .. })).count(), 0);
        // Header and footer stay fixed outside the scroll viewport and the total panel stays inside WINDOW.1.
        let overview = buttons(&nine).into_iter().find(|(id, ..)| *id == "overview").unwrap().2;
        assert!(overview.y >= scroll.frame.bottom());
        assert!(overview.bottom() < nine.height);
        assert!(nine.height < WINDOW.1);
        assert_eq!(nine.height, five.height);
    }
}
