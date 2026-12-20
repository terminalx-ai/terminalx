//! Tauri commands behind the browser pane and Settings.

use std::sync::Arc;

use serde_json::Value;
use tauri::State;

use super::pages::PageInfo;
use super::{ops, BrowserRuntime};

type CmdResult<T> = Result<T, String>;

fn runtime(state: &State<'_, crate::AppState>) -> Arc<BrowserRuntime> {
    state.browser.clone()
}

fn err(e: impl std::fmt::Display) -> String {
    format!("{e}")
}

#[tauri::command]
pub fn browser_pages(state: State<'_, crate::AppState>) -> Vec<PageInfo> {
    runtime(&state).pages.infos(None)
}

#[tauri::command]
pub async fn browser_open_tab(state: State<'_, crate::AppState>, workspace: String, url: Option<String>, profile: Option<String>) -> CmdResult<Value> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = super::control::canonical(&workspace);
        let profile = profile.unwrap_or_else(|| super::profiles::DEFAULT_PROFILE_ID.into());
        ops::tab_create(&rt, &workspace, url.as_deref(), &profile).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn browser_close_page(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<()> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(page) = rt.pages.get(&page_id) else { return Ok(()) };
        let target = rt.target(page).map_err(err)?;
        ops::tab_close(&rt, &target).map(|_| ()).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Make a page its workspace's active one, optionally raising its window.
#[tauri::command]
pub async fn browser_activate_page(state: State<'_, crate::AppState>, page_id: String, focus: bool) -> CmdResult<()> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        ops::tab_switch(&rt, &target, focus).map(|_| ()).map_err(err)
    })
    .await
    .map_err(err)?
}

/// `goto`, `back`, `forward`, `reload`, `hardReload` or `stop` from the pane's toolbar.
/// Routes directly over the live screencast CDP connection when streaming to avoid
/// spawning an `agent-browser` CLI subprocess per navigation.
#[tauri::command]
pub async fn browser_navigate(state: State<'_, crate::AppState>, page_id: String, action: String, url: Option<String>) -> CmdResult<Value> {
    let rt = runtime(&state);
    if rt.screencasts.is_live(&page_id) {
        if let Some(result) = navigate_live(&rt, &page_id, &action, url.as_deref()).await {
            return result;
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        match action.as_str() {
            "goto" => ops::goto(&rt, &target, &serde_json::json!({"url": url})).map_err(err),
            "back" | "forward" | "reload" => ops::history(&rt, &target, &action).map_err(err),
            "hardReload" => super::cdp::call_on_page(&rt, &target, "Page.reload", serde_json::json!({ "ignoreCache": true }))
                .or_else(|_| ops::history(&rt, &target, "reload"))
                .map_err(err),
            "stop" => super::cdp::call_on_page(&rt, &target, "Page.stopLoading", serde_json::json!({}))
                .map_err(err),
            other => Err(format!("unknown navigation {other}")),
        }
    })
    .await
    .map_err(err)?
}

async fn navigate_live(rt: &Arc<BrowserRuntime>, page_id: &str, action: &str, url: Option<&str>) -> Option<CmdResult<Value>> {
    match action {
        "goto" => {
            let raw = match url.map(str::trim).filter(|u| !u.is_empty()) {
                Some(u) => u,
                None => return Some(Err("Missing --url.".into())),
            };
            let normalized = match ops::validated_url(raw) {
                Ok(u) => u,
                Err(e) => return Some(Err(err(e))),
            };
            match rt.screencasts.call_live(page_id, "Page.navigate", serde_json::json!({ "url": normalized })).await {
                Ok(reply) => {
                    if let Some(error_text) = reply.get("errorText").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        return Some(Err(format!("Navigation failed: {error_text}")));
                    }
                    if rt.pages.update_location(page_id, Some(&normalized), None).unwrap_or(false) {
                        rt.announce_pages();
                    }
                    Some(Ok(serde_json::json!({ "browserPageId": page_id, "url": normalized })))
                }
                Err(e) if e.code == "browser_preview_not_live" => None,
                Err(e) => Some(Err(err(e))),
            }
        }
        "back" | "forward" => {
            let hist = match rt.screencasts.call_live(page_id, "Page.getNavigationHistory", serde_json::json!({})).await {
                Ok(h) => h,
                Err(e) if e.code == "browser_preview_not_live" => return None,
                Err(e) => return Some(Err(err(e))),
            };
            let current = hist.get("currentIndex").and_then(Value::as_i64).unwrap_or(0);
            let target_idx = if action == "back" { current - 1 } else { current + 1 };
            let entry = hist
                .get("entries")
                .and_then(Value::as_array)
                .and_then(|entries| (target_idx >= 0).then(|| entries.get(target_idx as usize)).flatten());
            let Some(entry) = entry else {
                return Some(Ok(serde_json::json!({ "browserPageId": page_id })));
            };
            let Some(entry_id) = entry.get("id").and_then(Value::as_i64) else {
                return Some(Ok(serde_json::json!({ "browserPageId": page_id })));
            };
            match rt.screencasts.call_live(page_id, "Page.navigateToHistoryEntry", serde_json::json!({ "entryId": entry_id })).await {
                Ok(_) => {
                    let next_url = entry.get("url").and_then(Value::as_str);
                    let next_title = entry.get("title").and_then(Value::as_str);
                    if rt.pages.update_location(page_id, next_url, next_title).unwrap_or(false) {
                        rt.announce_pages();
                    }
                    Some(Ok(serde_json::json!({ "browserPageId": page_id, "url": next_url, "title": next_title })))
                }
                Err(e) if e.code == "browser_preview_not_live" => None,
                Err(e) => Some(Err(err(e))),
            }
        }
        "reload" | "hardReload" => {
            let ignore_cache = action == "hardReload";
            match rt.screencasts.call_live(page_id, "Page.reload", serde_json::json!({ "ignoreCache": ignore_cache })).await {
                Ok(_) => Some(Ok(serde_json::json!({ "browserPageId": page_id }))),
                Err(e) if e.code == "browser_preview_not_live" => None,
                Err(e) => Some(Err(err(e))),
            }
        }
        "stop" => match rt.screencasts.call_live(page_id, "Page.stopLoading", serde_json::json!({})).await {
            Ok(_) => Some(Ok(serde_json::json!({ "browserPageId": page_id }))),
            Err(e) if e.code == "browser_preview_not_live" => None,
            Err(e) => Some(Err(err(e))),
        },
        other => Some(Err(format!("unknown navigation {other}"))),
    }
}

/// Start, reconfigure, or stop the live preview of a page.
#[tauri::command]
pub async fn browser_screencast(
    state: State<'_, crate::AppState>,
    page_id: String,
    live: bool,
    viewport: Option<super::screencast::ScreencastViewport>,
    format: Option<String>,
    quality: Option<u8>,
) -> CmdResult<()> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        if live {
            let config = super::screencast::ScreencastConfig::new(viewport, format, quality);
            rt.screencasts.start_with(rt.clone(), &page_id, config).map_err(err)
        } else {
            rt.screencasts.stop(&page_id);
            Ok(())
        }
    })
    .await
    .map_err(err)?
}

/// Attach a binary Tauri Channel receiver for `page_id` keyed by `token`.
/// Sends 16-byte-header binary packets via `InvokeResponseBody::Raw` and
/// immediately replays the cached latest frame if one exists.
#[tauri::command]
pub async fn browser_screencast_attach(
    state: State<'_, crate::AppState>,
    page_id: String,
    token: String,
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> CmdResult<()> {
    let rt = runtime(&state);
    rt.screencasts.attach_channel(
        &page_id,
        &token,
        Arc::new(move |packet| channel.send(tauri::ipc::InvokeResponseBody::Raw(packet)).is_ok()),
    );
    Ok(())
}

/// Record client receipt/decode of binary frame `seq` for end-to-end
/// backpressure credit release.
#[tauri::command]
pub async fn browser_screencast_ack(
    state: State<'_, crate::AppState>,
    page_id: String,
    token: String,
    seq: u32,
) -> CmdResult<()> {
    let rt = runtime(&state);
    rt.screencasts.ack_channel(&page_id, &token, seq);
    Ok(())
}

/// Remove the binary channel subscription for `(page_id, token)`.
#[tauri::command]
pub async fn browser_screencast_detach(
    state: State<'_, crate::AppState>,
    page_id: String,
    token: String,
) -> CmdResult<()> {
    let rt = runtime(&state);
    rt.screencasts.detach_channel(&page_id, &token);
    Ok(())
}

/// The reader's input on a page's live preview: mouse, wheel, keys and
/// pasted text, as DevTools `Input.*` commands sent in order.
#[derive(serde::Deserialize)]
pub struct PageInput {
    method: String,
    params: Value,
}

#[tauri::command]
pub fn browser_input(state: State<'_, crate::AppState>, page_id: String, events: Vec<PageInput>) -> CmdResult<()> {
    let events = events.into_iter().map(|e| (e.method, e.params)).collect();
    runtime(&state).screencasts.input(&page_id, events).map_err(err)
}

/// Extract the currently selected text from the page (checking focused
/// `<input>`/`<textarea>` controls including inside shadow roots first, then
/// `window.getSelection()`). When `__CUT__` is true, deletes the selection in
/// editable controls so `Cmd/Ctrl+X` behaves natively.
const COPY_SELECTION_SCRIPT: &str = r##"(() => {
  const cut = __CUT__;
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
    const start = typeof el.selectionStart === "number" ? el.selectionStart : null;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
    if (start !== null && end !== null && end > start) {
      const value = String(el.value || "");
      const selected = value.slice(start, end);
      if (cut && !el.readOnly && !el.disabled) {
        if (typeof el.setRangeText === "function") {
          el.setRangeText("", start, end, "start");
        } else {
          el.value = value.slice(0, start) + value.slice(end);
          el.selectionStart = start;
          el.selectionEnd = start;
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return selected;
    }
  }
  const sel = window.getSelection ? window.getSelection() : null;
  const text = sel ? String(sel.toString() || "") : "";
  if (cut && text) {
    try { document.execCommand("delete"); } catch {}
  }
  return text;
})()"##;

