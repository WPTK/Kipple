import type { ComponentProps, ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { useDevicePrefs } from "@/lib/devicePrefs";
import { actionIcon, actionLabel } from "@/lib/itemActionTable";
import { externalLinkProps, resolveLinkTarget } from "@/lib/links";
import { browserOnlineStore } from "@/lib/offlineState";
import { safeHttpUrl } from "@/lib/safeUrl";
import { sendItemEvent } from "@/lib/statsSender";
import { useStore } from "@/lib/store";
import { Icon } from "@/ui/Icon";

/**
 * A real link to an article's original page, so a long press or a right click gets the browser's own link menu. The
 * browser follows it, in this tab or a new one as openExternal would, and the open is recorded as the Open original
 * action records it; that send outlives a same-tab navigation.
 * shortcut: an open picked from the browser's own link menu is not seen by the page, so it is not counted; there is no
 * event to hook until browsers offer one.
 */
function OriginalLink({ itemId, url, ...rest }: { itemId: string; url: string } & Omit<ComponentProps<"a">, "href">) {
  const target = resolveLinkTarget(useDevicePrefs().linkTarget);
  const record = () => sendItemEvent("open_original", itemId);
  return (
    <a
      {...rest}
      href={url}
      {...externalLinkProps(target)}
      onClick={record}
      // The middle button opens a link in a new tab and fires no click.
      onAuxClick={(e) => {
        if (e.button === 1) record();
      }}
    />
  );
}

/**
 * The open article's title as that link; with no address (or offline) it is plain text. The heading around it keeps
 * the title alone as its name (ArticlePane), and the link's own name says where it goes.
 */
export function TitleLink({ itemId, url, title, children }: { itemId: string; url: string | undefined; title: string; children: ReactNode }) {
  if (!url) return children;
  return (
    <OriginalLink
      itemId={itemId}
      url={url}
      aria-label={`${title}, opens the original`}
      // On a touch screen one line of title is made 44 px tall downwards only, into the gap under it: above it is the
      // feed name's own target. The negative margin keeps the layout where it was.
      className="relative block w-fit max-w-full underline-offset-4 hover:underline focus-visible:underline any-pointer-coarse:-mb-3 any-pointer-coarse:min-w-11 any-pointer-coarse:pb-3"
    >
      {children}
      <TitleMark />
    </OriginalLink>
  );
}

/**
 * The arrow after a linked title, which the loading article draws too so its title wraps where the open one's will.
 * It stays with the last word: a word joiner before it, drawn by CSS so the heading's text is the title alone.
 */
export function TitleMark() {
  return (
    <span className="whitespace-nowrap before:content-['\2060']">
      <ArrowUpRight aria-hidden="true" className="ms-1 inline size-[0.7em] text-fg2" />
    </span>
  );
}

/** Whether an article's title links to its original: a usable address, with the browser online (ArticlePane's rule). */
export function useTitleLinked(url: string | undefined): boolean {
  return useStore(browserOnlineStore) && !!safeHttpUrl(url);
}

/** Open original again, where the reading ends. */
export function OriginalAtEnd({ itemId, url }: { itemId: string; url: string | undefined }) {
  if (!url) return null;
  return (
    <p className="kp-ui mx-auto mt-6 flex max-w-[min(var(--kp-col),100%)] text-sm">
      <OriginalLink itemId={itemId} url={url} className="inline-flex min-h-11 items-center gap-2 text-link underline underline-offset-2">
        <Icon of={actionIcon("openOriginal")} size="sm" />
        {actionLabel("openOriginal")}
      </OriginalLink>
    </p>
  );
}
