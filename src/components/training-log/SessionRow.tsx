"use client";

import { Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/contexts/LanguageContext';
import { cn } from '@/lib/utils';

export interface SessionRowProps {
  /** One button per session, in order; empty when the day has one session. */
  buttons: Array<{ id: string; label: string }>;
  activeId: string | null;
  canAdd: boolean;
  disabled?: boolean;
  onSelect: (sessionId: string) => void;
  onAdd: () => void;
}

/** The sessions of the selected day: a button each, and "+" for another one. Pure UI. */
export function SessionRow({ buttons, activeId, canAdd, disabled, onSelect, onAdd }: SessionRowProps) {
  const { t } = useI18n();
  if (buttons.length === 0 && !canAdd) return null;

  return (
    <div role="group" aria-label={t('dashboard.sessions')} className="flex flex-wrap items-center gap-2">
      {buttons.map(({ id, label }) => {
        const active = id === activeId;
        return (
          <Button
            key={id}
            variant="outline"
            size="sm"
            aria-pressed={active}
            title={label}
            aria-label={label}
            onClick={() => onSelect(id)}
            disabled={disabled}
            className={cn(
              "h-9 min-w-0 max-w-full rounded-full px-3.5 text-[13px]",
              active
                ? "border-primary bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                : "text-muted-foreground"
            )}
          >
            <span className="truncate">{label}</span>
          </Button>
        );
      })}
      {canAdd && (
        <Button
          variant="outline"
          size="icon"
          onClick={onAdd}
          disabled={disabled}
          title={t('log.addSession')}
          aria-label={t('log.addSession')}
          className="h-9 w-9 shrink-0 rounded-full text-muted-foreground"
        >
          <Plus className="h-4 w-4" />
        </Button>
      )}
    </div>
  );
}