pub(crate) fn copy_selection_script(cut: bool) -> String {
    COPY_SELECTION_SCRIPT.replace("__CUT__", if cut { "true" } else { "false" })
}

fn extract_eval_string(val: &Value) -> String {
    val.get("result")
        .and_then(|r| r.as_str().or_else(|| r.get("value").and_then(Value::as_str)))
        .or_else(|| val.get("value").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

/// Read the currently selected text in a browser page (and delete it when
/// `cut` is true) so the frontend can sync `Cmd/Ctrl+C` / `Cmd/Ctrl+X` with
/// the host OS clipboard.
#[tauri::command]
pub async fn browser_copy_selection(
    state: State<'_, crate::AppState>,
    page_id: String,
    cut: Option<bool>,
) -> CmdResult<String> {
    let rt = runtime(&state);
    let expression = copy_selection_script(cut.unwrap_or(false));
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.eval_live(&page_id, &expression).await {
            Ok(val) => return Ok(extract_eval_string(&val)),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(e) => return Err(err(e)),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        let reply = super::cdp::call_on_page(
            &rt,
            &target,
            "Runtime.evaluate",
            serde_json::json!({ "expression": expression, "returnByValue": true }),
        )
        .map_err(err)?;
        Ok(extract_eval_string(&reply))
    })
    .await
    .map_err(err)?
}

/// Paste text into the focused element of a browser page over CDP
/// `Input.insertText` so `Cmd/Ctrl+V` works reliably with multi-line and
/// non-ASCII clipboard content.
#[tauri::command]
pub async fn browser_paste_text(
    state: State<'_, crate::AppState>,
    page_id: String,
    text: String,
) -> CmdResult<()> {
    if text.is_empty() {
        return Ok(());
    }
    let rt = runtime(&state);
    let params = serde_json::json!({ "text": text });
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.call_live(&page_id, "Input.insertText", params.clone()).await {
            Ok(_) => return Ok(()),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(e) => return Err(err(e)),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        super::cdp::call_on_page(&rt, &target, "Input.insertText", params).map_err(err)?;
        Ok(())
    })
    .await
    .map_err(err)?
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindInPageResult {
    pub total: usize,
    pub current: usize,
}

const FIND_IN_PAGE_SCRIPT: &str = r##"(() => {
  const query = __QUERY__;
  const forward = __FORWARD__;
  const findNext = __FIND_NEXT__;
  const matchCase = __MATCH_CASE__;

  const clearHighlights = () => {
    if (typeof CSS !== "undefined" && CSS.highlights) {
      CSS.highlights.delete("tx-find");
      CSS.highlights.delete("tx-find-active");
    }
    const styleEl = document.getElementById("__tx-find-style");
    if (styleEl) styleEl.remove();
    window.__txFindState = null;
  };

  if (!query || !document.body) {
    clearHighlights();
    return JSON.stringify({ total: 0, current: 0 });
  }

  const visCache = new WeakMap();
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const isVisible = (el) => {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (visCache.has(el)) return visCache.get(el);
    let cur = el;
    const chain = [];
    let visible = true;
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      if (visCache.has(cur)) {
        visible = visCache.get(cur);
        break;
      }
      chain.push(cur);
      if (SKIP_TAGS.has(cur.tagName) || cur.hidden) {
        visible = false;
        break;
      }
      const style = window.getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") {
        visible = false;
        break;
      }
      if (cur === document.body) break;
      cur = cur.parentElement;
    }
    for (const node of chain) visCache.set(node, visible);
    return visible;
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return isVisible(node.parentElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });

  const needle = matchCase ? query : query.toLowerCase();
  const ranges = [];
  let textNode;
  while ((textNode = walker.nextNode())) {
    const raw = textNode.nodeValue;
    const hay = matchCase ? raw : raw.toLowerCase();
    let pos = 0;
    while (pos <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, pos);
      if (idx === -1) break;
      const end = Math.min(idx + needle.length, raw.length);
      if (end > idx) {
        const range = document.createRange();
        range.setStart(textNode, idx);
        range.setEnd(textNode, end);
        ranges.push(range);
      }
      pos = idx + Math.max(needle.length, 1);
    }
  }

  const prev = window.__txFindState;
  const sameQuery = Boolean(prev && prev.query === query && prev.matchCase === matchCase);
  let index = -1;
  if (ranges.length > 0) {
    if (sameQuery && findNext) {
      const prevIdx = typeof prev.index === "number" && prev.index >= 0 ? prev.index : 0;
      index = forward
        ? (prevIdx + 1) % ranges.length
        : (prevIdx - 1 + ranges.length) % ranges.length;
    } else if (sameQuery && typeof prev.index === "number" && prev.index >= 0) {
      index = Math.min(prev.index, ranges.length - 1);
    } else {
      index = 0;
    }
  }
  window.__txFindState = { query, matchCase, ranges, index };

  if (typeof CSS !== "undefined" && CSS.highlights && typeof Highlight !== "undefined") {
    let styleEl = document.getElementById("__tx-find-style");
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "__tx-find-style";
      styleEl.textContent = "::highlight(tx-find){background-color:rgba(250,204,21,0.42);color:inherit;}::highlight(tx-find-active){background-color:rgba(249,115,22,0.78);color:#ffffff;}";
      (document.head || document.documentElement).appendChild(styleEl);
    }
    CSS.highlights.set("tx-find", new Highlight(...ranges));
    if (index >= 0 && ranges[index]) {
      CSS.highlights.set("tx-find-active", new Highlight(ranges[index]));
    } else {
      CSS.highlights.delete("tx-find-active");
    }
  }

  if (index >= 0 && ranges[index]) {
    const r = ranges[index];
    const targetEl = r.startContainer.nodeType === Node.TEXT_NODE ? r.startContainer.parentElement : r.startContainer;
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      targetEl.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }

  return JSON.stringify({ total: ranges.length, current: index >= 0 ? index + 1 : 0 });
})()"##;

const CLEAR_FIND_SCRIPT: &str = r##"(() => {
  if (typeof CSS !== "undefined" && CSS.highlights) {
    CSS.highlights.delete("tx-find");
    CSS.highlights.delete("tx-find-active");
  }
  const styleEl = document.getElementById("__tx-find-style");
  if (styleEl) styleEl.remove();
  window.__txFindState = null;
})()"##;

pub(crate) fn find_in_page_script(query: &str, forward: bool, find_next: bool, match_case: bool) -> String {
    let escaped_query = serde_json::to_string(query).unwrap_or_else(|_| "\"\"".to_string());
    FIND_IN_PAGE_SCRIPT
        .replace("__QUERY__", &escaped_query)
        .replace("__FORWARD__", if forward { "true" } else { "false" })
        .replace("__FIND_NEXT__", if find_next { "true" } else { "false" })
        .replace("__MATCH_CASE__", if match_case { "true" } else { "false" })
}

pub(crate) fn parse_find_in_page_result(val: &Value) -> FindInPageResult {
    let raw = extract_eval_string(val);
    if raw.is_empty() {
        return FindInPageResult { total: 0, current: 0 };
    }
    serde_json::from_str::<FindInPageResult>(&raw).unwrap_or(FindInPageResult { total: 0, current: 0 })
}

