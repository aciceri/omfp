//! Every right click answered by the page (UI-1005, Linux): the `WebKitGTK` menu of the window's page offers Back,
//! Reload and the like, which have no place there. An initialization script tells the daemon's top-level page with
//! `window.omfpOwnMenus`; the page then opens omfp's menus, a text field's and selected text's included, and none
//! elsewhere (Shift-right-click keeps the `WebKit` one). The window lets the page's `document.execCommand` reach the
//! clipboard (`enable_clipboard_access`), which the text menu's Cut, Copy and Paste run.

/// `window.omfpOwnMenus` for the top-level page of the daemon's `origin` only (DMN-182).
#[must_use]
pub fn menus_script(origin: &str) -> String {
    let origin = serde_json::Value::from(origin);
    format!("(() => {{\n  const ORIGIN = {origin};\n{MENUS_BODY}")
}

const MENUS_BODY: &str = r#"  if (window.top !== window || location.origin !== ORIGIN) return;
  Object.defineProperty(window, "omfpOwnMenus", { value: true });
})();"#;
