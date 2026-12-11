import { useEffect, useState } from 'react';
import { ChevronDown, CornerDownRight, Loader2 } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { WorkingChildMark } from '@/modules/sidebar/SessionStatusIcon';

/** One sub-conversation as `GET /api/providers/sessions/:id/children` lists it. */
type ChildSession = {
  id: string;
  provider: LLMProvider;
  summary: string;
  model: string | null;
  lastActivity: string;
};

type SubSessionCountProps = {
  count: number;
  open: boolean;
  t: TFunction;
};

/**
 * Used by SidebarSessionItem and SidebarRecentConversations: the mark a chat with sub-conversations carries inside its
 * own row (no extra line), hinting that double-clicking the selected row shows or hides them.
 */
export function SubSessionCount({ count, open, t }: SubSessionCountProps) {
  const label = t('sessions.subSessions', { count, defaultValue: 'Sub-sessions {{count}}' });
  const hint = t('sessions.subSessionsHint', { defaultValue: 'Double-click the selected chat to show or hide them' });
  return (
    <span
      className="flex flex-shrink-0 items-center gap-0.5 text-[10px] tabular-nums text-muted-foreground"
      title={`${label} · ${hint}`}
      aria-label={label}
      data-testid="sub-session-count"
    >
      {open ? <ChevronDown className="h-3 w-3" /> : <CornerDownRight className="h-3 w-3" />}
      {count}
    </span>
  );
}

type SidebarChildSessionsProps = {
  parentSessionId: string;
  /** Whether the row above has them shown; nothing is rendered or read while false. */
  open: boolean;
  count: number;
  selectedSessionId: string | null;
  currentTime: Date;
  t: TFunction;
  onSelect: (child: ChildSession) => void;
};

/**
 * Rendered by SidebarSessionItem and SidebarRecentConversations under a chat that has sub-conversations (orchestration
 * sub-tasks, engine CLIs its agent ran — ORCHESTRATION-PLAN §18.2) while that row has them open.
 * They open like any session; deleting or archiving the chat takes them along on the server.
 */
export default function SidebarChildSessions({ parentSessionId, open, count, selectedSessionId, currentTime, t, onSelect }: SidebarChildSessionsProps) {
  // The sub-conversations, read when the list opens (the list payloads carry only the count); null while loading.
  const [children, setChildren] = useState<ChildSession[] | null>(null);

  // re-read on every open, and while open whenever the count moves: sub-tasks are added while the chat runs
  useEffect(() => {
    if (!open) return;
    api.childSessions(parentSessionId)
      .then((response) => response.json() as Promise<{ data?: { sessions?: ChildSession[] } }>)
      .then((payload) => setChildren(payload.data?.sessions ?? []))
      .catch(() => setChildren((current) => current ?? []));
  }, [open, count, parentSessionId]);

  const openChild = (event: MouseEvent<HTMLAnchorElement>, child: ChildSession) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect(child);
  };

  if (!open) return null;

  return (
    <div className="ml-7 mt-0.5" data-testid="child-sessions">
      <div className="space-y-0.5 border-l border-border/60 pl-2">
        {children === null ? (
          <Loader2 className="ml-1 h-3 w-3 animate-spin text-muted-foreground" aria-label="Loading sub-sessions" />
        ) : children.map((child) => {
          const age = formatCompactAge(child.lastActivity, currentTime);
          return (
            <a
              key={child.id}
              href={`/session/${child.id}`}
              onClick={(event) => openChild(event, child)}
              data-testid="child-session-row"
              className={cn(
                'flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors',
                selectedSessionId === child.id ? 'bg-primary/10 text-foreground' : 'text-foreground hover:bg-accent/60',
              )}
            >
              <LLMProviderLogo provider={child.provider} className="h-3 w-3 flex-shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[12px]" title={child.summary}>{child.summary || child.id}</span>
              {child.model && <span className="max-w-20 flex-shrink-0 truncate text-[10px] text-muted-foreground">{child.model}</span>}
              <WorkingChildMark parentSessionId={parentSessionId} childSessionId={child.id} t={t} />
              {age && <span className="flex-shrink-0 text-[10px] tabular-nums text-muted-foreground">{age}</span>}
            </a>
          );
        })}
      </div>
    </div>
  );
}
