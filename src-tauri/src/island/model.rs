//! What the island is told to show. The main window decides it (`src/lib/island.ts`); nothing here decides anything
//! about sessions. The TypeScript twin of these types is in that file.

use serde::{Deserialize, Serialize};

/// The state a colour stands for: blue works, amber needs you, green is done, red failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tone {
    #[default]
    Working,
    Waiting,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Button {
    pub id: String,
    pub label: String,
    /// The one thing to do here. At most one on a card.
    #[serde(default)]
    pub solid: bool,
}

/// One session's news, or its request.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    /// The same id is the same news: it is redrawn in place and never opens a second time.
    pub id: String,
    pub tone: Tone,
    /// The state in a word, beside the mark.
    pub word: String,
    /// What stands at the other side of the notch: "1 of 2", "12m".
    #[serde(default)]
    pub note: Option<String>,
    pub agent: String,
    pub title: String,
    #[serde(default)]
    pub detail: String,
    /// The whole command that Allow allows. Never cut.
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub buttons: Vec<Button>,
    /// Answers to a question stand under each other, one to a line.
    #[serde(default)]
    pub stacked: bool,
    /// The answer that was pressed and is on its way.
    #[serde(default)]
    pub sending: Option<String>,
    /// News that goes by itself after this long, unless the pointer is on it.
    #[serde(default)]
    pub leaves_after_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub agent: String,
    pub title: String,
    pub project: String,
    pub state: String,
    pub tone: Tone,
    /// When it began to work or to wait, in Unix milliseconds. The island says how long ago that is as it draws.
    #[serde(default)]
    pub since: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub word: String,
    pub tone: Tone,
    #[serde(default)]
    pub note: Option<String>,
    pub rows: Vec<Row>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// What the folded island says, or nothing while there is nothing to say.
    #[serde(default)]
    pub mark: Option<Tone>,
    #[serde(default)]
    pub count: u32,
    #[serde(default)]
    pub card: Option<Card>,
    #[serde(default)]
    pub list: Option<List>,
}

/// What the reader did, for the main window to act on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// The card it was done on, or none for the list.
    pub card: Option<String>,
    /// A button's id, a row's id, or `fold`, `left`, `open`, `overview`, `newSession`.
    pub action: String,
}

impl Action {
    /// Whether the reader asked for the app itself, which then comes to the front.
    pub fn opens_the_app(&self) -> bool {
        self.action == "open" || (self.card.is_none() && self.action != "fold")
    }
}

/// How long ago, in as few letters as a row has room for.
pub fn age(since: Option<i64>, now: i64) -> String {
    let Some(since) = since else { return String::new() };
    match (now - since).max(0) / 60_000 {
        0 => "now".into(),
        minutes @ 1..=59 => format!("{minutes}m"),
        minutes @ 60..=1439 => format!("{}h", minutes / 60),
        minutes => format!("{}d", minutes / 1440),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_the_window_sends_is_read_with_its_optional_parts_left_out() {
        let view: View = serde_json::from_str(include_str!("../../../src/lib/fixtures/islandView.json")).unwrap();
        let card = view.card.unwrap();
        assert_eq!(card.command.as_deref(), Some("pnpm vitest run cart-drawer"));
        assert_eq!(card.buttons.iter().filter(|button| button.solid).count(), 1);
        assert_eq!(view.list.unwrap().rows.len(), 2);
        assert_eq!(serde_json::from_str::<View>("{}").unwrap(), View::default());
    }

    #[test]
    fn a_row_says_how_long_it_has_been_in_a_few_letters() {
        let now = 1_000_000_000_000;
        let ago = |minutes: i64| age(Some(now - minutes * 60_000), now);
        assert_eq!([ago(0), ago(4), ago(59), ago(60), ago(1439), ago(2 * 1440)], ["now", "4m", "59m", "1h", "23h", "2d"]);
        assert_eq!(age(None, now), "");
        assert_eq!(age(Some(now + 5_000), now), "now", "a clock that was set back says nothing odd");
    }

    #[test]
    fn answering_and_folding_leave_the_app_where_it_is() {
        let did = |card: Option<&str>, action: &str| Action { card: card.map(str::to_owned), action: action.into() }.opens_the_app();
        assert!(did(Some("a"), "open") && did(None, "s1") && did(None, "overview"));
        assert!(!did(Some("a"), "allow") && !did(Some("a"), "fold") && !did(Some("a"), "left"));
    }
}
