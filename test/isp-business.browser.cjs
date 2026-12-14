'use strict';
const {clickWorkspaceAction}=require('./erp.browser.cjs');

// Real ISP dashboard and Business renderer; fictional branch records and posted responses.

const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');

const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),{toolsFixture}=require('./fixtures/isp-dashboard-tools.cjs');

const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'vendo-business-qa');

const id=n=>'a0000000-0000-4000-8000-'+String(n).padStart(12,'0');

async function setup(page){

  const core=await toolsFixture(page),today='2026-12-13',writes=[],reads=[],supplier={id:id(1),code:'SUP-001',name:'Fiber Supply Co',contact:'Supplier team',phone:'09000000001',email:'qa@example.test',address:'Fixture warehouse',tax_id:'',enabled:true,revision:1};

  const item={id:id(2),sku:'DROP-001',name:'Fiber drop cable',unit:'roll',serialized:false,revision:1,on_hand:10,issued:0,available:10,valued_quantity:10,unvalued_quantity:0,value_centavos:250000,average_cost_centavos:25000};

  const person={id:id(3),revision:1,staff_code:'TECH-01',full_name:'Ana Reyes',user_id:1,username:'QA operator',department:'Field operations',position:'Technician',active:true,archived_at:null};

  const order={id:id(4),supplier_id:supplier.id,supplier_name:supplier.name,supplier,reference:'PO-2026-001',state:'draft',revision:1,total_centavos:100000,received_centavos:0,billed_centavos:0,lines:[{id:id(5),item_id:item.id,sku:item.sku,item_name:item.name,unit:'roll',quantity:4,unit_cost_centavos:25000,total_centavos:100000,received_quantity:0,billed_quantity:0}]};

  const expense={id:id(6),revision:1,staff_id:person.id,full_name:person.full_name,kind:'reimbursable',category:'Transport',description:'Installation travel',amount_centavos:35000,expense_date:today,payment_account:'bank',reference:'RECEIPT-001',state:'draft',reimbursed_centavos:0,remaining_centavos:35000};

  const accounts=['bank','cash_clearing','operating_expense','staff_expense','supplies_expense','equity_opening','other_revenue','accounts_receivable'].map(code=>({code,name:code.replaceAll('_',' '),kind:['bank','cash_clearing','accounts_receivable'].includes(code)?'asset':'expense',enabled:true,revision:1,cash_account:['bank','cash_clearing'].includes(code),builtin:true}));

  const db={accounts,ownerAccounts:true,suppliers:[supplier],orders:[order],bills:[],receipts:[],payments:[],items:[item],staff:[person],expenses:[expense],attendance:[],allocations:[],requests:[],journals:[],statements:[],lines:[],entries:[{entry_key:'journal-entry:bank',reference:'OPENING-001',date:today,description:'Opening bank funds',signed_centavos:100000,matched:false}],readonly:false,tech:false,failJournal:true,defer:false,release:null,period:{closed_through:null,revision:1},payrollProfiles:[],payrollRuns:[],payrollLines:new Map(),payrollPayments:[],payrollRemittances:[],payrollRequests:new Map(),failPayrollPayment:true};

  const copy=v=>JSON.parse(JSON.stringify(v));

  const payCalc=x=>{const gross=x.salary_centavos+x.allowances.reduce((n,a)=>n+a.amount_centavos,0),deductions=x.deductions.map(r=>({...r,amount_centavos:r.kind==='gross_bps'?Number((BigInt(gross)*BigInt(r.basis_points)+5000n)/10000n):r.amount_centavos})),total=deductions.reduce((n,r)=>n+r.amount_centavos,0);return {salary_centavos:x.salary_centavos,allowances:copy(x.allowances),deductions,gross_centavos:gross,deductions_centavos:total,net_centavos:gross-total};};

  const payrollTotals=r=>{const lines=db.payrollLines.get(r.id);r.gross_centavos=lines.reduce((n,l)=>n+l.gross_centavos,0);r.deductions_centavos=lines.reduce((n,l)=>n+l.deductions_centavos,0);r.net_centavos=lines.reduce((n,l)=>n+l.net_centavos,0);r.paid_centavos=lines.reduce((n,l)=>n+l.paid_centavos,0);r.remaining_centavos=r.net_centavos-r.paid_centavos;r.deduction_remaining_centavos=r.deductions_centavos-r.remitted_centavos;};

  await page.route('http://erp.test/api/admin/me',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({user:{id:1,username:'QA operator',role:db.tech?'technician':'owner',modules:['isp','network']}})}));

  await page.route('http://erp.test/api/admin/isp/erp-**',async route=>{

    const u=new URL(route.request().url()),key=u.pathname.split('/').pop(),write=route.request().method()==='POST',b=write?route.request().postDataJSON():null;

    const reply=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)}),permissions={manage:!db.readonly&&!db.tech,approve:!db.readonly&&!db.tech,pay:!db.readonly&&!db.tech,create:!db.readonly,post:!db.readonly&&!db.tech,close:!db.readonly&&!db.tech,accounts:!db.readonly&&!db.tech&&db.ownerAccounts,clock:!db.readonly,correct:!db.readonly,review:!db.readonly&&!db.tech,request:!db.readonly,consume:!db.readonly&&!db.tech};

    assert.equal(route.request().headers().authorization,'Bearer qa');assert.equal(u.searchParams.get('branch'),core.ids[0]);

    if(write){writes.push({key,body:b,raw:route.request().postData()});if(db.readonly)return reply({error:'Read only'},403);}else reads.push(key);

    if(db.defer&&key==='erp-purchases')await new Promise(resolve=>db.release=resolve);

    if(key==='erp-business')return reply({permissions:{purchasing:!db.tech,expenses:true,accounting:!db.tech,staff:true}});

    if(key==='erp-suppliers')return reply({suppliers:db.suppliers,permissions});

    if(key==='erp-purchases')return reply({...db,payment_accounts:accounts.filter(a=>a.cash_account&&a.enabled),permissions});

    if(key==='erp-purchase-detail')return reply({order,receipts:db.receipts,bills:db.bills,payments:db.payments});

    if(key==='erp-stock-value')return reply({items:db.items,work_orders:[{id:id(30),title:'Install Centro client',assigned_to:'QA operator',state:'in_progress'}],events:[],summary:{value_centavos:item.value_centavos,unvalued_quantity:0},permissions});

    if(key==='erp-staff')return reply({staff:db.staff,users:[{id:1,username:'QA operator'}],permissions,payroll:{state:'unconfigured'}});

    if(key==='erp-expenses')return reply({expenses:db.expenses,staff:db.staff,payment_accounts:accounts.filter(a=>a.cash_account&&a.enabled),permissions});

    if(key==='erp-attendance')return reply({attendance:db.attendance,assignments:[],permissions});

    if(key==='erp-leave')return reply({allocations:db.allocations,requests:db.requests,permissions,kinds:['annual','sick','other']});

    if(key==='erp-payroll'){if(db.tech)return reply({error:'Manager payroll access required'},403);return reply({runs:db.payrollRuns,profiles:db.payrollProfiles,staff:db.staff,payment_accounts:accounts.filter(a=>a.cash_account&&a.enabled),permissions,frequencies:['monthly','twice_monthly','weekly']});}

    if(key==='erp-payroll-detail'){if(db.tech)return reply({error:'Private register denied'},403);const r=db.payrollRuns.find(r=>r.id===u.searchParams.get('id'));return reply({run:r,lines:db.payrollLines.get(r.id),payments:db.payrollPayments.filter(x=>x.run_id===r.id),remittances:db.payrollRemittances.filter(x=>x.run_id===r.id),payment_accounts:accounts.filter(a=>a.cash_account&&a.enabled),permissions});}

    if(key==='erp-payslips'){const own=u.searchParams.get('own')==='1'||db.tech,rows=db.payrollRuns.filter(r=>['approved','part_paid','paid','voided'].includes(r.state)).flatMap(r=>db.payrollLines.get(r.id).map(l=>({...r,...l,run_id:r.id}))),privateLine={id:id(999),run_id:id(998),reference:'PRIVATE-OTHER-RUN',frequency:'twice_monthly',period_start:'2026-11-16',period_end:'2026-11-30',pay_date:'2026-11-30',state:'paid',user_id:2,full_name:'PRIVATE OTHER EMPLOYEE',staff_code:'PRIVATE-02',salary_centavos:9990000,allowances:[],deductions:[],gross_centavos:9990000,deductions_centavos:0,net_centavos:9990000,paid_centavos:9990000,remaining_centavos:0};return reply({payslips:[...rows,privateLine].filter(l=>!own||l.user_id===1),permissions:{manage:!db.tech}});}

    if(key==='erp-payroll-profile-save'){const prior=db.payrollProfiles.find(p=>p.staff_id===b.staff_id);if(prior&&prior.revision!==b.expected_revision)return reply({error:'Salary terms changed. Reload.'},409);const profile={...b,...payCalc(b),id:prior?.id||id(60),full_name:person.full_name,staff_code:person.staff_code,revision:(prior?.revision||0)+1};if(prior)Object.assign(prior,profile);else db.payrollProfiles.push(profile);return reply({profile});}

    if(key==='erp-payroll-save'){const r={...b,id:b.id||id(70+db.payrollRuns.length),state:'draft',revision:1,paid_centavos:0,remitted_centavos:0};db.payrollLines.set(r.id,b.staff_ids.map((staffId,i)=>{const p=db.payrollProfiles.find(p=>p.staff_id===staffId);return {...payCalc(p),id:id(80+db.payrollRuns.length*10+i),staff_id:staffId,user_id:1,staff_code:person.staff_code,full_name:person.full_name,profile_revision:p.revision,paid_centavos:0,remaining_centavos:p.net_centavos};}));payrollTotals(r);db.payrollRuns.push(r);return reply({run:r});}

    if(key==='erp-payroll-line-save'){const r=db.payrollRuns.find(r=>r.id===b.id);if(r.revision!==b.expected_revision)return reply({error:'Payroll changed. Reload before continuing.'},409);const l=db.payrollLines.get(r.id).find(l=>l.id===b.line_id);Object.assign(l,payCalc(b));l.remaining_centavos=l.net_centavos-l.paid_centavos;r.revision++;payrollTotals(r);return reply({run:r,line:l});}

    if(key==='erp-payroll-action'){const r=db.payrollRuns.find(r=>r.id===b.id);if(r.revision!==b.expected_revision)return reply({error:'Payroll changed. Reload before continuing.'},409);r.state=({submit:'submitted',approve:'approved',reopen:'draft',cancel:'cancelled',void:'voided'})[b.action];r.revision++;return reply({run:r});}

    if(key==='erp-payroll-payment'||key==='erp-payroll-remittance'){if(db.payrollRequests.has(b.request_id))return reply({...db.payrollRequests.get(b.request_id),replayed:true});const r=db.payrollRuns.find(r=>r.id===b.id);if(r.revision!==b.expected_revision)return reply({error:'Payroll changed. Reload before continuing.'},409);if(key==='erp-payroll-payment'){const l=db.payrollLines.get(r.id).find(l=>l.id===b.line_id);l.paid_centavos+=b.amount_centavos;l.remaining_centavos=l.net_centavos-l.paid_centavos;db.payrollPayments.push({...b,run_id:r.id,full_name:person.full_name});}else{r.remitted_centavos+=b.amount_centavos;db.payrollRemittances.push({...b,run_id:r.id});}payrollTotals(r);if(key==='erp-payroll-payment')r.state=r.remaining_centavos?'part_paid':'paid';r.revision++;const result={run:copy(r)};db.payrollRequests.set(b.request_id,result);if(key==='erp-payroll-payment'&&db.failPayrollPayment){db.failPayrollPayment=false;return reply({error:'Payment response not confirmed'},503);}return reply(result);}

    if(key==='erp-finance')return reply({accounts,rows:[{account:'bank',name:'Bank',kind:'asset',debit_centavos:100000,credit_centavos:0,balance_centavos:100000}],totals:{debit_centavos:100000,credit_centavos:100000,balanced:true,net_income_centavos:50000,assets_centavos:100000,liabilities_centavos:0,equity_centavos:100000},journals:db.journals,page:{offset:0,limit:25,has_next:false},period:db.period,permissions});

    if(key==='erp-cash')return reply({accounts:accounts.filter(a=>a.cash_account),statements:db.statements,lines:db.lines,entries:db.entries,permissions});

    if(key==='erp-account-save'){const a=accounts.find(a=>a.code===b.code);if(a&&a.revision!==b.expected_revision)return reply({error:'Account changed. Refresh before editing.'},409);if(a)Object.assign(a,b,{revision:a.revision+1});else accounts.push({...b,revision:1,builtin:false});return reply({account:copy(accounts.find(a=>a.code===b.code)),replayed:false});}

    if(key==='erp-supplier-save'){const s={...b,id:b.id||id(10),revision:2};db.suppliers.push(s);return reply({supplier:s});}

    if(key==='erp-purchase-save'){Object.assign(order,b,{revision:order.revision+1,total_centavos:b.lines.reduce((n,l)=>n+l.quantity*l.unit_cost_centavos,0)});order.lines=b.lines.map((l,i)=>({...l,id:id(50+i),item_name:item.name,sku:item.sku,total_centavos:l.quantity*l.unit_cost_centavos,received_quantity:0,billed_quantity:0}));return reply({order});}

    if(key==='erp-purchase-action'){order.state=({submit:'submitted',approve:'approved',cancel:'cancelled'})[b.action];order.revision++;return reply({order});}

    if(key==='erp-purchase-receive'){for(const l of order.lines)l.received_quantity=l.quantity;order.state='received';order.received_centavos=order.total_centavos;order.revision++;db.receipts=[{id:id(7),po_id:order.id,reference:b.reference||'GRN-001',date:b.date,received_at:today,total_centavos:order.total_centavos,lines:order.lines.map(l=>({...l,id:id(8),po_line_id:l.id,billed_quantity:0}))}];return reply({order,receipt:db.receipts[0]});}

    if(key==='erp-vendor-bill'){order.billed_centavos=order.total_centavos;order.revision++;const bill={id:id(9),po_id:order.id,supplier_id:supplier.id,supplier_name:supplier.name,reference:b.reference,issue_date:b.issue_date,due_date:b.due_date,total_centavos:order.total_centavos,paid_centavos:0,balance_centavos:order.total_centavos,revision:1,state:'unpaid',lines:order.lines};db.bills.push(bill);return reply({bill,order});}

    if(key==='erp-vendor-payment'){const bill=db.bills.find(v=>v.id===b.bill_id);bill.paid_centavos+=b.amount_centavos;bill.balance_centavos-=b.amount_centavos;bill.state=bill.balance_centavos?'partial':'paid';bill.revision++;db.payments.push({...b,id:id(11)});return reply({bill,payment:db.payments.at(-1)});}

    if(key==='erp-expense-save'){Object.assign(expense,b,{revision:expense.revision+1,state:'draft'});return reply({expense});}

    if(key==='erp-expense-action'){expense.state=({submit:'submitted',approve:'approved',reject:'rejected'})[b.action];expense.revision++;return reply({expense});}

    if(key==='erp-expense-payment'){expense.reimbursed_centavos+=b.amount_centavos;expense.remaining_centavos-=b.amount_centavos;expense.revision++;return reply({expense,payment:{...b,id:id(12)}});}

    if(key==='erp-staff-save'){Object.assign(person,b,{revision:person.revision+1});return reply({staff:person});}

    if(key==='erp-attendance-action'){if(b.action==='clock_in')db.attendance.push({id:id(13),staff_id:person.id,full_name:person.full_name,started_at:today+'T00:00:00Z',ended_at:null,state:'open',revision:1});else{const a=db.attendance.find(v=>v.id===b.id);if(b.action==='clock_out'){a.ended_at=today+'T08:00:00Z';a.state='recorded';}if(b.action==='correct'){a.corrected_start=b.started_at;a.corrected_end=b.ended_at;a.state='correction_pending';}if(b.action==='approve')a.state='approved';a.revision++;}return reply({attendance:db.attendance[0]});}

    if(key==='erp-leave-action'){if(b.action==='allocate')db.allocations.push({...b,id:id(14),full_name:person.full_name,revision:1,reserved_minutes:0,remaining_minutes:b.minutes});else if(b.action==='request')db.requests.push({...b,id:id(15),full_name:person.full_name,year:2026,state:'pending',revision:1});else{db.requests[0].state=b.action==='approve'?'approved':'cancelled';db.requests[0].revision++;}return reply({});}

    if(key==='erp-journal'){if(db.failJournal){db.failJournal=false;return reply({error:'Response not confirmed'},503);}const journal={...b,id:id(16),source_type:'manual',can_reverse:true};db.journals.push(journal);return reply({journal,replayed:true});}

    if(key==='erp-journal-reverse'){db.journals[0].can_reverse=false;return reply({journal:{id:id(17)}});}

    if(key==='erp-period-close'){db.period={closed_through:b.through,revision:db.period.revision+1};return reply({period:db.period});}

    if(key==='erp-bank-import'){db.statements.push({id:id(18),account:b.account,reference:b.reference,created_at:today,line_count:b.rows.length,unmatched:b.rows.length});db.lines=b.rows.map((r,i)=>({...r,id:id(19+i),statement_id:id(18),matched_entry_key:null,revision:1}));return reply({statement:db.statements[0]});}

    if(key==='erp-bank-match'){db.lines[0].matched_entry_key=b.entry_key;db.lines[0].revision++;return reply({line:db.lines[0]});}

    if(key==='erp-bank-unmatch'){db.lines[0].matched_entry_key=null;db.lines[0].revision++;return reply({line:db.lines[0]});}

    if(key==='erp-stock-consume')return reply({item,event:{id:id(40)}});

    return reply({error:'Unexpected Business endpoint'},500);

  });

  return {core,db,writes,reads};

}