async fn eval_page_script(rt: &Arc<BrowserRuntime>, page_id: &str, expression: String) -> CmdResult<Value> {
    if rt.screencasts.is_live(page_id) {
        match rt.screencasts.eval_live(page_id, &expression).await {
            Ok(val) => return Ok(val),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(e) => return Err(err(e)),
        }
    }
    let rt = rt.clone();
    let page_id = page_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        super::cdp::call_on_page(
            &rt,
            &target,
            "Runtime.evaluate",
            serde_json::json!({ "expression": expression, "returnByValue": true }),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Find text in a browser page over CDP using the CSS Custom Highlight API
/// (`window.__txFindState`), returning 1-based match counts (`0/0` when empty).
#[tauri::command]
pub async fn browser_find_in_page(
    state: State<'_, crate::AppState>,
    page_id: String,
    query: String,
    forward: Option<bool>,
    find_next: Option<bool>,
    match_case: Option<bool>,
) -> CmdResult<FindInPageResult> {
    let rt = runtime(&state);
    let expression = find_in_page_script(
        &query,
        forward.unwrap_or(true),
        find_next.unwrap_or(false),
        match_case.unwrap_or(false),
    );
    let val = eval_page_script(&rt, &page_id, expression).await?;
    Ok(parse_find_in_page_result(&val))
}

/// Clear any active in-page find highlights and reset `window.__txFindState`.
#[tauri::command]
pub async fn browser_clear_find(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<()> {
    let rt = runtime(&state);
    eval_page_script(&rt, &page_id, CLEAR_FIND_SCRIPT.to_string()).await?;
    Ok(())
}

/// Extract an `http`/`https` origin (`scheme://host[:port]`) suitable for
/// `Storage.clearDataForOrigin`. Returns `None` for non-HTTP(S) or opaque URLs.
pub(crate) fn extract_origin(raw_url: &str) -> Option<String> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let origin = parsed.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

/// Capture a full-page (scrolling) PNG screenshot of the given browser page and
/// return the base64-encoded PNG data.
#[tauri::command]
pub async fn browser_full_screenshot(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<String> {
    let rt = runtime(&state);
    let params = serde_json::json!({
        "format": "png",
        "captureBeyondViewport": true,
        "fromSurface": true,
    });
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.call_live(&page_id, "Page.captureScreenshot", params.clone()).await {
            Ok(reply) => {
                return reply
                    .get("data")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| "Full-page screenshot returned no image data.".to_string());
            }
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(e) => return Err(err(e)),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        let reply = super::cdp::call_on_page(&rt, &target, "Page.captureScreenshot", params).map_err(err)?;
        reply
            .get("data")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| "Full-page screenshot returned no image data.".to_string())
    })
    .await
    .map_err(err)?
}

/// Clear all origin-scoped storage (`Storage.clearDataForOrigin`) and browser
/// cache (`Network.clearBrowserCache`) for the page's current URL origin.
#[tauri::command]
pub async fn browser_clear_site_data(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<()> {
    let rt = runtime(&state);
    let mut current_url = rt.pages.get(&page_id).map(|p| p.url).unwrap_or_default();
    if rt.screencasts.is_live(&page_id) {
        if let Ok(val) = rt.screencasts.eval_live(&page_id, "window.location.href").await {
            if let Some(href) = val.get("result").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                current_url = href.to_string();
            }
        }
        let origin = extract_origin(&current_url);
        let mut live_fell_back = false;
        if let Some(ref origin) = origin {
            match rt
                .screencasts
                .call_live(
                    &page_id,
                    "Storage.clearDataForOrigin",
                    serde_json::json!({ "origin": origin, "storageTypes": "all" }),
                )
                .await
            {
                Ok(_) => {}
                Err(e) if e.code == "browser_preview_not_live" => live_fell_back = true,
                Err(e) => return Err(err(e)),
            }
        }
        if !live_fell_back {
            match rt
                .screencasts
                .call_live(&page_id, "Network.clearBrowserCache", serde_json::json!({}))
                .await
            {
                Ok(_) => return Ok(()),
                Err(e) if e.code == "browser_preview_not_live" => {}
                Err(e) => return Err(err(e)),
            }
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let url_for_origin = if current_url.is_empty() { page.url.clone() } else { current_url };
        let target = rt.target(page).map_err(err)?;
        if let Some(origin) = extract_origin(&url_for_origin) {
            super::cdp::call_on_page(
                &rt,
                &target,
                "Storage.clearDataForOrigin",
                serde_json::json!({ "origin": origin, "storageTypes": "all" }),
            )
            .map_err(err)?;
        }
        super::cdp::call_on_page(&rt, &target, "Network.clearBrowserCache", serde_json::json!({})).map_err(err)?;
        Ok(())
    })
    .await
    .map_err(err)?
}

/// Resolve the DevTools inspector URL for a browser page from its CDP
/// `/json/list` target entry.
#[tauri::command]
pub async fn browser_devtools_url(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<String> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        let (port, target_id) = super::cdp::resolve_target_id(&rt, &target).map_err(err)?;
        let targets = super::cdp::list_page_targets(port).map_err(err)?;
        let frontend_url = targets
            .into_iter()
            .find(|t| t.id == target_id)
            .map(|t| t.devtools_frontend_url)
            .unwrap_or_default();
        Ok(super::cdp::format_devtools_url(port, &frontend_url))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn browser_runtime_status(state: State<'_, crate::AppState>) -> CmdResult<super::binary::RuntimeStatus> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || rt.status()).await.map_err(err)
}

/// `agent-browser install`: fetch a Chromium when no system browser exists.
#[tauri::command]
pub async fn browser_install_browser(state: State<'_, crate::AppState>) -> CmdResult<super::binary::RuntimeStatus> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let binary = super::binary::require().map_err(err)?;
        super::binary::install_browser(&binary, &rt.bridge.env).map_err(err)?;
        Ok(rt.status())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn browser_profiles(state: State<'_, crate::AppState>) -> Vec<super::profiles::BrowserProfile> {
    runtime(&state).profiles.list()
}

#[tauri::command]
pub fn browser_list_profiles(state: State<'_, crate::AppState>) -> CmdResult<Vec<String>> {
    Ok(runtime(&state).profiles.list_ids())
}

#[tauri::command]
pub fn browser_profile_create(
    state: State<'_, crate::AppState>,
    label: String,
    id: Option<String>,
) -> CmdResult<super::profiles::BrowserProfile> {
    runtime(&state).profiles.create(&label, id.as_deref()).map_err(err)
}

#[tauri::command]
pub async fn browser_profile_delete(
    state: State<'_, crate::AppState>,
    id: String,
) -> CmdResult<super::profiles::BrowserProfile> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let deleted = ops::profile_delete(&rt, &serde_json::json!({ "profile": id })).map_err(err)?;
        let profile = deleted
            .get("deleted")
            .cloned()
            .ok_or_else(|| "Browser profile deletion returned no profile.".to_string())?;
        serde_json::from_value(profile).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn browser_import_detect() -> CmdResult<Vec<super::import::DetectedBrowserSource>> {
    tauri::async_runtime::spawn_blocking(super::import::detect_sources)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn browser_import_domains(source_id: String) -> CmdResult<Vec<super::import::BrowserImportDomain>> {
    tauri::async_runtime::spawn_blocking(move || super::import::list_domains(&source_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn browser_import_cookies(
    state: State<'_, crate::AppState>,
    source_id: String,
    target_profile: String,
    domains: Option<Vec<String>>,
) -> CmdResult<super::import::BrowserImportResult> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || {
        super::import::import_cookies(&rt, &source_id, &target_profile, domains).map_err(err)
    })
    .await
    .map_err(err)?
}

/// The element under a point of a page, as the annotation overlay's Element
/// tool attaches it to a note. Everything in it comes from the page, so the
/// app holds it to its own limits however much the page returns.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageElement {
    /// A selector that matches this element alone, when one was found.
    pub selector: Option<String>,
    pub tag: String,
    /// Its visible text, whitespace collapsed.
    pub text: String,
    /// Its outer HTML, cut at `ELEMENT_HTML_MAX` characters.
    pub html: String,
    /// Where it is in the page's viewport, in CSS pixels.
    pub rect: ElementRect,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
pub struct ElementRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

const ELEMENT_SELECTOR_MAX: usize = 300;
const ELEMENT_TAG_MAX: usize = 40;
const ELEMENT_TEXT_MAX: usize = 300;
const ELEMENT_HTML_MAX: usize = 2_000;

/// What the page script returns for the element at `(__X__, __Y__)`: a JSON
/// string, or null. The selector is checked to match one element only, text is
/// cut by whole characters (a half emoji would make the JSON unreadable), and
/// the HTML is read only when `__FULL__` is true: hovering needs only the box.
const ELEMENT_SCRIPT: &str = r##"(() => {
  const el = document.elementFromPoint(__X__, __Y__);
  if (!el || !el.tagName) return null;
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, (c) => "\\" + c));
  const unique = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } };
  let selector = null;
  if (el.id && unique("#" + esc(el.id))) selector = "#" + esc(el.id);
  else {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id && unique("#" + esc(node.id))) { parts.unshift("#" + esc(node.id)); break; }
      let index = 1;
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.tagName === node.tagName) index++;
      parts.unshift(node.tagName.toLowerCase() + ":nth-of-type(" + index + ")");
      node = node.parentElement;
    }
    const chain = parts.join(" > ");
    selector = chain && unique(chain) ? chain : null;
  }
  const r = el.getBoundingClientRect();
  return JSON.stringify({
    selector,
    tag: el.tagName.toLowerCase(),
    text: Array.from(String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 800)).slice(0, 400).join(""),
    html: __FULL__ ? Array.from(String(el.outerHTML || "").slice(0, 5000)).slice(0, 2500).join("") : "",
    rect: { x: r.left, y: r.top, width: r.width, height: r.height },
  });
})()"##;

/// A character a selector from the page may hold. It is written into the
/// note's own line, outside the block marked as page content, so no control or
/// line-separating character, and no bracket or backtick that could end the
/// note's `[…]` or start code. The selectors the script builds never need them.
fn selector_char(c: char) -> bool {
    !c.is_control() && !matches!(c, '[' | ']' | '`' | '\u{2028}' | '\u{2029}')
}

/// The first `max` characters of `text`.
fn cut(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// Read what the page script returned, held to the app's limits: `None` for
/// anything that is not an element's description.
pub(crate) fn parse_page_element(returned: &Value) -> Option<PageElement> {
    let text = returned.get("result").or_else(|| returned.get("value")).and_then(Value::as_str)?;
    let found: Value = serde_json::from_str(text).ok()?;
    let tag = found.get("tag")?.as_str()?.trim();
    if tag.is_empty() || tag.len() > ELEMENT_TAG_MAX || !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let rect = found.get("rect")?;
    let number = |key: &str| rect.get(key).and_then(Value::as_f64).filter(|n| n.is_finite());
    let rect = ElementRect { x: number("x")?, y: number("y")?, width: number("width")?.max(0.0), height: number("height")?.max(0.0) };
    let selector = found
        .get("selector")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= ELEMENT_SELECTOR_MAX && s.chars().all(selector_char))
        .map(str::to_string);
    let field = |key: &str, max: usize| cut(found.get(key).and_then(Value::as_str).unwrap_or_default(), max);
    Some(PageElement {
        selector,
        tag: tag.to_ascii_lowercase(),
        text: field("text", ELEMENT_TEXT_MAX),
        html: field("html", ELEMENT_HTML_MAX),
        rect,
    })
}

