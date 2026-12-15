//! Modern dark theming assets for the cloud desktop's XFCE session:
//! auto-detects installed GTK/icon/font packages with clean dark fallbacks,
//! and writes a flat dark `xfwm4` window border theme (replacing XFCE's dated
//! `Default` beveled titlebars) plus GTK3 panel CSS and a dark SVG wallpaper.

use std::io;
use std::path::Path;

pub(crate) const WALLPAPER_SVG: &str = include_str!("cloud_desktop_session/wallpaper.svg");
pub(crate) const GTK_CSS: &str = include_str!("cloud_desktop_session/gtk.css");

pub(crate) struct ThemeChoices {
    pub(crate) gtk_theme: String,
    pub(crate) icon_theme: String,
    pub(crate) ui_font: String,
    pub(crate) title_font: String,
    pub(crate) mono_font: String,
}

impl ThemeChoices {
    /// Pick the best modern dark theme, icons and fonts available on this Linux host,
    /// falling back to themes/fonts guaranteed on minimal Debian/Ubuntu XFCE images.
    pub(crate) fn detect() -> Self {
        Self::detect_in(
            Path::new("/usr/share/themes"),
            Path::new("/usr/share/icons"),
            Path::new("/usr/share/fonts"),
        )
    }

    pub(crate) fn detect_in(themes_dir: &Path, icons_dir: &Path, fonts_dir: &Path) -> Self {
        let gtk_theme = first_dir(
            themes_dir,
            &["Yaru-dark", "Arc-Dark", "Orchis-Dark", "Adwaita-dark"],
        )
        .unwrap_or("Adwaita-dark")
        .to_owned();

        let icon_theme = first_dir(
            icons_dir,
            &[
                "Papirus-Dark",
                "Yaru",
                "elementary-xfce-dark",
                "elementary-xfce",
                "Adwaita",
            ],
        )
        .unwrap_or("Adwaita")
        .to_owned();

        let font_entries = collect_font_entries(fonts_dir);
        let ui_family = select_font(
            &font_entries,
            &[
                ("Inter", &["inter"]),
                ("Ubuntu", &["ubuntu"]),
                ("Noto Sans", &["noto"]),
                ("DejaVu Sans", &["dejavu"]),
            ],
            "Sans",
        );
        let mono_family = select_font(
            &font_entries,
            &[
                ("JetBrains Mono", &["jetbrains"]),
                ("Ubuntu Mono", &["ubuntu", "mono"]),
                ("DejaVu Sans Mono", &["dejavu", "mono"]),
            ],
            "Monospace",
        );

        Self {
            gtk_theme,
            icon_theme,
            ui_font: format!("{ui_family} 10"),
            title_font: format!("{ui_family} Bold 9"),
            mono_font: format!("{mono_family} 10"),
        }
    }
}

fn first_dir<'a>(root: &Path, candidates: &[&'a str]) -> Option<&'a str> {
    candidates
        .iter()
        .copied()
        .find(|name| root.join(name).is_dir())
}

