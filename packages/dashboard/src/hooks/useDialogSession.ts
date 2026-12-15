import { createComputed, on, onCleanup } from 'solid-js';

/**
 * Ties async requests to the dialog session that started them, so a late
 * response from a dismissed or superseded dialog cannot close or reset the
 * dialog the user opened since (for example the same dialog for another
 * organization or another item).
 *
 * `begin()` captures the current session and returns a check that stays
 * true until the session ends. A session ends when the owner is disposed
 * (the dialog component unmounts), when `end()` is called, or when the
 * optional `dialog` source changes (the dialog opened, closed or switched to
 * another item). Once the owner is disposed, `begin()` returns a check that
 * is always false, so a request still running after unmount can never act on
 * a dialog opened since.
 *
 * ```ts
 * const session = useDialogSession(() => itemToEdit());
 * const save = async () => {
 *   const isCurrent = session.begin();
 *   await service.save();
 *   if (isCurrent()) setItemToEdit(null);
 * };
 * ```
 */
export const useDialogSession = (dialog?: () => unknown) => {
  let session = 0;
  let disposed = false;
  const end = () => {
    session++;
  };

  onCleanup(() => {
    disposed = true;
    end();
  });
  if (dialog) createComputed(on(dialog, end, { defer: true }));

  return {
    begin: () => {
      const started = session;
      return () => !disposed && started === session;
    },
    end,
  };
};