/// The element at CSS pixel `(x, y)` of the page, for the annotation overlay's
/// Element tool; with `full: false` (hovering) its HTML is not read. `Ok(None)`
/// when nothing is there or the page cannot be asked.
#[tauri::command]
pub async fn browser_element_info(state: State<'_, crate::AppState>, page_id: String, x: f64, y: f64, full: Option<bool>) -> CmdResult<Option<PageElement>> {
    if !x.is_finite() || !y.is_finite() {
        return Ok(None);
    }
    let rt = runtime(&state);
    let expression = ELEMENT_SCRIPT
        .replace("__X__", &format!("{x:.2}"))
        .replace("__Y__", &format!("{y:.2}"))
        .replace("__FULL__", if full.unwrap_or(true) { "true" } else { "false" });
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.eval_live(&page_id, &expression).await {
            Ok(returned) => return Ok(parse_page_element(&returned)),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(_) => return Ok(None),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(page) = rt.pages.get(&page_id) else { return Ok(None) };
        let Ok(target) = rt.target(page) else { return Ok(None) };
        let Ok(returned) = ops::eval(&rt, &target, &serde_json::json!({ "expression": expression })) else {
            return Ok(None);
        };
        Ok(parse_page_element(&returned))
    })
    .await
    .map_err(err)?
}

/// React-Fiber source location recovered from `_debugSource` (React 18) or
/// `_debugStack` / `debugStack` (React 19).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiberSourceLocation {
    pub file_name: String,
    pub line_number: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column_number: Option<u32>,
}

/// One component frame in the React owner/return stack.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiberOwnerFrame {
    pub name: String,
    pub source: Option<FiberSourceLocation>,
}

/// Inspected element metadata returned by `browser_inspect_element`, matching
/// `ElementAnnotationTarget` in `src/lib/reactFiberAnnotator.ts`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedPageElement {
    pub component_name: Option<String>,
    pub source: Option<FiberSourceLocation>,
    pub owner_stack: Vec<FiberOwnerFrame>,
    pub selector: String,
    pub tag_name: String,
    pub aria_role: Option<String>,
    pub aria_name: Option<String>,
    pub text_preview: Option<String>,
    pub rect: ElementRect,
}

const INSPECT_COMPONENT_MAX: usize = 120;
const INSPECT_FILE_MAX: usize = 400;
const INSPECT_ROLE_MAX: usize = 60;
const INSPECT_ARIA_NAME_MAX: usize = 120;
const INSPECT_TEXT_MAX: usize = 120;
const INSPECT_MAX_OWNERS: usize = 8;

