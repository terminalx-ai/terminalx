//! Per-workspace environment recipes (`terminalx.yaml`), `exe.dev` SSH-native
//! persistent VM templates, strict `*.exe.xyz` preview URL validation, and
//! local `vm recipe doctor` / `vm recipe scaffold` diagnostics.
//!
//! Strictly a thin wrapper: users own their `exe.dev` account, SSH keys, and
//! billing. TerminalX never stores, hardcodes, or manages `exe.dev` credentials
//! or billing state.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use url::Url;

/// Canonical config filename at the root of a repository.
pub const TERMINALX_YAML_FILE: &str = "terminalx.yaml";

/// Provider identifier for `exe.dev` SSH-native persistent VMs.
pub const PROVIDER_EXE_DEV: &str = "exe.dev";

/// Default control-plane SSH host for `exe.dev`.
pub const DEFAULT_EXE_DEV_SSH_HOST: &str = "exe.dev";

/// Default preview URL template for `exe.dev` VMs (HTTPS on 443).
pub const DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE: &str = "https://{vm}.exe.xyz";

/// Default port-aware preview URL template for `exe.dev` VMs.
pub const DEFAULT_EXE_DEV_PORT_PREVIEW_URL_TEMPLATE: &str = "https://{vm}.exe.xyz:{port}";

/// Allowed preview URL domain suffix for `exe.dev` VMs.
pub const EXE_DEV_PREVIEW_DOMAIN_SUFFIX: &str = ".exe.xyz";

/// Default recipe identifier created by `terminalx vm recipe scaffold exe.dev`.
pub const DEFAULT_EXE_DEV_RECIPE_ID: &str = "exe-dev";

/// Top-level `terminalx.yaml` document (extensible; unknown top-level keys are
/// ignored so repositories can co-locate future config sections).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalxYaml {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u32>,
    #[serde(default, alias = "environment_recipes")]
    pub environment_recipes: BTreeMap<String, EnvironmentRecipe>,
}

/// Lifecycle hook script paths (relative to the repository root) for an
/// environment recipe.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecipeLifecycleScripts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destroy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
}

impl RecipeLifecycleScripts {
    pub fn entries(&self) -> [(&'static str, Option<&str>); 5] {
        [
            ("create", self.create.as_deref()),
            ("resume", self.resume.as_deref()),
            ("suspend", self.suspend.as_deref()),
            ("destroy", self.destroy.as_deref()),
            ("setup", self.setup.as_deref()),
        ]
    }

    pub fn is_empty(&self) -> bool {
        self.entries().iter().all(|(_, v)| v.is_none())
    }
}

/// Per-workspace environment recipe declared under `environmentRecipes.<id>` in
/// `terminalx.yaml`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentRecipe {
    /// Provider name (e.g. `"exe.dev"` or a custom provider identifier).
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Control-plane or target SSH host (defaults to `"exe.dev"` for `exe.dev`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_host: Option<String>,
    /// Optional OpenSSH `~/.ssh/config` host alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_alias: Option<String>,
    /// Optional SSH username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_user: Option<String>,
    /// Base VM image name (e.g. `"ubuntu-24.04"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_image: Option<String>,
    /// Optional reusable base snapshot identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_snapshot: Option<String>,
    /// Optional prefix when naming per-workspace VMs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm_name_prefix: Option<String>,
    /// Remote daemon / tunnel port (defaults to `terminalx-serve` port when unset).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_port: Option<u16>,
    /// Preview URL template. For `exe.dev`, defaults to `https://{vm}.exe.xyz`
    /// (and port-aware `https://{vm}.exe.xyz:{port}`) and is strictly restricted
    /// to `https://*.exe.xyz`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_url_template: Option<String>,
    /// Lifecycle hook scripts relative to the repository root.
    #[serde(default)]
    pub lifecycle: RecipeLifecycleScripts,
    /// Non-secret environment variables passed to lifecycle scripts.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Optional tags for filtering recipes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

impl EnvironmentRecipe {
    pub fn is_exe_dev(&self) -> bool {
        self.provider.trim().eq_ignore_ascii_case(PROVIDER_EXE_DEV)
    }

    pub fn effective_ssh_host(&self) -> Option<&str> {
        self.ssh_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.ssh_host
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| self.is_exe_dev().then_some(DEFAULT_EXE_DEV_SSH_HOST))
    }

    pub fn effective_preview_url_template(&self) -> Option<&str> {
        self.preview_url_template
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.is_exe_dev()
                    .then_some(DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE)
            })
    }
}

/// Severity of an individual `vm recipe doctor` check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DoctorCheckStatus {
    Pass,
    Warn,
    Fail,
    Skipped,
}

/// A single diagnostic check emitted by `vm recipe doctor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub id: String,
    pub status: DoctorCheckStatus,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// Structured result returned by [`doctor`] / `terminalx vm recipe doctor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub ok: bool,
    pub recipe_id: String,
    pub repo_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub provision_requested: bool,
    pub provision_executed: bool,
    pub checks: Vec<DoctorCheck>,
}

/// Result of scaffolding a recipe in a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldResult {
    pub provider: String,
    pub recipe_id: String,
    pub repo_path: String,
    pub yaml_path: String,
    pub yaml_created: bool,
    pub created_files: Vec<String>,
    pub existing_files: Vec<String>,
    pub next_steps: Vec<String>,
}

/// Parse `terminalx.yaml` from YAML text.
pub fn parse_terminalx_yaml(raw: &str) -> Result<TerminalxYaml, String> {
    if raw.trim().is_empty() {
        return Ok(TerminalxYaml::default());
    }
    serde_yaml::from_str::<TerminalxYaml>(raw)
        .map_err(|err| format!("Invalid terminalx.yaml: {err}"))
}

/// Load and parse `<repo_path>/terminalx.yaml`.
pub fn load_terminalx_yaml(repo_path: &Path) -> Result<TerminalxYaml, String> {
    let yaml_path = repo_path.join(TERMINALX_YAML_FILE);
    let raw = fs::read_to_string(&yaml_path)
        .map_err(|err| format!("Could not read {}: {err}", yaml_path.display()))?;
    parse_terminalx_yaml(&raw)
}

/// Validate a recipe identifier (`[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`).
pub fn validate_recipe_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("Recipe ID must not be empty.".into());
    }
    if trimmed.len() > 64 {
        return Err("Recipe ID must be at most 64 characters.".into());
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(format!(
            "Recipe ID '{trimmed}' must start with an ASCII letter or digit."
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!(
            "Recipe ID '{trimmed}' may only contain ASCII letters, digits, '-', '_', and '.'."
        ));
    }
    if trimmed.contains("..") {
        return Err(format!("Recipe ID '{trimmed}' must not contain '..'."));
    }
    Ok(())
}

