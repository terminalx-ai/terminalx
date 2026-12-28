/**
 * What deleting a conversation does, in every dialog that can. Each sentence is a promise the backend keeps: the copies
 * Claude Code and Codex keep go only where TerminalX made them and nothing else needs them.
 */
export const CONVERSATION_DELETION = "This cannot be undone: there is no Trash and no copy is saved, so export what you want to keep first. The copies Claude Code and Codex keep of it go too, unless another conversation needs them or you started it outside TerminalX. What it cost is kept in Usage, and usage already spent on your plan does not come back.";