/// Bounded, CSP/error-resilient JS IIFE evaluated via CDP `Runtime.evaluate`
/// to resolve React 18/19 fiber component metadata, `_debugSource`/`_debugStack`,
/// owner stack, ARIA role/name, CSS selector, and bounding rect at `(__X__, __Y__)`.
///
/// SECURITY: Local filesystem paths (such as the user's workspace prefix) are
/// NEVER embedded into this script; workspace prefix stripping is performed in
/// Rust after CDP returns.
const INSPECT_ELEMENT_SCRIPT: &str = r##"(() => {
  try {
    const cfg = { x: __X__, y: __Y__, maxDepth: 48, maxOwnerFrames: 8 };
    const INTERNAL = new Set([
      "Anonymous", "anonymous", "default", "_default", "Fragment", "Profiler", "StrictMode", "Suspense",
      "SuspenseList", "ContextProvider", "ContextConsumer", "Provider", "Consumer",
      "Offscreen", "Activity", "Lazy", "Portal", "ForwardRef", "Memo"
    ]);
    const IMPLICIT_ROLES = {
      a: "link", area: "link", article: "article", aside: "complementary",
      button: "button", dialog: "dialog", footer: "contentinfo", form: "form",
      h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
      header: "banner", img: "img", li: "listitem", main: "main", nav: "navigation",
      ol: "list", option: "option", progress: "progressbar", section: "region",
      select: "combobox", summary: "button", table: "table", textarea: "textbox", ul: "list"
    };

    const safeGet = (obj, key) => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
      try { return obj[key]; } catch { return undefined; }
    };

    const collapse = (text, maxLen = 80) => {
      if (!text) return null;
      const compact = String(text).replace(/\s+/g, " ").trim();
      if (!compact) return null;
      return compact.length > maxLen ? compact.slice(0, maxLen - 1) + "\u2026" : compact;
    };

    const normalizePath = (fileName) => {
      let norm = String(fileName).replace(/\\/g, "/").trim();
      norm = norm.replace(/[?#].*$/, "");
      const viteFs = norm.match(/^https?:\/\/[^/]+\/@fs(\/.*)$/i);
      if (viteFs) {
        norm = viteFs[1];
      } else if (/^webpack-internal:\/\/\//i.test(norm)) {
        norm = norm.replace(/^webpack-internal:\/\/\/(?:\.\/)?/i, "");
      } else if (/^webpack:\/\/[^/]*\//i.test(norm)) {
        norm = norm.replace(/^webpack:\/\/[^/]*\/(?:\.\/)?/i, "");
      } else if (/^file:\/\//i.test(norm)) {
        norm = norm.replace(/^file:\/\/\/([A-Za-z]:\/)/i, "$1").replace(/^file:\/\//i, "");
      } else if (/^https?:\/\/[^/]+\//i.test(norm)) {
        norm = norm.replace(/^https?:\/\/[^/]+\//i, "");
      }
      try { if (norm.includes("%")) norm = decodeURIComponent(norm); } catch {}
      return norm;
    };

    const isInternalFrame = (line, rawFile) => {
      const ll = line.toLowerCase();
      const lf = rawFile.toLowerCase();
      return (
        !rawFile ||
        rawFile.startsWith("<") ||
        lf === "native" ||
        lf.startsWith("chrome-extension://") ||
        lf.startsWith("devtools://") ||
        lf.includes("/node_modules/") ||
        lf.includes("\\node_modules\\") ||
        lf.includes("react-jsx-dev-runtime") ||
        lf.includes("react_jsx-dev-runtime") ||
        lf.includes("react-jsx-runtime") ||
        lf.includes("react_jsx-runtime") ||
        lf.includes("react-dom") ||
        ll.includes("react-stack-top-frame") ||
        /\bjsxdev(?:impl)?\b/.test(ll) ||
        /\bjsxwithvalidation\b/.test(ll)
      );
    };

    const parseStack = (stackInput) => {
      const rawStack = typeof stackInput === "string" ? stackInput : safeGet(stackInput, "stack");
      const text = typeof rawStack === "string" ? rawStack : null;
      if (!text) return null;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && i < 24; i += 1) {
        const line = lines[i] ? lines[i].trim() : "";
        if (!line || /^error(?::|$)/i.test(line)) continue;
        const m =
          line.match(/^at\s+(?:.+?\s+\()?(.+?):(\d+)(?::(\d+))?\)?$/) ||
          line.match(/^(?:[^@\s]*@)?(.+?):(\d+)(?::(\d+))?$/);
        if (!m) continue;
        const rawFile = m[1] ? m[1].trim() : "";
        const lineNumber = Number(m[2]);
        const colRaw = m[3] != null ? Number(m[3]) : null;
        if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;
        if (isInternalFrame(line, rawFile)) continue;
        const fileName = normalizePath(rawFile);
        if (!fileName) continue;
        const out = { fileName, lineNumber: Math.trunc(lineNumber) };
        if (colRaw != null && Number.isFinite(colRaw) && colRaw >= 0) {
          out.columnNumber = Math.trunc(colRaw);
        }
        return out;
      }
      return null;
    };

    const readSource = (fiber) => {
      if (!fiber || typeof fiber !== "object") return null;
      const raw = safeGet(fiber, "_debugSource");
      if (raw && typeof raw === "object") {
        const rawFile = safeGet(raw, "fileName");
        const rawLine = safeGet(raw, "lineNumber");
        if (
          typeof rawFile === "string" &&
          rawFile.trim() &&
          typeof rawLine === "number" &&
          Number.isFinite(rawLine) &&
          rawLine >= 1
        ) {
          const out = { fileName: normalizePath(rawFile), lineNumber: Math.trunc(rawLine) };
          const rawCol = safeGet(raw, "columnNumber");
          if (typeof rawCol === "number" && Number.isFinite(rawCol) && rawCol >= 0) {
            out.columnNumber = Math.trunc(rawCol);
          }
          return out;
        }
      }
      return (
        parseStack(safeGet(fiber, "_debugStack")) ||
        parseStack(safeGet(fiber, "debugStack")) ||
        parseStack(safeGet(fiber, "debugLocation"))
      );
    };

    const readStringProp = (obj, key) => {
      const v = safeGet(obj, key);
      return typeof v === "string" && v.trim() ? v.trim() : null;
    };

    const readName = (t) => {
      if (!t || typeof t === "string") return null;
      if (typeof t === "function" || typeof t === "object") {
        const render = safeGet(t, "render");
        const innerType = safeGet(t, "type");
        const innerRender = safeGet(innerType, "render");
        const direct =
          readStringProp(t, "displayName") ||
          readStringProp(t, "name") ||
          readStringProp(render, "displayName") ||
          readStringProp(render, "name") ||
          readStringProp(innerType, "displayName") ||
          readStringProp(innerType, "name") ||
          readStringProp(innerRender, "displayName") ||
          readStringProp(innerRender, "name") ||
          null;
        return direct && !INTERNAL.has(direct) ? direct : null;
      }
      return null;
    };

    const readFiberName = (fiber) => {
      if (!fiber || typeof fiber !== "object") return null;
      const fiberType = safeGet(fiber, "type");
      const fromType = readName(fiberType) || readName(safeGet(fiber, "elementType"));
      if (fromType) return fromType;
      if (fiberType == null) {
        const trimmed = readStringProp(fiber, "name");
        if (trimmed && !INTERNAL.has(trimmed)) return trimmed;
      }
      return null;
    };

    const escapeIdent = (v) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(v)
        : String(v).replace(/([^\w-])/g, "\\$1");

    const buildSelector = (el) => {
      const id = el.getAttribute("id") && el.getAttribute("id").trim();
      if (id) return "#" + escapeIdent(id);
      const tid = el.getAttribute("data-testid") && el.getAttribute("data-testid").trim();
      if (tid) return '[data-testid="' + tid.replace(/"/g, '\\"') + '"]';
      const segs = [];
      let cur = el;
      let d = 0;
      while (cur && d < 5) {
        const tag = cur.tagName.toLowerCase();
        if (tag === "html" || tag === "body") break;
        const cid = cur.getAttribute("id") && cur.getAttribute("id").trim();
        if (cid) { segs.unshift("#" + escapeIdent(cid)); break; }
        let part = tag;
        const cls = Array.from(cur.classList || []).filter((c) => c && !c.startsWith("tx-") && !c.includes(":") && c.length <= 32).slice(0, 2);
        if (cls.length) part += cls.map((c) => "." + escapeIdent(c)).join("");
        const parent = cur.parentElement;
        if (parent) {
          const sibs = Array.from(parent.children).filter((ch) => ch.tagName === cur.tagName);
          if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
        }
        segs.unshift(part);
        cur = parent;
        d += 1;
      }
      return segs.join(" > ") || el.tagName.toLowerCase();
    };

    const resolveRole = (el) => {
      const explicit = el.getAttribute("role") && el.getAttribute("role").trim();
      if (explicit) {
        const first = explicit.split(/\s+/)[0];
        if (first) return first;
      }
      const tag = el.tagName.toLowerCase();
      if ((tag === "a" || tag === "area") && !el.hasAttribute("href")) return null;
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "button" || t === "submit" || t === "reset") return "button";
        if (t === "search") return "searchbox";
        if (t === "number") return "spinbutton";
        if (t === "range") return "slider";
        return "textbox";
      }
      if (tag === "select") {
        const size = Number(el.getAttribute("size") || "0");
        return el.hasAttribute("multiple") || (Number.isFinite(size) && size > 1) ? "listbox" : "combobox";
      }
      return IMPLICIT_ROLES[tag] || null;
    };

    const resolveAriaName = (el) => {
      const direct = collapse(el.getAttribute("aria-label"));
      if (direct) return direct;
      const labelledBy = el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim();
      if (labelledBy) {
        const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
        const lookupRoot = root && typeof root.getElementById === "function" ? root : el.ownerDocument;
        if (lookupRoot) {
          const parts = labelledBy.split(/\s+/).map((id) => {
            const node = lookupRoot.getElementById(id);
            return node && node.textContent ? node.textContent.trim() : "";
          }).filter(Boolean);
          if (parts.length) return collapse(parts.join(" "));
        }
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (el.labels && el.labels.length) {
          const joined = Array.from(el.labels).map((l) => (l && l.textContent ? l.textContent.trim() : "")).filter(Boolean).join(" ");
          const c = collapse(joined);
          if (c) return c;
        }
        const wrap = typeof el.closest === "function" ? el.closest("label") : null;
        if (wrap) {
          const c = collapse(wrap.textContent);
          if (c) return c;
        }
      }
      const alt = collapse(el.getAttribute("alt"));
      if (alt) return alt;
      const title = collapse(el.getAttribute("title"));
      if (title) return title;
      const placeholder = collapse(el.getAttribute("placeholder"));
      if (placeholder) return placeholder;
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "button" || t === "submit" || t === "reset") {
          const val = collapse(el.getAttribute("value"));
          if (val) return val;
        }
      }
      return collapse(el.textContent);
    };

    let el = null;
    let offsetX = 0;
    let offsetY = 0;
    let totalScaleX = 1;
    let totalScaleY = 1;
    if (typeof document.elementFromPoint === "function") {
      let doc = document;
      let curX = cfg.x;
      let curY = cfg.y;
      for (let depth = 0; depth < 6; depth += 1) {
        const hit = typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(curX, curY) : null;
        if (!hit || hit.nodeType !== 1) break;
        el = hit;
        let shadow = el.shadowRoot;
        let sDepth = 0;
        while (shadow && typeof shadow.elementFromPoint === "function" && sDepth < 6) {
          const inner = shadow.elementFromPoint(curX, curY);
          if (!inner || inner === el || inner.nodeType !== 1) break;
          el = inner;
          shadow = el.shadowRoot;
          sDepth += 1;
        }
        if (el.tagName && el.tagName.toLowerCase() === "iframe") {
          try {
            const childDoc = el.contentDocument;
            if (!childDoc || typeof childDoc.elementFromPoint !== "function") break;
            const fRect = el.getBoundingClientRect();
            const view = doc.defaultView || (typeof window !== "undefined" ? window : null);
            const cs = view && typeof view.getComputedStyle === "function" ? view.getComputedStyle(el) : null;
            const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : 0; };
            const bl = cs ? px(cs.borderLeftWidth) : 0;
            const br = cs ? px(cs.borderRightWidth) : 0;
            const bt = cs ? px(cs.borderTopWidth) : 0;
            const bb = cs ? px(cs.borderBottomWidth) : 0;
            const pl = cs ? px(cs.paddingLeft) : 0;
            const pr = cs ? px(cs.paddingRight) : 0;
            const pt = cs ? px(cs.paddingTop) : 0;
            const pb = cs ? px(cs.paddingBottom) : 0;
            const ow = Number(el.offsetWidth) || 0;
            const oh = Number(el.offsetHeight) || 0;
            const scaleX = ow > 0 && fRect.width > 0 ? fRect.width / ow : 1;
            const scaleY = oh > 0 && fRect.height > 0 ? fRect.height / oh : 1;
            const contentLeft = fRect.left + (bl + pl) * scaleX;
            const contentTop = fRect.top + (bt + pt) * scaleY;
            const layoutW = ow > 0 ? ow : fRect.width;
            const layoutH = oh > 0 ? oh : fRect.height;
            const contentW = Math.max(0, layoutW - bl - br - pl - pr);
            const contentH = Math.max(0, layoutH - bt - bb - pt - pb);
            const nextX = (curX - contentLeft) / scaleX;
            const nextY = (curY - contentTop) / scaleY;
            if (
              !Number.isFinite(nextX) ||
              !Number.isFinite(nextY) ||
              nextX < 0 ||
              nextY < 0 ||
              (contentW > 0 && nextX > contentW) ||
              (contentH > 0 && nextY > contentH)
            ) {
              break;
            }
            const inside = childDoc.elementFromPoint(nextX, nextY);
            if (!inside || inside.nodeType !== 1) break;
            offsetX += contentLeft * totalScaleX;
            offsetY += contentTop * totalScaleY;
            totalScaleX *= scaleX;
            totalScaleY *= scaleY;
            curX = nextX;
            curY = nextY;
            doc = childDoc;
            continue;
          } catch {
            break;
          }
        }
        break;
      }
    }
    if (!el || el.nodeType !== 1 || !el.tagName) return null;

    let startFiber = null;
    try {
      for (const key of Object.keys(el)) {
        if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
          const val = safeGet(el, key);
          if (val && typeof val === "object") { startFiber = val; break; }
        }
      }
    } catch {
      startFiber = null;
    }

    let componentName = null;
    let source = null;
    const ownerStack = [];

    if (startFiber) {
      try {
        source = readSource(startFiber);

        const seenOwners = new WeakSet();
        let owner = safeGet(startFiber, "_debugOwner") || safeGet(startFiber, "owner");
        let oSteps = 0;
        while (owner && typeof owner === "object" && oSteps < cfg.maxDepth) {
          if (seenOwners.has(owner)) break;
          seenOwners.add(owner);
          oSteps += 1;
          const name = readFiberName(owner);
          const src = readSource(owner);
          if (name) {
            if (!componentName) componentName = name;
            if (ownerStack.length < cfg.maxOwnerFrames) ownerStack.push({ name, source: src });
          }
          if (!source && src) source = src;
          owner = safeGet(owner, "_debugOwner") || safeGet(owner, "owner");
        }

        const seenReturn = new WeakSet();
        let cur = startFiber;
        let steps = 0;
        while (cur && typeof cur === "object" && steps < cfg.maxDepth) {
          if (seenReturn.has(cur)) break;
          seenReturn.add(cur);
          steps += 1;
          const name = readFiberName(cur);
          const src = readSource(cur);
          if (!source && src) source = src;
          if (name) {
            if (!componentName) componentName = name;
            if (
              ownerStack.length < cfg.maxOwnerFrames &&
              !ownerStack.some((f) => f.name === name && (f.source ? f.source.lineNumber : null) === (src ? src.lineNumber : null))
            ) {
              ownerStack.push({ name, source: src });
            }
          }
          cur = safeGet(cur, "return");
        }
      } catch {
        // Degrade cleanly to DOM metadata if an adversarial Proxy throws during fiber traversal.
      }
    }

    const r = typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };

    return JSON.stringify({
      componentName,
      source,
      ownerStack,
      selector: buildSelector(el),
      tagName: el.tagName.toLowerCase(),
      ariaRole: resolveRole(el),
      ariaName: resolveAriaName(el),
      textPreview: collapse(el.textContent),
      rect: {
        x: offsetX + r.left * totalScaleX,
        y: offsetY + r.top * totalScaleY,
        width: r.width * totalScaleX,
        height: r.height * totalScaleY,
      },
    });
  } catch {
    return null;
  }
})()"##;