/// Collect lowercased directory and file names up to two levels under `fonts_dir`
/// (covering `/usr/share/fonts/{truetype,opentype}/<family>/<file>.ttf`).
fn collect_font_entries(fonts_dir: &Path) -> Vec<String> {
    let mut names = Vec::new();
    let Ok(entries) = std::fs::read_dir(fonts_dir) else {
        return names;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            names.push(name.to_ascii_lowercase());
        }
        if path.is_dir() {
            if let Ok(sub) = std::fs::read_dir(&path) {
                for sub_entry in sub.flatten() {
                    let sub_path = sub_entry.path();
                    if let Some(name) = sub_entry.file_name().to_str() {
                        names.push(name.to_ascii_lowercase());
                    }
                    if sub_path.is_dir() {
                        if let Ok(files) = std::fs::read_dir(&sub_path) {
                            for file in files.flatten() {
                                if let Some(name) = file.file_name().to_str() {
                                    names.push(name.to_ascii_lowercase());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    names
}

fn entry_matches_tokens(entry: &str, required_tokens: &[&str]) -> bool {
    let tokens: Vec<&str> = entry
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect();
    required_tokens.iter().all(|needle| {
        tokens.iter().any(|token| {
            *token == *needle
                || token.starts_with(needle) && token.len() > needle.len() && needle.len() >= 6
        })
    })
}

fn select_font<'a>(
    entries: &[String],
    candidates: &[(&'a str, &[&str])],
    fallback: &'a str,
) -> &'a str {
    for &(family, required_tokens) in candidates {
        if entries
            .iter()
            .any(|entry| entry_matches_tokens(entry, required_tokens))
        {
            return family;
        }
    }
    fallback
}

/// Write a flat modern dark `xfwm4` window border theme (`TerminalX`) into
/// `$HOME/.themes/TerminalX/xfwm4/` so window titlebars and borders are crisp
/// and dark without requiring extra system theme packages.
pub(crate) fn write_xfwm4_theme(home: &Path) -> io::Result<()> {
    let dir = home.join(".themes/TerminalX/xfwm4");
    std::fs::create_dir_all(&dir)?;

    let themerc = "\
active_text_color=#e6e9f2
inactive_text_color=#7c8499
active_text_shadow_color=#181b24
inactive_text_shadow_color=#12151c
active_color_1=#181b24
active_color_2=#181b24
inactive_color_1=#12151c
inactive_color_2=#12151c
active_border_color=#2b3140
inactive_border_color=#1f232e
active_hilight_1=#2b3140
inactive_hilight_1=#1f232e
active_shadow_1=#12151c
inactive_shadow_1=#0d0f14
button_layout=O|HMC
button_offset=6
button_spacing=4
full_width_title=true
title_alignment=left
title_horizontal_offset=8
title_vertical_offset_active=0
title_vertical_offset_inactive=0
show_app_icon=true
maximized_offset=0
shadow_delta_height=0
shadow_delta_width=0
shadow_delta_x=0
shadow_delta_y=0
shadow_opacity=0
";
    std::fs::write(dir.join("themerc"), themerc)?;

    // 1x28 flat titlebars (1px subtle top border + 27px solid dark surface).
    let active_title = solid_title_xpm("#2b3140", "#181b24", 1, 28);
    let inactive_title = solid_title_xpm("#1f232e", "#12151c", 1, 28);
    for i in 1..=5 {
        std::fs::write(dir.join(format!("title-{i}-active.xpm")), &active_title)?;
        std::fs::write(dir.join(format!("title-{i}-inactive.xpm")), &inactive_title)?;
    }

    // 4x28 top corners with 1px outer border.
    let active_tl = corner_top_xpm("#2b3140", "#181b24", true);
    let inactive_tl = corner_top_xpm("#1f232e", "#12151c", true);
    let active_tr = corner_top_xpm("#2b3140", "#181b24", false);
    let inactive_tr = corner_top_xpm("#1f232e", "#12151c", false);
    std::fs::write(dir.join("top-left-active.xpm"), active_tl)?;
    std::fs::write(dir.join("top-left-inactive.xpm"), inactive_tl)?;
    std::fs::write(dir.join("top-right-active.xpm"), active_tr)?;
    std::fs::write(dir.join("top-right-inactive.xpm"), inactive_tr)?;

    // Thin 2px flat borders (modern, unobtrusive, easy to grab).
    let active_v = solid_xpm("#2b3140", 2, 1);
    let inactive_v = solid_xpm("#1f232e", 2, 1);
    let active_h = solid_xpm("#2b3140", 1, 2);
    let inactive_h = solid_xpm("#1f232e", 1, 2);
    let active_c = solid_xpm("#2b3140", 2, 2);
    let inactive_c = solid_xpm("#1f232e", 2, 2);
    for name in ["left-active.xpm", "right-active.xpm"] {
        std::fs::write(dir.join(name), &active_v)?;
    }
    for name in ["left-inactive.xpm", "right-inactive.xpm"] {
        std::fs::write(dir.join(name), &inactive_v)?;
    }
    std::fs::write(dir.join("bottom-active.xpm"), &active_h)?;
    std::fs::write(dir.join("bottom-inactive.xpm"), &inactive_h)?;
    for name in ["bottom-left-active.xpm", "bottom-right-active.xpm"] {
        std::fs::write(dir.join(name), &active_c)?;
    }
    for name in ["bottom-left-inactive.xpm", "bottom-right-inactive.xpm"] {
        std::fs::write(dir.join(name), &inactive_c)?;
    }

    // Crisp 22x28 flat window control buttons (close, maximize, minimize, menu).
    for (prefix, glyph) in [
        ("close", Glyph::Close),
        ("maximize", Glyph::Maximize),
        ("maximize-toggled", Glyph::Unmaximize),
        ("hide", Glyph::Minimize),
        ("menu", Glyph::Menu),
    ] {
        let hover_bg = if prefix == "close" { "#dc2626" } else { "#272e3f" };
        let press_bg = if prefix == "close" { "#b91c1c" } else { "#333d54" };
        let hover_fg = "#ffffff";
        std::fs::write(
            dir.join(format!("{prefix}-active.xpm")),
            button_xpm("#2b3140", "#181b24", "#181b24", "#9aa3b8", glyph),
        )?;
        std::fs::write(
            dir.join(format!("{prefix}-inactive.xpm")),
            button_xpm("#1f232e", "#12151c", "#12151c", "#596073", glyph),
        )?;
        std::fs::write(
            dir.join(format!("{prefix}-prelight.xpm")),
            button_xpm("#2b3140", "#181b24", hover_bg, hover_fg, glyph),
        )?;
        std::fs::write(
            dir.join(format!("{prefix}-pressed.xpm")),
            button_xpm("#2b3140", "#181b24", press_bg, hover_fg, glyph),
        )?;
    }

    Ok(())
}

#[derive(Clone, Copy)]
enum Glyph {
    Close,
    Maximize,
    Unmaximize,
    Minimize,
    Menu,
}

fn solid_xpm(color: &str, width: usize, height: usize) -> String {
    let mut out = format!("/* XPM */\nstatic char *x[] = {{\n\"{width} {height} 1 1\",\n\"a c {color}\",\n");
    let row = "a".repeat(width);
    for r in 0..height {
        out.push('"');
        out.push_str(&row);
        out.push('"');
        if r + 1 < height {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("};\n");
    out
}

fn solid_title_xpm(border: &str, fill: &str, width: usize, height: usize) -> String {
    let mut out = format!(
        "/* XPM */\nstatic char *x[] = {{\n\"{width} {height} 2 1\",\n\"b c {border}\",\n\"f c {fill}\",\n"
    );
    let top = "b".repeat(width);
    let body = "f".repeat(width);
    for r in 0..height {
        out.push('"');
        out.push_str(if r == 0 { &top } else { &body });
        out.push('"');
        if r + 1 < height {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("};\n");
    out
}

fn corner_top_xpm(border: &str, fill: &str, left: bool) -> String {
    let width = 4;
    let height = 28;
    let mut out = format!(
        "/* XPM */\nstatic char *x[] = {{\n\"{width} {height} 2 1\",\n\"b c {border}\",\n\"f c {fill}\",\n"
    );
    let body = if left { "bfff" } else { "fffb" };
    for r in 0..height {
        out.push('"');
        out.push_str(if r == 0 { "bbbb" } else { body });
        out.push('"');
        if r + 1 < height {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("};\n");
    out
}

fn button_xpm(border: &str, bar: &str, pill: &str, fg: &str, glyph: Glyph) -> String {
    const W: usize = 22;
    const H: usize = 28;
    let mut grid = [[b'a'; W]; H];
    // Top 1px border
    grid[0].fill(b'b');
    // Rounded 18x18 pill centered at rows 5..23, cols 2..20
    for (y, row) in grid.iter_mut().enumerate().take(23).skip(5) {
        let (start, end) = if y == 5 || y == 22 { (3, 19) } else { (2, 20) };
        row[start..end].fill(b'p');
    }
    // Draw crisp 1px glyph centered around (10..11, 13..14)
    let mut px = |x: usize, y: usize| {
        if x < W && y < H {
            grid[y][x] = b'g';
        }
    };
    match glyph {
        Glyph::Close => {
            for d in 0..8 {
                px(7 + d, 10 + d);
                px(14 - d, 10 + d);
            }
        }
        Glyph::Maximize => {
            for x in 7..=14 {
                px(x, 10);
                px(x, 17);
            }
            for y in 10..=17 {
                px(7, y);
                px(14, y);
            }
        }
        Glyph::Unmaximize => {
            for x in 9..=15 {
                px(x, 10);
            }
            for y in 10..=15 {
                px(15, y);
            }
            for x in 7..=13 {
                px(x, 12);
                px(x, 17);
            }
            for y in 12..=17 {
                px(7, y);
                px(13, y);
            }
        }
        Glyph::Minimize => {
            for x in 7..=14 {
                px(x, 16);
            }
        }
        Glyph::Menu => {
            for &y in &[11, 14, 17] {
                for x in 7..=14 {
                    px(x, y);
                }
            }
        }
    }

    let mut out = format!(
        "/* XPM */\nstatic char *x[] = {{\n\"{W} {H} 4 1\",\n\"b c {border}\",\n\"a c {bar}\",\n\"p c {pill}\",\n\"g c {fg}\",\n"
    );
    for (r, row) in grid.iter().enumerate() {
        out.push('"');
        out.push_str(std::str::from_utf8(row).expect("ascii xpm"));
        out.push('"');
        if r + 1 < H {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("};\n");
    out
}

/// Write `$HOME/.config/gtk-3.0/settings.ini` and `gtk.css` so all GTK3
/// applications and the XFCE panel render with a crisp modern dark theme.
pub(crate) fn write_gtk3_config(home: &Path, theme: &ThemeChoices) -> io::Result<()> {
    let dir = home.join(".config/gtk-3.0");
    std::fs::create_dir_all(&dir)?;
    let settings = format!(
        "[Settings]\n\
         gtk-application-prefer-dark-theme=1\n\
         gtk-theme-name={}\n\
         gtk-icon-theme-name={}\n\
         gtk-font-name={}\n\
         gtk-cursor-theme-size=24\n\
         gtk-xft-antialias=1\n\
         gtk-xft-hinting=1\n\
         gtk-xft-hintstyle=hintslight\n\
         gtk-xft-rgba=rgb\n\
         gtk-enable-event-sounds=0\n\
         gtk-enable-input-feedback-sounds=0\n",
        theme.gtk_theme, theme.icon_theme, theme.ui_font,
    );
    std::fs::write(dir.join("settings.ini"), settings)?;
    std::fs::write(dir.join("gtk.css"), GTK_CSS)?;
    Ok(())
}

fn xml_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Render an xfconf XML template with detected theme, font and wallpaper paths.
pub(crate) fn render_template(template: &str, theme: &ThemeChoices, wallpaper: &str) -> String {
    template
        .replace("{GTK_THEME}", &xml_escape(&theme.gtk_theme))
        .replace("{ICON_THEME}", &xml_escape(&theme.icon_theme))
        .replace("{UI_FONT}", &xml_escape(&theme.ui_font))
        .replace("{TITLE_FONT}", &xml_escape(&theme.title_font))
        .replace("{MONO_FONT}", &xml_escape(&theme.mono_font))
        .replace("{WALLPAPER}", &xml_escape(wallpaper))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_modern_dark_themes_and_falls_back_cleanly() {
        let root = tempfile::tempdir().unwrap();
        let themes = root.path().join("themes");
        let icons = root.path().join("icons");
        let fonts = root.path().join("fonts");
        std::fs::create_dir_all(&themes).unwrap();
        std::fs::create_dir_all(&icons).unwrap();
        std::fs::create_dir_all(&fonts).unwrap();

        let fallback = ThemeChoices::detect_in(&themes, &icons, &fonts);
        assert_eq!(fallback.gtk_theme, "Adwaita-dark");
        assert_eq!(fallback.icon_theme, "Adwaita");
        assert_eq!(fallback.ui_font, "Sans 10");
        assert_eq!(fallback.mono_font, "Monospace 10");

        std::fs::create_dir_all(themes.join("Yaru-dark")).unwrap();
        std::fs::create_dir_all(icons.join("Papirus-Dark")).unwrap();
        // Unrelated directory containing "inter" as a substring must not match Inter,
        // and a proportional Ubuntu dir alone must not select Ubuntu Mono.
        std::fs::create_dir_all(fonts.join("truetype/printer")).unwrap();
        std::fs::create_dir_all(fonts.join("truetype/ubuntu")).unwrap();
        let partial = ThemeChoices::detect_in(&themes, &icons, &fonts);
        assert_eq!(partial.ui_font, "Ubuntu 10");
        assert_eq!(partial.mono_font, "Monospace 10");

        std::fs::create_dir_all(fonts.join("truetype/inter")).unwrap();
        std::fs::create_dir_all(fonts.join("truetype/jetbrains-mono")).unwrap();

        let detected = ThemeChoices::detect_in(&themes, &icons, &fonts);
        assert_eq!(detected.gtk_theme, "Yaru-dark");
        assert_eq!(detected.icon_theme, "Papirus-Dark");
        assert_eq!(detected.ui_font, "Inter 10");
        assert_eq!(detected.mono_font, "JetBrains Mono 10");
    }

    #[test]
    fn writes_complete_flat_dark_xfwm4_theme() {
        let home = tempfile::tempdir().unwrap();
        write_xfwm4_theme(home.path()).unwrap();
        let dir = home.path().join(".themes/TerminalX/xfwm4");
        assert!(dir.join("themerc").is_file());
        assert!(dir.join("title-1-active.xpm").is_file());
        assert!(dir.join("close-prelight.xpm").is_file());
        assert!(dir.join("bottom-active.xpm").is_file());
    }
}