async function idle(page){await page.waitForFunction(()=>document.querySelector('.business-workspace')?.getAttribute('aria-busy')==='false');}

async function reveal(locator){await locator.evaluate(node=>{const parents=[];for(let parent=node.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS')parents.unshift(parent);for(const parent of parents)parent.open=true;});}

async function mainNavigate(page,key){const target=page.locator('#erpNav [data-view="'+key+'"]');if(!await target.isVisible())await page.locator('#workspaceMenuButton').click();await target.click();}

async function click(page,key,idValue){const locator=page.locator('[data-biz="'+key+'"]'+(idValue?'[data-id="'+idValue+'"]':'')).first();await reveal(locator);await locator.click();await idle(page);}

async function fill(page,values){for(const [key,value]of Object.entries(values)){const n=page.locator('.business-dialog [name="'+key+'"]');await reveal(n);if(await n.evaluate(el=>el.tagName==='SELECT'))await n.selectOption(String(value));else await n.fill(String(value));}}

async function submit(page,{review=false,stay=false}={}){await page.locator('.business-dialog [type=submit]').click();if(review){await page.locator('.business-dialog [data-stage=review]:not([hidden])').waitFor();return;}if(stay)return;await page.locator('.business-dialog').waitFor({state:'detached'});await idle(page);}

async function reviewed(page){await submit(page,{review:true});await submit(page);}

async function overflow(page){assert.equal(await page.evaluate(()=>{const m=document.querySelector('.business-dialog');return !!(document.documentElement.scrollWidth>innerWidth+1||m&&m.scrollWidth>m.clientWidth+1);}),false);}

async function layoutMetrics(page){await page.evaluate(()=>window.scrollTo(0,0));return page.evaluate(()=>{

  const box=selector=>{const el=document.querySelector(selector);if(!el||!el.getClientRects().length)return null;const r=el.getBoundingClientRect();return {x:Math.round(r.x),top:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)};};

  return {viewport:{width:innerWidth,height:innerHeight},workspace:box('.workspace'),body:box('.workspace-body'),main:box('#erpMain'),heading:box('.page-heading'),toolbar:box('.workspace-tools'),topbar:box('.topbar'),business:box('.business-workspace'),primary:box('.business-tabs'),secondary:box('.business-subnav'),h2:box('.biz-header h2'),table:box('.biz-table-wrap'),overflow:document.documentElement.scrollWidth>innerWidth+1};

});}

async function customerReady(page){await page.waitForFunction(()=>document.querySelector('#erpMain')?.getAttribute('aria-busy')==='false'&&document.querySelector('#erpTitle')?.textContent==='Customers');}

async function layoutMatrix(browser){

  const phase=process.env.QA_LAYOUT_PHASE||'after',baseline=process.env.QA_BASELINE||path.join(out,'layout-before.json'),widths=(process.env.QA_WIDTHS||'320,390,768,1366,1600,2560').split(',').map(Number),heights=(process.env.QA_HEIGHTS||'720,900').split(',').map(Number),results=[];

  for(const width of widths)for(const height of heights){

    const context=await browser.newContext({viewport:{width,height}}),page=await context.newPage(),f=await setup(page);await context.addInitScript(()=>localStorage.setItem('vendo_admin_token','qa'));

    await page.goto('http://erp.test/isp#customers');await customerReady(page);const customersBefore=await layoutMetrics(page);

    await page.goto('http://erp.test/isp#business/purchasing');await idle(page);await page.getByRole('heading',{name:'Purchase orders',exact:true}).waitFor();

    const screens={};

    for(const tab of ['purchasing','expenses','staff','accounting']){

      if(tab!=='purchasing')await click(page,'tab',tab);const active=page.locator('.business-tabs [aria-selected=true]');assert.equal(await active.count(),1);assert.equal(await active.getAttribute('data-id'),tab);await overflow(page);screens[tab]=await layoutMetrics(page);

      if(phase!=='before'){if(width<=390)assert.ok(await active.evaluate(el=>el.getBoundingClientRect().height)>=44,'Phone primary tabs must retain a44px touch target');assert.equal(screens[tab].overflow,false);assert.ok(screens[tab].body.width>=screens[tab].workspace.width-2,'Business must use available workspace width at '+width+'×'+height);assert.ok(screens[tab].business.width>=screens[tab].main.width-2,'Business panel must use the main region');assert.ok(screens[tab].h2.top<height-96,'Business task heading and controls must be reachable in the first viewport: '+JSON.stringify({width,height,tab,metrics:screens[tab]}));}

      const keys=await page.locator('.business-subnav [data-biz=sub]').evaluateAll(nodes=>nodes.map(n=>n.dataset.id));

      for(const sub of keys){await click(page,'sub',sub);const current=page.locator('.business-subnav [data-biz=sub][aria-current=page]');assert.equal(await current.count(),1);assert.equal(await current.getAttribute('data-id'),sub);if(phase!=='before'&&width<=390)assert.ok(await current.evaluate(el=>el.getBoundingClientRect().height)>=44,'Phone secondary tabs must retain a44px touch target');await overflow(page);}

      if(phase!=='before'){assert.equal(await page.locator('.business-tabs [aria-selected=true]').getAttribute('data-id'),tab);assert.equal(await page.locator('#erpNav [data-view=business]').getAttribute('aria-current'),'page');}

      if([390,1600].includes(width)&&height===900||width===320&&height===720){await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.join(out,phase+'-'+tab+'-'+width+'x'+height+'.png')});}

    }

    if(phase!=='before'){assert.equal(await page.locator('#erpMain').getAttribute('data-view'),'business');assert.equal(await page.locator('#erpApp').getAttribute('data-view'),'business');}

    if(phase!=='before'&&width>=1366){
      for(let i=0;i<80;i++)f.db.orders.push({...f.db.orders[0],id:id(2000+i),reference:'PO-SCROLL-'+String(i).padStart(3,'0')});await click(page,'tab','purchasing');await click(page,'sub','orders');const region=page.getByRole('region',{name:'Purchase orders table',exact:true});await region.waitFor();await page.waitForFunction(()=>{const r=document.querySelector('.business-workspace [role=region]');return r&&r.scrollHeight>r.clientHeight&&r.clientHeight>0;});await region.focus();await page.keyboard.press('End');await page.waitForFunction(()=>document.querySelector('.business-workspace [role=region]')?.scrollTop>0);const scrolled=await region.evaluate(el=>({top:el.getBoundingClientRect().top,header:el.querySelector('th').getBoundingClientRect().top,scroll:el.scrollTop,height:el.clientHeight,visibleRows:[...el.querySelectorAll('tbody tr')].filter(row=>{const r=row.getBoundingClientRect(),b=el.getBoundingClientRect(),h=el.querySelector('th').getBoundingClientRect();return r.top>=h.bottom-1&&r.bottom<=b.bottom+1;}).length}));assert.ok(Math.abs(scrolled.top-scrolled.header)<=2,'Column headings must remain visible while keyboard-scrolling records');assert.ok(scrolled.visibleRows>=2,'The scroll region must display multiple complete records with its column headings');await overflow(page);f.db.orders.splice(1);
    }
    await mainNavigate(page,'customers');await customerReady(page);await page.locator('.business-workspace').waitFor({state:'detached'});const customersAfter=await layoutMetrics(page);assert.deepEqual(customersAfter,customersBefore,'Leaving Business must restore the unchanged Customers layout');await overflow(page);assert.deepEqual(f.core.errors,[]);results.push({width,height,screens,customers:customersAfter});await context.close();

  }

  fs.writeFileSync(path.join(out,'layout-'+phase+'.json'),JSON.stringify(results,null,2));

  if(phase!=='before'&&fs.existsSync(baseline)){const old=JSON.parse(fs.readFileSync(baseline,'utf8')),comparisons=[];for(const current of results){const previous=old.find(r=>r.width===current.width&&r.height===current.height);if(!previous)continue;assert.deepEqual(current.customers,previous.customers,'Business styling must not change the baseline Customers geometry at '+current.width+'×'+current.height);for(const [tab,m]of Object.entries(current.screens)){const b=previous.screens[tab],headingGained=b.h2.top-m.h2.top,tableGained=b.table&&m.table?b.table.top-m.table.top:null;comparisons.push({width:current.width,height:current.height,tab,heading_gained_px:headingGained,table_gained_px:tableGained,width_gained_px:m.business.width-b.business.width,old_heading_top:b.h2.top,new_heading_top:m.h2.top,old_table_top:b.table?.top,new_table_top:m.table?.top});assert.ok(headingGained>=44,'Task heading should reclaim meaningful vertical space: '+JSON.stringify(comparisons.at(-1)));if(tableGained!==null)assert.ok(tableGained>=44,'Table should start earlier: '+JSON.stringify(comparisons.at(-1)));}}fs.writeFileSync(path.join(out,phase==='after'?'layout-comparison.json':'layout-comparison-'+phase+'.json'),JSON.stringify(comparisons,null,2));}

  console.log(JSON.stringify({phase,viewports:results.length,primaryTabs:4,allSubtabs:true,customersRestored:true,overflow:false,metrics:path.join(out,'layout-'+phase+'.json')}));

}

async function payrollJourney(page,f,width){

  await click(page,'sub','payroll');await click(page,'payroll-profile-new');assert.equal(await page.locator('[name=frequency]').inputValue(),'twice_monthly');await fill(page,{salary:'100.00'});

  await click(page,'payroll-rule-add','allowance');await fill(page,{allowance_0_name:'Fixed allowance',allowance_0_value:'0.01'});await click(page,'payroll-rule-add','deduction');await fill(page,{deduction_0_name:'Fixed deduction',deduction_0_value:'0.05'});await click(page,'payroll-rule-add','deduction');await fill(page,{deduction_1_name:'Company percentage',deduction_1_kind:'gross_bps',deduction_1_value:'50.00'});await page.locator('[name=rules_reviewed]').check();await submit(page,{review:true});await page.locator('[data-stage=review]').getByText('₱49.95',{exact:true}).waitFor();await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'payroll-rules-'+width+'.png')});await submit(page);

  assert.equal(f.db.payrollProfiles[0].gross_centavos,10001);assert.equal(f.db.payrollProfiles[0].deductions_centavos,5006);assert.equal(f.db.payrollProfiles[0].net_centavos,4995);assert.equal(f.writes.at(-1).body.deductions[1].basis_points,5000);assert.equal(f.writes.at(-1).body.rules_reviewed,true);

  await click(page,'payroll-new');await fill(page,{reference:'PAY-2026-SECOND-HALF',period_start:'2026-11-16',period_end:'2026-11-30',pay_date:'2026-12-15'});await reviewed(page);const run=f.db.payrollRuns[0],line=f.db.payrollLines.get(run.id)[0];assert.equal(run.frequency,'twice_monthly');assert.equal(line.net_centavos,4995);

  await click(page,'payroll-line-edit',line.id);await fill(page,{salary:'300.00',reason:'Stale edit should not overwrite current line'});run.revision++;await submit(page,{review:true});await submit(page,{stay:true});await page.getByText('Payroll changed. Reload before continuing.',{exact:true}).waitFor();assert.equal(line.salary_centavos,10000);await click(page,'modal-close');await clickWorkspaceAction(page,'#refreshButton');await idle(page);

  await click(page,'payroll-line-edit',line.id);await fill(page,{salary:'200.00',reason:'Explicit draft-only adjustment for fixture'});await reviewed(page);assert.equal(line.gross_centavos,20001);assert.equal(line.deductions_centavos,10006);assert.equal(line.net_centavos,9995);assert.equal(f.db.payrollProfiles[0].salary_centavos,10000);

  await click(page,'payroll-submit');await fill(page,{reason:'Prepared lines checked against company pay rules'});await reviewed(page);await click(page,'payroll-approve');await fill(page,{reason:'Owner reviewed complete register and included own snapshot'});await page.locator('[name=confirmed]').check();await page.locator('[name=owner_override]').check();await reviewed(page);assert.equal(run.state,'approved');assert.equal(f.writes.at(-1).body.confirmed,true);assert.equal(f.writes.at(-1).body.owner_override,true);assert.equal(await page.locator('[data-biz=payroll-line-edit]').count(),0);

  await page.evaluate(()=>{window.__payrollPrints=0;window.print=()=>window.__payrollPrints++;});

  async function checkPrint(action,idValue,expected){await click(page,action,idValue);const preview=await page.locator('.business-dialog .vp-document').innerText();for(const text of expected)assert.ok(preview.includes(text),'Printed metadata missing '+text);const before=await page.evaluate(()=>window.__payrollPrints);await page.locator('.business-dialog [type=submit]').click();await page.waitForFunction(n=>window.__payrollPrints>n,before);const actual=await page.locator('#vendoPrintOutput').innerText();for(const text of expected)assert.ok(actual.includes(text),'Actual print DOM missing '+text);await click(page,'modal-close');assert.equal(await page.locator('#vendoPrintOutput').count(),0);}

  await checkPrint('payslip-print',line.id,['PAY-2026-SECOND-HALF','Twice monthly','2026-11-16','2026-11-30','TECH-01','Company percentage','50.00% of gross','₱99.95']);

  await click(page,'payroll-pay',line.id);await fill(page,{reference:'SALARY-PARTIAL',date:'2026-12-13',amount:'20.00'});await submit(page,{review:true});await submit(page,{stay:true});await page.getByText('Payment response not confirmed',{exact:true}).waitFor();await click(page,'retry');await page.locator('.business-dialog').waitFor({state:'detached'});const tries=f.writes.filter(w=>w.key==='erp-payroll-payment');assert.equal(tries.length,2);assert.equal(tries[0].raw,tries[1].raw);assert.equal(line.paid_centavos,2000);assert.equal(line.remaining_centavos,7995);assert.equal(run.state,'part_paid');

  await checkPrint('payslip-print',line.id,['Run status: part paid','₱20.00','₱79.95','2026-11-16']);await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'payroll-partial-'+width+'.png')});

  await click(page,'payroll-pay',line.id);await fill(page,{reference:'SALARY-SETTLED',date:'2026-12-13',amount:'79.95'});await reviewed(page);assert.equal(run.state,'paid');assert.equal(line.remaining_centavos,0);assert.equal(run.deduction_remaining_centavos,10006);await click(page,'payroll-remit');await fill(page,{reference:'DEDUCT-REMIT',date:'2026-12-13',amount:'100.06',reason:'Confirmed external payment to company deduction recipient'});await reviewed(page);assert.equal(run.remitted_centavos,10006);assert.equal(run.deduction_remaining_centavos,0);await checkPrint('payroll-print',run.id,['PAY-2026-SECOND-HALF','2026-11-16','2026-11-30','Ana Reyes','₱99.95','₱100.06']);

  await click(page,'payroll-mode','profiles');await click(page,'payroll-profile-edit',f.db.payrollProfiles[0].id);await fill(page,{salary:'900.00'});await page.locator('[name=rules_reviewed]').check();await reviewed(page);assert.equal(line.salary_centavos,20000);assert.equal(line.net_centavos,9995);

  await click(page,'payroll-mode','runs');await click(page,'payroll-new');await fill(page,{reference:'PAY-VOIDED-SNAPSHOT',period_start:'2026-11-01',period_end:'2026-11-15',pay_date:'2026-11-15'});await reviewed(page);const voidRun=f.db.payrollRuns[1],voidLine=f.db.payrollLines.get(voidRun.id)[0];await click(page,'payroll-submit');await fill(page,{reason:'Submitted fixture for void proof'});await reviewed(page);await click(page,'payroll-approve');await fill(page,{reason:'Owner reviewed this unpaid fixture run'});await page.locator('[name=confirmed]').check();await page.locator('[name=owner_override]').check();await reviewed(page);await click(page,'payroll-void');await fill(page,{reason:'Approved fixture was incorrect; no payments or remittances occurred'});await page.locator('[name=confirmed]').check();await reviewed(page);assert.equal(voidRun.state,'voided');assert.equal(await page.locator('[data-biz=payroll-pay]').count(),0);await checkPrint('payslip-print',voidLine.id,['PAY-VOIDED-SNAPSHOT','VOIDED — not payable','2026-11-01','2026-11-15']);

  f.db.staff[0].user_id=2;f.db.tech=true;await page.goto('http://erp.test/isp#business/staff');await page.reload();await idle(page);const managerReads=f.reads.filter(k=>k==='erp-payroll'||k==='erp-payroll-detail').length;await click(page,'sub','payroll');await page.getByRole('heading',{name:'Your payslips',exact:true}).waitFor();assert.equal(f.reads.filter(k=>k==='erp-payroll'||k==='erp-payroll-detail').length,managerReads);assert.equal(await page.locator('[data-biz=payroll-new]').count(),0);assert.equal(await page.locator('[data-biz=payroll-profile-new]').count(),0);assert.equal((await page.locator('body').innerText()).includes('PRIVATE OTHER EMPLOYEE'),false);assert.ok((await page.locator('body').innerText()).includes('PAY-2026-SECOND-HALF'));assert.ok((await page.locator('body').innerText()).includes('PAY-VOIDED-SNAPSHOT'));await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'payroll-own-'+width+'.png')});

  await click(page,'payslip-print',line.id);const ownPrint=await page.locator('.business-dialog .vp-document').innerText();assert.ok(ownPrint.includes('TECH-01'));assert.ok(ownPrint.includes('PAY-2026-SECOND-HALF'));assert.equal(ownPrint.includes('PRIVATE OTHER EMPLOYEE'),false);await click(page,'modal-close');f.db.tech=false;f.db.staff[0].user_id=1;await page.goto('http://erp.test/isp#business/staff');await page.reload();await idle(page);

}