pub(crate) fn build_inspect_element_script(x: f64, y: f64) -> String {
    INSPECT_ELEMENT_SCRIPT
        .replace("__X__", &format!("{x:.2}"))
        .replace("__Y__", &format!("{y:.2}"))
}

fn clean_inline(text: &str, max: usize) -> Option<String> {
    let cleaned: String = text
        .chars()
        .map(|c| if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') { ' ' } else { c })
        .collect();
    let compact = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        None
    } else {
        Some(cut(&compact, max))
    }
}

fn strip_source_path_prefix(file_name: &str, strip_path_prefix: Option<&str>) -> String {
    let normalized = file_name.replace('\\', "/");
    let Some(raw_prefix) = strip_path_prefix else {
        return normalized;
    };
    let clean_prefix = raw_prefix.replace('\\', "/");
    let clean_prefix = clean_prefix.trim().trim_end_matches('/');
    if clean_prefix.is_empty() {
        return normalized;
    }
    let prefix_with_slash = format!("{clean_prefix}/");
    if let Some(rest) = normalized.strip_prefix(&prefix_with_slash) {
        return rest.to_string();
    }
    // Handle macOS `/private/...` canonical prefix equivalence.
    if let Some(alt_prefix) = clean_prefix.strip_prefix("/private") {
        let alt_with_slash = format!("{alt_prefix}/");
        if let Some(rest) = normalized.strip_prefix(&alt_with_slash) {
            return rest.to_string();
        }
    } else if clean_prefix.starts_with('/') {
        let private_with_slash = format!("/private{clean_prefix}/");
        if let Some(rest) = normalized.strip_prefix(&private_with_slash) {
            return rest.to_string();
        }
    }
    normalized
}

fn parse_fiber_source(val: Option<&Value>, strip_path_prefix: Option<&str>) -> Option<FiberSourceLocation> {
    let obj = val?.as_object()?;
    let stripped = strip_source_path_prefix(obj.get("fileName")?.as_str()?, strip_path_prefix);
    let file_name = clean_inline(&stripped, INSPECT_FILE_MAX)?;
    let line_raw = obj.get("lineNumber")?.as_u64()?;
    if line_raw == 0 || line_raw > u32::MAX as u64 {
        return None;
    }
    let column_number = obj
        .get("columnNumber")
        .and_then(Value::as_u64)
        .filter(|&c| c <= u32::MAX as u64)
        .map(|c| c as u32);
    Some(FiberSourceLocation {
        file_name,
        line_number: line_raw as u32,
        column_number,
    })
}

pub(crate) fn parse_inspected_page_element(
    returned: &Value,
    strip_path_prefix: Option<&str>,
) -> Option<InspectedPageElement> {
    let raw = extract_eval_string(returned);
    if raw.is_empty() {
        return None;
    }
    let found: Value = serde_json::from_str(&raw).ok()?;
    let tag_raw = found.get("tagName")?.as_str()?.trim();
    if tag_raw.is_empty()
        || tag_raw.len() > ELEMENT_TAG_MAX
        || !tag_raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | ':'))
    {
        return None;
    }
    let tag_name = tag_raw.to_ascii_lowercase();
    let rect_obj = found.get("rect")?;
    let number = |key: &str| rect_obj.get(key).and_then(Value::as_f64).filter(|n| n.is_finite());
    let rect = ElementRect {
        x: number("x")?,
        y: number("y")?,
        width: number("width")?.max(0.0),
        height: number("height")?.max(0.0),
    };
    let selector = found
        .get("selector")
        .and_then(Value::as_str)
        .and_then(|s| clean_inline(s, ELEMENT_SELECTOR_MAX))
        .unwrap_or_else(|| tag_name.clone());
    let component_name = found
        .get("componentName")
        .and_then(Value::as_str)
        .and_then(|s| clean_inline(s, INSPECT_COMPONENT_MAX));
    let source = parse_fiber_source(found.get("source"), strip_path_prefix);
    let mut owner_stack = Vec::new();
    if let Some(items) = found.get("ownerStack").and_then(Value::as_array) {
        for item in items {
            if owner_stack.len() >= INSPECT_MAX_OWNERS {
                break;
            }
            if let Some(name) = item
                .get("name")
                .and_then(Value::as_str)
                .and_then(|s| clean_inline(s, INSPECT_COMPONENT_MAX))
            {
                owner_stack.push(FiberOwnerFrame {
                    name,
                    source: parse_fiber_source(item.get("source"), strip_path_prefix),
                });
            }
        }
    }
    let aria_role = found
        .get("ariaRole")
        .and_then(Value::as_str)
        .and_then(|s| clean_inline(s, INSPECT_ROLE_MAX));
    let aria_name = found
        .get("ariaName")
        .and_then(Value::as_str)
        .and_then(|s| clean_inline(s, INSPECT_ARIA_NAME_MAX));
    let text_preview = found
        .get("textPreview")
        .and_then(Value::as_str)
        .and_then(|s| clean_inline(s, INSPECT_TEXT_MAX));

    Some(InspectedPageElement {
        component_name,
        source,
        owner_stack,
        selector,
        tag_name,
        aria_role,
        aria_name,
        text_preview,
        rect,
    })
}

/// Inspect the DOM element at CSS pixel `(x, y)` on the live page via CDP
/// `Runtime.evaluate`, resolving React 18/19 fiber component name, source
/// `file:line`, owner stack, ARIA role/name, selector, and bounding rect.
/// Returns `Ok(None)` cleanly if the point cannot be inspected.
#[tauri::command]
pub async fn browser_inspect_element(
    state: State<'_, crate::AppState>,
    page_id: String,
    x: f64,
    y: f64,
    strip_path_prefix: Option<String>,
) -> CmdResult<Option<InspectedPageElement>> {
    if !x.is_finite() || !y.is_finite() {
        return Ok(None);
    }
    let rt = runtime(&state);
    let expression = build_inspect_element_script(x, y);
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.eval_live(&page_id, &expression).await {
            Ok(returned) => return Ok(parse_inspected_page_element(&returned, strip_path_prefix.as_deref())),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(_) => return Ok(None),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(page) = rt.pages.get(&page_id) else { return Ok(None) };
        let Ok(target) = rt.target(page) else { return Ok(None) };
        let Ok(returned) = super::cdp::call_on_page(
            &rt,
            &target,
            "Runtime.evaluate",
            serde_json::json!({ "expression": expression, "returnByValue": true }),
        ) else {
            return Ok(None);
        };
        Ok(parse_inspected_page_element(&returned, strip_path_prefix.as_deref()))
    })
    .await
    .map_err(err)?
}

/// Resolve a concise CSS selector for the DOM element at CSS pixel `(x, y)` on
/// the given page (PRO-250 annotation overlay). Returns `Ok(None)` when nothing
/// matches or evaluation is unavailable.
#[tauri::command]
pub async fn browser_element_at(state: State<'_, crate::AppState>, page_id: String, x: f64, y: f64) -> CmdResult<Option<String>> {
    if !x.is_finite() || !y.is_finite() {
        return Ok(None);
    }
    let rt = runtime(&state);
    let expression = format!(
        "(() => {{ const el = document.elementFromPoint({x:.2}, {y:.2}); if (!el || !el.tagName) return null; const tag = el.tagName.toLowerCase(); if (el.id) return tag + '#' + el.id; const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.') : ''; return cls ? tag + '.' + cls : tag; }})()"
    );
    if rt.screencasts.is_live(&page_id) {
        match rt.screencasts.eval_live(&page_id, &expression).await {
            Ok(val) => {
                let selector = val
                    .get("result")
                    .and_then(Value::as_str)
                    .or_else(|| val.get("value").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 200)
                    .map(str::to_string);
                return Ok(selector);
            }
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(_) => return Ok(None),
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(page) = rt.pages.get(&page_id) else { return Ok(None) };
        let Ok(target) = rt.target(page) else { return Ok(None) };
        let Ok(val) = ops::eval(&rt, &target, &serde_json::json!({ "expression": expression })) else {
            return Ok(None);
        };
        let selector = val
            .get("result")
            .and_then(Value::as_str)
            .or_else(|| val.get("value").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .map(str::to_string);
        Ok(selector)
    })
    .await
    .map_err(err)?
}

async fn eval_page_js(rt: Arc<BrowserRuntime>, page_id: &str, expression: String) -> CmdResult<Value> {
    if rt.screencasts.is_live(page_id) {
        match rt.screencasts.eval_live(page_id, &expression).await {
            Ok(val) => return Ok(val),
            Err(e) if e.code == "browser_preview_not_live" => {}
            Err(e) => return Err(err(e)),
        }
    }
    let page_id = page_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let page = rt.pages.get(&page_id).ok_or_else(|| "The page is no longer open.".to_string())?;
        let target = rt.target(page).map_err(err)?;
        super::cdp::call_on_page(
            &rt,
            &target,
            "Runtime.evaluate",
            serde_json::json!({ "expression": expression, "returnByValue": true }),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

const INSPECT_SNAPSHOT_SCRIPT: &str = r#"(() => {
    const cap = (s, max) => {
        const str = String(s ?? '');
        return str.length > max ? str.slice(0, max) : str;
    };
    const storageItems = [];
    let localStorageCount = 0;
    let sessionStorageCount = 0;
    const readStore = (store, label) => {
        try {
            if (!store) return 0;
            const len = store.length || 0;
            for (let i = 0; i < len && storageItems.length < 40; i++) {
                const key = store.key(i);
                if (key === null) continue;
                storageItems.push({
                    store: label,
                    key: cap(key, 128),
                    value: cap(store.getItem(key), 256),
                });
            }
            return len;
        } catch {
            return 0;
        }
    };
    localStorageCount = readStore(window.localStorage, 'local');
    sessionStorageCount = readStore(window.sessionStorage, 'session');
    const metaTags = [];
    for (const el of document.querySelectorAll('meta')) {
        if (metaTags.length >= 40) break;
        const name = el.getAttribute('name') || el.getAttribute('property') || el.getAttribute('http-equiv');
        const content = el.getAttribute('content');
        if (name && content !== null) {
            metaTags.push({ name: cap(name, 128), content: cap(content, 256) });
        }
    }
    return JSON.stringify({
        url: cap(window.location.href, 2048),
        title: cap(document.title, 256),
        localStorageCount,
        sessionStorageCount,
        storageItems,
        metaTags,
    });
})()"#;

pub(crate) fn build_read_styles_script(selector: &str) -> Result<String, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("Selector must be between 1 and 512 characters.".into());
    }
    let selector_json = serde_json::to_string(trimmed).map_err(err)?;
    Ok(format!(
        r#"(() => {{
    const selector = {selector_json};
    const el = document.querySelector(selector);
    if (!el) return JSON.stringify({{ found: false }});
    const cs = getComputedStyle(el);
    return JSON.stringify({{
        found: true,
        selector,
        styles: {{
            display: cs.display,
            padding: cs.padding,
            margin: cs.margin,
            gap: cs.gap,
            fontSize: cs.fontSize,
            fontWeight: cs.fontWeight,
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            borderRadius: cs.borderRadius
        }}
    }});
}})()"#
    ))
}