/// Validate a VM name as a strict DNS label (`[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`).
pub fn validate_vm_name(vm_name: &str) -> Result<(), String> {
    if vm_name.is_empty() || vm_name.len() > 63 {
        return Err("VM name must be 1..=63 characters.".into());
    }
    let bytes = vm_name.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(format!(
            "VM name '{vm_name}' must start with a lowercase ASCII letter or digit."
        ));
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return Err(format!(
            "VM name '{vm_name}' must end with a lowercase ASCII letter or digit."
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err(format!(
            "VM name '{vm_name}' may only contain lowercase ASCII letters, digits, and '-'."
        ));
    }
    Ok(())
}

/// Normalize an arbitrary workspace name or ID into a valid `exe.dev` DNS label.
pub fn normalize_vm_name(raw: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 63 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    validate_vm_name(&trimmed)?;
    Ok(trimmed)
}

/// Validate placeholders in a preview URL template: only `{vm}` and `{port}`
/// are permitted, with no unbalanced braces.
fn validate_template_placeholders(template: &str) -> Result<(bool, bool), String> {
    let mut has_vm = false;
    let mut has_port = false;
    let bytes = template.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                let Some(rel_end) = template[i + 1..].find('}') else {
                    return Err("previewUrlTemplate has an unclosed '{' placeholder.".into());
                };
                let token = &template[i + 1..i + 1 + rel_end];
                match token {
                    "vm" => has_vm = true,
                    "port" => has_port = true,
                    other => {
                        return Err(format!(
                            "Unsupported placeholder '{{{other}}}' in previewUrlTemplate (only {{vm}} and {{port}} are allowed)."
                        ));
                    }
                }
                i += rel_end + 2;
            }
            b'}' => {
                return Err("previewUrlTemplate has an unmatched '}'.".into());
            }
            _ => i += 1,
        }
    }
    Ok((has_vm, has_port))
}

/// Validate a `previewUrlTemplate` string for a given provider.
///
/// For `exe.dev`, enforces:
/// - `https://` scheme
/// - `{vm}` placeholder present
/// - no credentials/userinfo, no query, no fragment
/// - host strictly matches `*.exe.xyz` (never bare `exe.xyz` or another domain)
pub fn validate_preview_url_template(provider: &str, template: &str) -> Result<(), String> {
    let trimmed = template.trim();
    if trimmed.is_empty() {
        return Err("previewUrlTemplate must not be empty.".into());
    }
    if trimmed.contains(char::is_whitespace) || trimmed.contains('\0') {
        return Err("previewUrlTemplate must not contain whitespace or NUL bytes.".into());
    }

    let (has_vm, _has_port) = validate_template_placeholders(trimmed)?;
    let is_exe_dev = provider.trim().eq_ignore_ascii_case(PROVIDER_EXE_DEV);
    if is_exe_dev && !has_vm {
        return Err(
            "exe.dev previewUrlTemplate must include the {vm} placeholder (e.g. https://{vm}.exe.xyz)."
                .into(),
        );
    }

    let sample = trimmed.replace("{vm}", "sample-vm").replace("{port}", "3000");
    let parsed = Url::parse(&sample)
        .map_err(|err| format!("previewUrlTemplate is not a valid URL: {err}"))?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("previewUrlTemplate must not include URL credentials.".into());
    }

    let scheme = parsed.scheme();
    if is_exe_dev {
        if scheme != "https" {
            return Err(format!(
                "exe.dev previewUrlTemplate must use https:// (got '{scheme}://')."
            ));
        }
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err("exe.dev previewUrlTemplate must not include query or fragment components.".into());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "exe.dev previewUrlTemplate must specify a hostname.".to_string())?;
        validate_exe_xyz_host(host)?;
    } else if scheme != "https" && scheme != "http" {
        return Err(format!(
            "previewUrlTemplate must use https:// or http:// (got '{scheme}://')."
        ));
    }

    Ok(())
}

/// Strictly verify a host belongs to `*.exe.xyz` (at least one valid DNS label
/// before `.exe.xyz`).
pub fn validate_exe_xyz_host(host: &str) -> Result<(), String> {
    let lower = host.to_ascii_lowercase();
    let Some(prefix) = lower.strip_suffix(EXE_DEV_PREVIEW_DOMAIN_SUFFIX) else {
        return Err(format!(
            "exe.dev preview host '{host}' must end with '{EXE_DEV_PREVIEW_DOMAIN_SUFFIX}'."
        ));
    };
    if prefix.is_empty() {
        return Err(format!(
            "exe.dev preview host '{host}' must include a VM subdomain before '{EXE_DEV_PREVIEW_DOMAIN_SUFFIX}'."
        ));
    }
    for label in prefix.split('.') {
        validate_vm_name(label).map_err(|_| {
            format!("exe.dev preview host '{host}' contains invalid DNS label '{label}'.")
        })?;
    }
    Ok(())
}

/// Resolve a preview URL from an optional template, provider, VM name, and
/// optional target port.
///
/// For `exe.dev`:
/// - Defaults to `https://{vm}.exe.xyz` when `port` is `None` or `Some(443)`.
/// - Uses port-aware `https://{vm}.exe.xyz:{port}` when a non-443 port is given.
/// - Strictly validates the resolved URL stays on `https://*.exe.xyz`.
pub fn resolve_preview_url(
    template: Option<&str>,
    provider: &str,
    vm_name: &str,
    port: Option<u16>,
) -> Result<String, String> {
    validate_vm_name(vm_name)?;
    if let Some(p) = port {
        if p == 0 {
            return Err("Preview port must be between 1 and 65535.".into());
        }
    }

    let is_exe_dev = provider.trim().eq_ignore_ascii_case(PROVIDER_EXE_DEV);
    let raw_template = match template.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => {
            validate_preview_url_template(provider, t)?;
            t.to_string()
        }
        None if is_exe_dev => match port {
            Some(p) if p != 443 => DEFAULT_EXE_DEV_PORT_PREVIEW_URL_TEMPLATE.to_string(),
            _ => DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE.to_string(),
        },
        None => {
            return Err(format!(
                "Provider '{provider}' has no default previewUrlTemplate."
            ));
        }
    };

    let mut rendered = raw_template.replace("{vm}", vm_name);
    if rendered.contains("{port}") {
        match port {
            Some(p) if p != 443 => {
                rendered = rendered.replace("{port}", &p.to_string());
            }
            _ => {
                // Gracefully omit default/unset `:{port}` when rendering without a custom port.
                rendered = rendered
                    .replace(":{port}", "")
                    .replace("{port}", "443");
            }
        }
    } else if let Some(p) = port {
        if p != 443 {
            let mut url = Url::parse(&rendered)
                .map_err(|err| format!("Resolved preview URL is invalid: {err}"))?;
            url.set_port(Some(p))
                .map_err(|_| format!("Cannot attach port {p} to preview URL '{rendered}'."))?;
            rendered = url.as_str().trim_end_matches('/').to_string();
        }
    }

    let parsed = Url::parse(&rendered)
        .map_err(|err| format!("Resolved preview URL '{rendered}' is invalid: {err}"))?;
    if is_exe_dev {
        if parsed.scheme() != "https" {
            return Err("Resolved exe.dev preview URL must use https://.".into());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "Resolved exe.dev preview URL is missing host.".to_string())?;
        validate_exe_xyz_host(host)?;
    }

    Ok(rendered.trim_end_matches('/').to_string())
}

