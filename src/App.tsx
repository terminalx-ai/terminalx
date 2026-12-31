import { lazy, Suspense } from "react";
import { LocalRuntimeNotice } from "@/components/LocalRuntimeNotice";
import { StartupDiagnostics } from "@/components/StartupDiagnostics";
import { ConfirmDialogHost } from "@/components/ui/ConfirmDialog";
import { McpGatewayApprovalHost } from "@/components/mcp/McpGatewayApprovalHost";
import { ConnectAppHost } from "@/components/mcp/ConnectAppDialog";
import { SignInRequestHost } from "@/components/mcp/SignInRequestHost";
import { TransferProjectDialogHost } from "@/components/transfer/transferDialogStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppShell } from "@/components/layout/AppShell";
import { isCompactWindow } from "@/lib/appWindow";
import { useNativeMenus } from "@/lib/nativeMenuBridge";
import { useGitForWindowsCheck } from "@/lib/gitForWindows";
import { useSendFeedbackRequested } from "@/lib/localDiagnostics";
import { useSupportReportRequested } from "@/lib/supportReportDialog";
import { useIssueConfirmationNeeded } from "@/lib/issueConfirmationSignal";

const FloatingShell = lazy(() => import("@/components/floating/FloatingShell").then((m) => ({ default: m.FloatingShell })));
const IssueConfirmation = lazy(() => import("@/components/issues/IssueConfirmation").then((m) => ({ default: m.IssueConfirmation })));
const SupportReportDialog = lazy(() => import("@/components/SupportReportDialog").then((m) => ({ default: m.SupportReportDialog })));
const SendFeedbackDialog = lazy(() => import("@/components/SendFeedbackDialog").then((m) => ({ default: m.SendFeedbackDialog })));

function LazyGlobalDialogs() {
  const issueConfirmationNeeded = useIssueConfirmationNeeded();
  const supportRequested = useSupportReportRequested();
  const feedbackRequested = useSendFeedbackRequested();
  return (
    <Suspense fallback={null}>
      {issueConfirmationNeeded && <IssueConfirmation />}
      {supportRequested && <SupportReportDialog />}
      {feedbackRequested && <SendFeedbackDialog />}
    </Suspense>
  );
}

/**
 * Every window loads this page. The main one draws the workbench; chat
 * windows draw sessions in a compact shell. Stores run per window, and the
 * backend is the shared source of truth.
 */
export default function App() {
  useNativeMenus();
  useGitForWindowsCheck();
  return (
    <TooltipProvider>
      {isCompactWindow() ? (
        <Suspense fallback={null}>
          <FloatingShell />
        </Suspense>
      ) : (
        <>
          <AppShell />
          <McpGatewayApprovalHost />
          <ConnectAppHost />
          <SignInRequestHost />
          <LazyGlobalDialogs />
        </>
      )}
      <LocalRuntimeNotice />
      <StartupDiagnostics />
      <ConfirmDialogHost />
      <TransferProjectDialogHost />
    </TooltipProvider>
  );
}