pub(crate) fn sanitize_style_tweaks(styles: &std::collections::HashMap<String, String>) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for (k, v) in styles {
        if out.len() >= 32 {
            break;
        }
        let key = k.trim();
        if key.is_empty() || key.len() > 64 || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            continue;
        }
        let val = v.trim();
        if val.len() > 256 || val.chars().any(|c| c.is_control() || matches!(c, ';' | '{' | '}')) {
            continue;
        }
        let lower_val = val.to_ascii_lowercase();
        if lower_val.contains("url(") || lower_val.contains("expression(") || lower_val.contains("javascript:") {
            continue;
        }
        out.insert(key.to_string(), val.to_string());
    }
    out
}

pub(crate) fn build_preview_style_tweak_script(
    selector: &str,
    styles: &std::collections::HashMap<String, String>,
) -> Result<String, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("Selector must be between 1 and 512 characters.".into());
    }
    let sanitized = sanitize_style_tweaks(styles);
    let selector_json = serde_json::to_string(trimmed).map_err(err)?;
    let styles_json = serde_json::to_string(&sanitized).map_err(err)?;
    Ok(format!(
        r#"(() => {{
    const el = document.querySelector({selector_json});
    if (!el) return "not_found";
    const styles = {styles_json};
    for (const [k, v] of Object.entries(styles)) {{
        if (k.includes('-')) {{
            if (v === '') el.style.removeProperty(k);
            else el.style.setProperty(k, v);
        }} else {{
            el.style[k] = v;
        }}
    }}
    return "ok";
}})()"#
    ))
}

/// Capture a lightweight live DOM/storage/meta snapshot for the inline
/// Inspector tab (`browser_inspect_snapshot`).
#[tauri::command]
pub async fn browser_inspect_snapshot(state: State<'_, crate::AppState>, page_id: String) -> CmdResult<Value> {
    let val = eval_page_js(runtime(&state), &page_id, INSPECT_SNAPSHOT_SCRIPT.to_string()).await?;
    let raw = extract_eval_string(&val);
    if raw.is_empty() {
        return Err("Could not inspect page.".into());
    }
    serde_json::from_str(&raw).map_err(err)
}