/// Validate a recipe definition structurally (independent of local filesystem or SSH).
pub fn validate_recipe(recipe_id: &str, recipe: &EnvironmentRecipe) -> Vec<String> {
    let mut errors = Vec::new();
    if let Err(err) = validate_recipe_id(recipe_id) {
        errors.push(err);
    }
    if recipe.provider.trim().is_empty() {
        errors.push("provider must not be empty.".into());
    }
    if let Some(port) = recipe.remote_port {
        if port == 0 {
            errors.push("remotePort must be between 1 and 65535.".into());
        }
    }
    if let Some(host) = recipe.effective_ssh_host() {
        if host.starts_with('-') || host.contains(char::is_whitespace) {
            errors.push(format!("Invalid sshHost/sshAlias '{host}'."));
        }
    }
    if let Some(template) = recipe.effective_preview_url_template() {
        if let Err(err) = validate_preview_url_template(&recipe.provider, template) {
            errors.push(err);
        }
    }
    // Reject obvious embedded secret env keys so users never commit credentials.
    for key in recipe.env.keys() {
        let upper = key.to_ascii_uppercase();
        if upper.contains("SECRET")
            || upper.contains("API_KEY")
            || upper.contains("TOKEN")
            || upper.contains("PASSWORD")
            || upper.contains("PRIVATE_KEY")
        {
            errors.push(format!(
                "env key '{key}' looks like a credential; keep credentials out of terminalx.yaml."
            ));
        }
    }
    errors
}

/// Built-in thin-wrapper `exe.dev` recipe definition.
pub fn builtin_exe_dev_recipe(recipe_id: &str) -> EnvironmentRecipe {
    let dir = format!(".terminalx/recipes/{recipe_id}");
    EnvironmentRecipe {
        provider: PROVIDER_EXE_DEV.into(),
        description: Some(
            "User-owned exe.dev SSH-native persistent VM (thin wrapper; bring your own SSH keys and exe.dev account)."
                .into(),
        ),
        ssh_host: Some(DEFAULT_EXE_DEV_SSH_HOST.into()),
        ssh_alias: None,
        ssh_user: None,
        base_image: Some("ubuntu-24.04".into()),
        base_snapshot: None,
        vm_name_prefix: Some(recipe_id.replace('_', "-")),
        remote_port: Some(crate::ssh_fleet::deploy::DEFAULT_REMOTE_SERVE_PORT),
        preview_url_template: Some(DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE.into()),
        lifecycle: RecipeLifecycleScripts {
            create: Some(format!("{dir}/create.sh")),
            resume: Some(format!("{dir}/resume.sh")),
            suspend: Some(format!("{dir}/suspend.sh")),
            destroy: Some(format!("{dir}/destroy.sh")),
            setup: Some(format!("{dir}/setup.sh")),
        },
        env: BTreeMap::new(),
        tags: vec!["ssh".into(), "persistent-vm".into(), "exe.dev".into()],
    }
}

fn exe_dev_script_templates(recipe_id: &str) -> [(&'static str, String); 5] {
    let header = format!(
        "#!/usr/bin/env bash\n\
set -euo pipefail\n\
# TerminalX thin-wrapper lifecycle hook for recipe '{recipe_id}' (provider: exe.dev).\n\
# You own your exe.dev account, SSH keys, and billing; this script simply invokes\n\
# your local OpenSSH client against the exe.dev SSH control plane.\n\
SSH_HOST=\"${{TERMINALX_SSH_HOST:-exe.dev}}\"\n"
    );

    let create = format!(
        "{header}\n\
VM_NAME=\"${{TERMINALX_VM_NAME:?set TERMINALX_VM_NAME to create a VM}}\"\n\
BASE_IMAGE=\"${{TERMINALX_BASE_IMAGE:-}}\"\n\
\n\
args=(new --name \"${{VM_NAME}}\")\n\
if [[ -n \"${{BASE_IMAGE}}\" ]]; then\n\
  args+=(--image \"${{BASE_IMAGE}}\")\n\
fi\n\
\n\
exec ssh -o BatchMode=yes -- \"${{SSH_HOST}}\" \"${{args[@]}}\"\n"
    );

    let resume = format!(
        "{header}\n\
VM_NAME=\"${{TERMINALX_VM_NAME:?set TERMINALX_VM_NAME to resume a VM}}\"\n\
# exe.dev VMs persist their filesystem across disconnects; verify SSH reachability.\n\
exec ssh -o BatchMode=yes -o ConnectTimeout=10 -- \"${{VM_NAME}}.exe.xyz\" true\n"
    );

    let suspend = format!(
        "{header}\n\
VM_NAME=\"${{TERMINALX_VM_NAME:-}}\"\n\
# Persistent exe.dev VMs keep disk state without teardown; nothing destructive runs here.\n\
echo \"exe.dev VM '${{VM_NAME}}' marked suspended (filesystem persisted).\"\n"
    );

    let destroy = format!(
        "{header}\n\
VM_NAME=\"${{TERMINALX_VM_NAME:?set TERMINALX_VM_NAME to destroy a VM}}\"\n\
exec ssh -o BatchMode=yes -- \"${{SSH_HOST}}\" rm \"${{VM_NAME}}\"\n"
    );

    let setup = format!(
        "{header}\n\
VM_NAME=\"${{TERMINALX_VM_NAME:?set TERMINALX_VM_NAME to run workspace setup}}\"\n\
# Customize this hook with repo-specific package/toolchain bootstrap commands.\n\
exec ssh -o BatchMode=yes -o ConnectTimeout=10 -- \"${{VM_NAME}}.exe.xyz\" 'uname -a'\n"
    );

    [
        ("create.sh", create),
        ("resume.sh", resume),
        ("suspend.sh", suspend),
        ("destroy.sh", destroy),
        ("setup.sh", setup),
    ]
}

/// Scaffold an `exe.dev` environment recipe into `<repo_path>/terminalx.yaml`
/// and executable thin-wrapper scripts under `.terminalx/recipes/<recipe_id>/`.
pub fn scaffold_exe_dev_recipe(
    repo_path: &Path,
    recipe_id: &str,
) -> Result<ScaffoldResult, String> {
    validate_recipe_id(recipe_id)?;
    if !repo_path.exists() {
        return Err(format!(
            "Repository path does not exist: {}",
            repo_path.display()
        ));
    }
    if !repo_path.is_dir() {
        return Err(format!(
            "Repository path is not a directory: {}",
            repo_path.display()
        ));
    }

    let yaml_path = repo_path.join(TERMINALX_YAML_FILE);
    let yaml_created = !yaml_path.exists();
    let mut config = if yaml_created {
        TerminalxYaml {
            schema_version: Some(1),
            environment_recipes: BTreeMap::new(),
        }
    } else {
        load_terminalx_yaml(repo_path)?
    };

    if config.environment_recipes.contains_key(recipe_id) {
        return Err(format!(
            "Recipe '{recipe_id}' already exists in {}. Choose a different --name or edit the file directly.",
            yaml_path.display()
        ));
    }

    let recipe = builtin_exe_dev_recipe(recipe_id);
    config
        .environment_recipes
        .insert(recipe_id.to_string(), recipe);

    let scripts_dir = repo_path
        .join(".terminalx")
        .join("recipes")
        .join(recipe_id);
    fs::create_dir_all(&scripts_dir)
        .map_err(|err| format!("Could not create {}: {err}", scripts_dir.display()))?;

    let mut created_files = Vec::new();
    let mut existing_files = Vec::new();

    for (filename, content) in exe_dev_script_templates(recipe_id) {
        let script_path = scripts_dir.join(filename);
        let rel = format!(".terminalx/recipes/{recipe_id}/{filename}");
        if script_path.exists() {
            existing_files.push(rel);
        } else {
            fs::write(&script_path, content.as_bytes())
                .map_err(|err| format!("Could not write {}: {err}", script_path.display()))?;
            set_executable(&script_path)?;
            created_files.push(rel);
        }
    }

    let yaml_body = serde_yaml::to_string(&config)
        .map_err(|err| format!("Failed to serialize terminalx.yaml: {err}"))?;
    let yaml_with_header = if yaml_created {
        format!(
            "# yaml-language-server: $schema=./schemas/terminalx-yaml.schema.json\n\
# Per-workspace environment recipes for TerminalX.\n\
# You own your provider account, SSH keys, and billing.\n\
{yaml_body}"
        )
    } else {
        yaml_body
    };
    fs::write(&yaml_path, yaml_with_header.as_bytes())
        .map_err(|err| format!("Could not write {}: {err}", yaml_path.display()))?;
    if yaml_created {
        created_files.insert(0, TERMINALX_YAML_FILE.into());
    }

    Ok(ScaffoldResult {
        provider: PROVIDER_EXE_DEV.into(),
        recipe_id: recipe_id.to_string(),
        repo_path: repo_path.to_string_lossy().into_owned(),
        yaml_path: yaml_path.to_string_lossy().into_owned(),
        yaml_created,
        created_files,
        existing_files,
        next_steps: vec![
            format!("Review {TERMINALX_YAML_FILE} and .terminalx/recipes/{recipe_id}/*.sh"),
            "Ensure your OpenSSH key is registered with your own exe.dev account (ssh exe.dev)".into(),
            format!("Run: terminalx vm recipe doctor {recipe_id}"),
        ],
    })
}

#[cfg(unix)]
fn set_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
        .map_err(|err| format!("Could not stat {}: {err}", path.display()))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms)
        .map_err(|err| format!("Could not chmod +x {}: {err}", path.display()))
}

