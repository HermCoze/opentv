import { Alert } from 'open-design-ui/alert';
import { localizedRemakeError } from '../../api/remake';
import { useI18n } from '../../store/useI18n';
import { CreationFailure } from '../common/CreationFailure';

export function AnalysisFailure({ failure }: { failure: string | { error: unknown } }) {
  const { creationFailure, remake: { studio } } = useI18n();
  if (typeof failure === 'string') return <Alert variant="error" description={failure} />;
  const { error } = failure;
  const message = localizedRemakeError(error, studio.linkErrors) ?? creationFailure.analysis;
  return <CreationFailure message={message} error={error} />;
}
