// Sends website form submissions into the Storygrain Attio CRM.
//
//  contact        -> person (+ company) and a new Lead deal, with the message as a note
//  content-check  -> person (+ company) and a new Lead deal, with their answers as a note
//  agreement      -> person, then their open deal moves to Signed (or a Signed deal is created)
//
// Every new lead gets a follow-up task due the next day, so it shows in the
// morning digest. Setup (once): add ATTIO_API_KEY in Netlify > Project
// configuration > Environment variables. Without it, this quietly does nothing.

const API = 'https://api.attio.com/v2';
const OWNER = 'hello@storygrain.co';
const FREE_MAIL = /@(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn|me|comcast|cox)\./i;

async function call(key, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Attio ${method} ${path} ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  const first = parts.shift() || '';
  const last = parts.join(' ');
  return { first_name: first, last_name: last, full_name: [first, last].filter(Boolean).join(' ') };
}

async function upsertCompany(key, d) {
  const email = String(d.email || '');
  const domain = !FREE_MAIL.test(email) && email.includes('@') ? email.split('@')[1].toLowerCase() : '';
  if (!d.business && !domain) return null;
  const values = {};
  if (d.business) values.name = d.business;
  if (domain) {
    values.domains = [domain];
    const r = await call(key, 'PUT', '/objects/companies/records?matching_attribute=domains', { data: { values } });
    return r.data.id.record_id;
  }
  const r = await call(key, 'POST', '/objects/companies/records', { data: { values } });
  return r.data.id.record_id;
}

async function upsertPerson(key, d, companyId) {
  const values = { email_addresses: [d.email] };
  if (d.name) values.name = [splitName(d.name)];
  if (d.title) values.job_title = d.title;
  if (d.phone) values.phone_numbers = [{ original_phone_number: d.phone, country_code: 'US' }];
  if (companyId) values.company = [{ target_object: 'companies', target_record_id: companyId }];
  try {
    const r = await call(key, 'PUT', '/objects/people/records?matching_attribute=email_addresses', { data: { values } });
    return r.data.id.record_id;
  } catch (e) {
    // A bad phone number shouldn't lose the lead.
    delete values.phone_numbers;
    const r = await call(key, 'PUT', '/objects/people/records?matching_attribute=email_addresses', { data: { values } });
    return r.data.id.record_id;
  }
}

async function addNote(key, dealId, title, content) {
  await call(key, 'POST', '/notes', {
    data: { parent_object: 'deals', parent_record_id: dealId, title, format: 'plaintext', content },
  });
}

async function addTask(key, dealId, content) {
  // Next morning, Central time (9am CST = 15:00 UTC)
  const due = new Date(today() + 'T15:00:00Z');
  due.setUTCDate(due.getUTCDate() + 1);
  const me = await call(key, 'GET', '/workspace_members').catch(() => ({ data: [] }));
  const owner = (me.data || []).find((m) => m.email_address === OWNER);
  await call(key, 'POST', '/tasks', {
    data: {
      content, format: 'plaintext', deadline_at: due.toISOString(), is_completed: false,
      linked_records: [{ target_object: 'deals', target_record_id: dealId }],
      assignees: owner ? [{ referenced_actor_type: 'workspace-member', referenced_actor_id: owner.id.workspace_member_id }] : [],
    },
  });
}

function today() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

async function newLead(key, d, source, noteTitle, noteBody, nextStep) {
  const companyId = await upsertCompany(key, d);
  const personId = await upsertPerson(key, d, companyId);
  const values = {
    name: d.business || d.name || d.email,
    stage: 'Lead',
    owner: OWNER,
    lead_source: source,
    package: 'Undecided',
    times_contacted: 0,
    last_contacted: today(),
    next_step: nextStep,
    associated_people: [{ target_object: 'people', target_record_id: personId }],
  };
  if (companyId) values.associated_company = { target_object: 'companies', target_record_id: companyId };
  const deal = await call(key, 'POST', '/objects/deals/records', { data: { values } });
  const dealId = deal.data.id.record_id;
  if (noteBody) await addNote(key, dealId, noteTitle, noteBody);
  await addTask(key, dealId, `Reply to ${d.name || d.email}${d.business ? ` (${d.business})` : ''}: new ${source} lead`);
  return dealId;
}

async function signed(key, d) {
  const companyId = await upsertCompany(key, d);
  const personId = await upsertPerson(key, d, companyId);
  const found = await call(key, 'POST', '/objects/deals/records/query', {
    filter: { associated_people: { target_object: 'people', target_record_id: personId } },
    limit: 10,
  }).catch((e) => { console.error('Deal lookup failed:', e.message); return { data: [] }; });
  const open = (found.data || []).find((r) => {
    const st = r.values?.stage?.[0]?.status?.title;
    return st && !['Signed', 'Active Client', 'Lost'].includes(st);
  });
  const fee = { Starter: 2000, Standard: 3500, Full: 6000 }[d.package] || undefined;
  const values = {
    stage: 'Signed',
    package: d.package || 'Undecided',
    last_contacted: today(),
    next_step: `Signed the ${d.package || ''} agreement. Confirm billing is set up in Stripe, then schedule the kickoff.`,
  };
  if (fee) values.value = fee;
  let dealId;
  if (open) {
    dealId = open.id.record_id;
    await call(key, 'PATCH', `/objects/deals/records/${dealId}`, { data: { values } });
  } else {
    Object.assign(values, {
      name: d.business || d.name, owner: OWNER, lead_source: 'Website contact form',
      associated_people: [{ target_object: 'people', target_record_id: personId }],
    });
    if (companyId) values.associated_company = { target_object: 'companies', target_record_id: companyId };
    const deal = await call(key, 'POST', '/objects/deals/records', { data: { values } });
    dealId = deal.data.id.record_id;
  }
  const pdf = d.signed_agreement && (d.signed_agreement.url || d.signed_agreement);
  await addNote(key, dealId, `Signed agreement (${d.package || 'package'})`,
    [`Signed by ${d.name}, ${d.title || ''} for ${d.business}`, `Package: ${d.package} (${d.monthly_fee || ''})`, `First month: ${d.start_month || ''}`,
      `Signed: ${d.signed_at || ''}`, `Address: ${d.address || ''}`, `Phone: ${d.phone || ''}`, pdf ? `Signed PDF: ${pdf}` : '', `Agreement ${d.agreement_version || ''}`].filter(Boolean).join('\n'));
  await addTask(key, dealId, `Kickoff: ${d.business} signed ${d.package}. Check Stripe billing and schedule the first shoot.`);
}

export async function toAttio(payload) {
  const key = process.env.ATTIO_API_KEY;
  if (!key) { console.log('ATTIO_API_KEY not set; skipping Attio.'); return; }
  const form = payload.form_name || payload.data?.['form-name'];
  const d = payload.data || {};
  if (!d.email || !/^\S+@\S+\.\S+$/.test(d.email)) return;
  try {
    if (form === 'contact') {
      await newLead(key, d, 'Website contact form', 'Website inquiry', d.message || '', 'New website inquiry. Reply within one business day.');
    } else if (form === 'content-check') {
      await newLead(key, d, 'Content Check', 'Content Check answers', [d.results, d.source ? `Heard about us: ${d.source}` : ''].filter(Boolean).join('\n\n'), 'Took the Content Check. Follow up with their results.');
    } else if (form === 'agreement') {
      await signed(key, d);
    }
  } catch (e) {
    // Never block the email alert because of the CRM.
    console.error('Attio sync failed:', e.message);
  }
}