#[cfg(not(unix))]
fn set_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// Resolve a lifecycle script path relative to `repo_path`, rejecting traversal
/// outside the repository (`..`), NUL bytes, and symlinks that escape `repo_path`.
fn resolve_repo_script_path(repo_path: &Path, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Script path must not be empty.".into());
    }
    if trimmed.contains('\0') {
        return Err("Script path contains NUL byte.".into());
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute() {
        return Err(format!(
            "Script path '{trimmed}' must be relative to the repository root."
        ));
    }
    for comp in rel.components() {
        if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err(format!(
                "Script path '{trimmed}' must not escape the repository root."
            ));
        }
    }
    let candidate = repo_path.join(rel);
    if let Ok(canonical_repo) = fs::canonicalize(repo_path) {
        if let Ok(canonical_candidate) = fs::canonicalize(&candidate) {
            if !canonical_candidate.starts_with(&canonical_repo) {
                return Err(format!(
                    "Script path '{trimmed}' resolves outside the repository root via symlink."
                ));
            }
            return Ok(canonical_candidate);
        }
        if let Some(parent) = candidate.parent() {
            if let Ok(canonical_parent) = fs::canonicalize(parent) {
                if !canonical_parent.starts_with(&canonical_repo) {
                    return Err(format!(
                        "Script path '{trimmed}' resolves outside the repository root via symlink."
                    ));
                }
            }
        }
    }
    Ok(candidate)
}

/// Environment overrides for deterministic testing of [`doctor_with_env`].
#[derive(Debug, Clone, Default)]
pub struct DoctorEnv {
    /// Override user home directory (used for `~/.ssh/config` and `~/.ssh/id_*`).
    pub home_dir: Option<PathBuf>,
    /// Override `ssh` binary lookup (`Some(Some(path))` = found, `Some(None)` = missing, `None` = probe `PATH`).
    pub ssh_binary_override: Option<Option<PathBuf>>,
}

/// Run `terminalx vm recipe doctor` against `<repo_path>/terminalx.yaml`.
///
/// Strictly non-provisioning by default: NEVER provisions a VM or runs remote
/// commands unless `provision` is explicitly `true`.
pub fn doctor(repo_path: &Path, recipe_id: &str, provision: bool) -> DoctorReport {
    doctor_with_env(repo_path, recipe_id, provision, &DoctorEnv::default())
}

