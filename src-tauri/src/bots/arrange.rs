//! How the owner arranged the bots in the sidebar: which are pinned to the
//! top, and the folders they are in. It says nothing of what a bot is or may
//! do, and changes nothing a bot reads.
//!
//! It is kept in `bots.json`, so every window, a restart and the phone see
//! the same. A bot's pin and folder are on its record and the folders beside
//! the list, both among what an app that does not know them writes back as
//! it read it. A folder that is not there (any more) reads as none, so no
//! bot is ever lost from the list with one.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use super::{not_found, refused, require_enabled, Bot, BotList};
use crate::sink::EventSink;

/// On a bot's record: `true` while it is pinned.
pub const PINNED_KEY: &str = "pinned";
/// On a bot's record: the id of the folder it is in.
pub const FOLDER_KEY: &str = "folder";
const MAX_NAME_CHARS: usize = 60;
const MAX_FOLDERS: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotFolder {
    pub id: String,
    pub name: String,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, Value>,
}

/// Put `bot` in folder `id`, where it then stands: a pin would keep it at the top and the move would show nothing.
fn put(bot: &mut Bot, id: &str) {
    bot.unknown.insert(FOLDER_KEY.into(), id.into());
    bot.unknown.remove(PINNED_KEY);
}

/// One change of the arrangement.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Arrange {
    /// A pinned bot keeps its folder, and is back in it once the pin is taken off.
    Pin { bot: String, pinned: bool },
    /// Into a folder, or out of the one it is in.
    Move { bot: String, folder: Option<String> },
    /// `bot` is put in the new folder at once.
    MakeFolder { name: String, #[serde(default)] bot: Option<String> },
    RenameFolder { folder: String, name: String },
    /// The bots in it stay, in no folder.
    DeleteFolder { folder: String },
}

fn clean_name(name: &str, folders: &[BotFolder], except: Option<&str>) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(refused("A folder needs a name."));
    }
    if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(refused(format!("A folder's name is one line of at most {MAX_NAME_CHARS} characters.")));
    }
    if folders.iter().any(|folder| Some(folder.id.as_str()) != except && folder.name.to_lowercase() == name.to_lowercase()) {
        return Err(refused(format!("There is already a folder called {name}.")));
    }
    Ok(name.into())
}

