import { describe, expect, it } from "vitest";
import cases from "./sessionStatusCases.json";
import rules from "./sessionStatusRules.json";
import sharedCases from "./sharedBranchCases.json";
import { combinedSessionStatus, SESSION_STATUSES, sessionStatus, sharedBranchSessions, statusText, statusTooltip, type AgentActivity, type SessionStatusInput, type StatusDescription, type StatusTab, type WorkState } from "./sessionStatus";

/** The screens' set (17.07, 02.15): no other label may reach a row. */
const SCREEN_LABELS = ["Working", "Needs approval", "Needs you", "Failed", "Checks failing", "Ready to merge", "Draft PR", "In review", "Merged", "Uncommitted", "No changes", "Not started"];

describe("session status shared by desktop, CLI and phone", () => {
  it.each(cases)("$name", ({ input, expected }) => {
    const before = structuredClone(input);
    expect(sessionStatus(input as SessionStatusInput).id).toBe(expected);
    expect(Object.keys(sessionStatus(input as SessionStatusInput)).sort()).toEqual(["color", "detail", "icon", "id", "label", "pr", "tooltip"]);
    expect(input).toEqual(before);
  });

  it("covers every label, icon, colour and tooltip", () => {
    expect(new Set(cases.map((test) => test.expected))).toEqual(new Set(SESSION_STATUSES.map((status) => status.id)));
    for (const status of SESSION_STATUSES) for (const field of [status.label, status.detail, status.icon, status.color, status.tooltip]) expect(field).toBeTruthy();
  });

  it("labels rows only from the screens' set, and uses all of it", () => {
    expect(new Set(SESSION_STATUSES.map((status) => status.label))).toEqual(new Set(SCREEN_LABELS));
  });

  it.each([
    ["needs_permission", "Needs approval", "Needs permission", /permission/],
    ["needs_answer", "Needs approval", "Needs answer", /question/],
    ["review_plan", "Needs approval", "Review plan", /plan/],
    ["setting_up", "Working", "Setting up", /starting/i],
    ["setup_failed", "Needs you", "Setup failed", /could not start/],
    ["stopping", "Working", "Stopping", /stop/],
    ["background", "Working", "Waiting on background task", /background/],
    ["going_on", "Working", "Goes on soon", /by itself/],
    ["local_only", "Uncommitted", "Local only", /no pull request/],
    ["checks_running", "In review", "Checks running", /pending or running/],
    ["merge_conflict", "Needs you", "Merge conflict", /conflicts/],
    ["in_merge_queue", "Ready to merge", "In merge queue", /merge queue/],
  ])("%s shows %s on the row and names %s in the tooltip", (id, label, detail, reason) => {
    const status = SESSION_STATUSES.find((status) => status.id === id)!;
    expect(status.label).toBe(label);
    expect(status.detail).toBe(detail);
    expect(status.tooltip).toMatch(reason);
  });

  it("keeps collapsed rows independent of session and tab order", () => {
    const inputs = cases.map((test) => test.input as SessionStatusInput);
    expect(combinedSessionStatus(inputs).id).toBe("needs_permission");
    expect(combinedSessionStatus(inputs.reverse()).id).toBe("needs_permission");
  });

  it("agent attention wins over every PR and workspace state", () => {
    for (const test of cases.filter((test) => "branchStatus" in test.input || "work" in test.input)) {
      for (const activity of ["needs_permission", "needs_answer", "review_plan"] as const) {
        const status = sessionStatus({ ...test.input, tabs: [{ status: "waiting", activity }] } as SessionStatusInput);
        expect(status.id).toBe(activity);
        expect(status.label).toBe("Needs approval");
      }
    }
  });

  it("appends the open PR's number to the full label only", () => {
    const pr = { number: 781, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false };
    const failing = sessionStatus({ tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr } });
    expect(statusText(failing)).toBe("Checks failing · PR #781");
    expect(statusTooltip(failing)).toMatch(/PR #781\.$/);
    expect(statusText(sessionStatus({ tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { ...pr, checks: "SUCCESS" } } }))).toBe("Ready to merge · PR #781");
    expect(statusText(sessionStatus({ tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { ...pr, draft: true, checks: "PENDING" } } }))).toBe("Draft PR · PR #781");
    // Merged reads as it does on the screens: no number. Agent states never carry one.
    expect(statusText(sessionStatus({ tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { ...pr, state: "MERGED" } } }))).toBe("Merged");
    expect(statusText(sessionStatus({ tabs: [{ status: "in_progress" }], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr } }))).toBe("Working");
  });

  it("a collapsed row keeps the PR number of the session it picked", () => {
    const pr = { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false };
    const status = combinedSessionStatus([{ tabs: [], sharedBranch: true, branch: "f" }, { tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr } }]);
    expect(statusText(status)).toBe("Checks failing · PR #7");
  });

  it("returns frozen StatusDescription objects with 100% parity against the JSON-AST rule interpreter across all official cases and 500 randomized edge cases", () => {
    type Condition = { path: string; values: unknown[] };
    const compiledRules = rules.map((rule) => ({
      rule,
      when: (rule.when as Condition[][]).map((all) => all.map(({ path, values }) => ({ path: path.split("."), values }))),
    }));
    const matches = (value: unknown, pattern: unknown): boolean => {
      if (pattern && typeof pattern === "object" && !Array.isArray(pattern)) {
        return !!value && typeof value === "object" && Object.entries(pattern).every(([key, expected]) => matches((value as Record<string, unknown>)[key] ?? null, expected));
      }
      return value === pattern;
    };
    const holds = (value: unknown, path: readonly string[], at: number, values: readonly unknown[]): boolean => {
      for (let step = at; step < path.length; step += 1) {
        const key = path[step]!;
        if (key === "*") {
          if (!Array.isArray(value)) return false;
          for (const item of value) if (holds(item, path, step + 1, values)) return true;
          return false;
        }
        value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
      }
      for (const pattern of values) if (matches(value, pattern)) return true;
      return false;
    };
    const interpret = (input: SessionStatusInput): StatusDescription => {
      const branchStatus = input.branchStatus?.checked && input.branchStatus.branch === input.branch ? input.branchStatus : undefined;
      const known = { ...input, branchStatus };
      const { rule } = compiledRules.find(({ when }) => when.some((all) => all.every(({ path, values }) => holds(known, path, 0, values))))!;
      return {
        id: rule.id,
        label: rule.label,
        detail: rule.detail,
        icon: rule.icon,
        color: rule.color,
        tooltip: rule.tooltip,
        pr: "showsPr" in rule && rule.showsPr ? known.branchStatus?.pr?.number ?? null : null,
      };
    };

    // Every official case matches the reference interpreter and returns a frozen description.
    for (const testCase of cases) {
      const input = testCase.input as SessionStatusInput;
      const actual = sessionStatus(input);
      expect(actual).toEqual(interpret(input));
      expect(Object.isFrozen(actual)).toBe(true);
    }

    // Targeted edge cases: PR number 0, undefined checks, merged+uncommitted precedence, unknown activity.
    const edgeCases: SessionStatusInput[] = [
      { tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { number: 0, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false } } },
      { tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { number: 12, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: undefined as unknown as null, inMergeQueue: false } } },
      { tabs: [], branch: "f", work: "uncommitted", branchStatus: { branch: "f", checked: true, headMatches: false, pr: { number: 9, state: "MERGED", draft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", checks: null, inMergeQueue: false } } },
      { tabs: [{ status: "waiting", activity: "future_unknown" as unknown as AgentActivity }] },
      { tabs: [{ status: "in_progress", activity: "background" }, { status: "idle", activity: "stopping" }] },
      { tabs: [{ status: "waiting", activity: "needs_answer" }, { status: "in_progress", activity: "needs_permission" }] },
      { tabs: [{ status: "in_progress", activity: "background" }] },
      { tabs: [{ status: "in_progress" }, { status: "in_progress", activity: "going_on" }] },
      { tabs: [{ status: "completed", activity: "going_on" }, { status: "waiting", activity: "turn_failed" }] },
      { tabs: [{ status: "completed", activity: "turn_failed" }, { status: "idle", activity: "background" }] },
      { tabs: [{ status: "completed", activity: "turn_failed" }], work: "uncommitted" },
      { tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { number: 5, state: "OPEN", draft: true, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", checks: "ERROR", inMergeQueue: true } } },
      { tabs: [], branch: "f", branchStatus: { branch: "f", checked: true, headMatches: true, pr: { number: 6, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "EXPECTED", inMergeQueue: false } } },
    ];
    for (const input of edgeCases) {
      const actual = sessionStatus(input);
      expect(actual).toEqual(interpret(input));
      expect(Object.isFrozen(actual)).toBe(true);
    }

    // Seeded 500-case randomized parity sweep across tabs, PR states, work states, and flags.
    let seed = 0x10a7beef;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const pick = <T,>(items: readonly T[]): T => items[nextInt(items.length)]!;
    const tabStatuses: readonly StatusTab["status"][] = ["idle", "in_progress", "completed", "waiting"];
    const activities: readonly (AgentActivity | null | undefined)[] = [
      null, undefined, "needs_permission", "needs_answer", "review_plan", "setup_failed", "stopping", "setting_up", "background", "turn_failed", "going_on",
    ];
    const prStates = ["OPEN", "MERGED", "CLOSED"] as const;
    const mergeables = ["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const;
    const mergeStates = ["CLEAN", "BLOCKED", "DIRTY", "UNKNOWN"] as const;
    const checksValues = ["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED", null] as const;
    const workValues: readonly (WorkState | null | undefined)[] = ["uncommitted", "committed", "none", null, undefined];
    const boolOpt = [true, false, null, undefined] as const;

    const generated: SessionStatusInput[] = [];
    for (let i = 0; i < 500; i += 1) {
      const tabCount = nextInt(5);
      const tabs: StatusTab[] = [];
      for (let t = 0; t < tabCount; t += 1) {
        const status = pick(tabStatuses);
        const activity = pick(activities);
        tabs.push(activity === undefined ? { status } : { status, activity });
      }
      const branch = pick(["feat", "main", null, undefined] as const);
      const hasBs = nextInt(3) !== 0;
      const hasPr = nextInt(4) !== 0;
      const branchStatus = hasBs
        ? {
            branch: pick(["feat", "other"] as const),
            checked: nextInt(4) !== 0,
            headMatches: pick(boolOpt),
            pr: hasPr
              ? {
                  number: nextInt(10) === 0 ? 0 : 1 + nextInt(999),
                  state: pick(prStates),
                  draft: nextInt(3) === 0,
                  mergeable: pick(mergeables),
                  mergeStateStatus: pick(mergeStates),
                  checks: pick(checksValues),
                  inMergeQueue: nextInt(5) === 0,
                }
              : null,
          }
        : pick([null, undefined] as const);
      const input: SessionStatusInput = {
        tabs,
        branch,
        branchStatus,
        work: pick(workValues),
        started: pick(boolOpt),
        sharedBranch: pick(boolOpt),
      };
      generated.push(input);
      const actual = sessionStatus(input);
      expect(actual).toEqual(interpret(input));
      expect(Object.isFrozen(actual)).toBe(true);
    }

    // Combined status parity on random slices, preserving tie-breaking by first matching session.
    for (let i = 0; i < 50; i += 1) {
      const slice = generated.slice(i * 4, i * 4 + 4);
      const interpreted = slice.map(interpret);
      const expected = rules.map((r) => interpreted.find((s) => s.id === r.id)).find(Boolean) ?? interpret({ tabs: [] });
      expect(combinedSessionStatus(slice)).toEqual(expected);
    }
  });
});

describe("shared branch: the most recently active session carries the PR", () => {
  it.each(sharedCases)("$name", ({ members, shared }) => {
    expect([...sharedBranchSessions(members)].sort()).toEqual(shared);
  });

  it("only the carrier shows the PR state; the other shows its agent state", () => {
    const pr = { number: 9, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false };
    const branchStatus = { branch: "f", checked: true, headMatches: true, pr };
    const shared = sharedBranchSessions([{ id: "a", project: "/r", branch: "f", activeAt: "2026-11-11T10:00:00Z" }, { id: "b", project: "/r", branch: "f", activeAt: "2026-11-11T09:00:00Z" }]);
    // The runtime drops the branch's PR and workspace facts from every session that does not carry it.
    const input = (id: string, tabs: SessionStatusInput["tabs"]): SessionStatusInput => shared.has(id) ? { tabs, branch: "f", sharedBranch: true } : { tabs, branch: "f", branchStatus, work: "uncommitted" };
    expect(statusText(sessionStatus(input("a", [{ status: "idle" }])))).toBe("Checks failing · PR #9");
    expect(sessionStatus(input("b", [{ status: "idle" }])).id).toBe("shares_branch");
    expect(sessionStatus(input("b", [{ status: "in_progress" }])).label).toBe("Working");
    expect(sessionStatus(input("b", [{ status: "waiting", activity: "needs_answer" }])).label).toBe("Needs approval");
  });
});
