import { ArrowUpRight } from "lucide-react";
import { useBootstrap } from "@/api/queries";
import type { Card } from "@/api/types";
import { useDevicePrefs } from "@/lib/devicePrefs";
import { externalLinkProps, resolveLinkTarget } from "@/lib/links";
import { browserOnlineStore } from "@/lib/offlineState";
import { safeHttpUrl } from "@/lib/safeUrl";
import { useStore } from "@/lib/store";

/**
 * The home page of the site an article came from: the feed's site address, else the origin of the article's own.
 * Nothing with no usable address, nor offline, where it could not open (as Open original is not offered there).
 */
function useSite(siteUrl: string | undefined, articleUrl: string | undefined): { href: string; host: string } | undefined {
  const online = useStore(browserOnlineStore);
  const page = safeHttpUrl(articleUrl);
  const href = safeHttpUrl(siteUrl) ?? (page ? `${new URL(page).origin}/` : undefined);
  return online && href ? { href, host: new URL(href).hostname.replace(/^www\./, "") } : undefined;
}

/** The line under an article's byline: the site's host name, linking to its home page. */
export function SourceLine({ siteUrl, articleUrl }: { siteUrl: string | undefined; articleUrl: string | undefined }) {
  const target = resolveLinkTarget(useDevicePrefs().linkTarget);
  const site = useSite(siteUrl, articleUrl);
  if (!site) return null;
  return (
    <p className="flex text-sm text-fg2">
      <a href={site.href} {...externalLinkProps(target)} aria-label={`${site.host}, opens the website`} className="inline-flex min-h-11 min-w-0 items-center gap-1 underline-offset-4 hover:underline focus-visible:underline">
        <span className="min-w-0 wrap-anywhere">{site.host}</span>
        <ArrowUpRight aria-hidden="true" className="size-4 shrink-0" />
      </a>
    </p>
  );
}

/** The line's room in the loading article: held by the line's own rule, and when no list says what is loading. */
export function SourceLineRoom({ card }: { card?: Card }) {
  const feed = useBootstrap().data?.feeds.find((f) => f.id === card?.feed_id);
  const online = useStore(browserOnlineStore);
  const site = useSite(feed?.site_url, card?.url);
  return (card ? site : online) ? <div data-testid="loading-source-room" className="min-h-11" /> : null;
}
