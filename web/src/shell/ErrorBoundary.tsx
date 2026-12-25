import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { useLocation } from "react-router";
import { ApiError } from "@/api/client";
import { handFocusOn } from "@/lib/handFocusOn";
import { ChunkLoadError, resetFailedScreens, retryFailedScreens } from "@/lib/lazyScreen";
import { offlineStore } from "@/lib/offlineState";
import { useStore } from "@/lib/store";
import { useLatestRef } from "@/lib/useLatestRef";
import { EmptyState } from "@/ui/EmptyState";
import { FailedBlock } from "@/ui/FailedBlock";
import { Button } from "@/ui/button";

interface State {
  failed: boolean;
  /** The failure was a screen that could not be downloaded, not a rendering error. */
  chunk: boolean;
}

interface Props {
  children: ReactNode;
  /** A change of this value (the address) clears the error: going somewhere else must not keep the message up. */
  resetKey?: string;
}

/**
 * A screen that could not be downloaded: said like any read that failed, with the cause. It is downloaded again when
 * Kipple answers again after it did not, and with "Try again".
 */
function NotDownloaded({ onAgain }: { onAgain: () => void }) {
  const { online } = useStore(offlineStore);
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState(false);
  const retry = async () => {
    setBusy(true);
    const r = await retryFailedScreens();
    setBusy(false);
    setAnswered(r === "other");
    if (r === "again") onAgain();
  };
  const latest = useLatestRef(retry);
  const was = useRef(online);
  useEffect(() => {
    if (online && !was.current) void latest.current();
    was.current = online;
  }, [online, latest]);
  return (
    <div ref={handFocusOn}>
      <FailedBlock what="This screen" error={answered ? null : new ApiError(0, "network")} busy={busy} onRetry={() => void retry()} />
    </div>
  );
}

/**
 * The last line: an error thrown while rendering shows a message with a way out instead of a blank page. "Try
 * again" re-renders in place (a passing glitch); "Go to Unread" leaves the address that may have caused it and loads the
 * app fresh. A screen that could not be downloaded has its own message. Moving to another address clears either.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, chunk: false };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, chunk: error instanceof ChunkLoadError };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Kipple hit an error while drawing the page", error, info.componentStack);
  }

  override componentDidUpdate(prev: Props): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      // A screen that failed to download is tried afresh when it is next opened, not only through "Try again".
      resetFailedScreens();
      this.setState({ failed: false, chunk: false });
    }
  }

  private tryAgain = (): void => {
    this.setState({ failed: false, chunk: false });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (this.state.chunk) return <NotDownloaded onAgain={this.tryAgain} />;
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
 * The boundary for the routed app and for the screen in its shell, which keeps the navigation and the offline notice
 * around a screen that failed: it clears itself when the address changes. Must sit inside the router.
 */
export function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>;
}
