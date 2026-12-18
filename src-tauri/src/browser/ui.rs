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
        "selector": parsed.get("selector").cloned().unwrap_or_else(|| Value::String(selector)),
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
}
