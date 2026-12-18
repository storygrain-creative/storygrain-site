// Sends website form submissions into Storygrain HQ (hq.storygrain.co).
//
//  contact        -> company + person, a Lead deal (or their existing one), note with the message, task for tomorrow
//  content-check  -> same, with their answers as the note
//  agreement      -> their deal moves to Signed with package and value, note with the signed PDF, first planning meeting task
//
// HQ only receives what Netlify has already spam-checked. A CRM hiccup never
// blocks the email alert.

const HQ = 'https://trbophwlffilglnqtgua.supabase.co/functions/v1/intake';

export async function toHQ(payload) {
  try {
    const res = await fetch(HQ, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { form_name: payload.form_name, site_url: payload.site_url, data: payload.data } }),
    });
    if (!res.ok) console.error('HQ intake failed', res.status, await res.text());
  } catch (e) {
    console.error('HQ intake failed:', e.message);
  }
}
