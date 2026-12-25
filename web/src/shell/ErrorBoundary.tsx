import { Component, Suspense, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { ApiError, authStore, CAUSE_PHRASE, failureCause } from "@/api/client";
import { useBootstrap } from "@/api/queries";
import { handFocusOn } from "@/lib/handFocusOn";
import { ChunkLoadError, resetFailedScreens, retryFailedScreens } from "@/lib/lazyScreen";
import { offlineStore, setSessionExpired } from "@/lib/offlineState";
import { reloadToSignIn } from "@/lib/reload";
import { useStore } from "@/lib/store";
import { useLatestRef } from "@/lib/useLatestRef";
import { EmptyState } from "@/ui/EmptyState";
import { Modal } from "@/ui/kit";
import { WHY } from "@/ui/LoadFailed";
import { Button } from "@/ui/button";

interface State {
  failed: boolean;
  error: unknown;
}

interface Props {
  children: ReactNode;
  /** A change of this value (the address) clears the error: going somewhere else must not keep the message up. */
  resetKey?: string;
  /** What stands for a screen that could not be downloaded; `again` draws the children afresh. */
  notDownloaded?: (again: () => void) => ReactNode;
  /** Only a failed download is this boundary's: an error of any other kind goes on to the next one. */
  downloadOnly?: boolean;
}

/**
 * The way back from a failed download: it is downloaded again when Kipple answers again after it did not, and with
 * "Try again". The cause is known only when the app is offline, or once the server has been asked and did not answer.
 * The page is left for the expired sign-in in front of Kipple only by a press, and never for a message that has gone.
 */
function useDownloadAgain(onAgain: () => void) {
  const { online } = useStore(offlineStore);
  const [busy, setBusy] = useState(false);
  const [unanswered, setUnanswered] = useState(false);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const retry = async (pressed: boolean) => {
    setBusy(true);
    const r = await retryFailedScreens(() => shown.current && window.location.reload());
    if (r === "signedOut") setSessionExpired();
    if (!shown.current || r === "reloading") return; // the message has gone, or the page is going: nothing more to say
    if (r === "signedOut" && pressed) return reloadToSignIn();
    setBusy(false);
    setUnanswered(r === "unreachable");
    if (r === "again") onAgain();
  };
  const latest = useLatestRef(retry);
  const was = useRef(online);
  useEffect(() => {
    if (online && !was.current) void latest.current(false);
    was.current = online;
  }, [online, latest]);
  const cause = online && !unanswered ? null : failureCause(new ApiError(0, "network"));
  return { online, busy, cause, retry: () => void retry(true) };
}

/**
 * A screen that could not be downloaded, in place of the screen. Inside the shell (`inShell`) the offline notice says
 * the cause while it is up, so the message does not. `onLeave`: a way out, where there is no navigation around it.
 */
function NotDownloaded({ onAgain, inShell, onLeave }: { onAgain: () => void; inShell?: boolean; onLeave?: () => void }) {
  const { online, busy, cause, retry } = useDownloadAgain(onAgain);
  const noticeUp = inShell && !online;
  return (
    <div ref={handFocusOn} className="kp-end-room h-full overflow-y-auto">
      <EmptyState
        role="alert"
        title={cause && !noticeUp ? CAUSE_PHRASE[cause] : "This screen didn't load"}
        why={noticeUp ? "Try again once you're back." : cause ? WHY[cause] : undefined}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="solid" disabled={busy} onClick={retry}>
              Try again
            </Button>
            {onLeave ? <Button onClick={onLeave}>Go to Unread</Button> : null}
          </div>
        }
      />
    </div>
  );
}

/** The same for a dialog, in a dialog of its own: what it was opened from stays as it is. */
function DialogNotDownloaded({ onAgain, onClose }: { onAgain: () => void; onClose: () => void }) {
  const { busy, cause, retry } = useDownloadAgain(onAgain);
  // Opened again after this, it is downloaded afresh.
  useEffect(() => () => void resetFailedScreens(), []);
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={cause ? CAUSE_PHRASE[cause] : "This didn't load"}
      description={cause ? WHY[cause] : undefined}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="solid" disabled={busy} onClick={retry}>
            Try again
          </Button>
        </>
      }
    />
  );
}

/** Around a dialog whose code is downloaded when it is first opened (lazyScreen): nothing while it loads, and its own message if it cannot be. */
export function LazyDialog({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return (
    <ErrorBoundary downloadOnly notDownloaded={(again) => <DialogNotDownloaded onAgain={again} onClose={onClose} />}>
      <Suspense fallback={null}>{children}</Suspense>
    </ErrorBoundary>
  );
}

/**
 * The last line: an error thrown while rendering shows a message with a way out instead of a blank page. "Try
 * again" re-renders in place (a passing glitch); "Go to Unread" leaves the address that may have caused it and loads the
 * app fresh. A screen that could not be downloaded has its own message. Moving to another address clears either.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Kipple hit an error while drawing the page", error, info.componentStack);
  }

  override componentDidUpdate(prev: Props): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      // A screen that failed to download is tried afresh when it is next opened, not only through "Try again".
      resetFailedScreens();
      this.setState({ failed: false, error: null });
    }
  }

  private tryAgain = (): void => {
    this.setState({ failed: false, error: null });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (this.state.error instanceof ChunkLoadError) return this.props.notDownloaded?.(this.tryAgain) ?? <NotDownloaded onAgain={this.tryAgain} />;
    if (this.props.downloadOnly) throw this.state.error;
    return (
      <EmptyState
        role="alert"
        title="Something went wrong"
        why="Kipple couldn't show this page. Try again, or go back to Unread."
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={this.tryAgain}>Try again</Button>
            <Button onClick={() => window.location.assign("/l/unread")}>
              Go to Unread
            </Button>
          </div>
        }
      />
    );
  }
}

/**
 * The boundary for the routed app and, with `inShell`, for the screen in its shell, which keeps the navigation and the
 * offline notice around a screen that failed: it clears itself when the address changes. Must sit inside the router.
 */
export function RoutedErrorBoundary({ children, inShell }: { children: ReactNode; inShell?: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // Without the shell there is no navigation. Signed in, Unread is a step inside the app: it needs no answer from the
  // server. Not before the first setup is done, which every address leads to until then (Gate).
  const settingUp = useBootstrap(false).data?.user.setup_pending === true;
  const onLeave = useStore(authStore) === "in" && !settingUp && !inShell ? () => void navigate("/l/unread") : undefined;
  return (
    <ErrorBoundary resetKey={pathname} notDownloaded={(again) => <NotDownloaded onAgain={again} inShell={inShell} onLeave={onLeave} />}>
      {children}
    </ErrorBoundary>
  );
}