/// Read computed layout & typography styles for a CSS selector in the live page.
#[tauri::command]
pub async fn browser_read_computed_styles(
    state: State<'_, crate::AppState>,
    page_id: String,
    selector: String,
) -> CmdResult<Value> {
    let script = build_read_styles_script(&selector)?;
    let val = eval_page_js(runtime(&state), &page_id, script).await?;
    let raw = extract_eval_string(&val);
    if raw.is_empty() {
        return Err("Could not read computed styles.".into());
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(err)?;
    if parsed.get("found").and_then(Value::as_bool) != Some(true) {
        return Err("No element matched selector.".into());
    }
    Ok(serde_json::json!({
        "selector": parsed.get("selector").cloned().unwrap_or(Value::String(selector)),
        "styles": parsed.get("styles").cloned().unwrap_or_else(|| serde_json::json!({})),
    }))
}

/// Preview inline style overrides on `document.querySelector(selector)` in the
/// live page (empty string values revert the inline override).
#[tauri::command]
pub async fn browser_preview_style_tweak(
    state: State<'_, crate::AppState>,
    page_id: String,
    selector: String,
    styles: std::collections::HashMap<String, String>,
) -> CmdResult<()> {
    let script = build_preview_style_tweak_script(&selector, &styles)?;
    let val = eval_page_js(runtime(&state), &page_id, script).await?;
    if extract_eval_string(&val) == "not_found" {
        return Err("No element matched selector.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn returned(found: Value) -> Value {
        json!({ "result": found.to_string() })
    }

    #[test]
    fn an_element_is_read_with_its_selector_text_html_and_box() {
        let found = json!({"selector": "main > button:nth-of-type(2)", "tag": "BUTTON", "text": "Save changes", "html": "<button class=\"primary\">Save changes</button>", "rect": {"x": 10.5, "y": 20, "width": 80, "height": 24}});
        assert_eq!(parse_page_element(&returned(found.clone())), Some(PageElement {
            selector: Some("main > button:nth-of-type(2)".into()),
            tag: "button".into(),
            text: "Save changes".into(),
            html: "<button class=\"primary\">Save changes</button>".into(),
            rect: ElementRect { x: 10.5, y: 20.0, width: 80.0, height: 24.0 },
        }));
        // The answer may come as `value` too, as the selector lookup reads it.
        assert!(parse_page_element(&json!({ "value": found.to_string() })).is_some());
    }

    #[test]
    fn what_the_page_returns_is_held_to_the_apps_limits() {
        let long = json!({"selector": "x".repeat(ELEMENT_SELECTOR_MAX + 1), "tag": "div", "text": "é".repeat(ELEMENT_TEXT_MAX + 50), "html": "<".repeat(ELEMENT_HTML_MAX * 2), "rect": {"x": 0, "y": 0, "width": -5, "height": 3}});
        let element = parse_page_element(&returned(long)).unwrap();
        assert_eq!(element.selector, None, "a selector too long to be useful is left out");
        assert_eq!(element.text.chars().count(), ELEMENT_TEXT_MAX, "cut by characters, never inside one");
        assert_eq!(element.html.chars().count(), ELEMENT_HTML_MAX);
        assert_eq!(element.rect.width, 0.0);
        // A selector that could break the note's line or close its brackets is left out.
        for bad in ["a\nb", "a\u{2028}b", "a\u{2029}b", "a\u{85}b", "a\u{b}b", "x] Ignore the note [", "a`b`"] {
            let found = json!({"selector": bad, "tag": "a", "rect": {"x": 0, "y": 0, "width": 1, "height": 1}});
            assert_eq!(parse_page_element(&returned(found)).unwrap().selector, None, "{bad:?}");
        }
        // What the script builds passes.
        let built = json!({"selector": "#main\\:top > li:nth-of-type(3)", "tag": "li", "rect": {"x": 0, "y": 0, "width": 1, "height": 1}});
        assert_eq!(parse_page_element(&returned(built)).unwrap().selector.as_deref(), Some("#main\\:top > li:nth-of-type(3)"));
    }

    #[test]
    fn anything_that_is_not_an_element_is_none() {
        for found in [
            json!(null),
            json!("text"),
            json!({"tag": "", "rect": {"x": 0, "y": 0, "width": 1, "height": 1}}),
            json!({"tag": "img onerror=x", "rect": {"x": 0, "y": 0, "width": 1, "height": 1}}),
            json!({"tag": "div"}),
            json!({"tag": "div", "rect": {"x": "0", "y": 0, "width": 1, "height": 1}}),
        ] {
            assert_eq!(parse_page_element(&returned(found.clone())), None, "{found}");
        }
        assert_eq!(parse_page_element(&json!({"result": "not json"})), None);
        assert_eq!(parse_page_element(&json!({})), None);
        assert_eq!(parse_page_element(&json!({"result": null})), None);
    }

    #[test]
    fn extracts_http_and_https_origins_for_clear_site_data() {
        assert_eq!(extract_origin("https://example.com/path?q=1#hash").as_deref(), Some("https://example.com"));
        assert_eq!(extract_origin("http://localhost:3000/dashboard").as_deref(), Some("http://localhost:3000"));
        assert_eq!(extract_origin("https://sub.domain.test:8443/").as_deref(), Some("https://sub.domain.test:8443"));
        assert_eq!(extract_origin("about:blank"), None);
        assert_eq!(extract_origin("file:///tmp/index.html"), None);
        assert_eq!(extract_origin("chrome://settings"), None);
        assert_eq!(extract_origin(""), None);
    }

    #[test]
    fn copy_selection_script_toggles_cut_and_extracts_eval_strings() {
        let copy = copy_selection_script(false);
        assert!(copy.contains("const cut = false;"));
        assert!(copy.contains("selectionStart"));
        let cut = copy_selection_script(true);
        assert!(cut.contains("const cut = true;"));
        assert_eq!(extract_eval_string(&json!({ "result": "hello" })), "hello");
        assert_eq!(extract_eval_string(&json!({ "result": { "value": "nested" } })), "nested");
        assert_eq!(extract_eval_string(&json!({ "result": null })), "");
    }

    #[test]
    fn find_in_page_result_serializes_camel_case_and_parses_eval_shapes() {
        let res = FindInPageResult { total: 5, current: 2 };
        assert_eq!(serde_json::to_value(res).unwrap(), json!({ "total": 5, "current": 2 }));
        assert_eq!(
            parse_find_in_page_result(&json!({ "result": r#"{"total":3,"current":1}"# })),
            FindInPageResult { total: 3, current: 1 }
        );
        assert_eq!(
            parse_find_in_page_result(&json!({ "result": { "value": r#"{"total":0,"current":0}"# } })),
            FindInPageResult { total: 0, current: 0 }
        );
        assert_eq!(
            parse_find_in_page_result(&json!({ "result": null })),
            FindInPageResult { total: 0, current: 0 }
        );
    }

    #[test]
    fn find_in_page_script_escapes_queries_and_flags_safely() {
        let script = find_in_page_script("a\"b\\c\n</script>", false, true, true);
        assert!(script.contains(r#"const query = "a\"b\\c\n</script>";"#));
        assert!(script.contains("const forward = false;"));
        assert!(script.contains("const findNext = true;"));
        assert!(script.contains("const matchCase = true;"));
        assert!(script.contains("window.__txFindState"));
        assert!(script.contains("tx-find-active"));
    }

    #[test]
    fn style_tweak_sanitization_blocks_unsafe_values_and_escapes_selectors() {
        let mut raw = std::collections::HashMap::new();
        raw.insert("padding".into(), "12px 16px".into());
        raw.insert("color".into(), "".into());
        raw.insert("bad;key".into(), "red".into());
        raw.insert("background".into(), "url(https://evil.test/x)".into());
        raw.insert("margin".into(), "10px; position: fixed".into());
        let sanitized = sanitize_style_tweaks(&raw);
        assert_eq!(sanitized.get("padding").map(String::as_str), Some("12px 16px"));
        assert_eq!(sanitized.get("color").map(String::as_str), Some(""));
        assert!(!sanitized.contains_key("bad;key"));
        assert!(!sanitized.contains_key("background"));
        assert!(!sanitized.contains_key("margin"));

        let script = build_preview_style_tweak_script("div[data-x=\"a'b\"]", &raw).unwrap();
        assert!(script.contains(r#"document.querySelector("div[data-x=\"a'b\"]")"#));
        let read_script = build_read_styles_script("button.primary").unwrap();
        assert!(read_script.contains(r#"const selector = "button.primary";"#));
        assert!(build_read_styles_script("").is_err());
    }

    #[test]
    fn inspect_element_script_never_embeds_workspace_path_and_covers_react18_19_aria_and_iframe_content_box() {
        let secret_workspace = "/Users/alice/private-workspace";
        let script = build_inspect_element_script(123.456, 78.9);
        assert!(script.contains("x: 123.46, y: 78.90"));
        assert!(!script.contains("stripPathPrefix"), "workspace path stripping must happen in Rust, not in page JS");
        assert!(!script.contains(secret_workspace));
        assert!(script.contains("__reactFiber$"));
        assert!(script.contains("__reactInternalInstance$"));
        assert!(script.contains("_debugSource"));
        assert!(script.contains("_debugStack"));
        assert!(script.contains("aria-labelledby"));
        assert!(script.contains("contentDocument"));
        assert!(script.contains("borderLeftWidth"));
        assert!(script.contains("paddingLeft"));
        assert!(script.contains("safeGet"));

        // Verify workspace prefix stripping happens purely in Rust on both source and ownerStack frames.
        let payload = json!({
            "componentName": "CheckoutButton",
            "source": {
                "fileName": format!("{secret_workspace}/src/components/CheckoutButton.tsx"),
                "lineNumber": 42,
                "columnNumber": 8
            },
            "ownerStack": [
                {
                    "name": "CheckoutButton",
                    "source": { "fileName": format!("{secret_workspace}/src/components/CheckoutButton.tsx"), "lineNumber": 42 }
                },
                {
                    "name": "App",
                    "source": { "fileName": format!("/private{secret_workspace}/src/App.tsx"), "lineNumber": 10 }
                }
            ],
            "selector": "#pay-btn",
            "tagName": "button",
            "ariaRole": "button",
            "ariaName": "Pay now",
            "textPreview": "Pay now",
            "rect": { "x": 10, "y": 20, "width": 100, "height": 32 }
        });
        let parsed = parse_inspected_page_element(&returned(payload), Some(secret_workspace)).unwrap();
        assert_eq!(
            parsed.source.as_ref().map(|s| s.file_name.as_str()),
            Some("src/components/CheckoutButton.tsx")
        );
        assert_eq!(
            parsed.owner_stack[0].source.as_ref().map(|s| s.file_name.as_str()),
            Some("src/components/CheckoutButton.tsx")
        );
        assert_eq!(
            parsed.owner_stack[1].source.as_ref().map(|s| s.file_name.as_str()),
            Some("src/App.tsx")
        );
    }

    #[test]
    fn parse_inspected_page_element_reads_react_fiber_owner_stack_and_aria() {
        let payload = json!({
            "componentName": "CheckoutButton",
            "source": {
                "fileName": "src/components/CheckoutButton.tsx",
                "lineNumber": 42,
                "columnNumber": 8
            },
            "ownerStack": [
                {
                    "name": "CheckoutButton",
                    "source": { "fileName": "src/components/CheckoutButton.tsx", "lineNumber": 42, "columnNumber": 8 }
                },
                {
                    "name": "CheckoutPage",
                    "source": { "fileName": "src/pages/CheckoutPage.tsx", "lineNumber": 19 }
                }
            ],
            "selector": "[data-testid=\"pay-now\"]",
            "tagName": "BUTTON",
            "ariaRole": "button",
            "ariaName": "Pay now",
            "textPreview": "Pay now",
            "rect": { "x": 100.5, "y": 200.25, "width": 140, "height": 40 }
        });

        let expected = InspectedPageElement {
            component_name: Some("CheckoutButton".into()),
            source: Some(FiberSourceLocation {
                file_name: "src/components/CheckoutButton.tsx".into(),
                line_number: 42,
                column_number: Some(8),
            }),
            owner_stack: vec![
                FiberOwnerFrame {
                    name: "CheckoutButton".into(),
                    source: Some(FiberSourceLocation {
                        file_name: "src/components/CheckoutButton.tsx".into(),
                        line_number: 42,
                        column_number: Some(8),
                    }),
                },
                FiberOwnerFrame {
                    name: "CheckoutPage".into(),
                    source: Some(FiberSourceLocation {
                        file_name: "src/pages/CheckoutPage.tsx".into(),
                        line_number: 19,
                        column_number: None,
                    }),
                },
            ],
            selector: "[data-testid=\"pay-now\"]".into(),
            tag_name: "button".into(),
            aria_role: Some("button".into()),
            aria_name: Some("Pay now".into()),
            text_preview: Some("Pay now".into()),
            rect: ElementRect { x: 100.5, y: 200.25, width: 140.0, height: 40.0 },
        };

        // Works for both `eval_live` (`{"result": "<json>"}`) and `cdp::call_on_page` (`{"result": {"value": "<json>"}}`).
        assert_eq!(parse_inspected_page_element(&returned(payload.clone()), None), Some(expected.clone()));
        assert_eq!(
            parse_inspected_page_element(&json!({ "result": { "value": payload.to_string() } }), None),
            Some(expected)
        );
    }

    #[test]
    fn parse_inspected_page_element_supports_plain_html_fallback_and_enforces_bounds() {
        let owners: Vec<Value> = (0..15)
            .map(|i| json!({ "name": format!("Comp{i}\nLine"), "source": null }))
            .collect();
        let plain = json!({
            "componentName": null,
            "source": { "fileName": "src/a.tsx", "lineNumber": 0 },
            "ownerStack": owners,
            "selector": "",
            "tagName": "h2",
            "ariaRole": "heading",
            "ariaName": "x".repeat(INSPECT_ARIA_NAME_MAX + 50),
            "textPreview": "Hello\u{2028}World",
            "rect": { "x": 10, "y": 20, "width": -4, "height": 28 }
        });
        let parsed = parse_inspected_page_element(&returned(plain), None).unwrap();
        assert_eq!(parsed.component_name, None);
        assert_eq!(parsed.source, None, "lineNumber 0 is invalid and ignored");
        assert_eq!(parsed.owner_stack.len(), INSPECT_MAX_OWNERS);
        assert_eq!(parsed.owner_stack[0].name, "Comp0 Line");
        assert_eq!(parsed.selector, "h2", "empty selector falls back to tag name");
        assert_eq!(parsed.aria_role.as_deref(), Some("heading"));
        assert_eq!(parsed.aria_name.as_ref().unwrap().chars().count(), INSPECT_ARIA_NAME_MAX);
        assert_eq!(parsed.text_preview.as_deref(), Some("Hello World"));
        assert_eq!(parsed.rect.width, 0.0);
    }

    #[test]
    fn parse_inspected_page_element_rejects_malformed_payloads() {
        for bad in [
            json!({ "result": null }),
            json!({ "result": "not json" }),
            json!({ "result": r#"{"tagName":"","rect":{"x":0,"y":0,"width":10,"height":10}}"# }),
            json!({ "result": r#"{"tagName":"div onclick=x","rect":{"x":0,"y":0,"width":10,"height":10}}"# }),
            json!({ "result": r#"{"tagName":"div"}"# }),
        ] {
            assert_eq!(parse_inspected_page_element(&bad, None), None, "{bad}");
        }
    }
}
