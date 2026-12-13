'use strict';
(() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const uuid = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = bytes[6] & 15 | 64; bytes[8] = bytes[8] & 63 | 128;
    const text = [...bytes].map(v => v.toString(16).padStart(2, '0')).join('');
    return text.slice(0,8)+'-'+text.slice(8,12)+'-'+text.slice(12,16)+'-'+text.slice(16,20)+'-'+text.slice(20);
  };
  const when = value => value ? new Date(value).toLocaleString('en-PH', {timeZone:'Asia/Manila'}) : 'Not observed';
  const localTime = value => new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value)).replace(' ', 'T');
  const secret = value => !!value?.secret || /password|passphrase|presharedkey|secret|token|credential/i.test(value?.path || '');
  const shown = (value, hidden=false) => hidden ? '•••• / not returned' : value == null ? 'Not recorded' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const labelDevice = device => device?.identity?.serial || device?.acs_id || 'Choose a device';
  const identityText = identity => [identity?.manufacturer, identity?.model, identity?.hardware_version ? 'HW '+identity.hardware_version : '', identity?.software_version ? 'SW '+identity.software_version : ''].filter(Boolean).join(' · ');
  const tabs = {profiles:'Profiles',diagnostics:'Diagnose',history:'History',firmware:'Firmware'};
  let active = null;

  function open(options = {}) {
    if (typeof options.api !== 'function' || typeof options.branch !== 'string') throw TypeError('Existing ISP API and branch are required');
    active?.destroy();
    const document = (options.root || window.document.body).ownerDocument || window.document;
    const dialog = document.createElement('dialog'), titleId = 'deviceOps-'+uuid();
    dialog.className = 'dop-dialog'; dialog.setAttribute('aria-labelledby', titleId);
    (options.root || document.body).append(dialog);
    const state = {
      tab: Object.hasOwn(tabs, options.initial) ? options.initial : 'diagnostics', view:'list', device:options.device || null,
      devices:[], deviceQuery:'', deviceOffset:0, deviceTotal:0, configuration:null, profiles:null, diagnostics:null, policy:null,
      history:null, historyOffset:0, firmware:null, controls:null, draft:null, review:null, pending:null, lastResult:null, notice:'', error:'',
      selected:new Set(), changed:false
    };
    let disposed = false, busy = false, epoch = 0;
    const controller = new AbortController();
    const valid = () => !disposed && (!options.valid || options.valid());
    const current = at => valid() && at === epoch;
    const endpoint = route => '/api/admin/isp/'+route+(route.includes('?')?'&':'?')+'branch='+encodeURIComponent(options.branch);
    const $ = name => dialog.querySelector('[name="'+name+'"]');
    function destroy() {
      if (disposed) return;
      disposed = true; epoch++; controller.abort(); clearInterval(guard);
      state.pending = null; state.draft = null; state.review = null; state.configuration = null;
      dialog.close(); dialog.remove(); if (active === handle) active = null;
    }
    const guard = setInterval(() => { if (!valid()) destroy(); }, 250);
    async function request(route, init) {
      if (!valid()) throw Error('This device workspace is no longer active');
      const response = await options.api(endpoint(route), {...init, signal:controller.signal});
      if (!valid()) throw Error('The branch or login changed');
      return response;
    }
    const get = route => request(route);
    const post = (route, body) => request(route, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    function button(text, action, value='', disabled=false, primary=false) {
      return '<button type="button" class="dop-button'+(primary?' dop-primary':'')+'" data-dop-action="'+action+'" data-value="'+escape(value)+'" '+(disabled?'disabled':'')+'>'+escape(text)+'</button>';
    }
    function badge(value) {
      const tone = ['good','ready','observed','approved','complete','qualified','uploaded'].includes(value) ? 'good' : ['failed','revoked','error'].includes(value) ? 'bad' : ['warning','uncertain','paused','canary_review','pending','submitting'].includes(value) ? 'warn' : '';
      return '<span class="dop-badge '+tone+'">'+escape(value || 'unknown')+'</span>';
    }
    const note = text => '<p class="dop-note">'+escape(text)+'</p>';
    function table(headers, rows, empty='No records yet.') {
      return '<div class="dop-table-wrap"><table><thead><tr>'+headers.map(h=>'<th scope="col">'+escape(h)+'</th>').join('')+'</tr></thead><tbody>'+(rows.length?rows.map(row=>'<tr>'+row.map((value,i)=>'<td data-label="'+escape(headers[i])+'">'+value+'</td>').join('')+'</tr>').join(''):'<tr><td colspan="'+headers.length+'" class="dop-empty">'+escape(empty)+'</td></tr>')+'</tbody></table></div>';
    }
    const canProfiles = () => state.profiles?.permissions?.manage === true;
    const canFirmware = () => state.firmware?.permissions?.manage === true;
    const canPolicy = () => state.policy?.permissions?.manage === true || state.policy?.permissions?.configure === true;
    function heading(title, copy, actions='') {
      return '<div class="dop-section-head"><div><h3>'+escape(title)+'</h3><p>'+escape(copy)+'</p></div><div class="dop-actions">'+actions+'</div></div>';
    }
    function selectedHeader() {
      const chosen = state.device;
      return '<details class="dop-picker" '+(!chosen?'open':'')+'><summary><strong>'+escape(labelDevice(chosen))+'</strong><span>'+escape(identityText(chosen?.identity) || 'Select an ONU to inspect its model, diagnostics and configuration')+'</span></summary><div class="dop-picker-fields"><label>Search devices<input name="device_query" type="search" maxlength="120" value="'+escape(state.deviceQuery)+'" placeholder="Serial, model or ACS ID"></label>'+button('Find devices','find-devices')+'<label>Current device<select name="current_device"><option value="">Choose a device</option>'+[...(chosen&&!state.devices.some(d=>d.id===chosen.id)?[chosen]:[]),...state.devices].map(d=>'<option value="'+escape(d.id)+'" '+(d.id===chosen?.id?'selected':'')+'>'+escape(labelDevice(d))+' · '+escape(d.identity?.model || 'Model unavailable')+'</option>').join('')+'</select></label><div class="dop-pager">'+button('Previous devices','devices-prev','',state.deviceOffset===0)+'<span>'+escape(state.deviceTotal)+' matching</span>'+button('More devices','devices-next','',state.deviceOffset+state.devices.length>=state.deviceTotal)+'</div></div></details>';
    }
    function profileList() {
      const data=state.profiles;
      if (!data) return note('Loading model profiles…');
      return heading('Model profiles','Reuse a reviewed configuration only on the matching device identity.',button('New profile','profile-new','',!canProfiles()||!state.device,true))+
        (!state.device?note('Select a discovered device above to create or test a profile. Existing profiles remain available below.'):'')+
        table(['Profile / identity','Readiness','Latest test','Actions'],(data.profiles||[]).map(p=>[
          '<strong>'+escape(p.name)+'</strong><small>'+escape(identityText(p.identity))+'</small>',badge(!p.enabled?'disabled':p.qualified?'qualified':'not qualified')+'<small>Revision '+escape(p.revision)+'</small>',
          p.last_test?badge(p.last_test.state)+'<small>'+escape(p.last_test.updated_at?when(p.last_test.updated_at):'Job '+p.last_test.id.slice(0,8))+'</small>':'No test recorded',
          '<div class="dop-actions">'+button('Edit','profile-edit',p.id,!canProfiles()||!state.device)+button('Test','profile-test',p.id,!canProfiles()||!state.device||!p.enabled)+button('Apply','profile-apply',p.id,!canProfiles()||!state.device||!p.enabled||!p.qualified)+button('Qualify','profile-qualify',p.id,!canProfiles()||!p.last_test||(typeof p.last_test.can_qualify==='boolean'?!p.last_test.can_qualify:!['observed','pending','uncertain'].includes(p.last_test.state)))+'</div>'
        ]),'No model profiles saved. Start with a discovered device and its advertised writable parameters.')+
        note('A saved profile does not prove compatibility. Test it on the exact model and firmware, review the result, then qualify it for reuse.');
    }
    function profileEditor() {
      const d=state.draft, parameters=state.configuration?.parameters||[];
      const saved=new Map((d.parameters||[]).map(p=>[p.path,p]));
      return heading(d.id?'Edit model profile':'New model profile',identityText(state.configuration?.device?.identity),button('Back','back'))+
        '<form data-dop-form="profile"><div class="dop-form-grid"><label>Profile name<input name="profile_name" maxlength="120" value="'+escape(d.name||'')+'" required></label><label>Profile enabled<select name="profile_enabled"><option value="true" '+(d.enabled!==false?'selected':'')+'>Yes</option><option value="false" '+(d.enabled===false?'selected':'')+'>No</option></select></label></div>'+note('Only parameters advertised by this sample are offered. Secret values are never read back; a blank saved secret keeps its existing value.')+
        '<div class="dop-parameters">'+parameters.map((p,index)=>({p,index})).filter(({p})=>p.writable||saved.has(p.path)).map(({p,index})=>{
          const v=saved.get(p.path),source=v?.source||'literal',hidden=secret(p),type=String(p.type||'string');
          const input=/boolean/i.test(type)?'<select name="parameter_value_'+index+'"><option value="true" '+((v?.value??p.value)===true?'selected':'')+'>True</option><option value="false" '+((v?.value??p.value)===false?'selected':'')+'>False</option></select>':'<input name="parameter_value_'+index+'" type="'+(hidden?'password':/int|long|decimal|double|number/i.test(type)?'number':'text')+'" '+(hidden?'autocomplete="new-password"':'')+' maxlength="1024" value="'+escape(hidden?'':v?.value??p.value??'')+'" placeholder="'+(hidden?'Blank keeps saved secret':'Desired value')+'">';
          return '<section class="dop-parameter" data-parameter-index="'+index+'" data-path="'+escape(p.path)+'"><label class="dop-check"><input type="checkbox" name="parameter_enabled_'+index+'" '+(v?'checked':'')+' '+(!p.writable?'disabled':'')+'><span><strong>'+escape(p.label||p.path)+'</strong><small>'+escape(p.path)+'</small></span></label><div class="dop-form-grid"><label>Value source<select name="parameter_source_'+index+'"><option value="literal" '+(source==='literal'?'selected':'')+'>Profile value</option>'+(/username/i.test(p.path)?'<option value="pppoe_username" '+(source==='pppoe_username'?'selected':'')+'>Subscriber PPP username</option>':/password/i.test(p.path)?'<option value="pppoe_password" '+(source==='pppoe_password'?'selected':'')+'>Subscriber PPP password</option>':'')+'</select></label><label>Desired value'+input+'</label></div></section>';
        }).join('')+'</div>'+(!parameters.length?note('No allowed configuration parameters are cached. Refresh device data before creating a profile.'):'')+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">Save profile</button>')+'</form>';
    }
    function qualification() {
      const p=state.draft;
      return heading('Qualify this model profile',p.name,button('Back','back'))+note('Qualification records the evidence for this exact model, hardware and firmware. It does not send another command.')+
        '<form data-dop-form="qualify"><label>Test job<input name="test_job_id" value="'+escape(p.last_test?.id||'')+'" readonly required></label><label>Verification notes<textarea name="qualification_reason" maxlength="1000" required placeholder="Record what was verified on the test ONU"></textarea></label><label class="dop-check"><input type="checkbox" name="manual_verified"><span>I independently verified any settings that cannot be read back, including passwords.</span></label>'+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">Record qualification</button>')+'</form>';
    }
    function differences(review) {
      return table(['Parameter','Before','Proposed'],(review.changes||[]).map(c=>[escape(c.label||c.path)+'<small>'+escape(c.path)+'</small>',escape(shown(c.before,secret(c))),escape(shown(c.after,secret(c)))]),'No parameter differences were returned.');
    }
    function configurationReview() {
      const r=state.review, compatible=r.data.compatible!==false&&!(r.data.violations||[]).length;
      return heading(r.kind==='snapshot'?'Restore configuration':'Review profile '+(r.mode==='test'?'test':'application'),labelDevice(state.device),button('Back','back'))+
        (r.data.violations?.length?'<ul class="dop-violations">'+r.data.violations.map(v=>'<li>'+escape(typeof v==='string'?v:v.message||JSON.stringify(v))+'</li>').join(''):'')+
        differences(r.data)+(r.data.requires_manual_proof?note('Some requested settings cannot be verified by reading them back. Their result will remain unverified until independently reviewed.'):'')+
        note('This operation can interrupt the selected customer device. Review the identity and parameter changes before applying.')+
        footer(button('Cancel','back')+button(r.kind==='snapshot'?'Restore safe settings':r.mode==='test'?'Test on this ONU':'Apply to this ONU','config-submit','',!compatible,true));
    }
    function diagnosticsView() {
      const d=state.diagnostics;
      if (!state.device&&!options.service) return note('Select a device above, or open Diagnose from a customer service.');
      if (!d) return note('Loading cached diagnostic evidence…');
      return heading('Guided troubleshooting','Checks use cached evidence. Refresh queues a device read; it does not prove internet access.',button('Refresh device data','diagnostic-refresh','',!d.permissions?.refresh||!state.device))+
        '<ol class="dop-checks">'+(d.checks||[]).map(c=>'<li class="dop-diagnostic '+escape(c.state)+'"><div>'+badge(c.state)+'<h4>'+escape(c.label)+'</h4></div><p>'+escape(c.summary)+'</p>'+(c.next_action?'<p class="dop-next"><strong>Next:</strong> '+escape(c.next_action)+'</p>':'')+'<small>Observed '+escape(when(c.observed_at))+'</small></li>').join('')+'</ol>'+
        (d.incidents?.length?heading('Linked incidents','The same incidents are available in Network → Outages.')+table(['Incident','State','Observed'],d.incidents.map(i=>[escape(i.name||i.condition||i.id),badge(i.state),escape(when(i.last_seen_at||i.sampled_at))])):'')+
        controlsView()+'<details class="dop-advanced"><summary>Outage alert policy</summary>'+policyEditor()+'</details>';
    }
    function controlsView() {
      const c=state.controls;
      if(!state.device)return '';
      if(!c||c.unavailable)return note('Remote diagnostics are unavailable. Refresh this view after the control service is enabled.');
      const ds=c.controls?.diagnostics||{},ports=c.controls?.lan_ports||[];
      return heading('Test from this ONU','Ping and traceroute run on the customer device. A saved job is separate from a verified result.',button('Ping','control-new','ping',!c.permissions?.diagnostics||!ds.ping?.available)+button('Traceroute','control-new','trace',!c.permissions?.diagnostics||!ds.trace?.available))+
        (!ds.ping?.available||!ds.trace?.available?note('Only diagnostic objects actually observed as writable are available. Refresh device data to discover support.'):'')+
        table(['Customer LAN','Observed state','Control'],ports.map(p=>[escape(p.name)+'<small>'+escape(p.path)+'</small>',badge(p.enabled?'enabled':'disabled')+'<small>'+escape(p.status||'No link status')+'</small>',button('Enable','lan-enable',p.path,!c.permissions?.lan||!p.eligible||p.enabled)+'<small>'+escape(p.reason)+'</small>']),'No writable customer LAN ports were observed.')+
        note('LAN disabling requires a qualified model profile with independent management/PON evidence. It is unavailable in this release; upstream ports cannot be changed here.')+
        table(['Test / time','Job state','Verified result'],(c.jobs||[]).map(j=>{const r=j.managed?.result;return [escape(j.managed?.kind||j.operation)+'<small>'+escape(when(j.created_at))+'</small>',badge(j.state)+(j.error?'<small>'+escape(j.error)+'</small>':''),r?escape(r.state||'LAN enabled')+'<small>'+escape(r.host||r.port_path||'')+'</small>'+(r.SuccessCount!==undefined?'<small>Replies '+escape(r.SuccessCount)+' / lost '+escape(r.FailureCount)+' � average '+escape(r.AverageResponseTime)+' ms</small>':'')+(r.hops?.length?'<details><summary>Route hops</summary>'+table(['Hop','Address','RTT / ms'],r.hops.map(h=>[escape(h.hop),escape(h.address||h.host),escape(h.rtt)]))+'</details>':''):'Awaiting fresh device readback'];}),'No remote diagnostic jobs recorded.');
    }
    function controlEditor() {
      const d=state.draft,lan=d.operation==='lan';
      return heading(lan?'Enable customer LAN':d.operation==='ping'?'Ping from ONU':'Traceroute from ONU',labelDevice(state.device),button('Back','back'))+
        '<form data-dop-form="control">'+(lan?note('Selected port: '+d.port_path):'<div class="dop-form-grid"><label>Target IPv4 / hostname<input name="control_host" value="'+escape(d.host||'1.1.1.1')+'" maxlength="253" required></label><label>Timeout / milliseconds<input name="control_timeout" type="number" min="250" max="3000" value="1000" required></label><label>'+(d.operation==='ping'?'Repetitions<input name="control_count" type="number" min="1" max="5" value="3"':'Maximum hops<input name="control_count" type="number" min="1" max="20" value="12"')+' required></label></div>')+
        '<label>Operator reason<textarea name="control_reason" maxlength="1000" required></textarea></label>'+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">Review request</button>')+'</form>';
    }
    function controlReview() {
      const b=state.review.body;
      return heading('Review device request',labelDevice(state.device),button('Back','back'))+table(['Setting','Requested value'],[['Action',escape(b.operation)],['Device',escape(identityText(state.device?.identity))],['Target',escape(b.host||b.port_path)],['Limits',b.operation==='lan'?'Enable only':escape((b.repetitions||b.max_hops)+(b.operation==='ping'?' probes':' maximum hops')+' � '+b.timeout_ms+' ms timeout')],['Reason',escape(b.reason)]])+note('This queues one request on the selected ONU. Wait for verified results; retrying an ambiguous HTTP response uses the same request ID.')+footer(button('Cancel','back')+button('Confirm request','control-submit','',false,true));
    }
    function policyEditor() {
      const data=state.policy,p=data?.policy;
      if (!p) return note('Alert policy is unavailable. Refresh to retry.');
      return '<form data-dop-form="policy"><div class="dop-form-grid"><label>Alerts enabled<select name="alert_enabled"><option value="true" '+(p.enabled?'selected':'')+'>Yes</option><option value="false" '+(!p.enabled?'selected':'')+'>No</option></select></label>'+[
        ['missed_multiplier','Missed inform multiplier',p.missed_multiplier],['min_delay_seconds','Minimum delay / seconds',p.min_delay_seconds],['boot_threshold','Boots before alert',p.boot_threshold],['boot_window_seconds','Boot window / seconds',p.boot_window_seconds]
      ].map(([key,label,value])=>'<label>'+label+'<input name="'+key+'" type="number" min="1" step="1" value="'+escape(value)+'" required></label>').join('')+'</div>'+note('Delayed ACS collection is kept distinct from a missed device inform. Alerts link to existing incidents and customer services.')+footer('<button type="submit" class="dop-button dop-primary" '+(!canPolicy()?'disabled':'')+'>Save alert policy</button>')+'</form>';
    }
    function historyView() {
      if (!state.device) return note('Select a device to read its configuration history.');
      const h=state.history;if(!h)return note('Loading configuration history…');
      return heading('Configuration history','Recorded observations and operator requests retain their own timestamps.')+
        table(['Snapshot','Identity','Action'],(h.snapshots||[]).map(s=>[escape(when(s.created_at)),escape(identityText(s.identity)),button('Review restore','snapshot-preview',s.id,!h.permissions?.restore)]),'No saved configuration snapshots for this device.')+
        '<div class="dop-pager">'+button('Previous history','history-prev','',state.historyOffset===0)+'<span>'+escape(h.page?.total!=null?h.page.total+' total events':'Events '+(state.historyOffset+(h.events?.length?1:0))+'–'+(state.historyOffset+(h.events||[]).length))+'</span>'+button('More history','history-next','',!(h.page?.has_next===true||h.page?.has_next==null&&(h.events||[]).length>=(h.page?.limit||50)))+'</div>'+
        table(['Time / operator','Action / result','Changes'],(h.events||[]).map(v=>[escape(when(v.created_at))+'<small>'+escape(v.actor||'Collector')+'</small>',escape(v.action||'Configuration observation')+'<small>'+badge(v.state)+'</small>',(v.changes||[]).length?'<details><summary>'+escape(v.changes.length)+' parameter changes</summary>'+differences({changes:v.changes})+'</details>':'No exposed parameter values']), 'No configuration change events recorded.')+
        note('Secret values are masked and cannot be recovered from history. A restore queues supported non-secret settings after review; it does not silently overwrite the device.');
    }
    function firmwareView() {
      const data=state.firmware;if(!data)return note('Loading firmware packages and rollouts…');
      return heading('Firmware packages','Stage an image, validate its identity and checksum, then review it before use.',button('Upload image','firmware-new','',!canFirmware(),true))+
        '<div class="dop-status-line"><span>Private delivery</span>'+badge(data.delivery?.state||'unknown')+'</div>'+(data.delivery?.reason?note(data.delivery.reason):'')+
        table(['Image / model','Version','State / size','Actions'],(data.packages||[]).map(p=>[
          '<strong>'+escape(p.name)+'</strong><small>'+escape([p.manufacturer,p.model,p.hardware_version].filter(Boolean).join(' · '))+'</small>',escape(p.from_version)+' → '+escape(p.to_version),badge(p.state)+'<small>'+escape((Number(p.size_bytes||0)/1048576).toFixed(2))+' MiB</small>',
          '<div class="dop-actions">'+button(p.state==='approved'?'Revoke':'Review','firmware-review',p.id,!canFirmware()||p.state==='staged'||p.state==='revoked')+button('Plan rollout','rollout-new',p.id,!canFirmware()||p.state!=='approved'||data.delivery?.state!=='ready')+'</div>'
        ]),'No firmware images registered. No device will be updated until an image is approved and a rollout is started.')+
        heading('Controlled rollouts','Start with a test group. Expand only after the new firmware version is observed.')+
        table(['Rollout','Stage / counts','Window','Actions'],(data.rollouts||[]).map(r=>{
          const terminal=['complete','cancelled','failed'].includes(r.state), counts=r.counts||{},summary=Object.entries(counts).filter(([,n])=>typeof n==='number').map(([k,n])=>n+' '+k.replaceAll('_',' ')).join(' · ')||(r.target_count!=null?r.observed_count+' / '+r.target_count+' observed':'Awaiting work');
          return [escape(r.name||data.packages?.find(p=>p.id===r.package_id)?.name||r.id.slice(0,8)),badge(r.state)+'<small>'+escape(summary)+'</small>'+(r.error?'<p class="dop-error">'+escape(r.error)+'</p>':''),escape(when(r.window_start))+'<small>to '+escape(when(r.window_end))+'</small>',
            '<div class="dop-actions">'+button('Results','rollout-detail',r.id)+button('Start','rollout-action',r.id+'|start',!canFirmware()||r.state!=='draft'||data.delivery?.state!=='ready')+button('Expand','rollout-action',r.id+'|expand',!canFirmware()||r.state!=='canary_review'||data.delivery?.state!=='ready')+button(r.state==='paused'?'Resume':'Pause','rollout-action',r.id+'|'+(r.state==='paused'?'resume':'pause'),!canFirmware()||!['scheduled','canary','canary_review','rolling','paused'].includes(r.state)||(r.state==='paused'&&data.delivery?.state!=='ready'))+button('Cancel unsent','rollout-action',r.id+'|cancel',!canFirmware()||terminal)+'</div>'];
        }),'No firmware rollouts planned.')+note('An accepted download task does not prove a successful upgrade. Faults, uncertainty and identity mismatches stop expansion. Cancelling stops unsent work; already dispatched device tasks remain tracked.');
    }
    function firmwareEditor() {
      const d=state.draft;
      return heading('Stage firmware image','Use an image and checksum obtained from the device vendor.',button('Back','back'))+
        '<form data-dop-form="firmware"><label>Firmware image<input name="firmware_file" type="file" accept=".bin,.img,.trx,.rom,.rbi,.fw,application/octet-stream" '+(d.file?'':'required')+'><small>Maximum 40 MiB. '+(d.file?'Selected: '+escape(d.file.name):'')+'</small></label><div class="dop-form-grid">'+[
          ['name','Image name'],['manufacturer','Manufacturer'],['model','Exact model'],['oui','Manufacturer OUI / 6 hex digits'],['product_class','Product class'],['hardware_version','Hardware version'],['from_version','Current firmware version'],['to_version','Target firmware version'],['sha256','Vendor SHA-256'],['vendor_reference','Vendor source / release reference']
        ].map(([key,label])=>'<label>'+label+'<input name="firmware_'+key+'" value="'+escape(d[key]||'')+'" maxlength="'+(key==='vendor_reference'?'500':key==='sha256'?'64':'160')+'" '+(key==='sha256'?'pattern="[a-fA-F0-9]{64}"':key==='oui'?'pattern="[a-fA-F0-9]{6}"':'')+' required></label>').join('')+'</div>'+note('Metadata must match the intended model, hardware and source firmware exactly. Uploading does not approve the image or queue an upgrade.')+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">Upload and validate</button>')+'</form>';
    }
    function firmwareReview() {
      const p=state.draft;
      return heading(p.state==='approved'?'Revoke firmware image':'Review firmware image',p.name,button('Back','back'))+
        '<dl class="dop-facts">'+[['Model / hardware',[p.manufacturer,p.model,p.hardware_version].filter(Boolean).join(' · ')],['OUI / product class',p.oui+' / '+p.product_class],['Version',p.from_version+' → '+p.to_version],['SHA-256',p.sha256],['Source',p.vendor_reference]].map(([key,value])=>'<div><dt>'+key+'</dt><dd>'+escape(value)+'</dd></div>').join('')+'</dl><form data-dop-form="firmware-review"><label>Review reason<textarea name="firmware_reason" maxlength="1000" required></textarea></label>'+(p.state!=='approved'?'<label class="dop-check"><input type="checkbox" name="vendor_image_confirmed" required><span>I verified the vendor image, checksum and exact target model/hardware.</span></label>':'')+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">'+(p.state==='approved'?'Revoke image':'Approve image')+'</button>')+'</form>';
    }
    function rolloutEditor() {
      const d=state.draft,p=state.firmware.packages.find(p=>p.id===d.package_id);
      return heading('Plan firmware rollout',p?.name||'Approved image',button('Back','back'))+
        '<form data-dop-form="rollout"><div class="dop-form-grid"><label>Test group size<input name="canary_count" type="number" min="1" max="10" value="'+escape(d.canary_count)+'" required></label><label>Later batch size<input name="batch_size" type="number" min="1" max="20" value="'+escape(d.batch_size)+'" required></label><label>Window start / Manila<input name="window_start" type="datetime-local" value="'+escape(d.window_start)+'" required></label><label>Window end / Manila<input name="window_end" type="datetime-local" value="'+escape(d.window_end)+'" required></label></div><div class="dop-section-head"><div><h4>Select target devices</h4><p>'+state.selected.size+' selected · maximum 1,000</p></div>'+button('Clear selection','rollout-clear')+'</div><div class="dop-inline-search"><label>Find rollout devices<input name="rollout_query" type="search" value="'+escape(state.deviceQuery)+'" maxlength="120" placeholder="Serial or model"></label>'+button('Find targets','rollout-find')+'</div><div class="dop-targets">'+state.devices.map(d=>'<label class="dop-check"><input type="checkbox" data-rollout-device="'+escape(d.id)+'" '+(state.selected.has(d.id)?'checked':'')+'><span><strong>'+escape(labelDevice(d))+'</strong><small>'+escape(identityText(d.identity))+'</small></span></label>').join('')+'</div><div class="dop-pager">'+button('Previous targets','rollout-prev','',state.deviceOffset===0)+'<span>'+escape(state.deviceTotal)+' matching</span>'+button('More targets','rollout-next','',state.deviceOffset+state.devices.length>=state.deviceTotal)+'</div>'+note('The server rechecks identity, assignment, image approval and the maintenance window before dispatch. The test group must be observed on the target version before expansion.')+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary" '+(!state.selected.size?'disabled':'')+'>Review rollout</button>')+'</form>';
    }
    function rolloutReview() {
      const d=state.review, valid=d.data.compatible!==false&&!(d.data.violations||[]).length;
      return heading('Review firmware rollout','Creating a plan does not start device updates.',button('Back','rollout-back'))+
        '<dl class="dop-facts">'+[['Selected devices',d.input.device_ids.length],['Test group',d.input.canary_count],['Later batch size',d.input.batch_size],['Window',when(d.input.window_start)+' – '+when(d.input.window_end)]].map(([key,value])=>'<div><dt>'+key+'</dt><dd>'+escape(value)+'</dd></div>').join('')+'</dl>'+
        (d.data.violations?.length?'<ul class="dop-violations">'+d.data.violations.map(v=>'<li>'+escape(typeof v==='string'?v:v.message||JSON.stringify(v))+'</li>').join(''):'')+note(typeof d.data.summary==='string'?d.data.summary:'Start the test group separately after saving this reviewed plan.')+footer(button('Back','rollout-back')+button('Create rollout plan','rollout-create','',!valid,true));
    }
    function rolloutAction() {
      const d=state.draft;
      return heading(d.action==='expand'?'Expand firmware rollout':d.action==='cancel'?'Cancel unsent updates':d.action[0].toUpperCase()+d.action.slice(1)+' rollout',d.rollout.name||d.rollout.id.slice(0,8),button('Back','back'))+
        note(d.action==='expand'?'Expansion is available only after the test group is observed on the target firmware.':'The server rechecks the current stage, maintenance window and package approval.')+
        (d.action==='cancel'?note('Tasks already sent to ACS may still execute. Cancellation stops unsent work and keeps in-flight work visible.'):'')+
        '<form data-dop-form="rollout-action"><label>Operator reason<textarea name="rollout_reason" maxlength="1000" required></textarea></label>'+footer(button('Cancel','back')+'<button type="submit" class="dop-button dop-primary">'+escape(d.action==='cancel'?'Cancel unsent updates':d.action[0].toUpperCase()+d.action.slice(1))+'</button>')+'</form>';
    }
    function rolloutDetails() {
      const d=state.draft,r=d.rollout,targets=r.targets||[],offset=state.targetOffset||0;
      return heading('Firmware rollout results','A target result and its ACS job are separate observations.',button('Refresh results','rollout-detail',r.id)+button('Back','back'))+
        '<div class="dop-status-line"><span>Rollout '+escape(r.id.slice(0,8))+'</span>'+badge(r.state)+'</div>'+(r.error?'<p class="dop-error">'+escape(r.error)+'</p>':'')+
        note('Cancelled plans may still have in-flight work. An observed firmware result requires the target software version to be read back.')+
        table(['ONU / identity','Group','Target / ACS job','Details'],targets.slice(offset,offset+50).map(t=>[
          escape(t.identity?.serial||'Assignment no longer in this branch')+'<small>'+escape(identityText(t.identity))+'</small>',escape(t.canary?'Test group':'Later batch'),
          '<small>Target</small>'+badge(t.state)+'<small>ACS job</small>'+badge(t.job_state||'not sent'),escape(t.error||'No error recorded')+(t.job_id?'<small>Job '+escape(t.job_id.slice(0,8))+'</small>':'')
        ]),'No target results recorded.')+'<div class="dop-pager">'+button('Previous results','rollout-results-prev','',offset===0)+'<span>'+escape(Math.min(offset+1,targets.length))+'–'+escape(Math.min(offset+50,targets.length))+' of '+targets.length+'</span>'+button('More results','rollout-results-next','',offset+50>=targets.length)+'</div>'+
        '<details class="dop-advanced"><summary>Operator history / latest '+(d.events||[]).length+'</summary>'+table(['Time / operator','Action'],(d.events||[]).map(v=>[escape(when(v.created_at))+'<small>'+escape(v.actor)+'</small>',escape(v.action)]),'No rollout events recorded.')+'</details>';
    }
    const footer = body => '<div class="dop-footer">'+body+'</div>';
    function render() {
      if (!valid()) return;
      let body;
      if (state.view==='control-edit') body=controlEditor();
      else if (state.view==='control-review') body=controlReview();
      else if (state.view==='profile-edit') body=profileEditor();
      else if (state.view==='qualify') body=qualification();
      else if (state.view==='config-review') body=configurationReview();
      else if (state.view==='firmware-edit') body=firmwareEditor();
      else if (state.view==='firmware-review') body=firmwareReview();
      else if (state.view==='rollout-edit') body=rolloutEditor();
      else if (state.view==='rollout-review') body=rolloutReview();
      else if (state.view==='rollout-action') body=rolloutAction();
      else if (state.view==='rollout-detail') body=rolloutDetails();
      else body=state.tab==='profiles'?profileList():state.tab==='diagnostics'?diagnosticsView():state.tab==='history'?historyView():firmwareView();
      dialog.innerHTML='<header class="dop-header"><div><small>ISP DEVICE OPERATIONS</small><h2 id="'+titleId+'">Device workspace</h2></div>'+button('×','close')+'</header><nav class="dop-tabs" role="tablist" aria-label="Device operations">'+Object.entries(tabs).map(([key,label])=>'<button type="button" role="tab" data-dop-action="tab" data-value="'+key+'" aria-selected="'+(state.tab===key)+'" '+(busy||state.pending?'disabled':'')+'>'+label+'</button>').join('')+'</nav><div class="dop-body">'+(state.view==='list'?selectedHeader():'')+(state.notice?'<p class="dop-note" role="status">'+escape(state.notice)+'</p>':'')+(state.lastResult?'<p class="dop-note">Recorded response: '+badge(state.lastResult.state)+' '+escape(state.lastResult.message||'Read later observations in History or refresh this tab.')+'</p>':'')+'<div role="tabpanel">'+body+'</div><p class="dop-error" role="alert">'+escape(state.error)+'</p>'+(state.pending?'<div class="dop-note">The response could not be confirmed. Retry the same request, or close this workspace and review recorded jobs before submitting different details.</div>'+footer(button('Retry same request','retry','',busy,true)):'')+(state.view==='list'?footer(button('Refresh view','refresh','',busy)+button('Done','done','',busy)):'')+'</div>';
      dialog.querySelector('[data-dop-action=close]').setAttribute('aria-label','Close device workspace');
      for (const label of dialog.querySelectorAll('label')) {
        const control=label.querySelector('input,select,textarea');
        if (control&&!control.hasAttribute('aria-label')) control.setAttribute('aria-label',[...label.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent).join(' ').trim()||control.name||'Selection');
      }
      if(!canPolicy())dialog.querySelectorAll('[data-dop-form=policy] input,[data-dop-form=policy] select,[data-dop-form=policy] button').forEach(el=>el.disabled=true);
      dialog.querySelectorAll('[name^=parameter_source_]').forEach(el=>{const value=$('parameter_value_'+el.name.slice('parameter_source_'.length));if(value)value.disabled=el.value!=='literal';});
      if (busy) dialog.querySelectorAll('input,select,textarea,button').forEach(el=>el.disabled=true);
      if (state.pending) dialog.querySelectorAll('input,select,textarea,button:not([data-dop-action=retry]):not([data-dop-action=close])').forEach(el=>el.disabled=true);
      dialog.setAttribute('aria-busy',String(busy));
    }
    async function searchDevices(offset=state.deviceOffset) {
      const r=await get('tr069?'+new URLSearchParams({q:state.deviceQuery,offset,limit:25}));
      state.devices=r.devices||[]; state.deviceOffset=offset; state.deviceTotal=r.page?.total??state.devices.length;
    }
    async function configuration() {
      if (!state.device) { state.configuration=null; return; }
      const r=await get('device-configuration?device='+encodeURIComponent(state.device.id));
      state.configuration=r; state.device={...state.device,...r.device};
    }
    async function load() {
      const at=++epoch,tab=state.tab,device=state.device?.id;
      const result=tab==='profiles'?await get('device-profiles'):tab==='firmware'?await get('device-firmware'):tab==='history'?(device?await get('device-history?device='+encodeURIComponent(device)+'&offset='+state.historyOffset):null):await Promise.all([
        device||options.service?get('device-diagnostics?'+(device?'device='+encodeURIComponent(device):'service='+encodeURIComponent(options.service))):null,
        get('device-alert-policy'),device?get('device-controls?device='+encodeURIComponent(device)).catch(error=>({unavailable:true,error:error.message})):null
      ]);
      if (!current(at)||tab!==state.tab||device!==state.device?.id) return;
      if(tab==='profiles') state.profiles=result;
      else if(tab==='firmware') state.firmware=result;
      else if(tab==='history') state.history=result;
      else {state.diagnostics=result[0];state.policy=result[1];state.controls=result[2];if(result[0]?.device)state.device={...state.device,...result[0].device};}
    }
    async function operate(work) {
      if (busy||!valid()) return;
      busy=true; state.error='';dialog.setAttribute('aria-busy','true');dialog.querySelectorAll('input,select,textarea,button').forEach(el=>el.disabled=true);
      try { await work(); }
      catch (error) { if(valid())state.error=error.message||'The request failed'; }
      finally { busy=false;if(valid())render(); }
    }
    function formValue(name) { return $(name)?.value??''; }
    function capture() {
      if($('device_query'))state.deviceQuery=formValue('device_query').trim();
      if(state.view==='profile-edit') {
        state.draft.name=formValue('profile_name');state.draft.enabled=formValue('profile_enabled')==='true';
        state.draft.parameters=(state.configuration?.parameters||[]).flatMap((p,index)=>{
          if(!$('parameter_enabled_'+index)?.checked)return [];
          const source=formValue('parameter_source_'+index)||'literal',entry={path:p.path,source};
          if(source==='literal') {const raw=formValue('parameter_value_'+index);if(!secret(p)||raw!=='')entry.value=/boolean/i.test(p.type)?raw==='true':/int|long|decimal|double|number/i.test(p.type)?Number(raw):raw;}
          return [entry];
        });
      } else if(state.view==='firmware-edit') {
        for(const key of ['name','manufacturer','model','oui','product_class','hardware_version','from_version','to_version','sha256','vendor_reference'])state.draft[key]=formValue('firmware_'+key);
        if($('firmware_file')?.files?.[0])state.draft.file=$('firmware_file').files[0];
      } else if(state.view==='rollout-edit') {
        for(const key of ['canary_count','batch_size','window_start','window_end'])state.draft[key]=formValue(key);
        if($('rollout_query'))state.deviceQuery=formValue('rollout_query').trim();
      }
    }
    async function mutate(route,body,done) {
      const pending={kind:'json',route,body:JSON.stringify(body),done};state.pending=pending;
      return finishMutation(pending);
    }
    async function finishMutation(pending) {
      try {
        const response=pending.kind==='upload'?await upload(pending):await request(pending.route,{method:'POST',headers:{'content-type':'application/json'},body:pending.body});
        if(!valid())return;
        state.pending=null;state.changed=true;await pending.done(response);
      }catch(error){if(error.status&&error.status<500)state.pending=null;throw error;}
    }
    async function upload(pending) {
      const u=new URL(pending.url,location.origin);
      if(u.origin!==location.origin||u.pathname!=='/api/admin/isp/device-firmware-upload'||u.searchParams.get('branch')!==options.branch)throw Error('The firmware upload endpoint is invalid');
      const result=await options.api(u.pathname+u.search,{method:'POST',headers:{'content-type':'application/octet-stream','x-firmware-sha256':pending.sha256},body:pending.file,signal:controller.signal});
      if(!valid())throw Error('The branch or login changed');return result;
    }
    async function afterJob(result) {
      state.lastResult={state:result.job?.state||'queued',message:'Request saved. Queued and uncertain states do not confirm device application.'};
      state.view='list';state.draft=null;state.review=null;await load();
    }
    async function preview(kind,record,mode) {
      if(!state.device)throw Error('Select a device first');
      const input={kind,id:record.id,device_id:state.device.id,expected_device_revision:state.device.revision,...(kind==='profile'?{expected_profile_revision:record.revision}:{})};
      const data=await post('device-config-preview',input);state.review={kind,record,mode,input,data};state.view='config-review';
    }
    function back() {state.view='list';state.draft=null;state.review=null;state.error='';}
    dialog.addEventListener('cancel',event=>{if(busy){event.preventDefault();return;}destroy();});
    dialog.addEventListener('change',event=>{
      if(busy||state.pending)return;
      if(event.target.name.startsWith('parameter_source_')){const value=$('parameter_value_'+event.target.name.slice('parameter_source_'.length));if(value)value.disabled=event.target.value!=='literal';return;}
      if(event.target.hasAttribute('data-rollout-device')) {
        const value=event.target.dataset.rolloutDevice;
        if(event.target.checked&&state.selected.size>=1000){event.target.checked=false;state.error='Select at most 1,000 devices per rollout';return;}
        if(event.target.checked)state.selected.add(value);else state.selected.delete(value);
        capture();render();return;
      }
      if(event.target.name==='current_device')operate(async()=>{state.device=state.devices.find(d=>d.id===event.target.value)||(state.device?.id===event.target.value?state.device:null);state.configuration=null;state.historyOffset=0;state.lastResult=null;await load();});
    });
    dialog.addEventListener('click',async event=>{
      const target=event.target.closest('[data-dop-action]');if(!target||busy)return;
      const action=target.dataset.dopAction,value=target.dataset.value;
      if(action==='close'){destroy();return;}
      if(action==='done'){const changed=state.changed;destroy();if(changed&&options.onDone)await options.onDone();return;}
      if(state.pending&&action!=='retry')return;
      capture();
      if(action==='back'){back();render();return;}
      await operate(async()=>{
        if(action==='retry') {const pending=state.pending;if(pending)await finishMutation(pending);return;}
        if(action==='tab'){state.tab=value;back();state.lastResult=null;state.notice='';await load();return;}
        if(action==='refresh'){await load();return;}
        if(['find-devices','devices-prev','devices-next','rollout-find','rollout-prev','rollout-next'].includes(action)){
          const offset=action.endsWith('prev')?Math.max(0,state.deviceOffset-25):action.endsWith('next')?state.deviceOffset+25:0;
          await searchDevices(offset);return;
        }
        if(action==='control-new'||action==='lan-enable'){
          const c=state.controls;if(!state.device||!c||!c.permissions?.[action==='lan-enable'?'lan':'diagnostics'])return;
          state.draft={operation:action==='lan-enable'?'lan':value,port_path:action==='lan-enable'?value:undefined,request_id:uuid()};state.view='control-edit';return;
        }
        if(action==='control-submit'){await mutate('device-control',state.review.body,afterJob);return;}
        if(action==='profile-new'||action==='profile-edit') {
          if(!canProfiles())return;await configuration();const p=state.profiles.profiles.find(p=>p.id===value);
          state.draft=p?structuredClone(p):{name:'',enabled:true,parameters:[]};state.view='profile-edit';return;
        }
        if(action==='profile-test'||action==='profile-apply'){if(canProfiles())await preview('profile',state.profiles.profiles.find(p=>p.id===value),action==='profile-test'?'test':'apply');return;}
        if(action==='profile-qualify'){if(canProfiles()){state.draft=state.profiles.profiles.find(p=>p.id===value);state.view='qualify';}return;}
        if(action==='config-submit'){
          const r=state.review;
          const body={request_id:uuid(),device_id:state.device.id,expected_device_revision:r.input.expected_device_revision,expected_preview:r.data.fingerprint,...(r.kind==='profile'?{profile_id:r.record.id,expected_profile_revision:r.record.revision,mode:r.mode}:{snapshot_id:r.record.id})};
          await mutate(r.kind==='profile'?'device-profile-apply':'device-config-restore',body,afterJob);return;
        }
        if(action==='snapshot-preview'){const snapshot=state.history.snapshots.find(s=>s.id===value);await preview('snapshot',snapshot);return;}
        if(action==='history-prev'||action==='history-next'){state.historyOffset=action==='history-prev'?Math.max(0,state.historyOffset-(state.history?.page?.limit||25)):state.historyOffset+(state.history?.page?.limit||25);await load();return;}
        if(action==='diagnostic-refresh'){if(!state.device||!state.diagnostics?.permissions?.refresh)return;await mutate('diagnostic-refresh',{request_id:uuid(),device_id:state.device.id,expected_revision:state.device.revision},async result=>{state.lastResult={state:result.job?.state||'queued',message:'A device refresh was queued. Wait for a later ACS observation, then refresh this view.'};await load();});return;}
        if(action==='firmware-new'){if(!canFirmware())return;const i=state.device?.identity||{};state.draft={name:'',manufacturer:i.manufacturer||'',model:i.model||'',oui:i.oui||'',product_class:i.product_class||'',hardware_version:i.hardware_version||'',from_version:i.software_version||'',to_version:'',sha256:'',vendor_reference:'',request_id:uuid(),file:null};state.view='firmware-edit';return;}
        if(action==='firmware-review'){if(canFirmware()){state.draft=state.firmware.packages.find(p=>p.id===value);state.view='firmware-review';}return;}
        if(action==='rollout-new'){if(!canFirmware())return;state.selected=new Set();state.draft={package_id:value,canary_count:1,batch_size:5,window_start:localTime(Date.now()+120000),window_end:localTime(Date.now()+7200000)};state.view='rollout-edit';state.deviceQuery='';await searchDevices(0);return;}
        if(action==='rollout-clear'){state.selected.clear();return;}
        if(action==='rollout-back'){state.view='rollout-edit';return;}
        if(action==='rollout-create'){const r=state.review;await mutate('device-rollout-create',{request_id:uuid(),...r.input,expected_preview:r.data.fingerprint},async()=>{state.notice='Rollout plan saved. Start the test group separately when the maintenance window is open.';back();await load();});return;}
        if(action==='rollout-action'){const [id,verb]=value.split('|'),r=state.firmware.rollouts.find(r=>r.id===id);if(canFirmware()&&r){state.draft={rollout:r,action:verb};state.view='rollout-action';}return;}
        if(action==='rollout-detail'){state.draft=await get('device-rollout-detail?id='+encodeURIComponent(value));state.targetOffset=0;state.view='rollout-detail';return;}
        if(action==='rollout-results-prev'||action==='rollout-results-next'){state.targetOffset=Math.max(0,(state.targetOffset||0)+(action==='rollout-results-prev'?-50:50));return;}
      });
      if(action==='tab'&&valid())dialog.querySelector('[role=tab][aria-selected=true]')?.focus();
    });
    dialog.addEventListener('submit',async event=>{
      const form=event.target.closest('[data-dop-form]');if(!form)return;event.preventDefault();if(busy||state.pending)return;
      if(!form.reportValidity())return;
      capture();const kind=form.dataset.dopForm;
      const reason=name=>form.querySelector('[name="'+name+'"]').value;
      await operate(async()=>{
        if(kind==='control'){
          const d=state.draft,body={request_id:d.request_id,device_id:state.device.id,expected_revision:state.device.revision,operation:d.operation,reason:reason('control_reason'),...(d.operation==='lan'?{port_path:d.port_path,enabled:true}:{host:formValue('control_host'),timeout_ms:Number(formValue('control_timeout')),[d.operation==='ping'?'repetitions':'max_hops']:Number(formValue('control_count'))})};state.review={kind:'control',body};state.view='control-review';
        }else if(kind==='profile'){
          if(!canProfiles())return;const d=state.draft;
          if(!d.parameters.length)throw Error('Select at least one advertised parameter');
          const body={request_id:uuid(),...(d.id?{id:d.id}:{}),expected_revision:d.revision||0,name:d.name,device_id:state.device.id,expected_device_revision:state.device.revision,enabled:d.enabled,parameters:d.parameters};
          await mutate('device-profile-save',body,async()=>{back();state.notice='Profile saved. Test and qualify it before normal application.';await load();});
        }else if(kind==='qualify'){
          const d=state.draft;await mutate('device-profile-qualify',{id:d.id,expected_revision:d.revision,test_job_id:formValue('test_job_id'),reason:reason('qualification_reason'),manual_verified:$('manual_verified').checked},async()=>{back();state.notice='Qualification recorded for the quoted profile revision.';await load();});
        }else if(kind==='policy'){
          if(!canPolicy())return;const body={expected_revision:state.policy.policy.revision,enabled:formValue('alert_enabled')==='true'};
          for(const key of ['missed_multiplier','min_delay_seconds','boot_threshold','boot_window_seconds'])body[key]=Number(formValue(key));
          await mutate('device-alert-policy',body,async()=>{state.notice='Outage alert policy saved.';await load();});
        }else if(kind==='firmware'){
          if(!canFirmware())return;const d=state.draft,file=d.file;if(!file)throw Error('Choose the vendor firmware image');if(file.size<1||file.size>40*1024*1024)throw Error('Choose a firmware image between 1 byte and 40 MiB');if(!/^[a-fA-F0-9]{64}$/.test(d.sha256))throw Error('Enter the vendor SHA-256 checksum');
          const body={request_id:d.request_id,...Object.fromEntries(['name','manufacturer','model','oui','product_class','hardware_version','from_version','to_version','sha256','vendor_reference'].map(k=>[k,d[k]])),file_name:file.name,size_bytes:file.size};
          await mutate('device-firmware-register',body,async response=>{
            const pending={kind:'upload',url:response.upload_url,file,sha256:d.sha256,done:async()=>{back();state.notice='Image uploaded and checksum validated. Review the image before approving it.';await load();}};state.pending=pending;await finishMutation(pending);
          });
        }else if(kind==='firmware-review'){
          const p=state.draft;await mutate('device-firmware-review',{id:p.id,expected_revision:p.revision,approved:p.state!=='approved',reason:reason('firmware_reason'),vendor_image_confirmed:p.state==='approved'||$('vendor_image_confirmed').checked},async()=>{back();state.notice=p.state==='approved'?'Image revoked for future work. In-flight tasks remain tracked.':'Image approved. Create a reviewed rollout plan to select devices.';await load();});
        }else if(kind==='rollout'){
          const d=state.draft,p=state.firmware.packages.find(p=>p.id===d.package_id),input={package_id:p.id,expected_package_revision:p.revision,device_ids:[...state.selected],canary_count:Number(d.canary_count),batch_size:Number(d.batch_size),window_start:new Date(d.window_start+':00+08:00').toISOString(),window_end:new Date(d.window_end+':00+08:00').toISOString()};
          if(!input.device_ids.length)throw Error('Select at least one target device');const data=await post('device-rollout-preview',input);state.review={input,data};state.view='rollout-review';
        }else if(kind==='rollout-action'){
          const d=state.draft;await mutate('device-rollout-action',{id:d.rollout.id,expected_revision:d.rollout.revision,action:d.action,reason:reason('rollout_reason')},async()=>{back();state.notice='Rollout action recorded. Refresh to read later device results.';await load();});
        }
      });
    });
    dialog.addEventListener('keydown',event=>{
      if(!event.target.matches('[role=tab]')||!['ArrowLeft','ArrowRight'].includes(event.key)||busy||state.pending)return;
      event.preventDefault();const keys=Object.keys(tabs),index=keys.indexOf(state.tab),next=keys[(index+(event.key==='ArrowRight'?1:keys.length-1))%keys.length];dialog.querySelector('[role=tab][data-value="'+next+'"]').click();
    });
    const handle={destroy,refresh:()=>operate(load),get currentTab(){return state.tab;}};active=handle;render();dialog.showModal();
    operate(async()=>{await searchDevices(0);await load();});return handle;
  }
  window.VendoDeviceOps={open};
})();
