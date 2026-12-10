import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';

/** One sub-conversation as `GET /api/providers/sessions/:id/children` lists it. */
type ChildSession = {
  id: string;
  provider: LLMProvider;
  summary: string;
  model: string | null;
  lastActivity: string;
};

type SidebarChildSessionsProps = {
  parentSessionId: string;
  count: number;
  selectedSessionId: string | null;
  currentTime: Date;
  onSelect: (child: ChildSession) => void;
  t: TFunction;
};

/**
 * Rendered by SidebarSessionItem and SidebarRecentConversations under a chat that has sub-conversations (orchestration
 * sub-tasks, engine CLIs its agent ran — ORCHESTRATION-PLAN §18.2): a collapsed "하위 N" that lists them when opened.
 * They open like any session; deleting or archiving the chat takes them along on the server.
 */
export default function SidebarChildSessions({ parentSessionId, count, selectedSessionId, currentTime, onSelect, t }: SidebarChildSessionsProps) {
  // Whether the user opened the list: closed by default so a chat with many sub-tasks does not crowd the sidebar.
  const [expanded, setExpanded] = useState(false);
  // The sub-conversations, read when the list opens (the list payloads carry only the count); null while loading.
  const [children, setChildren] = useState<ChildSession[] | null>(null);

  // re-read on every open, and while open whenever the count moves: sub-tasks are added while the chat runs
  useEffect(() => {
    if (!expanded) return;
    api.childSessions(parentSessionId)
      .then((response) => response.json() as Promise<{ data?: { sessions?: ChildSession[] } }>)
      .then((payload) => setChildren(payload.data?.sessions ?? []))
      .catch(() => setChildren((current) => current ?? []));
  }, [expanded, count, parentSessionId]);

  const toggle = () => setExpanded((current) => !current);

  const open = (event: MouseEvent<HTMLAnchorElement>, child: ChildSession) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect(child);
  };

  return (
    <div className="ml-7 mt-0.5" data-testid="child-sessions">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        className="flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
      >
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {t('sessions.subSessions', { count, defaultValue: 'Sub-sessions {{count}}' })}
      </button>
      {expanded && (
        <div className="mt-0.5 space-y-0.5 border-l border-border/60 pl-2">
          {children === null ? (
            <Loader2 className="ml-1 h-3 w-3 animate-spin text-muted-foreground" aria-label="Loading sub-sessions" />
          ) : children.map((child) => {
            const age = formatCompactAge(child.lastActivity, currentTime);
            return (
              <a
                key={child.id}
                href={`/session/${child.id}`}
                onClick={(event) => open(event, child)}
                data-testid="child-session-row"
                className={cn(
                  'flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors',
                  selectedSessionId === child.id ? 'bg-primary/10 text-foreground' : 'text-foreground hover:bg-accent/60',
                )}
              >
                <LLMProviderLogo provider={child.provider} className="h-3 w-3 flex-shrink-0" />
                <span className="min-w-0 flex-1 truncate text-[12px]" title={child.summary}>{child.summary || child.id}</span>
                {child.model && <span className="max-w-20 flex-shrink-0 truncate text-[10px] text-muted-foreground">{child.model}</span>}
                {age && <span className="flex-shrink-0 text-[10px] tabular-nums text-muted-foreground">{age}</span>}
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
}
