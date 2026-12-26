'use client';
import React, { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useI18n } from '@/contexts/LanguageContext';
import type { TranslationKey } from '@/i18n';
import {
  DEFAULT_SYNC_CONFIG,
  HEALTH_GROUPS,
  LOOKBACK_DAYS,
  MIN_INTERVAL_MINUTES,
  clampInt,
  type HealthGroup,
  type HealthSyncConfig,
  type IngestError,
} from '@/lib/health/config';
import type { DropReason } from '@/lib/health/ingest';
import { friendlyErrorMessage } from '@/lib/errorMessages';
import { getHealthSync, saveHealthSyncConfig, type HealthSyncState } from '@/services/healthSyncService';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

const GROUP_LABELS: Record<HealthGroup, TranslationKey> = {
  activity: 'healthSync.group.activity',
  recovery: 'healthSync.group.recovery',
  sleep: 'healthSync.group.sleep',
  body: 'healthSync.group.body',
};

const REASON_LABELS: Record<DropReason, TranslationKey> = {
  not_a_number: 'healthSync.reason.notANumber',
  out_of_range: 'healthSync.reason.outOfRange',
  invalid_block: 'healthSync.reason.invalidBlock',
  invalid_date: 'healthSync.reason.invalidDate',
  date_out_of_window: 'healthSync.reason.dateOutOfWindow',
  duplicate_date: 'healthSync.reason.duplicateDate',
  missing_at: 'healthSync.reason.missingTime',
  invalid_at: 'healthSync.reason.invalidTime',
  at_out_of_window: 'healthSync.reason.timeOutOfWindow',
  missing_pair: 'healthSync.reason.missingPair',
  bad_sleep_window: 'healthSync.reason.badSleepWindow',
  group_disabled: 'healthSync.reason.groupDisabled',
  too_many_entries: 'healthSync.reason.tooManyEntries',
};

const ERROR_LABELS: Record<IngestError, TranslationKey> = {
  too_large: 'healthSync.error.tooLarge',
  bad_json: 'healthSync.error.badJson',
  bad_version: 'healthSync.error.badVersion',
  server_error: 'healthSync.error.server',
};

const LOOKBACK_OPTIONS = Array.from({ length: LOOKBACK_DAYS.max - LOOKBACK_DAYS.min + 1 }, (_, i) => LOOKBACK_DAYS.min + i);

