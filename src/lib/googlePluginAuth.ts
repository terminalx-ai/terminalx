import { invoke } from "@tauri-apps/api/core";

/** Sanitized Google OAuth account returned by Rust (`google_plugin_oauth.rs`). Tokens stay in the OS Keychain. */
export interface GooglePluginAccount {
  email: string;
  name?: string | null;
  label?: string | null;
  scopes: string[];
  connectedAtMs: number;
}

/** Sanitized OAuth client configuration metadata (never includes raw client secrets). */
export interface GoogleOAuthConfig {
  configured: boolean;
  source: "env" | "custom" | "none";
  clientIdMasked?: string | null;
  hasClientSecret: boolean;
  hasCustomSaved: boolean;
}

export const googlePluginAuth = {
  list: () => invoke<GooglePluginAccount[]>("google_plugin_accounts"),
  getOAuthConfig: () => invoke<GoogleOAuthConfig>("google_plugin_oauth_config"),
  saveOAuthConfig: (clientId: string, clientSecret?: string | null) =>
    invoke<GoogleOAuthConfig>("google_plugin_save_oauth_config", {
      clientId,
      clientSecret: clientSecret ?? null,
    }),
  clearOAuthConfig: () => invoke<GoogleOAuthConfig>("google_plugin_clear_oauth_config"),
  signIn: (scopes: readonly string[]) =>
    invoke<GooglePluginAccount[]>("google_plugin_sign_in", { scopes: [...scopes] }),
  setLabel: (email: string, label: string | null) =>
    invoke<GooglePluginAccount[]>("google_plugin_set_label", { email, label }),
  signOut: (email: string) =>
    invoke<GooglePluginAccount[]>("google_plugin_sign_out", { email }),
  /** These three answer with what the person should know: a server of their own that stayed in place of the plugin's. */
  syncRuntime: (enabledPlugins: readonly string[]) =>
    invoke<string[]>("google_plugin_sync_runtime", { enabledPlugins: [...enabledPlugins] }),
  syncBuildWithGoogleRuntime: (enabledPlugins: readonly string[]) =>
    invoke<string[]>("build_with_google_sync_runtime", { enabledPlugins: [...enabledPlugins] }),
  syncDesignCreativeMediaRuntime: (enabledPlugins: readonly string[]) =>
    invoke<string[]>("design_creative_media_sync_runtime", { enabledPlugins: [...enabledPlugins] }),
  syncScienceRuntime: (enabledPlugins: readonly string[]) =>
    invoke<void>("science_sync_runtime", { enabledPlugins: [...enabledPlugins] }),
};

/** Sanitized plugin API key status returned by Rust (`science_plugins.rs`). Raw keys stay in OS Keychain. */
export interface PluginApiKeyAccount {
  providerId: string;
  maskedKey: string;
  connectedAtMs: number;
}

export const pluginApiKeys = {
  list: () => invoke<PluginApiKeyAccount[]>("plugin_api_keys_list"),
  save: (providerId: string, apiKey: string) =>
    invoke<PluginApiKeyAccount[]>("plugin_api_key_save", { providerId, apiKey }),
  remove: (providerId: string) =>
    invoke<PluginApiKeyAccount[]>("plugin_api_key_remove", { providerId }),
};
