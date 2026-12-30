//! The text of an answer still being written, kept in memory for a window that
//! joins in the middle of it. Pieces are never saved (`Payload::is_persisted`),
//! so the log a window reads has nothing of an answer until it is finished.
//!
//! What is kept is what a window that was there all along still shows: the
//! rules in [`Running::note`] are those of `retirePreviews` and `applyEvent`
//! in `src/lib/agentEvents.ts`.

use crate::events::{AgentEvent, BlockRef, Delta, LiveBlock, LiveKind, LiveText, Payload};

/// Most text handed over for one tab. The end is kept.
pub const MAX_LIVE_BYTES: usize = 128 * 1024;
/// Kept beyond the limit and never handed over. A secret split by the cut is
/// no longer recognised, so what is left of it must fall into this part.
const MARGIN_BYTES: usize = 4 * 1024;
/// The beginning is dropped only from this size on, so that a long answer is
/// moved once in a while and not for each piece.
const TRIM_AT_BYTES: usize = MAX_LIVE_BYTES + 32 * 1024;

/// The unfinished blocks of one tab's main agent, in the order they began.
#[derive(Debug, Default, Clone)]
pub struct Running {
    blocks: Vec<LiveBlock>,
}

impl Running {
    /// Follow one event of the tab, after the secrets are taken out of it.
    pub fn note(&mut self, event: &AgentEvent) {
        if event.subagent.is_some() {
            return;
        }
        match &event.payload {
            Payload::Delta(Delta::TextDelta { block, text }) => {
                self.drop_thinking();
                self.add(LiveKind::Text, block, text, event.message_ts.as_ref());
            }
            Payload::Delta(Delta::ThinkingDelta { block, text }) => self.add(LiveKind::Thinking, block, text, event.message_ts.as_ref()),
            Payload::Delta(Delta::BlockStart { block_type, .. }) if block_type != "thinking" => self.drop_thinking(),
            Payload::Delta(Delta::BlockStart { .. }) => {}
            Payload::Delta(Delta::InputDelta { .. }) => self.drop_thinking(),
            // Text stays until its finished event: only that is in the log.
            Payload::Delta(Delta::BlockStop { block }) => self.drop_block(LiveKind::Thinking, Some(block)),
            Payload::AssistantText { block, .. } => {
                self.drop_thinking();
                self.drop_block(LiveKind::Text, block.as_ref());
            }
            Payload::Reasoning { block, .. } => self.drop_block(LiveKind::Thinking, block.as_ref()),
            Payload::ToolCallStarted { .. } | Payload::ToolCallCompleted { .. } | Payload::Recovery { kind: Some(_) } => self.drop_thinking(),
            Payload::TurnCompleted { .. } | Payload::UserMessage { queued: false, .. } => self.clear(),
            _ => {}
        }
    }

    pub fn clear(&mut self) {
        self.blocks = Vec::new();
    }

    fn drop_thinking(&mut self) {
        self.drop_block(LiveKind::Thinking, None);
    }

    /// Drop one block of `kind`, or all of them.
    fn drop_block(&mut self, kind: LiveKind, block: Option<&BlockRef>) {
        self.blocks.retain(|known| known.kind != kind || block.is_some_and(|block| known.block != *block));
    }

    fn add(&mut self, kind: LiveKind, block: &BlockRef, text: &str, message_ts: Option<&String>) {
        match self.blocks.iter_mut().rev().find(|known| known.kind == kind && known.block == *block) {
            Some(known) => known.text.push_str(text),
            None => self.blocks.push(LiveBlock {
                block: block.clone(),
                kind,
                text: text.to_owned(),
                message_ts: message_ts.cloned(),
                cut: false,
            }),
        }
        let bytes = total(&self.blocks);
        if bytes > TRIM_AT_BYTES {
            drop_front(&mut self.blocks, bytes - MAX_LIVE_BYTES - MARGIN_BYTES);
        }
    }

    /// What a window is given. Call it on a copy, outside the tab's lock.
    /// `scrub` takes the secrets out of a text: one that came in two pieces is
    /// whole only here.
    pub fn hand_over(self, seq: u64, scrub: impl Fn(&mut String)) -> LiveText {
        let mut blocks = self.blocks;
        for block in &mut blocks {
            scrub(&mut block.text);
            if block.cut {
                cut_front(&mut block.text, MARGIN_BYTES);
            }
        }
        let bytes = total(&blocks);
        drop_front(&mut blocks, bytes.saturating_sub(MAX_LIVE_BYTES));
        blocks.retain(|block| block.cut || !block.text.is_empty());
        LiveText { seq, blocks }
    }
}

impl LiveText {
    /// Keep to `max` bytes on the wire, where a character can take several.
    pub fn bounded(mut self, max: usize) -> Self {
        while serde_json::to_vec(&self).map_or(0, |json| json.len()) > max {
            let bytes = total(&self.blocks);
            if bytes == 0 {
                self.blocks.clear();
                break;
            }
            drop_front(&mut self.blocks, bytes.div_ceil(2));
        }
        self
    }
}

fn total(blocks: &[LiveBlock]) -> usize {
    blocks.iter().map(|block| block.text.len()).sum()
}

/// Leave out `bytes` from the beginning, the oldest block first.
fn drop_front(blocks: &mut [LiveBlock], mut bytes: usize) {
    for block in blocks {
        if bytes == 0 {
            return;
        }
        let here = bytes.min(block.text.len());
        cut_front(&mut block.text, here);
        block.cut = true;
        bytes -= here;
    }
}

/// Take at least `bytes` from the front, up to the next whole character.
fn cut_front(text: &mut String, bytes: usize) {
    let mut at = bytes.min(text.len());
    while !text.is_char_boundary(at) {
        at += 1;
    }
    text.drain(..at);
}

#[cfg(test)]
#[path = "live_text_tests.rs"]
mod tests;