/// Testable implementation of [`doctor`] accepting explicit home & ssh binary overrides.
pub fn doctor_with_env(
    repo_path: &Path,
    recipe_id: &str,
    provision: bool,
    env: &DoctorEnv,
) -> DoctorReport {
    let mut checks = Vec::new();
    let repo_display = repo_path.to_string_lossy().into_owned();
    let yaml_path = repo_path.join(TERMINALX_YAML_FILE);

    // 1. terminalx.yaml presence and schema parsing
    let parsed_yaml = if !yaml_path.exists() {
        checks.push(DoctorCheck {
            id: "terminalx_yaml".into(),
            status: DoctorCheckStatus::Fail,
            summary: format!("{TERMINALX_YAML_FILE} not found in {}", repo_path.display()),
            detail: Some(yaml_path.to_string_lossy().into_owned()),
            hint: Some(format!(
                "Run `terminalx vm recipe scaffold exe.dev --name {recipe_id}` to create {TERMINALX_YAML_FILE}."
            )),
        });
        None
    } else {
        match load_terminalx_yaml(repo_path) {
            Ok(doc) => {
                checks.push(DoctorCheck {
                    id: "terminalx_yaml".into(),
                    status: DoctorCheckStatus::Pass,
                    summary: format!(
                        "{TERMINALX_YAML_FILE} parsed ({} recipe{})",
                        doc.environment_recipes.len(),
                        if doc.environment_recipes.len() == 1 { "" } else { "s" }
                    ),
                    detail: Some(yaml_path.to_string_lossy().into_owned()),
                    hint: None,
                });
                Some(doc)
            }
            Err(err) => {
                checks.push(DoctorCheck {
                    id: "terminalx_yaml".into(),
                    status: DoctorCheckStatus::Fail,
                    summary: format!("Failed to parse {TERMINALX_YAML_FILE}"),
                    detail: Some(err),
                    hint: Some("Check YAML syntax against schemas/terminalx-yaml.schema.json.".into()),
                });
                None
            }
        }
    };

    // 2. Recipe lookup
    let recipe = parsed_yaml.as_ref().and_then(|doc| {
        if let Some(found) = doc.environment_recipes.get(recipe_id) {
            checks.push(DoctorCheck {
                id: "recipe_lookup".into(),
                status: DoctorCheckStatus::Pass,
                summary: format!("Found recipe '{recipe_id}' (provider: {})", found.provider),
                detail: found.description.clone(),
                hint: None,
            });
            Some(found.clone())
        } else {
            let available: Vec<&str> = doc
                .environment_recipes
                .keys()
                .map(String::as_str)
                .collect();
            let hint = if available.is_empty() {
                format!(
                    "No recipes defined in {TERMINALX_YAML_FILE}. Run `terminalx vm recipe scaffold exe.dev --name {recipe_id}`."
                )
            } else {
                format!("Available recipes: {}", available.join(", "))
            };
            checks.push(DoctorCheck {
                id: "recipe_lookup".into(),
                status: DoctorCheckStatus::Fail,
                summary: format!("Recipe '{recipe_id}' not found in {TERMINALX_YAML_FILE}"),
                detail: None,
                hint: Some(hint),
            });
            None
        }
    });

    let provider = recipe.as_ref().map(|r| r.provider.clone());

    // 3. Provider config & 4. previewUrlTemplate & 5. lifecycle scripts
    if let Some(ref rec) = recipe {
        let structural_errors = validate_recipe(recipe_id, rec);
        if structural_errors.is_empty() {
            checks.push(DoctorCheck {
                id: "provider_config".into(),
                status: DoctorCheckStatus::Pass,
                summary: format!(
                    "Provider '{}' configuration is valid (SSH host: {})",
                    rec.provider,
                    rec.effective_ssh_host().unwrap_or("none")
                ),
                detail: rec
                    .base_image
                    .as_deref()
                    .or(rec.base_snapshot.as_deref())
                    .map(|img| format!("base image/snapshot: {img}")),
                hint: None,
            });
        } else {
            checks.push(DoctorCheck {
                id: "provider_config".into(),
                status: DoctorCheckStatus::Fail,
                summary: "Recipe configuration has validation errors".into(),
                detail: Some(structural_errors.join("; ")),
                hint: Some("Fix the fields in terminalx.yaml and re-run doctor.".into()),
            });
        }

        // previewUrlTemplate check
        if let Some(template) = rec.effective_preview_url_template() {
            match validate_preview_url_template(&rec.provider, template)
                .and_then(|_| resolve_preview_url(Some(template), &rec.provider, "sample-vm", Some(3000)))
            {
                Ok(sample_port_url) => {
                    let sample_default = resolve_preview_url(Some(template), &rec.provider, "sample-vm", None)
                        .unwrap_or_else(|_| sample_port_url.clone());
                    checks.push(DoctorCheck {
                        id: "preview_url_template".into(),
                        status: DoctorCheckStatus::Pass,
                        summary: format!("previewUrlTemplate '{template}' is valid"),
                        detail: Some(format!("resolves to {sample_default} (port 3000 -> {sample_port_url})")),
                        hint: None,
                    });
                }
                Err(err) => {
                    checks.push(DoctorCheck {
                        id: "preview_url_template".into(),
                        status: DoctorCheckStatus::Fail,
                        summary: format!("Invalid previewUrlTemplate '{template}'"),
                        detail: Some(err),
                        hint: Some(format!(
                            "For exe.dev, use '{DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE}' or '{DEFAULT_EXE_DEV_PORT_PREVIEW_URL_TEMPLATE}'."
                        )),
                    });
                }
            }
        } else {
            checks.push(DoctorCheck {
                id: "preview_url_template".into(),
                status: DoctorCheckStatus::Warn,
                summary: "No previewUrlTemplate configured".into(),
                detail: None,
                hint: Some("Set previewUrlTemplate if workspaces expose HTTPS preview URLs.".into()),
            });
        }

        // Lifecycle scripts check
        if rec.lifecycle.is_empty() {
            checks.push(DoctorCheck {
                id: "lifecycle_scripts".into(),
                status: DoctorCheckStatus::Warn,
                summary: "No custom lifecycle scripts configured; built-in driver commands will be used".into(),
                detail: None,
                hint: Some(format!(
                    "Run `terminalx vm recipe scaffold exe.dev --name {recipe_id}` to generate customizable hooks."
                )),
            });
        } else {
            let mut script_issues = Vec::new();
            let mut checked_scripts = Vec::new();
            for (stage, raw_path) in rec.lifecycle.entries() {
                let Some(raw) = raw_path else { continue };
                match resolve_repo_script_path(repo_path, raw) {
                    Ok(full) => {
                        if !full.exists() {
                            script_issues.push(format!("{stage}: missing file '{raw}'"));
                        } else if !full.is_file() {
                            script_issues.push(format!("{stage}: '{raw}' is not a regular file"));
                        } else if !is_executable(&full) {
                            script_issues.push(format!(
                                "{stage}: '{raw}' is not executable (run `chmod +x {raw}`)"
                            ));
                        } else {
                            checked_scripts.push(format!("{stage}={raw}"));
                        }
                    }
                    Err(err) => script_issues.push(format!("{stage}: {err}")),
                }
            }
            if script_issues.is_empty() {
                checks.push(DoctorCheck {
                    id: "lifecycle_scripts".into(),
                    status: DoctorCheckStatus::Pass,
                    summary: format!("All {} lifecycle script(s) exist and are executable", checked_scripts.len()),
                    detail: Some(checked_scripts.join(", ")),
                    hint: None,
                });
            } else {
                checks.push(DoctorCheck {
                    id: "lifecycle_scripts".into(),
                    status: DoctorCheckStatus::Fail,
                    summary: format!("{} lifecycle script issue(s) detected", script_issues.len()),
                    detail: Some(script_issues.join("; ")),
                    hint: Some("Ensure every referenced lifecycle script exists inside the repository and has +x permissions.".into()),
                });
            }
        }
    }

    // 6. `ssh` binary availability
    let ssh_bin = match &env.ssh_binary_override {
        Some(overridden) => overridden.clone(),
        None => which::which("ssh").ok(),
    };
    if let Some(ref path) = ssh_bin {
        checks.push(DoctorCheck {
            id: "ssh_binary".into(),
            status: DoctorCheckStatus::Pass,
            summary: format!("OpenSSH client found at {}", path.display()),
            detail: None,
            hint: None,
        });
    } else {
        checks.push(DoctorCheck {
            id: "ssh_binary".into(),
            status: DoctorCheckStatus::Fail,
            summary: "OpenSSH `ssh` binary not found on PATH".into(),
            detail: None,
            hint: Some("Install OpenSSH client and ensure `ssh` is available on PATH.".into()),
        });
    }

    // 7. `~/.ssh/config` & 8. SSH keys presence (never reads private key contents!)
    let home = env.home_dir.clone().or_else(dirs::home_dir);
    let target_host = recipe
        .as_ref()
        .and_then(|r| r.effective_ssh_host())
        .unwrap_or(DEFAULT_EXE_DEV_SSH_HOST);
    let mut configured_identities: Vec<PathBuf> = Vec::new();

    if let Some(ref home_dir) = home {
        let ssh_dir = home_dir.join(".ssh");
        let ssh_config_path = ssh_dir.join("config");
        if ssh_config_path.is_file() {
            match crate::ssh_fleet::ssh_config::discover_hosts_from_file(&ssh_config_path, home_dir) {
                Ok(hosts) => {
                    if let Some(matched) = hosts.iter().find(|h| {
                        h.alias.eq_ignore_ascii_case(target_host)
                            || h.host_name.eq_ignore_ascii_case(target_host)
                    }) {
                        for id_file in &matched.identity_files {
                            configured_identities.push(PathBuf::from(id_file));
                        }
                        checks.push(DoctorCheck {
                            id: "ssh_config".into(),
                            status: DoctorCheckStatus::Pass,
                            summary: format!(
                                "~/.ssh/config defines host '{}' -> {}",
                                matched.alias, matched.host_name
                            ),
                            detail: Some(ssh_config_path.to_string_lossy().into_owned()),
                            hint: None,
                        });
                    } else {
                        checks.push(DoctorCheck {
                            id: "ssh_config".into(),
                            status: DoctorCheckStatus::Pass,
                            summary: format!(
                                "~/.ssh/config exists ({} host alias(es)); '{target_host}' will use default OpenSSH settings",
                                hosts.len()
                            ),
                            detail: Some(ssh_config_path.to_string_lossy().into_owned()),
                            hint: Some(format!(
                                "Optional: add a `Host {target_host}` block in ~/.ssh/config to pin an IdentityFile."
                            )),
                        });
                    }
                }
                Err(err) => {
                    checks.push(DoctorCheck {
                        id: "ssh_config".into(),
                        status: DoctorCheckStatus::Warn,
                        summary: "Could not parse ~/.ssh/config".into(),
                        detail: Some(err),
                        hint: Some("Check ~/.ssh/config permissions and syntax.".into()),
                    });
                }
            }
        } else {
            checks.push(DoctorCheck {
                id: "ssh_config".into(),
                status: DoctorCheckStatus::Warn,
                summary: "~/.ssh/config not found; OpenSSH will use default settings".into(),
                detail: Some(ssh_config_path.to_string_lossy().into_owned()),
                hint: Some(format!(
                    "Create ~/.ssh/config if you want a custom IdentityFile or options for {target_host}."
                )),
            });
        }

        // Check for presence of SSH keys without reading secret contents
        let mut found_keys: Vec<String> = Vec::new();
        for id_path in &configured_identities {
            if id_path.is_file() {
                found_keys.push(id_path.to_string_lossy().into_owned());
            }
        }
        for standard in ["id_ed25519", "id_ecdsa", "id_rsa", "id_ed25519_sk"] {
            let key_path = ssh_dir.join(standard);
            if key_path.is_file() {
                let display = key_path.to_string_lossy().into_owned();
                if !found_keys.contains(&display) {
                    found_keys.push(display);
                }
            }
        }

        if !found_keys.is_empty() {
            checks.push(DoctorCheck {
                id: "ssh_keys".into(),
                status: DoctorCheckStatus::Pass,
                summary: format!("Found {} local SSH key file(s)", found_keys.len()),
                detail: Some(found_keys.join(", ")),
                hint: None,
            });
        } else {
            checks.push(DoctorCheck {
                id: "ssh_keys".into(),
                status: DoctorCheckStatus::Fail,
                summary: "No SSH private key found in ~/.ssh".into(),
                detail: Some(ssh_dir.to_string_lossy().into_owned()),
                hint: Some(
                    "Generate a key with `ssh-keygen -t ed25519` and add the public key to your exe.dev account."
                        .into(),
                ),
            });
        }
    } else {
        checks.push(DoctorCheck {
            id: "ssh_config".into(),
            status: DoctorCheckStatus::Warn,
            summary: "Could not locate home directory to inspect ~/.ssh/config".into(),
            detail: None,
            hint: None,
        });
        checks.push(DoctorCheck {
            id: "ssh_keys".into(),
            status: DoctorCheckStatus::Fail,
            summary: "Could not locate home directory to inspect SSH keys".into(),
            detail: None,
            hint: None,
        });
    }

    // 9. Optional live provision/connectivity probe — NEVER runs unless `--provision` is set
    let prereqs_ok = !checks.iter().any(|c| c.status == DoctorCheckStatus::Fail);
    let mut provision_executed = false;
    if !provision {
        checks.push(DoctorCheck {
            id: "provision".into(),
            status: DoctorCheckStatus::Skipped,
            summary: "Skipped live provisioning (dry-run only; no remote VMs created and no cost incurred)".into(),
            detail: None,
            hint: Some(format!(
                "Pass --provision to run a live SSH probe for recipe '{recipe_id}'."
            )),
        });
    } else if !prereqs_ok {
        checks.push(DoctorCheck {
            id: "provision".into(),
            status: DoctorCheckStatus::Skipped,
            summary: "Skipped --provision because earlier diagnostic checks failed".into(),
            detail: None,
            hint: Some("Fix failing checks above before running with --provision.".into()),
        });
    } else if let (Some(ssh_path), Some(rec)) = (ssh_bin.as_ref(), recipe.as_ref()) {
        provision_executed = true;
        let host = rec.effective_ssh_host().unwrap_or(DEFAULT_EXE_DEV_SSH_HOST);
        let probe_args: Vec<&str> = if rec.is_exe_dev() {
            vec!["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", host, "ls"]
        } else {
            vec!["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", host, "true"]
        };
        match Command::new(ssh_path).args(&probe_args).output() {
            Ok(out) if out.status.success() => {
                checks.push(DoctorCheck {
                    id: "provision".into(),
                    status: DoctorCheckStatus::Pass,
                    summary: format!("Live SSH probe to '{host}' succeeded"),
                    detail: Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
                        .filter(|s| !s.is_empty()),
                    hint: None,
                });
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                checks.push(DoctorCheck {
                    id: "provision".into(),
                    status: DoctorCheckStatus::Fail,
                    summary: format!(
                        "Live SSH probe to '{host}' exited with {}",
                        out.status
                    ),
                    detail: (!stderr.is_empty()).then_some(stderr),
                    hint: Some(format!(
                        "Verify your SSH key is registered with {host} by running `ssh {host}` directly."
                    )),
                });
            }
            Err(err) => {
                checks.push(DoctorCheck {
                    id: "provision".into(),
                    status: DoctorCheckStatus::Fail,
                    summary: format!("Failed to execute SSH probe to '{host}'"),
                    detail: Some(err.to_string()),
                    hint: None,
                });
            }
        }
    }

    let ok = !checks.iter().any(|c| c.status == DoctorCheckStatus::Fail);

    DoctorReport {
        ok,
        recipe_id: recipe_id.to_string(),
        repo_path: repo_display,
        provider,
        provision_requested: provision,
        provision_executed,
        checks,
    }
}

