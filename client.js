/* dsh-session-delete — browser half.
 *
 * Adds "删除会话" to the sidebar session context menu and a confirmation modal.
 * The Host route does the destructive work; this module only asks and reports.
 */
window.__ModuleLoader__.load({
  id: '@joingithub01/dsh-session-delete',
  factory(require) {
    const React = require('react');
    const { Button, IconTrashOutlineRegular, Modal } = require('@deepseek-ai/dsh-client-ui-primitives');
    const h = React.createElement;

    /** Locale namespace owned by this plugin. */
    const NS = 'sessionDelete';

    const zh = {
      'menu.delete': '删除会话',
      'confirm.title': '彻底删除这个会话？',
      'confirm.desc': '「{title}」的对话记录和磁盘上的会话日志会被永久删除，无法恢复。若它仍驻留在内存中，将在下次启动 DSH 时彻底清除。',
      'confirm.action': '永久删除',
      'confirm.cancel': '取消',
      'confirm.close': '关闭',
      'confirm.pending': '正在删除…',
      'error.fallback': '删除失败，请重试。',
      'done': '已删除这个会话。',
      'done.queued': '已从列表移除，会话日志会在下次启动 DSH 时清除。',
    };

    const en = {
      'menu.delete': 'Delete conversation',
      'confirm.title': 'Permanently delete this conversation?',
      'confirm.desc': 'The conversation and its stored session log for "{title}" are removed for good. This cannot be undone. A session still resident in memory is cleared on the next DSH start.',
      'confirm.action': 'Delete permanently',
      'confirm.cancel': 'Cancel',
      'confirm.close': 'Close',
      'confirm.pending': 'Deleting…',
      'error.fallback': 'Delete failed. Try again.',
      'done': 'Conversation deleted.',
      'done.queued': 'Removed from the list; its session log is cleared on the next DSH start.',
    };

    /* The destructive confirm is filled red; the primitive Button has no danger variant. */
    const DANGER_CSS = '.dsh-sd-danger{color:#fff !important;background:#d92d20 !important;border-color:#d92d20 !important}'
      + '.dsh-sd-danger:hover:not(:disabled){background:#b42318 !important;border-color:#b42318 !important}'
      + '.dsh-sd-danger:disabled{opacity:.55}';

    /* One pending confirmation, read by the overlay through useSyncExternalStore. */
    let pending = null;
    /* Installed by apply(): feedback for a deletion that closed the dialog. */
    let announce = () => {};
    const listeners = new Set();
    function publish(next) {
      pending = next;
      for (const listener of [...listeners]) listener();
    }
    function subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
    function usePending() {
      return React.useSyncExternalStore(subscribe, () => pending);
    }

    /** POST the deletion and normalize failures into `{ ok, message }`. */
    async function deleteSession(sessionId) {
      let response;
      try {
        response = await fetch('./api/dsh-session-delete/v1/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (body !== null && typeof body.ok === 'boolean') return body;
      return { ok: false, message: `HTTP ${response.status}` };
    }

    /** The `shell.overlay` seat: nothing without a pending request. */
    function DeleteConfirmDialog(props) {
      const request = usePending();
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const requestId = request === null ? null : request.sessionId;
      React.useEffect(() => {
        setBusy(false);
        setError(null);
      }, [requestId]);
      if (request === null) return null;
      const t = typeof props?.t === 'function' ? props.t : key => key;
      const close = () => { if (!busy) publish(null); };
      const confirm = () => {
        setBusy(true);
        setError(null);
        void deleteSession(request.sessionId).then(result => {
          if (result.ok) {
            publish(null);
            /* The list hides the row through the Host's removal feed; say so,
             * because a deferred deletion leaves the log on disk until restart. */
            announce(t(result.queued === true ? 'done.queued' : 'done'), true);
            return;
          }
          setBusy(false);
          setError(result.message ?? t('error.fallback'));
        });
      };
      return h(Modal, {
        open: true,
        onClose: close,
        closeLabel: t('confirm.close'),
        title: t('confirm.title'),
        description: t('confirm.desc', { title: request.displayTitle }),
        footer: h(React.Fragment, null,
          h(Button, { variant: 'outline', disabled: busy, onClick: close }, t('confirm.cancel')),
          h(Button, {
            variant: 'outline',
            className: 'dsh-sd-danger',
            disabled: busy,
            onClick: confirm,
          }, t('confirm.action')),
        ),
      },
        h('style', { key: 'danger-css' }, DANGER_CSS),
        busy ? h('div', { role: 'status' }, t('confirm.pending')) : null,
        error === null ? null : h('div', { role: 'alert' }, error),
      );
    }

    return {
      inject: ['contextMenus', 'slots', 'locale'],
      apply(ctx) {
        announce = (text, success) => ctx.contextMenus.notify(text, success);
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-session-delete: dictionaries');
        ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: 'sessionDelete.trash' }, IconTrashOutlineRegular);
        });
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete-confirm',
          locale: NS,
        }, DeleteConfirmDialog));
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 650,
          observe: () => [ctx.locale],
          resolve: target => {
            if (target === undefined || target === null) return [];
            if (typeof target.sessionId !== 'string' || target.sessionId === '') return [];
            const t = ctx.locale.bind(NS);
            const sessionId = target.sessionId;
            const displayTitle = typeof target.displayTitle === 'string' && target.displayTitle !== ''
              ? target.displayTitle
              : sessionId;
            return [{
              id: 'delete',
              label: t('menu.delete'),
              icon: { key: 'sessionDelete.trash' },
              danger: true,
              separatorBefore: true,
              run: () => { publish({ sessionId, displayTitle }); },
            }];
          },
        }), 'dsh-session-delete: session menu');
      },
    };
  },
});
