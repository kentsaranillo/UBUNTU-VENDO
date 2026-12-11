'use strict';

// Security-sensitive integration forms live outside the 29k-line admin shell so
// secret-input behavior can be reviewed and changed without touching unrelated UI.
async function loadIntegrations() {
  try {
    const { groups } = await api('/integrations');
    $('integrations-body').innerHTML = groups.map(g => `
      <div class="col-md-6 col-xl-4"><div class="card h-100"><div class="card-body">
        <div class="d-flex justify-content-between align-items-start mb-2">
          <div><i class="bi ${g.icon} me-2 fs-5"></i><b>${esc(g.name)}</b></div>
          <span class="badge bg-${g.configured ? 'success' : 'secondary'}">${g.configured ? 'Configured' : 'Not set'}</span>
        </div>
        <div class="small text-muted mb-2">${esc(g.desc)}</div>
        <form onsubmit="saveIntegration('${g.id}');return false">
          ${g.fields.map(f => `
            <div class="mb-2"><label class="form-label small mb-0">${esc(f.label)}${f.secret ? ' <i class="bi bi-lock-fill text-muted"></i>' : ''}</label>
              <input class="form-control form-control-sm" data-key="${f.key}" data-grp="${g.id}"
                type="${f.secret ? 'password' : 'text'}"
                value="${f.secret ? '' : esc(f.value)}"
                placeholder="${f.secret ? (f.set ? 'configured (' + esc(f.hint) + ') — leave blank to keep' : 'not set') : ''}"
                autocomplete="off"></div>`).join('')}
          <button class="btn btn-sm btn-primary w-100" type="submit"><i class="bi bi-save me-1"></i>Save ${esc(g.name)}</button>
        </form>
      </div></div></div>`).join('');
  } catch (e) { toast('Integrations: ' + e.message, 'danger'); }
}

async function saveIntegration(groupId) {
  const body = {};
  document.querySelectorAll(`[data-grp="${groupId}"]`).forEach(inp => { body[inp.getAttribute('data-key')] = inp.value; });
  try {
    const r = await api('/integrations', 'PUT', body);
    toast(`Saved (${r.saved} field${r.saved === 1 ? '' : 's'})`, 'success');
    loadIntegrations();
  } catch (e) { toast(e.message, 'danger'); }
}