module.exports={setup,id,idle,reveal,mainNavigate,click,fill,submit,reviewed,overflow};

if(require.main===module)(async()=>{fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});try{if(process.env.QA_LAYOUT_ONLY==='1'){await layoutMatrix(browser);return;}for(const width of (process.env.QA_WIDTHS||'320,390,768,1366,1600,2560').split(',').map(Number)){

  const height=Number(process.env.QA_JOURNEY_HEIGHT||900),context=await browser.newContext({viewport:{width,height}}),page=await context.newPage(),f=await setup(page);await context.addInitScript(()=>localStorage.setItem('vendo_admin_token','qa'));

  await page.goto('http://erp.test/isp#business/purchasing');await idle(page);await page.getByRole('heading',{name:'Purchase orders',exact:true}).waitFor();assert.equal(await page.locator('#erpNav [data-view]').count(),8);await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'start-'+width+'.png')});

  await click(page,'po-edit',id(4));await fill(page,{line_0_quantity:4,line_0_unit_cost:'250.00'});await submit(page);assert.equal(f.writes.at(-1).body.lines[0].unit_cost_centavos,25000);

  await click(page,'po-submit');await fill(page,{reason:'Draft quantities and supplier checked'});await reviewed(page);await click(page,'po-approve');await fill(page,{reason:'Purchase authorized for fixture installation'});await reviewed(page);

  await click(page,'po-receive');await fill(page,{reference:'GRN-TEST',date:'2026-12-13'});await reviewed(page);await click(page,'po-bill');await fill(page,{reference:'VENDOR-TEST',issue_date:'2026-12-13',due_date:'2026-12-20'});await reviewed(page);

  await click(page,'sub','bills');await click(page,'bill-pay');await fill(page,{reference:'PAY-VENDOR-001',date:'2026-12-13'});await submit(page,{review:true});await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'review-'+width+'.png')});await submit(page);assert.equal(f.db.bills[0].state,'paid');

  await click(page,'bill-print');await page.getByRole('heading',{name:'Vendor bill',exact:true}).waitFor();assert.ok(await page.getByText('Fiber drop cable',{exact:true}).count());await click(page,'modal-close');

  await click(page,'tab','expenses');await click(page,'expense-edit');await fill(page,{description:'Installation travel',amount:'350.00'});await submit(page);await click(page,'expense-submit');await fill(page,{reason:'Receipt attached and ready for review'});await submit(page);await click(page,'expense-approve');await fill(page,{reason:'Expense reviewed by owner under recorded exception'});await page.locator('[name=owner_override]').check();await reviewed(page);assert.equal(f.writes.at(-1).body.owner_override,true);await click(page,'expense-pay');await fill(page,{reference:'REIMB-001',date:'2026-12-13'});await reviewed(page);assert.equal(f.db.expenses[0].remaining_centavos,0);

  await click(page,'tab','staff');await click(page,'staff-edit');assert.equal(await page.locator('[name=user_id] option:checked').textContent(),'QA operator');await submit(page);await click(page,'sub','attendance');await click(page,'clock-in');await submit(page);await click(page,'clock-out');await reviewed(page);await click(page,'attendance-correct');await fill(page,{reason:'Technician completion log checked'});await reviewed(page);await click(page,'attendance-approve');await fill(page,{reason:'Supervisor independently reviewed correction'});await reviewed(page);assert.equal(f.db.attendance[0].state,'approved');

  await click(page,'sub','leave');await click(page,'leave-allocate');await fill(page,{reason:'Business allowance for fixture year'});await reviewed(page);await click(page,'leave-request');await fill(page,{reason:'Planned personal leave',start_date:'2026-12-14',end_date:'2026-12-14'});await reviewed(page);await click(page,'leave-approve');await fill(page,{reason:'Coverage arranged'});await reviewed(page);assert.equal(f.db.requests[0].state,'approved');

  await payrollJourney(page,f,width);

  await click(page,'tab','accounting');await click(page,'sub','accounts');await page.getByRole('heading',{name:'Company accounts',exact:true}).waitFor();await click(page,'account-new');await fill(page,{code:'network_tools',name:'Network tools expense',kind:'expense'});assert.equal(await page.locator('[name=cash_account]').isDisabled(),true);await reviewed(page);assert.equal(f.db.accounts.find(a=>a.code==='network_tools').revision,1);assert.match(f.writes.at(-1).body.request_id,/^[a-f0-9-]{36}$/);

  await click(page,'account-edit','network_tools');assert.equal(await page.locator('[name=code]').getAttribute('readonly'),'');assert.equal(await page.locator('[name=kind]').getAttribute('readonly'),'');await fill(page,{name:'Changed name from stale form'});f.db.accounts.find(a=>a.code==='network_tools').revision++;await submit(page,{review:true});await submit(page,{stay:true});await page.getByText('Account changed. Refresh before editing.',{exact:true}).waitFor();assert.equal(f.db.accounts.find(a=>a.code==='network_tools').name,'Network tools expense');await click(page,'modal-close');await clickWorkspaceAction(page,'#refreshButton');await idle(page);

  await click(page,'account-edit','network_tools');await fill(page,{name:'Network tools & repairs'});await reviewed(page);assert.equal(f.db.accounts.find(a=>a.code==='network_tools').name,'Network tools & repairs');await click(page,'account-edit','bank');assert.equal(await page.locator('[name=enabled_display]').getAttribute('readonly'),'');await fill(page,{name:'Main operating bank'});await reviewed(page);assert.equal(f.db.accounts.find(a=>a.code==='bank').enabled,true);

  await click(page,'account-new');await fill(page,{code:'secondary_bank',name:'Secondary bank',kind:'asset'});assert.equal(await page.locator('[name=cash_account]').isEnabled(),true);await page.locator('[name=cash_account]').check();await reviewed(page);assert.equal(f.db.accounts.find(a=>a.code==='secondary_bank').cash_account,true);

  await click(page,'print-list');await page.getByRole('heading',{name:'Company chart of accounts',exact:true}).waitFor();await click(page,'modal-close');f.db.ownerAccounts=false;await clickWorkspaceAction(page,'#refreshButton');await idle(page);assert.equal(await page.locator('[data-biz=account-new]').isDisabled(),true);assert.equal(await page.locator('[data-biz=account-edit]').first().isDisabled(),true);f.db.ownerAccounts=true;

  await click(page,'sub','reports');await click(page,'journal-new');assert.equal(await page.locator('[name=line_0_account] option[value=accounts_receivable]').count(),0);await fill(page,{reference:'OPEN-001',description:'Opening business funds',line_0_account:'network_tools',line_0_debit:'1000.00',line_1_credit:'1000.00',line_1_account:'equity_opening'});await submit(page,{review:true});await submit(page,{stay:true});await page.getByText('Response not confirmed',{exact:true}).waitFor();await click(page,'retry');await page.locator('.business-dialog').waitFor({state:'detached'});assert.equal(f.writes.filter(w=>w.key==='erp-journal').length,2);assert.equal(f.writes.filter(w=>w.key==='erp-journal')[0].raw,f.writes.filter(w=>w.key==='erp-journal')[1].raw);

  await page.getByText('Journal history',{exact:true}).click();await click(page,'journal-reverse');await fill(page,{reason:'Fixture journal reversal reviewed',date:'2026-12-13'});await reviewed(page);await click(page,'sub','cash');assert.equal(await page.locator('[name=cash_account]').inputValue(),'bank');assert.equal(await page.locator('[name=cash_account] option[value=secondary_bank]').count(),1);await click(page,'bank-import');await fill(page,{reference:'BANK-DEC',csv:'date,reference,description,amount\n2026-12-13,BANK-001,"Opening funds, fixture",1000.00'});await reviewed(page);assert.equal(f.writes.at(-1).body.rows[0].signed_centavos,100000);await click(page,'bank-match');await reviewed(page);assert.equal(f.db.lines[0].matched_entry_key,'journal-entry:bank');await click(page,'bank-unmatch');await fill(page,{reason:'Fixture matching review'});await reviewed(page);

  await click(page,'sub','reports');await page.locator('[name=finance_report]').selectOption('balance_sheet');await idle(page);await click(page,'period-close');await fill(page,{through:'2026-11-30'});await reviewed(page);await overflow(page);if([390,1600].includes(width))await page.screenshot({path:path.join(out,'result-'+width+'.png')});

  await click(page,'print-list');await page.getByRole('heading',{name:'Balance sheet',exact:true}).last().waitFor();await click(page,'modal-close');

  f.db.readonly=true;await clickWorkspaceAction(page,'#refreshButton');await idle(page);assert.equal(await page.locator('[data-biz=journal-new]').isDisabled(),true);assert.equal(await page.locator('[data-biz=period-close]').isDisabled(),true);

  f.db.tech=true;f.db.readonly=false;await clickWorkspaceAction(page,'#refreshButton');await idle(page);assert.equal(await page.locator('.business-tabs [data-id=accounting]').count(),0);assert.equal(await page.locator('.business-tabs [data-id=purchasing]').count(),0);assert.equal(await page.locator('.business-tabs [aria-selected=true]').textContent(),'Expenses');assert.equal(await page.locator('[data-biz=expense-new]').isEnabled(),true);await click(page,'expense-new');assert.equal(await page.locator('[name=kind] option[value=company_paid]').count(),0);await click(page,'modal-close');

  f.db.tech=false;f.db.readonly=false;f.db.defer=true;await page.goto('http://erp.test/isp#business/purchasing');await page.waitForFunction(()=>document.querySelector('.business-workspace')?.getAttribute('aria-busy')==='true');while(!f.db.release)await new Promise(r=>setTimeout(r,20));await mainNavigate(page,'customers');f.db.release();await page.locator('.business-workspace').waitFor({state:'detached'});assert.equal(await page.locator('.business-dialog').count(),0);assert.deepEqual(f.core.errors,[]);await context.close();console.log(JSON.stringify({width,height,purchasing:true,expenses:true,staff:true,accounting:true,uuidRetry:true,printing:true,readonly:true,scopedTabs:true,staleContext:true,overflow:false}));

}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
