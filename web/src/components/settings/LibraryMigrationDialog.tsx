import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { Action, Issue, Pending, Plan, Progress } from '@shared/library-migration';
import common from '@shared/library-text.json';
import text from '../../i18n/library-migration.json';
import { useAppStore } from '../../store/useAppStore';
import { ModalDialog, ModalTitle } from '../modals/ModalDialog';
import { LazyStyle } from '../common/LazyStyle';
import { requestLibrary, useMigration } from './libraryMigration';
import { CopyProgress, Folders, Preview, Problems } from './migrationDetails';
import css from './library-migration.css?inline';

type Choice = { item: Pending; action: Action };
type Task = 'plan' | 'start' | Action;

export default function LibraryMigrationDialog({ initial }: { initial: 'plan' | 'status' }) {
  const locale = useAppStore(s => s.locale);
  const t = text[locale];
  const labels = common[locale];
  const status = useMigration(s => s.status);
  const { pending = [], last, outcome } = status ?? {};
  const [task, setTask] = useState<Task | undefined>(initial === 'plan' ? 'plan' : undefined);
  const [plan, setPlan] = useState<Plan>();
  const [progress, setProgress] = useState<Progress>();
  const [choice, setChoice] = useState<Choice>();
  const [error, setError] = useState<Issue>();
  const [cancelling, setCancelling] = useState(false);
  const started = useRef(false);

  async function preview() {
    setCancelling(false);
    setTask('plan');
    setError(undefined);
    setPlan(undefined);
    const result = await requestLibrary({ action: 'copyPlan' });
    setTask(undefined);
    if (result.error) setError({ code: result.error });
    else if (result.preview) setPlan(result.preview);
    else useMigration.setState({ open: undefined });
  }

  useEffect(() => {
    if (initial === 'plan' && !started.current) {
      started.current = true;
      void preview();
    }
  }, [initial]);

  useEffect(() => {
    if (!task || task === 'plan' || task === 'forget') return;
    let alive = true;
    let timer: number;
    async function poll() {
      const result = await requestLibrary({ action: 'copyProgress' });
      if (!alive) return;
      if (result.progress) setProgress(value => value?.phase === 'restarting' ? value : result.progress);
      timer = window.setTimeout(poll, 250);
    }
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [task]);

  async function execute(action: Action | 'start', id: string) {
    setTask(action);
    setProgress(undefined);
    setError(undefined);
    const result = await requestLibrary({ action, id });
    if (result.outcome?.status === 'pendingRestart') {
      setCancelling(false);
      setProgress({ phase: 'restarting', bytes: 0, total: 0, reused: 0 });
      return;
    }
    const updated = await requestLibrary({ action: 'copyStatus' });
    useMigration.setState({
      status: { pending: updated.migration?.pending ?? [], outcome: result.outcome },
      unavailable: !!updated.error,
    });
    if (result.error || updated.error) setError({ code: result.error ?? 'failed' });
    setTask(undefined);
    setCancelling(false);
    setPlan(undefined);
    setChoice(undefined);
  }

  function dismiss() {
    if (task) return;
    if (choice) return setChoice(undefined);
    if (plan) void requestLibrary({ action: 'copyCancel' });
    if (outcome || last) void requestLibrary({ action: 'copyDismiss' });
    useMigration.setState({ open: undefined, status: { pending } });
  }

  async function cancel() {
    setCancelling(true);
    const result = await requestLibrary({ action: 'copyCancel' });
    if (result.error) {
      setError({ code: result.error });
      setCancelling(false);
    }
  }

  const phase = progress?.phase ?? (task === 'plan' ? 'planning' : task === 'abandon' ? 'abandoning' : 'stopping');
  const title = task ? cancelling ? t.cancelling : task === 'forget' ? t.forget : t[phase]
    : plan ? t.preview : choice ? t[choice.action] : outcome && outcome.status !== 'pendingRestart' ? t[outcome.status]
    : last ? t[last.result] : pending.length ? labels.pending : labels.migrate;
  const cancellable = task && task !== 'forget' && phase !== 'restarting';
  const confirm = choice?.action === 'abandon' ? t.confirmAbandon : choice?.action === 'forget' ? t.confirmForget : t.pause;
  const result = !task && !plan && !choice;

  return <ModalDialog className="otv-modal otv-modal-sm otv-copy" testId="migration-dialog" busy={!!task} onDismiss={dismiss}>
    <LazyStyle id="library-migration" css={css} />
    <div className="otv-modal-header">
      <ModalTitle className="otv-modal-title" aria-live="polite" data-testid="migration-title">{title}</ModalTitle>
    </div>
    <div className="otv-modal-body" key={task ?? choice?.action ?? plan?.id ?? 'status'}>
      {task && <>
        {task !== 'forget' && <CopyProgress value={progress ?? { phase, total: 0, bytes: 0, reused: 0 }} />}
        {(plan || choice) && <Folders {...(plan ?? choice?.item)} />}
        {(task === 'start' || task === 'resume') && <div>{t.wait}</div>}
      </>}
      {!task && plan && <Preview plan={plan} />}
      {!task && choice && <>
        <Folders {...choice.item} />
        <div>{confirm}</div>
        {choice.action === 'resume' && <div className="otv-copy-note">{t.keep}</div>}
      </>}
      {result && <>
        {outcome && <>
          {outcome.retained !== undefined && outcome.status !== 'forgotten' &&
            <div>{!outcome.retained ? t.empty : outcome.status === 'abandoned' ? t.kept : t.retained}</div>}
          <Problems issues={outcome.problems} />
        </>}
        {!outcome && last?.result === 'completed' && <>
          <div>{t.keep}</div>
          <div className="otv-copy-note">{t.previous}<code>{last.previous}</code></div>
        </>}
        {!outcome && last?.result === 'rolledBack' && <Problems issues={[
          last.reason ?? { code: 'startup' }, ...(last.sourceWarning ? [last.sourceWarning] : []),
        ]} />}
        {!!pending.length && (outcome || last) && <strong>{labels.pending}</strong>}
        {pending.map(item => <div key={item.id} className="otv-copy-pending" data-testid="migration-pending">
          <Folders {...item} />
          {item.problem && <Problems issues={[item.problem]} />}
          <div className="otv-copy-actions">
            {item.actions.map(action => <Button size="sm" key={action} data-testid={'migration-' + action}
              variant={action === 'resume' ? 'primary' : 'secondary'}
              onClick={() => setChoice({ action, item })}>{t[action]}</Button>)}
          </div>
        </div>)}
      </>}
      {error && <Problems issues={[error]} />}
    </div>
    <div className="otv-modal-footer">
      {cancellable && <Button size="sm" variant="secondary" disabled={cancelling} data-testid="migration-cancel"
        onClick={() => void cancel()}>{task === 'start' || task === 'resume' ? t.cancelCopy : labels.cancel}</Button>}
      {!task && <Button size="sm" variant="secondary" data-testid="migration-close" onClick={dismiss}>
        {plan || choice ? labels.cancel : t.close}
      </Button>}
      {result && !outcome && last?.result === 'completed' && last.previous &&
        <Button size="sm" variant="primary" data-testid="migration-open" onClick={async () => {
          const response = await requestLibrary({ action: 'openPrevious', id: last.copy });
          if (response.error) setError({ code: response.error });
        }}>{t.openPrevious}</Button>}
      {!task && plan && (plan.problems.length ?
        <Button size="sm" variant="primary" data-testid="migration-choose" onClick={() => void preview()}>{t.choose}</Button> :
        <Button size="sm" variant="primary" data-testid="migration-start" onClick={() => void execute('start', plan.id)}>{t.start}</Button>)}
      {!task && choice && <Button size="sm" variant={choice.action === 'resume' ? 'primary' : 'danger'}
        data-testid="migration-confirm" onClick={() => void execute(choice.action, choice.item.id)}>{t[choice.action]}</Button>}
    </div>
  </ModalDialog>;
}