/// Make `change` and answer with the list as it is then. A bot's `modified`
/// is left alone: where it stands in the sidebar is no change to the bot.
pub fn arrange(sink: &dyn EventSink, change: Arrange) -> Result<BotList> {
    require_enabled()?;
    let bot_of = |bots: &mut Vec<Bot>, id: &str| bots.iter().position(|bot| bot.id == id).ok_or_else(|| not_found(id));
    let folder_of = |folders: &[BotFolder], id: &str| folders.iter().position(|folder| folder.id == id).ok_or_else(|| refused("That folder is no longer here."));
    let (_, list) = super::change_arranged(sink, |bots, folders| {
        match &change {
            Arrange::Pin { bot, pinned } => {
                let at = bot_of(bots, bot)?;
                if *pinned {
                    bots[at].unknown.insert(PINNED_KEY.into(), true.into());
                } else {
                    bots[at].unknown.remove(PINNED_KEY);
                }
            }
            Arrange::Move { bot, folder } => {
                let at = bot_of(bots, bot)?;
                match folder {
                    Some(folder) => {
                        folder_of(folders, folder)?;
                        put(&mut bots[at], folder);
                    }
                    None => {
                        bots[at].unknown.remove(FOLDER_KEY);
                    }
                }
            }
            Arrange::MakeFolder { name, bot } => {
                if folders.len() >= MAX_FOLDERS {
                    return Err(refused(format!("At most {MAX_FOLDERS} folders fit in the sidebar.")));
                }
                let name = clean_name(name, folders, None)?;
                let at = bot.as_deref().map(|bot| bot_of(bots, bot)).transpose()?;
                let id = uuid::Uuid::now_v7().to_string();
                if let Some(at) = at {
                    put(&mut bots[at], &id);
                }
                folders.push(BotFolder { id, name, unknown: BTreeMap::new() });
            }
            Arrange::RenameFolder { folder, name } => {
                let at = folder_of(folders, folder)?;
                folders[at].name = clean_name(name, folders, Some(folder))?;
            }
            Arrange::DeleteFolder { folder } => {
                let at = folder_of(folders, folder)?;
                folders.remove(at);
                for bot in bots.iter_mut().filter(|bot| bot.unknown.get(FOLDER_KEY).and_then(Value::as_str) == Some(folder)) {
                    bot.unknown.remove(FOLDER_KEY);
                }
            }
        }
        Ok(())
    })?;
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn on() -> (crate::store::TempHome, crate::sink::BroadcastSink) {
        let home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        (home, crate::sink::BroadcastSink::new(64))
    }

    fn ask(sink: &dyn EventSink, change: Value) -> Result<Value> {
        super::super::call(sink, "arrange", &json!({ "change": change }))
    }

    fn file() -> Value {
        serde_json::from_slice(&std::fs::read(crate::store::root().unwrap().join("bots.json")).unwrap()).unwrap()
    }

    #[test]
    fn bots_are_pinned_and_put_in_folders_and_stay_when_a_folder_is_deleted() {
        let (_home, sink) = on();
        let one = super::super::create(&sink, "cto", "Kestrel").unwrap();
        let two = super::super::create(&sink, "watcher", "Wren").unwrap();
        let list = ask(&sink, json!({"do": "makeFolder", "name": " Release ", "bot": one.id})).unwrap();
        let folder = list["folders"][0]["id"].as_str().unwrap().to_string();
        assert_eq!((list["folders"][0]["name"].clone(), list["bots"][0]["folder"].clone()), (json!("Release"), json!(folder)));
        ask(&sink, json!({"do": "move", "bot": two.id, "folder": folder})).unwrap();
        let list = ask(&sink, json!({"do": "pin", "bot": two.id, "pinned": true})).unwrap();
        assert_eq!((list["bots"][1]["folder"].clone(), list["bots"][1]["pinned"].clone()), (json!(folder), json!(true)));
        assert_eq!(list["bots"][1]["modified"], json!(two.modified), "where it stands is no change to the bot");
        let list = ask(&sink, json!({"do": "move", "bot": two.id, "folder": folder})).unwrap();
        assert_eq!(list["bots"][1].get("pinned"), None, "moved into a folder, it stands there");
        ask(&sink, json!({"do": "pin", "bot": two.id, "pinned": true})).unwrap();
        ask(&sink, json!({"do": "renameFolder", "folder": folder, "name": "Shipping"})).unwrap();
        // Read anew, as after a restart.
        assert_eq!(super::super::listing().unwrap().folders[0].name, "Shipping");
        let list = ask(&sink, json!({"do": "deleteFolder", "folder": folder})).unwrap();
        assert_eq!((list["bots"].as_array().unwrap().len(), list.get("folders")), (2, None));
        assert!(list["bots"].as_array().unwrap().iter().all(|bot| bot.get("folder").is_none()));
        assert_eq!(list["bots"][1]["pinned"], true);
        let list = ask(&sink, json!({"do": "pin", "bot": two.id, "pinned": false})).unwrap();
        assert_eq!(list["bots"][1].get("pinned"), None);
    }

    #[test]
    fn a_folder_needs_a_name_of_its_own_and_a_change_that_is_refused_saves_nothing() {
        let (_home, sink) = on();
        let bot = super::super::create(&sink, "cto", "Kestrel").unwrap();
        ask(&sink, json!({"do": "makeFolder", "name": "Release"})).unwrap();
        let before = file();
        for (change, why) in [
            (json!({"do": "makeFolder", "name": "  "}), "needs a name"),
            (json!({"do": "makeFolder", "name": "release"}), "already a folder"),
            (json!({"do": "makeFolder", "name": "two\nlines"}), "one line"),
            (json!({"do": "move", "bot": bot.id, "folder": "gone"}), "no longer here"),
            (json!({"do": "deleteFolder", "folder": "gone"}), "no longer here"),
            (json!({"do": "pin", "bot": "gone", "pinned": true}), "No bot has the id"),
            (json!({"do": "burn"}), "Invalid change"),
        ] {
            let said = format!("{:#}", ask(&sink, change).unwrap_err());
            assert!(said.contains(why), "{said}");
        }
        assert_eq!(file(), before);
        // Its own name in other letters is no clash.
        let folder = before["folders"][0]["id"].clone();
        assert_eq!(ask(&sink, json!({"do": "renameFolder", "folder": folder, "name": "RELEASE"})).unwrap()["folders"][0]["name"], "RELEASE");
    }

    /// An app from before folders reads a bot's pin and folder, and the folders beside the list, as fields it does not
    /// know. What it writes back is held by `definitions_round_trip_and_keep_what_they_do_not_know`; here, that a
    /// folder a newer app saved in a shape of its own is kept too.
    #[test]
    fn a_folder_this_build_cannot_read_is_kept_and_its_bots_are_still_listed() {
        let (_home, sink) = on();
        let bot = super::super::create(&sink, "cto", "Kestrel").unwrap();
        let mut newer = file();
        newer["folders"] = json!([{"id": 7}, {"id": "f", "name": "Release", "colour": "teal"}]);
        newer["bots"][0]["folder"] = json!(7);
        std::fs::write(crate::store::root().unwrap().join("bots.json"), newer.to_string()).unwrap();
        let list = ask(&sink, json!({"do": "pin", "bot": bot.id, "pinned": true})).unwrap();
        assert_eq!((list["bots"].as_array().unwrap().len(), list["folders"].as_array().unwrap().len()), (1, 1));
        let folders = file()["folders"].as_array().unwrap().clone();
        assert!(folders.contains(&json!({"id": 7})) && folders.contains(&json!({"id": "f", "name": "Release", "colour": "teal"})), "{folders:?}");
    }
}