/// Render a human-readable summary of a [`DoctorReport`].
pub fn format_doctor_report(report: &DoctorReport) -> String {
    let mut lines = Vec::new();
    let header_status = if report.ok { "PASS" } else { "FAIL" };
    lines.push(format!(
        "Recipe doctor [{header_status}] · recipe={} · repo={}",
        report.recipe_id, report.repo_path
    ));
    for check in &report.checks {
        let tag = match check.status {
            DoctorCheckStatus::Pass => "PASS",
            DoctorCheckStatus::Warn => "WARN",
            DoctorCheckStatus::Fail => "FAIL",
            DoctorCheckStatus::Skipped => "SKIP",
        };
        lines.push(format!("  [{tag}] {}: {}", check.id, check.summary));
        if let Some(detail) = &check.detail {
            lines.push(format!("         detail: {detail}"));
        }
        if let Some(hint) = &check.hint {
            if check.status != DoctorCheckStatus::Pass {
                lines.push(format!("         hint: {hint}"));
            }
        }
    }
    lines.join("\n")
}

/// Render a human-readable summary of a [`ScaffoldResult`].
pub fn format_scaffold_result(result: &ScaffoldResult) -> String {
    let mut lines = Vec::new();
    lines.push(format!(
        "Scaffolded {} environment recipe '{}' in {}",
        result.provider, result.recipe_id, result.repo_path
    ));
    if !result.created_files.is_empty() {
        lines.push("Created:".into());
        for f in &result.created_files {
            lines.push(format!("  + {f}"));
        }
    }
    if !result.existing_files.is_empty() {
        lines.push("Kept existing:".into());
        for f in &result.existing_files {
            lines.push(format!("  = {f}"));
        }
    }
    if !result.next_steps.is_empty() {
        lines.push("Next steps:".into());
        for step in &result.next_steps {
            lines.push(format!("  - {step}"));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_exe_dev_and_custom_recipes_from_terminalx_yaml() {
        let yaml = r#"
schemaVersion: 1
environmentRecipes:
  exe-dev:
    provider: exe.dev
    description: Persistent SSH VM
    sshHost: exe.dev
    baseImage: ubuntu-24.04
    previewUrlTemplate: "https://{vm}.exe.xyz"
    lifecycle:
      create: .terminalx/recipes/exe-dev/create.sh
      resume: .terminalx/recipes/exe-dev/resume.sh
      suspend: .terminalx/recipes/exe-dev/suspend.sh
      destroy: .terminalx/recipes/exe-dev/destroy.sh
      setup: .terminalx/recipes/exe-dev/setup.sh
  custom-gpu:
    provider: custom-ssh
    sshAlias: gpu-box
    remotePort: 7070
    previewUrlTemplate: "https://{vm}.internal.example.com:{port}"
"#;
        let parsed = parse_terminalx_yaml(yaml).unwrap();
        assert_eq!(parsed.schema_version, Some(1));
        assert_eq!(parsed.environment_recipes.len(), 2);

        let exe = &parsed.environment_recipes["exe-dev"];
        assert!(exe.is_exe_dev());
        assert_eq!(exe.effective_ssh_host(), Some("exe.dev"));
        assert_eq!(
            exe.effective_preview_url_template(),
            Some("https://{vm}.exe.xyz")
        );
        assert!(validate_recipe("exe-dev", exe).is_empty());

        let gpu = &parsed.environment_recipes["custom-gpu"];
        assert!(!gpu.is_exe_dev());
        assert_eq!(gpu.effective_ssh_host(), Some("gpu-box"));
        assert_eq!(gpu.remote_port, Some(7070));
        assert!(validate_recipe("custom-gpu", gpu).is_empty());
    }

    #[test]
    fn resolves_and_strictly_validates_exe_xyz_preview_urls() {
        // Defaults for exe.dev
        assert_eq!(
            resolve_preview_url(None, "exe.dev", "my-app", None).unwrap(),
            "https://my-app.exe.xyz"
        );
        assert_eq!(
            resolve_preview_url(None, "exe.dev", "my-app", Some(443)).unwrap(),
            "https://my-app.exe.xyz"
        );
        assert_eq!(
            resolve_preview_url(None, "exe.dev", "my-app", Some(3000)).unwrap(),
            "https://my-app.exe.xyz:3000"
        );

        // Explicit templates (with and without {port})
        assert_eq!(
            resolve_preview_url(Some("https://{vm}.exe.xyz"), "exe.dev", "demo-1", Some(8080))
                .unwrap(),
            "https://demo-1.exe.xyz:8080"
        );
        assert_eq!(
            resolve_preview_url(
                Some("https://{vm}.exe.xyz:{port}"),
                "exe.dev",
                "demo-1",
                Some(5173)
            )
            .unwrap(),
            "https://demo-1.exe.xyz:5173"
        );
        assert_eq!(
            resolve_preview_url(Some("https://{vm}.exe.xyz:{port}"), "exe.dev", "demo-1", None)
                .unwrap(),
            "https://demo-1.exe.xyz"
        );

        // Strict rejections for non-exe.xyz, http, spoofed hosts, bad placeholders, or bad VM names
        for bad_template in [
            "http://{vm}.exe.xyz",
            "https://{vm}.evil.com",
            "https://{vm}.exe.xyz.evil.com",
            "https://exe.xyz",
            "https://user:pass@{vm}.exe.xyz",
            "https://{vm}.exe.xyz?next=evil",
            "https://{vm}.exe.xyz#frag",
            "https://{unknown}.exe.xyz",
            "https://static.exe.xyz",
        ] {
            assert!(
                validate_preview_url_template("exe.dev", bad_template).is_err(),
                "expected template to be rejected: {bad_template}"
            );
        }

        for bad_vm in ["", "-leading", "trailing-", "has.dot", "UPPER", "bad/slash", "bad@host"] {
            assert!(
                resolve_preview_url(None, "exe.dev", bad_vm, None).is_err(),
                "expected vm name to be rejected: {bad_vm}"
            );
        }
    }

    #[test]
    fn rejects_credential_env_keys_in_terminalx_yaml() {
        let mut recipe = builtin_exe_dev_recipe("exe-dev");
        recipe
            .env
            .insert("EXE_DEV_API_KEY".into(), "never-commit-me".into());
        let errors = validate_recipe("exe-dev", &recipe);
        assert!(
            errors.iter().any(|e| e.contains("credential")),
            "expected credential rejection, got {errors:?}"
        );
    }

    #[test]
    fn scaffolds_exe_dev_recipe_and_passes_dry_run_doctor_without_provisioning() {
        let repo = tempdir().unwrap();
        let home = tempdir().unwrap();
        let ssh_dir = home.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::write(
            ssh_dir.join("config"),
            "Host exe.dev\n  HostName exe.dev\n  IdentityFile ~/.ssh/id_ed25519\n",
        )
        .unwrap();
        fs::write(ssh_dir.join("id_ed25519"), "stub-key-placeholder").unwrap();

        let scaffold = scaffold_exe_dev_recipe(repo.path(), "exe-dev").unwrap();
        assert!(scaffold.yaml_created);
        assert!(scaffold.created_files.contains(&"terminalx.yaml".to_string()));
        assert!(scaffold
            .created_files
            .contains(&".terminalx/recipes/exe-dev/create.sh".to_string()));
        assert!(repo.path().join("terminalx.yaml").is_file());

        // Second scaffold with same recipe name is refused to prevent overwriting
        assert!(scaffold_exe_dev_recipe(repo.path(), "exe-dev").is_err());

        // Doctor passes in dry-run mode and NEVER executes provisioning
        let report = doctor_with_env(
            repo.path(),
            "exe-dev",
            false,
            &DoctorEnv {
                home_dir: Some(home.path().to_path_buf()),
                ssh_binary_override: Some(Some(PathBuf::from("/usr/bin/ssh"))),
            },
        );
        assert!(report.ok, "doctor report failed: {}", format_doctor_report(&report));
        assert!(!report.provision_requested);
        assert!(!report.provision_executed);
        assert_eq!(report.provider.as_deref(), Some("exe.dev"));
        assert!(report
            .checks
            .iter()
            .any(|c| c.id == "provision" && c.status == DoctorCheckStatus::Skipped));
        assert!(report
            .checks
            .iter()
            .any(|c| c.id == "ssh_config" && c.status == DoctorCheckStatus::Pass));
        assert!(report
            .checks
            .iter()
            .any(|c| c.id == "ssh_keys" && c.status == DoctorCheckStatus::Pass));
    }

    #[test]
    fn doctor_reports_missing_yaml_non_executable_script_and_missing_ssh_key() {
        let repo = tempdir().unwrap();
        let home = tempdir().unwrap();

        // Missing terminalx.yaml and missing ssh/keys
        let missing = doctor_with_env(
            repo.path(),
            "exe-dev",
            false,
            &DoctorEnv {
                home_dir: Some(home.path().to_path_buf()),
                ssh_binary_override: Some(None),
            },
        );
        assert!(!missing.ok);
        assert!(missing
            .checks
            .iter()
            .any(|c| c.id == "terminalx_yaml" && c.status == DoctorCheckStatus::Fail));
        assert!(missing
            .checks
            .iter()
            .any(|c| c.id == "ssh_binary" && c.status == DoctorCheckStatus::Fail));
        assert!(missing
            .checks
            .iter()
            .any(|c| c.id == "ssh_keys" && c.status == DoctorCheckStatus::Fail));

        // Scaffold, then strip execute permission on create.sh (Unix) and verify failure
        scaffold_exe_dev_recipe(repo.path(), "dev-vm").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = repo.path().join(".terminalx/recipes/dev-vm/create.sh");
            let mut perms = fs::metadata(&script).unwrap().permissions();
            perms.set_mode(0o644);
            fs::set_permissions(&script, perms).unwrap();

            let report = doctor_with_env(
                repo.path(),
                "dev-vm",
                false,
                &DoctorEnv {
                    home_dir: Some(home.path().to_path_buf()),
                    ssh_binary_override: Some(Some(PathBuf::from("/usr/bin/ssh"))),
                },
            );
            assert!(!report.ok);
            assert!(report
                .checks
                .iter()
                .any(|c| c.id == "lifecycle_scripts" && c.status == DoctorCheckStatus::Fail));
        }
    }

    #[test]
    fn doctor_blocks_path_traversal_in_lifecycle_scripts() {
        let repo = tempdir().unwrap();
        let home = tempdir().unwrap();
        fs::write(
            repo.path().join("terminalx.yaml"),
            r#"
environmentRecipes:
  bad:
    provider: exe.dev
    lifecycle:
      create: ../../etc/passwd
"#,
        )
        .unwrap();

        let report = doctor_with_env(
            repo.path(),
            "bad",
            false,
            &DoctorEnv {
                home_dir: Some(home.path().to_path_buf()),
                ssh_binary_override: Some(Some(PathBuf::from("/usr/bin/ssh"))),
            },
        );
        assert!(!report.ok);
        let script_check = report
            .checks
            .iter()
            .find(|c| c.id == "lifecycle_scripts")
            .unwrap();
        assert_eq!(script_check.status, DoctorCheckStatus::Fail);
        assert!(script_check
            .detail
            .as_deref()
            .unwrap()
            .contains("escape the repository root"));
    }

    #[cfg(unix)]
    #[test]
    fn doctor_blocks_symlink_escape_in_lifecycle_scripts() {
        use std::os::unix::fs::symlink;

        let outside = tempdir().unwrap();
        let outside_script = outside.path().join("outside-create.sh");
        fs::write(&outside_script, "#!/bin/sh\necho nope\n").unwrap();
        set_executable(&outside_script).unwrap();

        let repo = tempdir().unwrap();
        let home = tempdir().unwrap();
        let recipes_dir = repo.path().join(".terminalx/recipes/sym");
        fs::create_dir_all(&recipes_dir).unwrap();
        symlink(&outside_script, recipes_dir.join("create.sh")).unwrap();
        symlink(outside.path(), repo.path().join(".terminalx/recipes/linked-dir")).unwrap();

        fs::write(
            repo.path().join("terminalx.yaml"),
            r#"
environmentRecipes:
  sym:
    provider: exe.dev
    lifecycle:
      create: .terminalx/recipes/sym/create.sh
      setup: .terminalx/recipes/linked-dir/outside-create.sh
"#,
        )
        .unwrap();

        let report = doctor_with_env(
            repo.path(),
            "sym",
            false,
            &DoctorEnv {
                home_dir: Some(home.path().to_path_buf()),
                ssh_binary_override: Some(Some(PathBuf::from("/usr/bin/ssh"))),
            },
        );
        assert!(!report.ok);
        let script_check = report
            .checks
            .iter()
            .find(|c| c.id == "lifecycle_scripts")
            .unwrap();
        assert_eq!(script_check.status, DoctorCheckStatus::Fail);
        let detail = script_check.detail.as_deref().unwrap();
        assert!(detail.contains("create:") && detail.contains("resolves outside the repository root via symlink"));
        assert!(detail.contains("setup:") && detail.contains("resolves outside the repository root via symlink"));
    }
}