/** Owner only (the page checks): what the iOS Shortcut should send, and how its last posts went. */
export function HealthSyncCard({ uid }: { uid: string }) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const [state, setState] = useState<HealthSyncState | null>(null);
  const [form, setForm] = useState<HealthSyncConfig>(DEFAULT_SYNC_CONFIG);
  /** The interval as typed: it may be empty while editing. */
  const [interval, setIntervalText] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let ignore = false;
    setLoadError(null);
    getHealthSync(uid).then(
      loaded => {
        if (ignore) return;
        setState(loaded);
        setForm(loaded.config);
        setIntervalText(String(loaded.config.minIntervalMinutes));
      },
      (error: unknown) => {
        console.error('[HealthSyncCard] load failed:', error);
        // No form over an unknown config: a save would overwrite it with the defaults.
        if (!ignore) setLoadError(friendlyErrorMessage(error, t('healthSync.loadErrorDesc')));
      },
    );
    return () => { ignore = true; };
    // `t` is intentionally left out: a language switch must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, attempt]);

  const typedInterval = interval === '' ? DEFAULT_SYNC_CONFIG.minIntervalMinutes : clampInt(Number(interval), MIN_INTERVAL_MINUTES);
  const next: HealthSyncConfig = { ...form, minIntervalMinutes: typedInterval };
  const isDirty = state !== null && JSON.stringify(next) !== JSON.stringify(state.config);

  async function save() {
    if (!state || !isDirty) return;
    setSaving(true);
    try {
      await saveHealthSyncConfig(uid, next);
      setState({ ...state, config: next });
      setForm(next);
      setIntervalText(String(next.minIntervalMinutes));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      console.error('[HealthSyncCard] save failed:', error);
      toast({
        title: t('common.saveErrorTitle'),
        description: friendlyErrorMessage(error, t('healthSync.saveErrorDesc')),
        variant: 'destructive',
      });
    } finally {
      setSaving(false);
    }
  }

  const when = (ms: number) => format(ms, t('healthSync.dateTime'), { locale });
  const label = (labels: Record<string, TranslationKey>, code: string) => (labels[code] ? t(labels[code]) : code);

  let body: React.ReactNode;
  if (loadError) {
    body = (
      <div className="space-y-3" role="alert">
        <p className="text-[13px] text-destructive">{loadError}</p>
        <Button variant="outline" className="h-11" onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</Button>
      </div>
    );
  } else if (!state) {
    body = (
      <p className="flex items-center gap-2 text-[15px] text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin text-primary" /> {t('healthSync.loading')}
      </p>
    );
  } else {
    const { lastSuccess, problems } = state;
    body = (
      <>
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="health-sync-enabled" className="min-w-0 flex-1 text-[15px]">{t('healthSync.enabled')}</Label>
          <Switch
            id="health-sync-enabled"
            checked={form.enabled}
            onCheckedChange={enabled => setForm({ ...form, enabled })}
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="health-sync-lookback">{t('healthSync.lookback')}</Label>
            <Select value={String(form.lookbackDays)} onValueChange={v => setForm({ ...form, lookbackDays: Number(v) })}>
              <SelectTrigger id="health-sync-lookback"><SelectValue /></SelectTrigger>
              <SelectContent>
                {LOOKBACK_OPTIONS.map(n => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-[13px] text-muted-foreground">{t('healthSync.lookbackHint')}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="health-sync-interval">{t('healthSync.interval')}</Label>
            <Input
              id="health-sync-interval"
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={interval}
              onChange={e => setIntervalText(e.target.value.replace(/\D/g, ''))}
              onBlur={() => setIntervalText(String(typedInterval))}
            />
            <p className="text-[13px] text-muted-foreground">{t('healthSync.intervalHint', MIN_INTERVAL_MINUTES)}</p>
          </div>
        </div>

        <div className="space-y-3 border-t pt-5">
          <p className="eyebrow">{t('healthSync.groups')}</p>
          {HEALTH_GROUPS.map(group => {
            const last = lastSuccess[group];
            return (
              <div key={group} className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor={`health-sync-${group}`} className="text-[15px]">{t(GROUP_LABELS[group])}</Label>
                  <p className="text-[13px] text-muted-foreground">
                    {t('healthSync.lastSuccess', { when: last === undefined ? t('healthSync.never') : when(last) })}
                  </p>
                </div>
                <Switch
                  id={`health-sync-${group}`}
                  checked={form.groups[group]}
                  onCheckedChange={on => setForm({ ...form, groups: { ...form.groups, [group]: on } })}
                />
              </div>
            );
          })}
        </div>

        <div className="space-y-3 border-t pt-5 text-[13px]">
          <p className="eyebrow">{t('healthSync.problems')}</p>
          <p className="text-muted-foreground">
            {problems.lastError
              ? t('healthSync.lastError', { what: label(ERROR_LABELS, problems.lastError.code), when: when(problems.lastError.at) })
              : t('healthSync.noError')}
          </p>
          {problems.dropped.length === 0 ? (
            <p className="text-muted-foreground">{t('healthSync.noDropped')}</p>
          ) : (
            <>
              <p className="text-muted-foreground">{t('healthSync.dropped')}</p>
              <ul className="space-y-1.5">
                {problems.dropped.map(({ group, field, reason }, i) => (
                  <li key={i} className="break-words">
                    {t(GROUP_LABELS[group])}: <code className="break-all">{field}</code>{' '}
                    <span className="text-muted-foreground">({label(REASON_LABELS, reason)})</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t pt-4">
          <Button onClick={save} disabled={saving || !isDirty} className="h-11 min-w-[150px]">
            {saving ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('common.saving')}</> : t('healthSync.saveButton')}
          </Button>
          {saved ? (
            <span className="flex items-center gap-1 text-[13px] text-success" aria-live="polite">
              <CheckCircle2 className="h-4 w-4" /> {t('profile.saved')}
            </span>
          ) : isDirty ? (
            <span className="text-[13px] text-muted-foreground" aria-live="polite">{t('common.unsavedChanges')}</span>
          ) : null}
        </div>
      </>
    );
  }

  return (
    <Card className="animate-enter enter-2 mt-6">
      <CardHeader className="border-b">
        <CardTitle>{t('healthSync.title')}</CardTitle>
        <p className="text-[13px] text-muted-foreground">{t('healthSync.description')}</p>
      </CardHeader>
      <CardContent className="space-y-6 pt-6">{body}</CardContent>
    </Card>
  );
}
