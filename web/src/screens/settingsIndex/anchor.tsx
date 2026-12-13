import type { ReactNode } from "react";
import { useInRouterContext, useSearchParams } from "react-router";

function Anchor({ id, found, children }: { id: string; found: boolean; children: ReactNode }) {
  return (
    <div id={`setting-${id}`} data-setting-anchor="" tabIndex={-1} data-route-focus={found ? "" : undefined} className="min-w-0 outline-none">
      {children}
    </div>
  );
}

function FoundAnchor({ id, children }: { id: string; children: ReactNode }) {
  const [params] = useSearchParams();
  return (
    <Anchor id={id} found={params.get("find") === id}>
      {children}
    </Anchor>
  );
}

/**
 * Wraps one setting or action on a Settings page so a search result can take a person to it: a div with the id
 * `setting-<id>`, focusable by script, that takes the shell's arrival focus when the URL says `?find=<id>`. Everything a
 * person can change on a page sits inside one; a row of data (a device, a saved search) is marked `data-search-skip`.
 * A section drawn on its own, outside a router (a test), is never the one found.
 */
export function SettingAnchor({ id, children }: { id: string; children: ReactNode }) {
  const routed = useInRouterContext();
  return routed ? <FoundAnchor id={id}>{children}</FoundAnchor> : <Anchor id={id} found={false}>{children}</Anchor>;
}
