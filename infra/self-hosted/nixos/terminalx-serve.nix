# Declarative NixOS module for headless `terminalx-serve` (PRO-619).
#
# Usage in configuration.nix:
#   imports = [ ./infra/self-hosted/nixos/terminalx-serve.nix ];
#   services.terminalx-serve = {
#     enable = true;
#     package = pkgs.terminalx-serve;
#     memoryMax = "4G";
#     relay = {
#       enable = true;
#       endpoint = "wss://relay.example.internal:8443";
#       linkFile = "/run/secrets/terminalx-relay-link.json";
#     };
#     onePasswordConnect = {
#       enable = true;
#       host = "https://connect.example.internal:8443";
#       environmentFile = "/run/secrets/terminalx-op-connect.env";
#     };
#   };
{ config, lib, pkgs, ... }:

let
  cfg = config.services.terminalx-serve;
  inherit (lib)
    escapeShellArgs
    mkEnableOption
    mkIf
    mkOption
    optional
    optionalAttrs
    optionalString
    types
    ;

  cliArgs =
    [
      "--data-dir"
      cfg.dataDir
      "--idle-grace-seconds"
      (toString cfg.idleGraceSeconds)
    ]
    ++ lib.optionals (cfg.projectRoot != null) [
      "--project-root"
      cfg.projectRoot
    ]
    ++ lib.optionals (cfg.relay.enable && cfg.relay.linkFile != null) [
      "--relay-link"
      cfg.relay.linkFile
    ]
    ++ cfg.extraArgs;
in
{
  options.services.terminalx-serve = {
    enable = mkEnableOption "TerminalX headless runtime (`terminalx-serve`)";

    package = mkOption {
      type = types.package;
      description = "Package providing the `bin/terminalx-serve` executable.";
    };

    dataDir = mkOption {
      type = types.str;
      default = "/var/lib/terminalx-serve";
      description = "Persistent state directory (`TERMINALX_HOME`) managed by systemd StateDirectory.";
    };

    projectRoot = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "Optional workspace root directory registered via `--project-root`.";
    };

    listenPort = mkOption {
      type = types.port;
      default = 6768;
      description = "Direct connection TCP port (used when `openFirewall` is enabled).";
    };

    openFirewall = mkOption {
      type = types.bool;
      default = false;
      description = "Whether to open `listenPort` in the NixOS firewall (leave false for relay-only mode).";
    };

    idleGraceSeconds = mkOption {
      type = types.ints.between 1 3600;
      default = 300;
      description = "Idle grace timeout in seconds passed to `--idle-grace-seconds`.";
    };

    memoryMax = mkOption {
      type = types.str;
      default = "2G";
      description = "Hard systemd cgroup memory ceiling (`MemoryMax`).";
    };

    logLevel = mkOption {
      type = types.str;
      default = "info";
      description = "Value exported to `RUST_LOG`.";
    };

    relay = {
      enable = mkEnableOption "Noise_NK end-to-end encrypted relay transport";

      endpoint = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "wss://relay.example.internal:8443";
        description = "Self-hosted `Noise_NK` relay endpoint URL.";
      };

      linkFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = "Path to the relay link JSON file passed via `--relay-link` (use sops-nix or agenix).";
      };

      noisePublicKeyFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = "Optional path to the pinned `Noise_NK` static server public key.";
      };
    };

    onePasswordConnect = {
      enable = mkEnableOption "1Password Connect integration for zero-context child-process secret injection";

      host = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "https://connect.example.internal:8443";
        description = "HTTPS (or loopback) base URL of the 1Password Connect server (`OP_CONNECT_HOST`).";
      };

      environmentFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Path to a root-owned 0600 systemd `EnvironmentFile` supplying `OP_CONNECT_TOKEN`
          (managed outside the Nix store via sops-nix or agenix).
        '';
      };
    };

    extraArgs = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "Additional command-line arguments appended to `terminalx-serve`.";
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = !cfg.onePasswordConnect.enable || (cfg.onePasswordConnect.host != null && cfg.onePasswordConnect.environmentFile != null);
        message = "services.terminalx-serve.onePasswordConnect requires both `host` and `environmentFile` when enabled.";
      }
      {
        assertion = !cfg.relay.enable || (cfg.relay.endpoint != null || cfg.relay.linkFile != null);
        message = "services.terminalx-serve.relay requires `endpoint` or `linkFile` when enabled.";
      }
    ];

    networking.firewall.allowedTCPPorts = mkIf cfg.openFirewall [ cfg.listenPort ];

    systemd.services.terminalx-serve = {
      description = "TerminalX Headless Runtime (terminalx-serve)";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];

      path = [
        pkgs.git
        pkgs.openssh
      ];

      environment =
        {
          TERMINALX_HOME = cfg.dataDir;
          RUST_LOG = cfg.logLevel;
        }
        // optionalAttrs (cfg.relay.enable && cfg.relay.endpoint != null) {
          TERMINALX_RELAY_ENDPOINT = cfg.relay.endpoint;
        }
        // optionalAttrs (cfg.relay.enable && cfg.relay.noisePublicKeyFile != null) {
          TERMINALX_RELAY_NOISE_PUBKEY_FILE = toString cfg.relay.noisePublicKeyFile;
        }
        // optionalAttrs (cfg.onePasswordConnect.enable && cfg.onePasswordConnect.host != null) {
          OP_CONNECT_HOST = cfg.onePasswordConnect.host;
        };

      serviceConfig = {
        Type = "simple";
        ExecStart = "${cfg.package}/bin/terminalx-serve ${escapeShellArgs cliArgs}";
        Restart = "on-failure";
        RestartSec = "5s";

        # Dynamic ephemeral UID/GID & managed directories.
        DynamicUser = true;
        StateDirectory = "terminalx-serve";
        StateDirectoryMode = "0750";
        RuntimeDirectory = "terminalx-serve";
        RuntimeDirectoryMode = "0750";

        # Strict filesystem and privilege sandboxing.
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        NoNewPrivileges = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        CapabilityBoundingSet = "";
        AmbientCapabilities = "";
        SystemCallArchitectures = "native";

        # Resource containment.
        MemoryMax = cfg.memoryMax;

        # Load 1Password Connect credentials outside the Nix store when configured.
        EnvironmentFile = optional cfg.onePasswordConnect.enable (
          toString cfg.onePasswordConnect.environmentFile
        );

        # Allow write access to an explicit workspace root when configured.
        ReadWritePaths = optional (cfg.projectRoot != null) cfg.projectRoot;
      };
    };
  };
}
