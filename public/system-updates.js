'use strict';
(() => {
  const panel = document.getElementById('systemUpdatesPanel');
  if (!panel) return;
  const element = id => document.getElementById(id);
  let state, pending = false, loading = false, timer;
  const writable = () => ['owner', 'admin'].includes(admin.currentUser?.role);
  const visible = () => admin.token && !element('adminApp').classList.contains('hidden') && element('systemTab').classList.contains('active') && element('systemTab').dataset.subsection === 'updates';
  function render() {
    if (!state) return;
    element('updateCurrent').textContent = `v${state.current.version} · ${state.current.commit?.slice(0, 8) || 'Manual installation'}`;
    element('updateLatest').textContent = state.latest ? `v${state.latest.version} · ${state.latest.commit.slice(0, 8)}` : 'Click Check for updates';
    const review = element('updateReview');
    review.hidden = !state.latest;
    if (state.latest) review.href = `https://github.com/${state.repo}/commit/${state.latest.commit}`;
    const job = state.job;
    element('updateProgress').hidden = !job;
    element('updateProgress').value = job?.progress || 0;
    element('updateJob').textContent = job ? `${job.phase==='finalization_pending'?'Finishing update. ':''}${job.message}${job.backup ? ' Backup: ' + job.backup : ''}${job.preservation_verified?' · Records and backups verified.':''}${job.restarted_services?.length?' · Reloaded: '+job.restarted_services.join(', '):''}` : '';
    element('updateJob').dataset.phase = job?.phase || '';
    element('updateCheck').hidden = !writable();
    element('updateInstall').hidden = !writable();
    element('updateCheck').disabled = pending || state.busy;
    element('updateInstall').disabled = pending || state.busy || !state.worker_ready || !state.available;
    element('updateInstall').textContent = state.busy ? 'Updating…' : 'Update from GitHub';
    element('updateAvailability').textContent = !state.worker_ready ? 'The update service needs installation on this server.' : state.busy ? 'Update in progress. This page reconnects automatically.' : !state.latest ? 'Check GitHub to see available updates.' : state.available ? 'A GitHub update is available.' : 'Up to date with GitHub main.';
  }
  function schedule() {
    clearTimeout(timer);
    if (visible()) timer = setTimeout(refresh, state?.busy ? 2000 : 10000);
  }
  async function refresh() {
    if (!visible() || loading) return;
    loading = true;
    try {
      state = await api('/api/admin/system/updates');
      element('updateError').textContent = '';
      render();
    } catch (error) {
      element('updateError').textContent = state?.busy ? 'Controller restarting. Reconnecting automatically…' : error.message;
    } finally { loading = false; schedule(); }
  }
  async function action(kind) {
    if (pending || !writable()) return;
    pending = true; render();
    element('updateError').textContent = '';
    try {
      const result = await api('/api/admin/system/updates/' + kind, {method: 'POST', body: JSON.stringify(kind === 'install' ? {commit: state?.latest?.commit} : {})});
      if (kind === 'check') state = result;
      else state = {...state, busy: true, job: result};
    } catch (error) { element('updateError').textContent = error.message; }
    finally { pending = false; render(); schedule(); }
  }
  element('updateCheck').addEventListener('click', () => action('check'));
  element('updateInstall').addEventListener('click', () => action('install'));
  const observer = new MutationObserver(() => { if (visible()) refresh(); else clearTimeout(timer); });
  observer.observe(element('systemTab'), {attributes: true, attributeFilter: ['class', 'data-subsection']});
  observer.observe(element('adminApp'), {attributes: true, attributeFilter: ['class']});
  if (visible()) refresh();
})();
