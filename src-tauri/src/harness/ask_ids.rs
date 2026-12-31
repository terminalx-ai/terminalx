//! What an agent asks over a pipe is known in the chat by an id of the app's.

use serde_json::Value;

/// The agent numbers its requests for the process it runs in, and begins anew
/// with the next one. The chat outlives both: the first question after a
/// restart has the number of one that was answered long ago, and would be
/// taken for that. So each process gets a mark of its own, which stands after
/// the agent's id: a card can still be chosen by how its id begins. The answer
/// goes back under the agent's id alone.
#[derive(Debug, Clone)]
pub struct AskIds(String);

impl AskIds {
    /// For one process of the agent.
    pub fn fresh() -> Self { Self(uuid::Uuid::now_v7().simple().to_string()) }

    /// The app's id of the request the agent calls `id`: the same each time,
    /// and another one for the number 1 than for the text "1".
    pub fn of(&self, id: &Value) -> String { format!("{id}:{}", self.0) }
}

/// As [`Self::fresh`]: whatever is made anew runs a new process.
impl Default for AskIds {
    fn default() -> Self { Self::fresh() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_id_is_the_same_within_a_process_and_never_that_of_another() {
        let (first, second) = (AskIds::fresh(), AskIds::fresh());
        assert_eq!(first.of(&json!(0)), first.clone().of(&json!(0)));
        assert_ne!(first.of(&json!(0)), second.of(&json!(0)));
        assert_ne!(first.of(&json!(0)), first.of(&json!("0")));
    }
}
