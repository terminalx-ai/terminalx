import { typography } from "@mobile/ui/typography";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowUp, Cloud, CornerDownLeft, Disc3, Keyboard as KeyboardIcon, TextCursorInput } from "lucide-react-native";
import type { PtyAttachment, PtyControl, PtyInfo } from "@terminalx/portable/workspace";
import { leaseLive } from "@terminalx/portable/workspaceCollab";
import { codeText, leaseLine } from "@mobile/cloud/words";
import type { CloudTerminalTarget, CloudWorkspaceSession, CloudWorkspaceSnapshot } from "@mobile/cloud/workspace";
import { ScreenHistory } from "@mobile/terminal/history";
import { keySequence, type TerminalKey } from "@mobile/terminal/keys";
import { getActiveNativeTerminalModule, resolveNativeTerminalSurface } from "@mobile/terminal/NativeTerminalSurface";
import {
  createTerminalRuntimeSession,
  encodeTerminalBufferedInput,
  encodeTerminalKeyInput,
  encodeTerminalTypedInput,
  type TerminalRuntimeSession,
  type TxTerminalViewHandle,
} from "@mobile/terminal/runtime";
import { FOREGROUND as TERMINAL_FOREGROUND, type Row as ScreenRow } from "@mobile/terminal/screen";
import { clockText } from "@mobile/ui/countdown";
import { keyboardAvoidingBehavior, useKeyboardShown } from "@mobile/ui/keyboard";
import { Button, StatusDot } from "@mobile/ui/primitives";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";

const TERMINAL_SYMBOLS = ["/", "-", "|", "~", ":", "*", "$"];
const TERMINAL_KEYS: { key: TerminalKey; label: string; name: string }[] = [
  { key: "escape", label: "esc", name: "Escape" },
  { key: "tab", label: "tab", name: "Tab" },
  { key: "up", label: "↑", name: "Up" },
  { key: "down", label: "↓", name: "Down" },
  { key: "left", label: "←", name: "Left" },
  { key: "right", label: "→", name: "Right" },
];

const keyOfTerminalRow = (row: ScreenRow) => row.key;
const renderTerminalRow = ({ item }: { item: ScreenRow }) => <CloudTerminalLine row={item} />;

export interface CloudTerminalPaneProps {
  session: CloudWorkspaceSession;
  snapshot: CloudWorkspaceSnapshot;
  scope: string;
  tabId: string | null;
  live: boolean;
  nameOf: (userId: string | null | undefined) => string;
  onWouldWake?: () => void;
}

/**
 * Live cloud workspace terminal pane (PRO-632, board 32.02).
 * Reuses `runtime.ts` and `NativeTerminalSurface` with sticky modifiers,
 * direct/buffered input, Cloud badge, and Driver Lease / The Wheel status
 * with explicit Release / Take control actions. Never passively wakes compute.
 */
