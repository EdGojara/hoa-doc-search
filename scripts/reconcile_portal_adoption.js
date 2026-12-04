#!/usr/bin/env node
// ============================================================================
// scripts/reconcile_portal_adoption.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// READ-ONLY. Prints the Portal Adoption counts for every association Bedrock
// actively manages (not demo, archived or prospect), from the one counting
// module (lib/portal/adoption_counts.js), so the screen can be checked against
// the property and ownership records. Writes nothing and sends nothing.
//
//   node --env-file=.env scripts/reconcile_portal_adoption.js [--json]
// ============================================================================
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const { loadAdoption } = require('../lib/portal/adoption_counts');

async function activeAssociations(supabase) {
  const { data, error } = await supabase.from('communities')
    .select('id, name, management_status, is_demo')
    .eq('management_company_id', BEDROCK_MGMT_CO_ID)
    .order('name');
  if (error) throw error;
  return (data || []).filter((c) => c.is_demo !== true && c.management_status === 'active');
}

(async () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) { console.error('SUPABASE_URL / SUPABASE_KEY not set'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const out = [];
  for (const c of await activeAssociations(supabase)) {
    const { summary, detail } = await loadAdoption(supabase, c.id, { managementCompanyId: BEDROCK_MGMT_CO_ID });
    out.push({ id: c.id, name: c.name, ...summary, detail });
  }
  if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return; }
  const cols = ['total_properties', 'current_owners', 'owners_valid_email', 'accounts_created', 'invitations_sent', 'owners_logged_in', 'active_30d'];
  console.log(['Association', ...cols, 'tenants'].join('\t'));
  for (const r of out) console.log([r.name, ...cols.map((k) => r[k]), r.detail.tenants].join('\t'));
})().catch((e) => { console.error(e.message || e); process.exit(1); });