export function CloudTerminalPane({
  session,
  snapshot,
  scope,
  tabId,
  live,
  nameOf,
  onWouldWake,
}: CloudTerminalPaneProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const keyboardShown = useKeyboardShown();
  const [mode, setMode] = useState<"direct" | "buffered">("direct");
  const [input, setInput] = useState("");
  const [rows, setRows] = useState<ScreenRow[]>([]);
  const [opening, setOpening] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [control, setControl] = useState<PtyControl>("none");
  const [controllerId, setControllerId] = useState<string | null>(null);
  const [shells, setShells] = useState<PtyInfo[]>([]);
  const [selectedPtyId, setSelectedPtyId] = useState<string | null>(null);
  const [controlMod, setControlMod] = useState(false);
  const [altMod, setAltMod] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [releasing, setReleasing] = useState(false);
  const [nativeFailed, setNativeFailed] = useState(false);

  const NativeSurface = useMemo(() => (nativeFailed ? null : resolveNativeTerminalSurface()), [nativeFailed]);
  const nativeSurfaceRef = useRef(NativeSurface);
  nativeSurfaceRef.current = NativeSurface;
  const nativeViewRef = useRef<TxTerminalViewHandle | null>(null);
  const screenRef = useRef<TerminalRuntimeSession | null>(null);
  const historyRef = useRef<ScreenHistory>(new ScreenHistory());
  const attachmentRef = useRef<PtyAttachment | null>(null);

  const canDrive = snapshot.role === "manager" || snapshot.role === "driver";
  const hasAgentTerminal = snapshot.capabilities?.hasAgentTerminal === true;
  const lease = tabId ? snapshot.collab.leases[tabId] ?? null : null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!lease || !leaseLive(lease, Date.now())) return;
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [lease]);

  const wheel = leaseLine(lease, snapshot.collab.userId, snapshot.role, now, nameOf);
  const leaseRemainingMs = lease && leaseLive(lease, now) ? Math.max(0, lease.expiresAt - now) : 0;

  // Discover shell PTYs on the live runtime so workspaces without an agent PTY (or with shells) can attach cleanly.
  useEffect(() => {
    if (!live || typeof session.listTerminals !== "function") {
      setShells([]);
      return;
    }
    let active = true;
    void session
      .listTerminals()
      .then((result) => {
        if (!active) return;
        const activeShells = (result.terminals ?? []).filter((entry) => !entry.exited);
        setShells(activeShells);
      })
      .catch(() => {
        if (active) setShells([]);
      });
    return () => {
      active = false;
    };
  }, [attempt, live, session]);

  const target: CloudTerminalTarget | null = useMemo(() => {
    if (selectedPtyId) return selectedPtyId;
    if (hasAgentTerminal && tabId) return { tabId };
    if (shells.length > 0) return shells[0]!.ptyId;
    if (tabId) return { tabId };
    return null;
  }, [hasAgentTerminal, selectedPtyId, shells, tabId]);

  const targetKey = target ? (typeof target === "string" ? target : `tab:${target.tabId}`) : "none";
  const activeShell = typeof target === "string" ? shells.find((entry) => entry.ptyId === target) ?? null : null;

  useEffect(() => {
    if (NativeSurface || !screenRef.current) return;
    const current = screenRef.current;
    setRows([...historyRef.current.rows, ...(current.hasHistory() ? current.lines() : current.viewport())]);
  }, [NativeSurface]);

  // Subscribe to PTY output and (when allowed) acquire interactive control.
  useEffect(() => {
    if (!live || !target || typeof session.subscribeTerminal !== "function") {
      setOpening(false);
      return;
    }
    let active = true;
    let frame: ReturnType<typeof setTimeout> | null = null;
    let parsed = Promise.resolve();
    const decoder = new TextDecoder();
    historyRef.current = new ScreenHistory();
    setOpening(true);
    setProblem(null);
    setRefusal(null);

    const draw = () => {
      if (!frame) {
        frame = setTimeout(() => {
          frame = null;
          const current = screenRef.current;
          if (active && current && (!nativeSurfaceRef.current || current.backend !== "libghostty-vt")) {
            setRows([...historyRef.current.rows, ...(current.hasHistory() ? current.lines() : current.viewport())]);
          }
        }, 50);
      }
    };

    const ensureScreen = (cols = 80, rowsCount = 24) => {
      if (screenRef.current) return screenRef.current;
      const mountedNativeView = nativeSurfaceRef.current ? nativeViewRef.current : null;
      const created = createTerminalRuntimeSession({
        cols,
        rows: rowsCount,
        nativeModule: mountedNativeView ? getActiveNativeTerminalModule() : null,
        nativeView: mountedNativeView,
        onNativeError: () => {
          if (active) setNativeFailed(true);
        },
      });
      screenRef.current = created;
      return created;
    };

    const apply = (step: (current: TerminalRuntimeSession) => void | Promise<void>) => {
      parsed = parsed
        .then(async () => {
          if (active && screenRef.current) await step(screenRef.current);
        })
        .then(draw, draw);
    };

    void (async () => {
      try {
        ensureScreen(activeShell?.cols ?? 80, activeShell?.rows ?? 24);
        const attachment = await session.subscribeTerminal(target, {
          onData(bytes, _offset, replay, size) {
            if (!active) return;
            const current = ensureScreen(size?.cols ?? 80, size?.rows ?? 24);
            if (size?.cols && size?.rows && (size.cols !== current.cols || size.rows !== current.rows)) {
              current.resize(size.cols, size.rows);
            }
            const text = decoder.decode(bytes, { stream: true });
            apply(async (sessionScreen) => {
              await sessionScreen.writeOutput(text, replay && _offset === 0);
              if (!sessionScreen.hasHistory() && !sessionScreen.modes().alternate) {
                historyRef.current.observe(sessionScreen.viewport());
              }
            });
          },
          onResize(cols, rowsCount) {
            if (!active) return;
            apply((sessionScreen) => sessionScreen.resize(cols, rowsCount));
          },
          onControl(nextControl, holder) {
            if (!active) return;
            setControl(nextControl);
            setControllerId(holder ?? null);
          },
          onExit(code) {
            if (!active) return;
            setProblem(code === 0 ? "Terminal exited." : `Terminal exited with code ${code ?? "unknown"}.`);
          },
          onGone(reason) {
            if (!active) return;
            setProblem(
              reason === "runtime-restarted"
                ? "The VM runtime restarted."
                : "This terminal was closed.",
            );
          },
        });
        if (!active) {
          attachment.detach();
          return;
        }
        attachmentRef.current = attachment;
        if (canDrive && !wheel.heldByOther && typeof session.openTerminal === "function") {
          try {
            const info = await session.openTerminal(target, {
              cols: activeShell?.cols ?? 80,
              rows: activeShell?.rows ?? 24,
            });
            if (active) {
              setControl(info.control ?? "you");
              setControllerId(info.controllerId ?? snapshot.collab.userId ?? null);
              if (info.cols && info.rows) {
                apply((sessionScreen) => sessionScreen.resize(info.cols, info.rows));
              }
            }
          } catch (error) {
            if (!active) return;
            const code = (error as { code?: unknown })?.code;
            if (code === "would-wake") {
              onWouldWake?.();
            } else {
              setRefusal((typeof code === "string" ? codeText(code) : null) ?? "Read-only: another device controls this terminal.");
            }
          }
        }
        if (active) setOpening(false);
      } catch (error) {
        if (!active) return;
        setOpening(false);
        const code = (error as { code?: unknown })?.code;
        if (code === "would-wake") {
          onWouldWake?.();
          setProblem("This VM is stopped.");
        } else {
          setProblem((typeof code === "string" ? codeText(code) : null) ?? "The cloud terminal could not be opened.");
        }
      }
    })();

    return () => {
      active = false;
      if (frame) clearTimeout(frame);
      const attachment = attachmentRef.current;
      attachmentRef.current = null;
      if (typeof session.releaseTerminal === "function") {
        void session.releaseTerminal(target, attachment).catch(() => undefined);
      } else {
        attachment?.detach();
      }
      screenRef.current?.dispose();
      screenRef.current = null;
    };
    // Intentionally reconnect only when target, live state, or explicit retry changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, canDrive, live, session, targetKey]);

  const modes = () =>
    screenRef.current?.modes() ?? {
      bracketedPaste: false,
      applicationCursorKeys: false,
      mouse: false,
      alternate: false,
    };

  const canWrite = live && !opening && !problem && canDrive && !wheel.heldByOther && control !== "other";

  const write = useCallback(
    async (data: string) => {
      if (!canWrite || !target || !data || typeof session.sendTerminalInput !== "function") return false;
      try {
        await session.sendTerminalInput(target, data);
        setRefusal(null);
        return true;
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "would-wake") {
          onWouldWake?.();
          return false;
        }
        setRefusal((typeof code === "string" ? codeText(code) : null) ?? "Could not send input to the cloud terminal.");
        return false;
      }
    },
    [canWrite, onWouldWake, session, target],
  );

  const typed = (text: string) => {
    const encoded = encodeTerminalTypedInput(text, { ctrl: controlMod, alt: altMod });
    if (encoded.consumedModifiers) {
      if (controlMod) setControlMod(false);
      if (altMod) setAltMod(false);
    }
    void write(encoded.data);
  };

  const pressKey = (id: TerminalKey) => {
    const encoded = encodeTerminalKeyInput(id, modes(), { ctrl: controlMod, alt: altMod });
    if (controlMod) setControlMod(false);
    if (altMod) setAltMod(false);
    void write(encoded);
  };

  const enter = () => {
    if (mode === "buffered" && input) {
      void write(encodeTerminalBufferedInput(input, modes()) + keySequence("enter", modes())).then((accepted) => {
        if (accepted) setInput("");
      });
      return;
    }
    void write(keySequence("enter", modes()));
  };

  const handleRelease = async () => {
    if (!target || releasing) return;
    setReleasing(true);
    setRefusal(null);
    try {
      if (typeof session.releaseTerminal === "function") {
        // Pass null attachment to keep observing output while releasing the driver lease ("the wheel").
        await session.releaseTerminal(target, null);
      } else if (tabId && wheel.canRelease) {
        await session.releaseWheel(tabId);
      }
      setControl("none");
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      setRefusal((typeof code === "string" ? codeText(code) : null) ?? "Could not release control.");
    } finally {
      setReleasing(false);
    }
  };

  const handleTakeControl = async () => {
    if (!target || !canDrive) return;
    setRefusal(null);
    try {
      if (tabId && snapshot.collab.available) {
        if (wheel.canTakeOver) await session.takeOverWheel(tabId);
        else if (wheel.canTake) await session.takeWheel(tabId);
      }
      if (typeof session.openTerminal === "function") {
        const info = await session.openTerminal(target, {
          cols: screenRef.current?.cols ?? 80,
          rows: screenRef.current?.rows ?? 24,
        });
        setControl(info.control ?? "you");
        setControllerId(info.controllerId ?? snapshot.collab.userId ?? null);
      }
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === "would-wake") onWouldWake?.();
      else setRefusal((typeof code === "string" ? codeText(code) : null) ?? "Could not take terminal control.");
    }
  };

  const isDriving = canDrive && (wheel.mine || (!wheel.heldByOther && control === "you"));
  const driverTitle = !canDrive
    ? "View only"
    : wheel.heldByOther
      ? `Driving: ${nameOf(lease?.holderId)}`
      : isDriving
        ? "You are driving"
        : control === "other" && controllerId
          ? `Driving: ${nameOf(controllerId)}`
          : "No one is driving";
  const driverSubtitle = !canDrive
    ? "Live terminal output · read-only"
    : isDriving
      ? "You are typing here · the desktop waits"
      : wheel.heldByOther
        ? wheel.canTakeOver
          ? "Take over to type in this terminal"
          : "Someone else is typing · wait for them to finish"
        : "Take control to send input";

  const statusText = !live ? "Offline" : opening ? "Opening…" : problem ? "Unavailable" : refusal ? "Refused" : "Live · E2EE";
  const sendsText = mode === "buffered" && input.length > 0;
  const reversedRows = useMemo(() => [...rows].reverse(), [rows]);

  return (
    <KeyboardAvoidingView testID="cloud-terminal-pane" style={styles.flex} behavior={keyboardAvoidingBehavior()}>
      {/* Cloud workspace + Driver Lease / The Wheel Header Strip */}
      <View
        testID="cloud-terminal-lease-bar"
        style={[styles.leaseBar, { backgroundColor: palette.card, borderColor: palette.border }]}
      >
        <View style={styles.leaseLeft}>
          <View style={[styles.cloudBadge]}>
            <Cloud size={13} color={palette.info} />
            <Text style={[styles.cloudBadgeText, { color: palette.info }]}>Cloud</Text>
          </View>
          <View style={styles.leaseCopy}>
            <View style={styles.leaseTitleRow}>
              <Disc3 size={13} color={isDriving ? palette.accent : palette.muted} />
              <Text
                numberOfLines={1}
                style={[styles.leaseTitle, { color: isDriving ? palette.accent : palette.ink }]}
              >
                {driverTitle}
              </Text>
              {leaseRemainingMs > 0 ? (
                <Text style={[styles.leaseTimer, { color: palette.muted }]}>{clockText(leaseRemainingMs)}</Text>
              ) : null}
            </View>
            <Text numberOfLines={1} style={[styles.leaseSubtitle, { color: palette.muted }]}>
              {driverSubtitle}
            </Text>
          </View>
        </View>

        <View style={styles.leaseActions}>
          {isDriving ? (
            <Pressable hitSlop={5}
              testID="cloud-terminal-release"
              accessibilityRole="button"
              accessibilityLabel="Release"
              disabled={releasing}
              onPress={() => void handleRelease()}
              style={({ pressed }) => [
                styles.leaseButton,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  opacity: releasing ? 0.5 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <Text style={[styles.leaseButtonText, { color: palette.ink }]}>
                {releasing ? "Releasing…" : "Release"}
              </Text>
            </Pressable>
          ) : canDrive && (wheel.canTake || wheel.canTakeOver || control !== "you") ? (
            <Pressable hitSlop={5}
              testID="cloud-terminal-take-control"
              accessibilityRole="button"
              accessibilityLabel={wheel.canTakeOver ? "Take over" : "Take control"}
              onPress={() => void handleTakeControl()}
              style={({ pressed }) => [
                styles.leaseButton,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <Text style={[styles.leaseButtonText, { color: palette.accent }]}>
                {wheel.canTakeOver ? "Take over" : "Take control"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Optional PTY Selector when multiple shells or agent+shell exist */}
      {shells.length > 0 && hasAgentTerminal && tabId ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={[styles.ptyStrip, { backgroundColor: palette.page, borderBottomColor: palette.border }]}
          contentContainerStyle={styles.ptyStripContent}
        >
          <Pressable hitSlop={6}
            accessibilityRole="tab"
            accessibilityState={{ selected: selectedPtyId === null }}
            onPress={() => setSelectedPtyId(null)}
            style={[
              styles.ptyPill,
              {
                backgroundColor: selectedPtyId === null ? palette.selected : palette.raised,
                borderColor: palette.border,
              },
            ]}
          >
            <Text style={[styles.ptyPillText, { color: palette.ink }]}>Agent terminal</Text>
          </Pressable>
          {shells.map((shell) => {
            const active = selectedPtyId === shell.ptyId;
            return (
              <Pressable hitSlop={6}
                key={shell.ptyId}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setSelectedPtyId(shell.ptyId)}
                style={[
                  styles.ptyPill,
                  {
                    backgroundColor: active ? palette.selected : palette.raised,
                    borderColor: palette.border,
                  },
                ]}
              >
                <Text style={[styles.ptyPillText, { color: palette.ink }]}>{`Shell ${shell.number}`}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Live Cloud Terminal Viewport */}
      <View style={[styles.flex, { backgroundColor: palette.terminal }]}>
        {NativeSurface ? (
          <NativeSurface
            ref={nativeViewRef}
            terminalKey={`cloud:${scope}:${targetKey}`}
            fontSize={12}
            fontFamily={Platform.select({ ios: "Menlo", default: "monospace" })}
            readOnly={!canWrite}
            autoFocus={false}
            backgroundColor={palette.terminal}
            foregroundColor={TERMINAL_FOREGROUND}
            onInput={({ nativeEvent }) => {
              const data = nativeEvent?.data;
              if (!data || !canWrite) return;
              if (mode === "direct") typed(data);
              else setInput((current) => current + data);
            }}
            onResize={({ nativeEvent }) => {
              const cols = nativeEvent?.cols;
              const rowsCount = nativeEvent?.rows;
              if (cols && rowsCount && target && canWrite && typeof session.resizeTerminal === "function") {
                void session.resizeTerminal(target, cols, rowsCount).catch(() => undefined);
              }
            }}
            onPaste={({ nativeEvent }) => {
              const text = nativeEvent?.text;
              if (!text || !canWrite) return;
              if (mode === "direct") void write(encodeTerminalBufferedInput(text, modes()));
              else setInput((current) => current + text);
            }}
            style={styles.flex}
          />
        ) : (
          <FlatList
            inverted
            data={reversedRows}
            keyExtractor={keyOfTerminalRow}
            renderItem={renderTerminalRow}
            contentContainerStyle={styles.terminalOutput}
          />
        )}

        <View
          testID="cloud-terminal-status"
          accessibilityLabel={statusText}
          style={[styles.terminalStatus, { backgroundColor: `${palette.page}cc`, borderColor: palette.border }]}
        >
          <StatusDot color={live && !problem && !refusal ? palette.success : palette.warning} />
          <Text style={[styles.terminalStatusText, { color: palette.muted }]}>{statusText}</Text>
        </View>

        {problem ? (
          <View style={[styles.problemCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <Text style={[styles.problemTitle, { color: palette.ink }]}>The terminal isn&apos;t available</Text>
            <Text style={[styles.problemDetail, { color: palette.muted }]}>{problem}</Text>
            <Button
              label="Try again"
              kind="secondary"
              disabled={!live}
              onPress={() => setAttempt((count) => count + 1)}
            />
          </View>
        ) : null}
      </View>

      {refusal ? (
        <Text accessibilityRole="alert" style={[styles.refusal, { color: palette.danger }]}>
          {refusal}
        </Text>
      ) : null}

      {/* Sticky Modifier & Shell Keycap Strip */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        style={styles.keysBar}
        contentContainerStyle={styles.keysContent}
      >
        <KeyCap
          label="ctrl"
          name="Control"
          live={canWrite}
          selected={controlMod}
          onPress={() => setControlMod((held) => !held)}
        />
        <KeyCap
          label="alt"
          name="Alt"
          live={canWrite}
          selected={altMod}
          onPress={() => setAltMod((held) => !held)}
        />
        {TERMINAL_KEYS.map(({ key: id, label, name }) => (
          <KeyCap key={name} label={label} name={name} live={canWrite} onPress={() => pressKey(id)} />
        ))}
        {TERMINAL_SYMBOLS.map((symbol) => (
          <KeyCap key={symbol} label={symbol} name={`Type ${symbol}`} live={canWrite} onPress={() => typed(symbol)} />
        ))}
      </ScrollView>

      {/* Terminal Input Bar */}
      <View style={[styles.inputBar, { paddingBottom: (keyboardShown ? 0 : Math.max(insets.bottom, tabBarInset)) + 8 }]}>
        <View style={[styles.inputGlass, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          <TextInput
            testID="cloud-terminal-input"
            accessibilityLabel="Cloud terminal input"
            value={input}
            editable={canWrite}
            onChangeText={(value) => {
              if (mode === "direct" && canWrite) {
                const addition = value.startsWith(input) ? value.slice(input.length) : value;
                setInput("");
                typed(addition);
              } else {
                setInput(value);
              }
            }}
            onKeyPress={({ nativeEvent }) => {
              if (mode === "direct" && canWrite && nativeEvent.key === "Backspace" && input.length === 0) {
                void write(keySequence("backspace", modes()));
              }
            }}
            onSubmitEditing={() => {
              if (mode === "direct") void write(keySequence("enter", modes()));
            }}
            multiline={mode === "buffered"}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            smartInsertDelete={false}
            autoComplete="off"
            placeholder={
              !canDrive
                ? "Read-only terminal"
                : mode === "direct"
                  ? "Type to the cloud terminal"
                  : "Write, then send"
            }
            placeholderTextColor={palette.faint}
            style={[styles.input, { color: palette.ink }]}
          />
          <Pressable
            testID="cloud-terminal-mode-toggle"
            accessibilityRole="button"
            accessibilityLabel={mode === "direct" ? "Buffered" : "Direct"}
            accessibilityHint={mode === "direct" ? "Write first, then send it whole" : "Type straight into the terminal"}
            hitSlop={6}
            onPress={() => setMode((current) => (current === "direct" ? "buffered" : "direct"))}
            style={[styles.modeButton, { backgroundColor: mode === "buffered" ? palette.selected : "transparent" }]}
          >
            {mode === "direct" ? (
              <KeyboardIcon size={18} color={palette.muted} />
            ) : (
              <TextCursorInput size={18} color={palette.ink} />
            )}
          </Pressable>
        </View>
        <Pressable
          testID="cloud-terminal-enter"
          accessibilityRole="button"
          accessibilityLabel={sendsText ? "Send terminal input" : "Enter"}
          disabled={!canWrite}
          onPress={enter}
          style={({ pressed }) => [
            styles.enterButton,
            { backgroundColor: palette.ink, opacity: !canWrite ? 0.35 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] },
          ]}
        >
          {sendsText ? (
            <ArrowUp size={20} color={palette.page} strokeWidth={2.5} />
          ) : (
            <CornerDownLeft size={20} color={palette.page} strokeWidth={2.4} />
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

function KeyCap({
  label,
  name,
  live,
  selected = false,
  onPress,
}: {
  label: string;
  name: string;
  live: boolean;
  selected?: boolean;
  onPress(): void;
}) {
  const { palette } = useTheme();
  return (
    <Pressable hitSlop={2}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityState={selected ? { selected } : undefined}
      disabled={!live}
      onPress={onPress}
      style={({ pressed }) => [
        styles.keyCap,
        {
          backgroundColor: selected ? palette.ink : pressed ? palette.selected : palette.raised,
          opacity: live ? 1 : 0.4,
        },
      ]}
    >
      <Text style={[styles.keyCapText, { color: selected ? palette.page : palette.ink }]}>{label}</Text>
    </Pressable>
  );
}

const CloudTerminalLine = memo(function CloudTerminalLine({ row }: { row: ScreenRow }) {
  return (
    <Text selectable style={[styles.terminalText, { color: TERMINAL_FOREGROUND }]}>
      {row.spans.map((span, index) => (
        <Text
          key={index}
          style={{
            color: span.dim ? `${span.fg ?? TERMINAL_FOREGROUND}99` : span.fg,
            backgroundColor: span.bg,
            fontWeight: span.bold ? "700" : undefined,
            fontStyle: span.italic ? "italic" : undefined,
            textDecorationLine: span.underline ? "underline" : undefined,
          }}
        >
          {span.text}
        </Text>
      ))}
    </Text>
  );
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  leaseBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  leaseLeft: { flex: 1, minWidth: 160, flexDirection: "row", alignItems: "center", gap: 8 },
  cloudBadge: { flexDirection: "row",
    alignItems: "center",
    gap: 5 },
  cloudBadgeText: { ...typography.support, fontWeight: "600" },
  leaseCopy: { flex: 1, minWidth: 0 },
  leaseTitleRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  leaseTitle: { ...typography.body, fontWeight: "600", flexShrink: 1 },
  leaseTimer: {
    fontSize: 12,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontVariant: ["tabular-nums"],
  },
  leaseSubtitle: { ...typography.support, marginTop: 1 },
  leaseActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  leaseButton: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  leaseButtonText: { ...typography.support, fontWeight: "600" },
  ptyStrip: { flexGrow: 0, borderBottomWidth: StyleSheet.hairlineWidth },
  ptyStripContent: { paddingHorizontal: 12, paddingVertical: 6, gap: 8 },
  ptyPill: {
    minHeight: 32,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  ptyPillText: { ...typography.support, fontWeight: "600" },
  terminalOutput: { paddingHorizontal: 11, paddingVertical: 13 },
  terminalText: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 12,
    lineHeight: 17,
  },
  terminalStatus: {
    position: "absolute",
    top: 10,
    right: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 26,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  terminalStatusText: { ...typography.support, fontWeight: "500" },
  problemCard: {
    position: "absolute",
    left: 16,
    right: 16,
    top: 48,
    padding: 15,
    gap: 8,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  problemTitle: { ...typography.body, fontWeight: "600" },
  problemDetail: { ...typography.support },
  refusal: { ...typography.support, paddingHorizontal: 16, paddingTop: 6 },
  keysBar: { flexGrow: 0 },
  keysContent: { gap: 6, paddingHorizontal: 10, paddingTop: 8 },
  keyCap: {
    minWidth: 42,
    minHeight: 40,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  keyCapText: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 13,
    fontWeight: "500",
  },
  inputBar: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 10, paddingTop: 8 },
  inputGlass: {
    flex: 1,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 4,
    minHeight: 48,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 8,
    paddingRight: 5,
    paddingVertical: 4,
  },
  input: {
    flex: 1,
    minHeight: 38,
    maxHeight: 100,
    paddingHorizontal: 8,
    paddingTop: 9,
    paddingBottom: 8,
    fontSize: 14,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  modeButton: { width: 38, height: 38, borderRadius: 19, alignItems: "center", justifyContent: "center" },
  enterButton: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
});
