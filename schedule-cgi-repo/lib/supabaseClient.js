// Frontend Supabase client. Uses the PUBLIC anon key only — safe to include
// in browser code. All row access is governed by the RLS policies in
// 0001_init.sql, not by anything in this file.
//
// Add to your HTML (or bundle if you move off a single-file app):
//   <script type="module" src="/lib/supabaseClient.js"></script>
//
// Env vars (Vercel → Project Settings → Environment Variables, exposed to
// the client because they're prefixed appropriately for your build tool —
// if you're staying on a plain static HTML file with no build step, bake
// these two values directly into this file at deploy time instead, since
// there's no bundler to inject them):
//   NEXT_PUBLIC_SUPABASE_URL / VITE_SUPABASE_URL / etc.
//   NEXT_PUBLIC_SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY / etc.

// Pinned to an exact version (matching the server-side dependency in
// package.json) rather than floating on `@2`, so behavior is reproducible.
//
// Served from jsDelivr, not esm.sh: esm.sh's browser bundle injects a
// CommonJS-interop `require` shim that tricks @supabase/realtime-js's
// environment detection into thinking it's running under Node.js instead
// of a browser — it then goes looking for Node's native WebSocket support
// (Node 22+) and throws "Node.js 20 detected without native WebSocket
// support..." the moment auth.setSession() touches the realtime subsystem,
// even though the browser has WebSocket natively. jsDelivr's `+esm` build
// doesn't have that shim.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.0/+esm';

const SUPABASE_URL = 'https://glnbvbgvgijmpeyagnge.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_EfRzoLu4cNiCodR85M_o9g_6syxQeu8';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

export async function signInWithPin(name, pin) {
  // Each step below is wrapped separately and re-thrown with a phase label —
  // an unexpected failure here (e.g. a "The string did not match the
  // expected pattern" SyntaxError seen on iOS Safari, not something this
  // app's own code throws) needs the phase to know whether it's the network
  // call, the response parsing, or the local Supabase session creation.
  //
  // Retrying only wraps this one fetch(), and only for the network-level
  // failure case ("Failed to fetch" — the request never reached the server
  // at all, or the response never came back), not a response the server
  // did return. On a dropped wifi connection — common on building networks
  // with thick walls/shielding — one blip used to mean the person had to
  // notice it failed and tap Sign in again themselves; now it's retried
  // automatically before giving up. Safe to retry blindly: a prior attempt
  // that never reached the server touched no state at all, and one that
  // did but whose response got lost just repeats a sign-in the person
  // would have redone by hand anyway (an eventual wrong-PIN rejection
  // still counts once against the 5-strikes lockout either way).
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch('/api/auth/pin-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, pin }),
      });
      break;
    } catch (e) {
      if (attempt >= 3) throw new Error(`[fetch] ${e && e.message || e}`);
      await new Promise(r => setTimeout(r, attempt * 800));
    }
  }

  let body;
  try {
    body = await res.json();
  } catch (e) {
    throw new Error(`[parse response, status ${res.status}] ${e && e.message || e}`);
  }

  if (!res.ok) throw new Error(body.error || 'Sign-in failed');

  // Hand the minted session to the Supabase client so subsequent calls
  // (and RLS's auth.uid()) are authenticated as this account.
  try {
    const { error } = await supabase.auth.setSession({
      access_token: body.session.access_token,
      refresh_token: body.session.refresh_token,
    });
    if (error) throw error;
  } catch (e) {
    throw new Error(`[setSession] ${e && e.message || e}`);
  }

  return body.account; // { id, name, role, assigned_area_ids, linked_supervisor_id }
}

export async function requestAccess(name) {
  const res = await fetch('/api/accounts/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return res.json();
}

// Admin-only — the server re-verifies admin status itself (see
// api/accounts/grant.js) rather than trusting the client, so this Bearer
// token is what actually gates the request, not anything in this file.
export async function grantAccess({ accountId, role, assignedAreaIds, pin, name, linkedSupervisorId }) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch('/api/accounts/grant', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify({ accountId, role, assignedAreaIds, pin, name, linkedSupervisorId }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || 'Could not grant access.');
  return body;
}

// Self-service — the signed-in account changing its own PIN, as opposed to
// grantAccess() which is admin-only and can set anyone's. The server
// resolves which account from the bearer token, not from anything passed
// here, so this can never touch another account's PIN.
export async function changeMyPin({ currentPin, newPin }) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch('/api/accounts/change-pin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify({ currentPin, newPin }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || 'Could not change your PIN.');
  return body;
}

export async function fetchAccounts() {
  const { data, error } = await supabase.from('accounts').select('*').order('requested_at', { ascending: false });
  if (error) throw error;
  return data;
}

// Unlike grantAccess() this doesn't need the service-role API route — RLS's
// accounts_admin_write policy already lets an authenticated admin update any
// account row directly. Revoking just flips status; pin-login.js's "not
// active yet" check already blocks sign-in for anything but 'active'.
export async function revokeAccess({ accountId, actingAccountId }) {
  const { data: account, error: fetchErr } = await supabase.from('accounts').select('name').eq('id', accountId).single();
  if (fetchErr) throw fetchErr;

  const { error } = await supabase.from('accounts').update({ status: 'revoked' }).eq('id', accountId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'account_revoke',
    description: `revoked ${account.name}'s access`,
    metadata: { accountId },
  });
}

export async function signOut() {
  // scope:'local' clears the locally-persisted session without a round trip
  // to revoke it server-side. Global (default) scope needs that server call
  // to succeed to clear anything — but the whole point of signing out here
  // is often to recover from a session that's already broken/expired
  // server-side, so a network call gated on that same session can hang or
  // fail and leave the user stuck unable to sign out at all. Nobody using
  // this app needs "revoke this session on every other device" semantics.
  await supabase.auth.signOut({ scope: 'local' });
}

// Restores "who's signed in" across page reloads: supabase-js persists the
// session itself (localStorage, under its own key), so this just resolves
// that session back to an `accounts` row.
export async function getCurrentAccount() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;

  const { data, error } = await supabase
    .from('accounts')
    .select('id, name, role, assigned_area_ids, linked_supervisor_id')
    .eq('user_id', session.user.id)
    .eq('status', 'active')
    .single();
  if (error || !data) return null;
  return data;
}

// ---------------------------------------------------------------------------
// Example queries — mirrors of the localStorage-era functions in the app.
// Swap these in one at a time rather than all at once; see SETUP_GUIDE.md
// "Migration order" for the recommended sequence.
// ---------------------------------------------------------------------------

export async function loadBoard() {
  const [
    { data: areas }, { data: staff }, { data: assignments }, { data: departments }, { data: callouts },
    { data: supervisors }, { data: shifts }, { data: languages }, { data: positions }, { data: staffLanguageCerts },
    { data: rotationFlows }, { data: rotationFlowStages }, { data: timeOff }, { data: blockedPairs },
    { data: coverageAssignments }, { data: lunchTimes }, { data: breakTimes }, { data: priorExperience },
    { data: coverageWaivers }, { data: attendanceEvents }, { data: activeRotation }, { data: tempMoves },
    { data: positionRequests }, { data: proficiencyRatings }, { data: teamLeadCoverageEvents },
    { data: leavePolicy }, { data: companyHolidays },
  ] = await Promise.all([
    supabase.from('areas').select('*').order('sort_order'),
    supabase.from('staff').select('*').eq('active', true),
    supabase.from('assignments').select('*').order('sort_order'),
    supabase.from('departments').select('*').order('sort_order'),
    supabase.from('callouts').select('*'),
    supabase.from('supervisors').select('*').order('name'),
    supabase.from('shifts').select('*'),
    supabase.from('languages').select('*').order('name'),
    supabase.from('positions').select('*').order('sort_order'),
    supabase.from('staff_language_certs').select('*'),
    supabase.from('rotation_flows').select('*').order('created_at'),
    supabase.from('rotation_flow_stages').select('*').order('stage_order'),
    supabase.from('time_off').select('*').order('start_date'),
    supabase.from('blocked_pairs').select('*'),
    supabase.from('coverage_assignments').select('*'),
    supabase.from('lunch_times').select('*').order('sort_order'),
    supabase.from('break_times').select('*').order('sort_order'),
    supabase.from('staff_prior_experience').select('*'),
    supabase.from('coverage_waivers').select('*'),
    supabase.from('attendance_events').select('*').order('event_date', { ascending: false }),
    supabase.from('active_rotation').select('*').maybeSingle(),
    supabase.from('temp_moves').select('*'),
    supabase.from('position_requests').select('*').order('created_at'),
    supabase.from('proficiency_ratings').select('*').order('created_at'),
    supabase.from('team_lead_coverage_events').select('*'),
    // Needed so the authenticated Time Off view can show the same
    // capacity-colored calendar the public board already has (which cap
    // applies, and which days are holidays/skip the count) -- previously
    // only fetched on demand when the Leave Policy settings modal opened.
    supabase.from('leave_policy').select('*').eq('id', true).single(),
    supabase.from('company_holidays').select('*').order('holiday_date'),
  ]);
  return {
    areas, staff, assignments, departments, callouts,
    supervisors, shifts, languages, positions, staffLanguageCerts, rotationFlows, rotationFlowStages,
    timeOff, blockedPairs, coverageAssignments, lunchTimes, breakTimes, priorExperience, coverageWaivers,
    attendanceEvents, activeRotation, tempMoves, positionRequests, proficiencyRatings, teamLeadCoverageEvents,
    leavePolicy, companyHolidays,
  };
}

export async function moveStaff({ staffId, areaId, actingAccountId, staffName, fromAreaName, toAreaName }) {
  const { error } = await supabase
    .from('assignments')
    .upsert({ staff_id: staffId, area_id: areaId, updated_by: actingAccountId, updated_at: new Date().toISOString() });
  if (error) throw error;

  const who = staffName || staffId;
  const description = toAreaName
    ? (fromAreaName ? `moved ${who} from ${fromAreaName} to ${toAreaName}` : `moved ${who} to ${toAreaName}`)
    : `unassigned ${who}`;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'move',
    description,
    staff_id: staffId,
    metadata: { areaId, fromAreaName, toAreaName },
  });
}

export async function unassignAllStaff({ staffIds, actingAccountId }) {
  if (!staffIds || !staffIds.length) return;
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('assignments')
    .upsert(staffIds.map(staffId => ({ staff_id: staffId, area_id: null, updated_by: actingAccountId, updated_at: now })));
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'move',
    description: `unassigned all ${staffIds.length} placed staff to prepare for a new rotation`,
    metadata: { staffIds, bulk: 'unassign-all' },
  });
}

export async function swapStaff({ idA, idB, areaA, areaB, actingAccountId, nameA, nameB }) {
  const now = new Date().toISOString();
  const { error } = await supabase.from('assignments').upsert([
    { staff_id: idA, area_id: areaB, updated_by: actingAccountId, updated_at: now },
    { staff_id: idB, area_id: areaA, updated_by: actingAccountId, updated_at: now },
  ]);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'swap',
    description: `swapped ${nameA || idA} ↔ ${nameB || idB}`,
    staff_id: idA,
    metadata: { idA, idB, areaA, areaB },
  });
}

export async function setCallout({ staffId, actingAccountId, staffName, reason }) {
  const { error } = await supabase.from('callouts').upsert({
    staff_id: staffId,
    reason: reason || null,
    marked_by: actingAccountId,
    marked_at: new Date().toISOString(),
  });
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'callout',
    description: `marked ${staffName || staffId} as out${reason ? ' — ' + reason : ''}`,
    staff_id: staffId,
  });

  // A separate, never-deleted-by-default record of the callout for the
  // attendance report — the callouts row above is just a "currently out"
  // flag and gets deleted the moment they're marked back in. (clearCallout
  // below DOES delete this one specific case: today's own callout, undone
  // the same day — see the comment there.) Not awaited-and-thrown: the
  // callout itself already succeeded above, and failing the whole action
  // over a logging row succeeding would be misleading.
  const { error: aeError } = await supabase.from('attendance_events').insert({
    staff_id: staffId,
    event_type: 'callout',
    event_date: new Date().toISOString().slice(0, 10),
    note: reason || null,
    created_by: actingAccountId,
  });
  if (aeError) console.warn('setCallout: attendance_events insert failed:', aeError.message);
}

export async function clearCallout({ staffId, actingAccountId, staffName }) {
  const { error } = await supabase.from('callouts').delete().eq('staff_id', staffId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'clear_callout',
    description: `marked ${staffName || staffId} back in`,
    staff_id: staffId,
  });

  // If this callout is being undone the SAME day it was marked, it never
  // lasted through the day — a mistap or a quick correction, not a real
  // callout — so retract today's attendance_events row too rather than
  // let it inflate the report. A callout from an earlier day (someone
  // still out overnight, only now marked back in) already represents a
  // completed day and is left alone.
  const today = new Date().toISOString().slice(0, 10);
  const { error: aeError } = await supabase.from('attendance_events')
    .delete()
    .eq('staff_id', staffId)
    .eq('event_type', 'callout')
    .eq('event_date', today);
  if (aeError) console.warn('clearCallout: attendance_events cleanup failed:', aeError.message);
}

// "No coverage needed" on the Coverage dashboard — same shape as callouts,
// one row per staff member. No audit_log entry: this is a lightweight UI
// convenience (skip a slot in the pending list), not a security-relevant
// action worth its own audit_action enum value.
export async function waiveCoverage({ staffId, actingAccountId }) {
  const { error } = await supabase.from('coverage_waivers').upsert({
    staff_id: staffId,
    waived_by: actingAccountId,
  }, { onConflict: 'staff_id' });
  if (error) throw error;
}

export async function unwaiveCoverage({ staffId }) {
  const { error } = await supabase.from('coverage_waivers').delete().eq('staff_id', staffId);
  if (error) throw error;
}

// Late arrival / left early — a same-day flag for the board chip (see the
// event_date filter the client applies) that's also a permanent row for
// the attendance report. eventDate is passed in (rather than defaulted
// here) so it always matches the browser's notion of "today" — the same
// value index.html's todayLabel() computes.
export async function markAttendanceEvent({ staffId, eventType, eventDate, note, actingAccountId, actualTime, hoursImpact }) {
  const { data, error } = await supabase.from('attendance_events').insert({
    staff_id: staffId,
    event_type: eventType,
    event_date: eventDate,
    note: note || null,
    created_by: actingAccountId,
    actual_time: actualTime || null,
    hours_impact: hoursImpact ?? null,
  }).select().single();
  if (error) {
    // 23505 = unique_violation on (staff_id, event_type, event_date) — this
    // exact event was already logged today, most likely a realtime refresh
    // racing this client's own still-in-flight insert and wiping its local
    // "already recorded" check before it could see this one land. Nothing
    // new to create either way: hand back the row that's already there so
    // the caller still gets a real id to reconcile its optimistic entry
    // against, instead of surfacing an error for what the user experiences
    // as a no-op (the callout/late/early was logged, just by the other
    // write that got there first).
    if (error.code === '23505') {
      const { data: existing, error: fetchErr } = await supabase
        .from('attendance_events')
        .select()
        .match({ staff_id: staffId, event_type: eventType, event_date: eventDate })
        .single();
      if (fetchErr) throw fetchErr;
      return existing;
    }
    throw error;
  }
  return data;
}

export async function clearAttendanceEvent({ eventId }) {
  const { error } = await supabase.from('attendance_events').delete().eq('id', eventId);
  if (error) throw error;
}

// The in-progress rotation period's start date / length / label — a
// singleton row (id is always `true`) so every device shows the same
// window instead of each browser defaulting it back to "today" on load.
export async function setActiveRotation({ periodLabel, startDate, weeks, actingAccountId }) {
  const { error } = await supabase.from('active_rotation').upsert({
    id: true,
    period_label: periodLabel,
    start_date: startDate,
    weeks,
    updated_by: actingAccountId,
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Staff / area CRUD (Step 3b). Department is stored as a free-text field in
// the app's UI but is a real FK in the schema — resolve-or-create it by name
// so typing a new department name in the staff/area editor still works.
// ---------------------------------------------------------------------------

export async function ensureDepartment(name) {
  if (!name) return null;
  const { data: existing } = await supabase.from('departments').select('id, name').ilike('name', name).maybeSingle();
  if (existing) return existing.id;

  const { data, error } = await supabase.from('departments').insert({ name }).select().single();
  if (error) throw error;
  return data.id;
}

// Persists "Reorder board layout" — order is a list of department ids in
// their new display order. Without this the reorder only ever lived in this
// browser's local state, so it silently reverted to the departments table's
// original sort_order on the next fresh load (a new device, cleared storage,
// or just re-fetching the board).
export async function updateDepartmentOrder({ order }) {
  for (let i = 0; i < (order || []).length; i++) {
    const { error } = await supabase.from('departments').update({ sort_order: i }).eq('id', order[i]);
    if (error) throw error;
  }
}

// Persists dragging an area column into a new position within its
// department — order is a list of area ids in their new display order.
// Mirrors updateDepartmentOrder; without this the area reorder only ever
// lived in this browser's local state and reverted on the next fresh load.
export async function updateAreaOrder({ order }) {
  for (let i = 0; i < (order || []).length; i++) {
    const { error } = await supabase.from('areas').update({ sort_order: i }).eq('id', order[i]);
    if (error) throw error;
  }
}

// Persists dragging a staff chip into a new position within the same area —
// order is a list of staff ids in their new display order for that area.
export async function updateAssignmentOrder({ order }) {
  for (let i = 0; i < (order || []).length; i++) {
    const { error } = await supabase.from('assignments').update({ sort_order: i }).eq('staff_id', order[i]);
    if (error) throw error;
  }
}

function staffRow({ name, tdisNumber, departmentId, homeAreaId, isTeamLead, isSubcontractor, needsAccommodations, tags, shiftHoursLabel, breakTimesLabel, counterCert, hireDate, supervisorId, positionId, flowId, flowEnrolled, flexTime }) {
  return {
    name,
    tdis_number: tdisNumber || null,
    department_id: departmentId || null,
    home_area_id: homeAreaId || null,
    is_team_lead: !!isTeamLead,
    is_subcontractor: !!isSubcontractor,
    needs_accommodations: !!needsAccommodations,
    tags: tags || null,
    shift_hours_label: shiftHoursLabel || null,
    break_times_label: breakTimesLabel || null,
    counter_cert: !!counterCert,
    hire_date: hireDate || null,
    supervisor_id: supervisorId || null,
    position_id: positionId || null,
    flow_id: flowId || null,
    flow_enrolled: !!flowEnrolled,
    flex_time: !!flexTime,
  };
}

// staff_language_certs is a many-to-many join table with no "which cert is
// which" identity worth preserving — replacing the whole set for this staff
// member on every save is simpler and just as correct as diffing.
export async function setStaffLanguageCerts({ staffId, languageIds }) {
  const { error: delErr } = await supabase.from('staff_language_certs').delete().eq('staff_id', staffId);
  if (delErr) throw delErr;
  if (languageIds && languageIds.length) {
    const { error: insErr } = await supabase
      .from('staff_language_certs')
      .insert(languageIds.map(language_id => ({ staff_id: staffId, language_id })));
    if (insErr) throw insErr;
  }
}

export async function createStaff(fields) {
  const { data, error } = await supabase.from('staff').insert(staffRow(fields)).select().single();
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: fields.actingAccountId,
    action: 'add_staff',
    description: `added ${fields.name}`,
    staff_id: data.id,
  });
  return data; // includes the Supabase-generated id
}

export async function updateStaff(fields) {
  const { error } = await supabase.from('staff').update(staffRow(fields)).eq('id', fields.staffId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: fields.actingAccountId,
    action: 'edit_staff',
    description: `updated ${fields.name}'s profile`,
    staff_id: fields.staffId,
  });
}

// Narrow write for team leads: sends ONLY break_times_label in the PATCH
// (unlike updateStaff() above, which resends the whole staffRow()) so the
// staff_team_lead_column_guard trigger sees every other column as
// genuinely unchanged, not just "resent with the same value". Managers
// can call this too — it's just a smaller version of updateStaff() — but
// the roster/staff editor keep using updateStaff() for their full-form
// saves; this exists for the team-lead lunch/break quick-editor.
export async function updateStaffBreakTime({ staffId, breakTimesLabel, actingAccountId, staffName }) {
  const { error } = await supabase.from('staff').update({ break_times_label: breakTimesLabel || null }).eq('id', staffId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'edit_staff',
    description: `updated ${staffName || staffId}'s lunch time`,
    staff_id: staffId,
  });
}

export async function archiveStaff({ staffId, staffName, actingAccountId }) {
  const { error } = await supabase.from('staff').update({ active: false }).eq('id', staffId);
  if (error) throw error;

  // loadBoard() only fetches active=true staff, so an archived person drops
  // out of state.staff on the next load — but a live callout or coverage
  // row for them doesn't clean itself up, and getStaffById() then can't
  // resolve it. That left a ghost "?" entry in the callout banner and
  // crashed the "Assign coverage" dashboard (it reads s.name on every
  // callout row unconditionally). Clear both here so archiving never
  // leaves a dangling reference behind.
  await supabase.from('callouts').delete().eq('staff_id', staffId);
  await supabase.from('coverage_assignments').delete().eq('staff_id', staffId);

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'archive_staff',
    description: `removed ${staffName || staffId}`,
    staff_id: staffId,
  });
}

// staff_tdis_unique applies to every row regardless of active status, so a
// TDIS # once used by an archived staff member stays reserved forever —
// loadBoard() only fetches active=true staff, so the UI has no way to show
// the admin who's holding it. Used to turn a dead-end "already in use"
// error into an offer to reactivate that person instead of picking a new #.
export async function findArchivedStaffByTdis({ tdisNumber }) {
  const { data, error } = await supabase
    .from('staff')
    .select('id, name')
    .eq('tdis_number', tdisNumber)
    .eq('active', false)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function reactivateStaff(fields) {
  const { error } = await supabase.from('staff').update({ ...staffRow(fields), active: true }).eq('id', fields.staffId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: fields.actingAccountId,
    action: 'reactivate_staff',
    description: `reactivated ${fields.name}`,
    staff_id: fields.staffId,
  });
}

function areaRow({ name, color, capacity, departmentId, fixed }) {
  return {
    name,
    color: color || '#2F5FA8',
    capacity: capacity || 4,
    department_id: departmentId || null,
    fixed: !!fixed,
  };
}

export async function createArea(fields) {
  const { data, error } = await supabase.from('areas').insert(areaRow(fields)).select().single();
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: fields.actingAccountId,
    action: 'add_area',
    description: `added work area "${fields.name}"`,
  });
  return data; // includes the Supabase-generated id
}

export async function updateArea(fields) {
  const { error } = await supabase.from('areas').update(areaRow(fields)).eq('id', fields.areaId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: fields.actingAccountId,
    action: 'edit_area',
    description: `updated "${fields.name}"`,
  });
}

export async function deleteArea({ areaId, areaName, actingAccountId }) {
  const { error } = await supabase.from('areas').delete().eq('id', areaId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'edit_area',
    description: `deleted work area "${areaName || areaId}"`,
  });
}

// ---------------------------------------------------------------------------
// Catalog entities (supervisors, shifts, languages, rotation flows). These
// were tables that existed in the schema but nothing ever read from or wrote
// to them — loadBoard() didn't fetch them and every manager screen mutated
// state.supervisors/shifts/languages/rotationFlows locally only, so none of
// it synced across devices. No audit_log entries here (unlike staff/area
// CRUD) — the audit_action enum has no catalog-edit values yet, and adding
// four just for this felt like more schema churn than the win was worth;
// worth revisiting if these turn out to need an audit trail too.
// ---------------------------------------------------------------------------

export async function createSupervisor({ name, color, tier, reportsToId }) {
  const { data, error } = await supabase.from('supervisors').insert({
    name, color: color || '#2F5FA8', tier: tier || 'sl', reports_to_id: reportsToId || null,
  }).select().single();
  if (error) throw error;
  return data;
}
export async function updateSupervisor({ supervisorId, name, color, tier, reportsToId }) {
  const { error } = await supabase.from('supervisors').update({
    name, color: color || '#2F5FA8', tier: tier || 'sl', reports_to_id: reportsToId || null,
  }).eq('id', supervisorId);
  if (error) throw error;
}
export async function deleteSupervisor({ supervisorId }) {
  const { error } = await supabase.from('supervisors').delete().eq('id', supervisorId);
  if (error) throw error;
}

export async function createShift({ label, start, end }) {
  const { data, error } = await supabase.from('shifts').insert({ label, start_time: start, end_time: end }).select().single();
  if (error) throw error;
  return data;
}
export async function updateShift({ shiftId, label, start, end }) {
  const { error } = await supabase.from('shifts').update({ label, start_time: start, end_time: end }).eq('id', shiftId);
  if (error) throw error;
}
export async function deleteShift({ shiftId }) {
  const { error } = await supabase.from('shifts').delete().eq('id', shiftId);
  if (error) throw error;
}

export async function createLunchTime({ label, sortOrder }) {
  const { data, error } = await supabase.from('lunch_times').insert({ label, sort_order: sortOrder || 0 }).select().single();
  if (error) throw error;
  return data;
}
export async function updateLunchTime({ lunchTimeId, label, sortOrder }) {
  const { error } = await supabase.from('lunch_times').update({ label, sort_order: sortOrder || 0 }).eq('id', lunchTimeId);
  if (error) throw error;
}
export async function deleteLunchTime({ lunchTimeId }) {
  const { error } = await supabase.from('lunch_times').delete().eq('id', lunchTimeId);
  if (error) throw error;
}

export async function createBreakTime({ label, sortOrder }) {
  const { data, error } = await supabase.from('break_times').insert({ label, sort_order: sortOrder || 0 }).select().single();
  if (error) throw error;
  return data;
}
export async function updateBreakTime({ breakTimeId, label, sortOrder }) {
  const { error } = await supabase.from('break_times').update({ label, sort_order: sortOrder || 0 }).eq('id', breakTimeId);
  if (error) throw error;
}
export async function deleteBreakTime({ breakTimeId }) {
  const { error } = await supabase.from('break_times').delete().eq('id', breakTimeId);
  if (error) throw error;
}

// Manual "worked this area before this system tracked rotations" flag —
// one row per (staff, area), upserted so re-checking an unchecked box
// (or editing the note) never creates a duplicate.
export async function setPriorExperience({ staffId, areaId, note, actingAccountId }) {
  const { data, error } = await supabase
    .from('staff_prior_experience')
    .upsert({ staff_id: staffId, area_id: areaId, note: note || null, added_by: actingAccountId }, { onConflict: 'staff_id,area_id' })
    .select()
    .single();
  if (error) throw error;
  return data;
}
export async function clearPriorExperience({ staffId, areaId }) {
  const { error } = await supabase.from('staff_prior_experience').delete().eq('staff_id', staffId).eq('area_id', areaId);
  if (error) throw error;
}

export async function createLanguage({ name }) {
  const { data, error } = await supabase.from('languages').insert({ name }).select().single();
  if (error) throw error;
  return data;
}
export async function updateLanguage({ languageId, name }) {
  const { error } = await supabase.from('languages').update({ name }).eq('id', languageId);
  if (error) throw error;
}
export async function deleteLanguage({ languageId }) {
  const { error } = await supabase.from('languages').delete().eq('id', languageId);
  if (error) throw error;
}

export async function createPosition({ name, sortOrder, rotates }) {
  const { data, error } = await supabase.from('positions').insert({ name, sort_order: sortOrder || 0, rotates: rotates !== false }).select().single();
  if (error) throw error;
  return data;
}
export async function updatePosition({ positionId, name, sortOrder, rotates }) {
  const { error } = await supabase.from('positions').update({ name, sort_order: sortOrder || 0, rotates: rotates !== false }).eq('id', positionId);
  if (error) throw error;
}
export async function deletePosition({ positionId }) {
  const { error } = await supabase.from('positions').delete().eq('id', positionId);
  if (error) throw error;
}

// Stages have no independent identity worth diffing — delete-and-reinsert on
// every save, same reasoning as setStaffLanguageCerts().
async function replaceFlowStages(flowId, stages) {
  const { error: delErr } = await supabase.from('rotation_flow_stages').delete().eq('flow_id', flowId);
  if (delErr) throw delErr;
  if (stages && stages.length) {
    const { error: insErr } = await supabase.from('rotation_flow_stages').insert(
      stages.map((s, i) => ({ flow_id: flowId, area_id: s.areaId, stage_order: i, min_periods: s.requiredRotations, label: s.label || null }))
    );
    if (insErr) throw insErr;
  }
}
export async function createRotationFlow({ name, color, stages }) {
  const { data: flow, error } = await supabase.from('rotation_flows').insert({ name, color: color || '#2F5FA8' }).select().single();
  if (error) throw error;
  await replaceFlowStages(flow.id, stages);
  return flow;
}
export async function updateRotationFlow({ flowId, name, color, stages }) {
  const { error } = await supabase.from('rotation_flows').update({ name, color: color || '#2F5FA8' }).eq('id', flowId);
  if (error) throw error;
  await replaceFlowStages(flowId, stages);
}
export async function deleteRotationFlow({ flowId }) {
  const { error } = await supabase.from('rotation_flows').delete().eq('id', flowId);
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Admin reset utilities — wipe rotation flows, or areas + departments, to
// start over from scratch. Deliberately admin-only client-side (see the
// nav gating in index.html) since these affect the whole team's board, not
// one record. Every FK from staff/assignments/evaluations/accounts/etc.
// into areas/departments/rotation_flows is ON DELETE SET NULL
// (rotation_flow_stages -> rotation_flows is CASCADE), so Postgres itself
// keeps everything consistent — staff just become unassigned/un-enrolled
// rather than the delete failing or leaving orphaned rows.
// ---------------------------------------------------------------------------

export async function resetRotationFlows({ actingAccountId }) {
  const { error } = await supabase.from('rotation_flows').delete().not('id', 'is', null);
  if (error) throw error;
  // flow_id is already nulled by the FK, but flow_enrolled is a plain
  // boolean with no FK to clean it up — clear it explicitly so no one is
  // left "enrolled" in a flow that no longer exists.
  await supabase.from('staff').update({ flow_enrolled: false }).eq('flow_enrolled', true);

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'edit_area',
    description: 'reset all rotation flows',
    metadata: { reset: 'rotation_flows' },
  });
}

export async function resetAreasAndDepartments({ actingAccountId }) {
  const { error: areaErr } = await supabase.from('areas').delete().not('id', 'is', null);
  if (areaErr) throw areaErr;
  const { error: deptErr } = await supabase.from('departments').delete().not('id', 'is', null);
  if (deptErr) throw deptErr;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'edit_area',
    description: 'reset all areas and departments',
    metadata: { reset: 'areas_and_departments' },
  });
}

// ---------------------------------------------------------------------------
// Time off entries and blocked pairs.
// ---------------------------------------------------------------------------

// The leave-capacity cap (leave_policy) is only ever enforced inside
// submit_leave_request() -- the self-service RPC the public board calls.
// A supervisor scheduling someone off directly from the Time Off manager,
// or approving a pending self-service request, never went through that
// check at all, so the same day could silently end up over its cap with
// nothing in the UI saying so (found live: a day at a 10-person cap had 11
// people scheduled off, all added directly, weeks apart, by different
// supervisors who each had no way to see the others' additions).
//
// Mirrors the same rule_type/max_percent/max_count formula
// public_board_snapshot()/submit_leave_request() already use, and the same
// weekend/holiday exclusion as migration 0051 -- just read-only and callable
// for an arbitrary single date, so the UI can check before committing a
// write instead of only finding out after the fact.
export async function checkDateCapacity({ date }) {
  const dow = new Date(date + 'T00:00:00').getDay();
  if (dow === 0 || dow === 6) return { used: 0, cap: 0, isClosedDay: true };

  const [holidayRes, activeCountRes, policyRes, supervisorLinkRes] = await Promise.all([
    supabase.from('company_holidays').select('holiday_date').eq('holiday_date', date).maybeSingle(),
    supabase.from('staff').select('id', { count: 'exact', head: true }).eq('active', true),
    supabase.from('leave_policy').select('*').eq('id', true).single(),
    supabase.from('supervisors').select('staff_id').not('staff_id', 'is', null),
  ]);
  if (holidayRes.error) throw holidayRes.error;
  if (activeCountRes.error) throw activeCountRes.error;
  if (policyRes.error) throw policyRes.error;
  if (supervisorLinkRes.error) throw supervisorLinkRes.error;
  if (holidayRes.data) return { used: 0, cap: 0, isClosedDay: true };

  const [toRes, lrRes] = await Promise.all([
    supabase.from('time_off').select('staff_id').lte('start_date', date).gte('end_date', date),
    supabase.from('leave_requests').select('staff_id').eq('status', 'approved').lte('start_date', date).gte('end_date', date),
  ]);
  if (toRes.error) throw toRes.error;
  if (lrRes.error) throw lrRes.error;

  // A supervisor also carries their own staff row (so they get scheduled
  // on the board too) -- their own time off shouldn't eat into the cap
  // meant to protect line-staff coverage, so exclude any staff_id a
  // supervisors row links to (see 0060_supervisor_staff_link_and_request_date.sql).
  const supervisorStaffIds = new Set((supervisorLinkRes.data || []).map((r) => r.staff_id));
  const usedIds = new Set([...(toRes.data || []).map((r) => r.staff_id), ...(lrRes.data || []).map((r) => r.staff_id)]);
  const countedUsedIds = [...usedIds].filter((id) => !supervisorStaffIds.has(id));
  const policy = policyRes.data;
  const activeCount = activeCountRes.count || 0;
  const cap = policy.rule_type === 'count'
    ? Math.max(policy.max_count || 1, 1)
    : Math.ceil(((policy.max_percent ?? 15) / 100) * activeCount);

  return { used: countedUsedIds.length, cap, isClosedDay: false };
}

export async function createTimeOff({ staffId, startDate, endDate, label, actingAccountId, requestedAt }) {
  const { data, error } = await supabase.from('time_off').insert({
    staff_id: staffId, start_date: startDate, end_date: endDate, label: label || null, created_by: actingAccountId,
    requested_at: requestedAt || null,
  }).select().single();
  if (error) throw error;
  return data;
}
export async function updateTimeOff({ timeOffId, startDate, endDate, label, requestedAt }) {
  const { error } = await supabase.from('time_off')
    .update({ start_date: startDate, end_date: endDate, label: label || null, requested_at: requestedAt || null })
    .eq('id', timeOffId);
  if (error) throw error;
}
export async function deleteTimeOff({ timeOffId }) {
  const { error } = await supabase.from('time_off').delete().eq('id', timeOffId);
  if (error) throw error;
}

export async function createBlockedPair({ staffAId, staffBId }) {
  const { data, error } = await supabase.from('blocked_pairs')
    .insert({ staff_a_id: staffAId, staff_b_id: staffBId }).select().single();
  if (error) throw error;
  return data;
}
export async function deleteBlockedPair({ blockedPairId }) {
  const { error } = await supabase.from('blocked_pairs').delete().eq('id', blockedPairId);
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Weekly Time Review — the uploaded punch report itself, and each
// supervisor decision made while reviewing it (verify a day, approve/
// not-approve a late start, a corrected punch time). Phase 1 kept both in
// the open modal's own state only; see 0033_weekly_time_review.sql.
// ---------------------------------------------------------------------------

export async function fetchTimeReviewWeekByStart({ staffIds, weekStart }) {
  if (!staffIds || !staffIds.length) return null;
  const { data: rows, error } = await supabase.from('time_review_punches')
    .select('staff_id, day, description, punch_minutes').in('staff_id', staffIds).eq('week_start', weekStart);
  if (error) throw error;
  if (!rows.length) return null;
  return {
    weekStart,
    punches: rows.map(r => ({ staffId: r.staff_id, day: r.day, desc: r.description, t: Number(r.punch_minutes) })),
  };
}

// The most recent week this/any manager has uploaded punches for, scoped
// to the given staff ids (a supervisor's own team) — what a reopened
// screen loads by default, same as fetchTimeReviewWeekByStart picks up
// from the week picker (Phase 3) for any earlier week.
export async function fetchLatestTimeReviewWeek({ staffIds }) {
  if (!staffIds || !staffIds.length) return null;
  const { data: latest, error: latestErr } = await supabase.from('time_review_punches')
    .select('week_start').in('staff_id', staffIds).order('week_start', { ascending: false }).limit(1).maybeSingle();
  if (latestErr) throw latestErr;
  if (!latest) return null;
  return fetchTimeReviewWeekByStart({ staffIds, weekStart: latest.week_start });
}

// Every week this team has punches on file for, newest first — backs the
// week picker. Only the start date; the picker fetches that week's
// punches on selection via fetchTimeReviewWeekByStart, same as the
// initial load does.
export async function fetchTimeReviewWeeksList({ staffIds }) {
  if (!staffIds || !staffIds.length) return [];
  const { data, error } = await supabase.from('time_review_punches')
    .select('week_start').in('staff_id', staffIds).order('week_start', { ascending: false });
  if (error) throw error;
  return [...new Set((data || []).map(r => r.week_start))];
}

// Replaces, not appends: for every (staff, day) pair this upload covers,
// any previously-saved punches for that exact day are cleared first — so
// re-uploading a corrected export for a day already on file supersedes it
// instead of doubling it up. `staffDays` is the deduped set of pairs the
// parsed punches actually touch.
export async function saveTimeReviewPunches({ weekStart, staffDays, punches, actingAccountId }) {
  // Capture the rows this upload is replacing by id *before* touching anything,
  // then insert the new rows, and only delete the captured stale ids once the
  // insert has actually succeeded. Deleting first (the old order) could wipe a
  // day's punches permanently if the insert that followed failed.
  const staleIds = [];
  for (const { staffId, day } of staffDays) {
    const { data, error } = await supabase.from('time_review_punches')
      .select('id').eq('staff_id', staffId).eq('day', day);
    if (error) throw error;
    (data || []).forEach(r => staleIds.push(r.id));
  }
  if (punches.length) {
    const rows = punches.map(p => ({
      staff_id: p.staffId, week_start: weekStart, day: p.day,
      description: p.desc, punch_minutes: p.t, uploaded_by: actingAccountId,
    }));
    const { error } = await supabase.from('time_review_punches').insert(rows);
    if (error) throw error;
  }
  if (staleIds.length) {
    const { error } = await supabase.from('time_review_punches').delete().in('id', staleIds);
    if (error) throw error;
  }
}

const addDaysISO = (dateStr, n) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// One function covers every delete granularity the Weekly Time Review
// screen offers — whole week, one day for everyone, one person's whole
// week, or one person's one day — depending on which of staffIds/day the
// caller passes:
//   staffIds=<whole team>, weekStart set, day omitted  -> delete the week
//   staffIds=<whole team>, day set                     -> delete that day for everyone
//   staffIds=[onePerson], weekStart set, day omitted   -> delete that person's week
//   staffIds=[onePerson], day set                      -> delete that person's one day
// time_review_decisions has no week_start column, only day, so a
// week-level delete there needs the day range instead.
export async function deleteTimeReviewPunches({ staffIds, weekStart, day }) {
  if (!staffIds || !staffIds.length) return;
  let qp = supabase.from('time_review_punches').delete().in('staff_id', staffIds);
  qp = day ? qp.eq('day', day) : qp.eq('week_start', weekStart);
  const { error: ep } = await qp;
  if (ep) throw ep;

  let qd = supabase.from('time_review_decisions').delete().in('staff_id', staffIds);
  qd = day ? qd.eq('day', day) : qd.gte('day', weekStart).lte('day', addDaysISO(weekStart, 6));
  const { error: ed } = await qd;
  if (ed) throw ed;
}

export async function fetchTimeReviewDecisions({ staffIds }) {
  if (!staffIds || !staffIds.length) return [];
  const { data, error } = await supabase.from('time_review_decisions').select('*').in('staff_id', staffIds);
  if (error) throw error;
  return data;
}

// Always writes the decision's full current shape (not a partial patch) —
// the caller (index.html) already keeps the accumulated {ver, late,
// lateNote, fix} object per day, so this just upserts that whole object
// rather than trying to merge fragments server-side.
export async function saveTimeReviewDecision({ staffId, day, decision, actingAccountId }) {
  const { error } = await supabase.from('time_review_decisions').upsert({
    staff_id: staffId, day,
    verified: decision.ver || null,
    late_approved: decision.late || null,
    late_note: decision.lateNote || '',
    fix: decision.fix || {},
    verify_how: decision.how || '',
    verify_note: decision.note || '',
    decided_by: actingAccountId,
    decided_at: new Date().toISOString(),
  }, { onConflict: 'staff_id,day' });
  if (error) throw error;
}

// One shared row for the whole operation (0034_weekly_time_review_settings.sql
// seeds it) — null only if that seed row was somehow deleted; the caller
// falls back to the same hardcoded defaults either way.
export async function fetchTimeReviewSettings() {
  const { data, error } = await supabase.from('time_review_settings').select('*').eq('id', true).maybeSingle();
  if (error) throw error;
  return data;
}

export async function saveTimeReviewSettings({ lateGrace, lunchMin, lunchPaid, breakMin, standTol, fallbackTargetMin, flexStart, flexEnd, actingAccountId }) {
  const { error } = await supabase.from('time_review_settings').update({
    late_grace: lateGrace, lunch_min: lunchMin, lunch_paid: lunchPaid,
    break_min: breakMin, stand_tol: standTol, fallback_target_min: fallbackTargetMin,
    flex_start: flexStart, flex_end: flexEnd,
    updated_by: actingAccountId, updated_at: new Date().toISOString(),
  }).eq('id', true);
  if (error) throw error;
}

// Punches across the last few weeks for this team, for the "started late
// in N of the last M weeks" pattern flag — one query across all of them
// rather than one round trip per week.
export async function fetchRecentTimeReviewPunches({ staffIds, weekStarts }) {
  if (!staffIds || !staffIds.length || !weekStarts || !weekStarts.length) return [];
  const { data, error } = await supabase.from('time_review_punches')
    .select('staff_id, week_start, day, description, punch_minutes').in('staff_id', staffIds).in('week_start', weekStarts);
  if (error) throw error;
  return data.map(r => ({ staffId: r.staff_id, weekStart: r.week_start, day: r.day, desc: r.description, t: Number(r.punch_minutes) }));
}

// ---------------------------------------------------------------------------
// Coverage — who is currently covering someone else's area (from a manual
// callout or a scheduled time off) and where they return to. Was local-only
// before this (see 0007_coverage_sync.sql for the schema and
// PHASE2_ROADMAP.md for the bugs that caused). assignCoverage()/
// returnFromCoverage() do both the coverage-tracking write AND the actual
// board-position move (the assignments table) together, since from the
// caller's perspective starting/ending coverage IS one action — same
// reasoning as submitEvaluation()'s two sequential writes.
// ---------------------------------------------------------------------------

export async function assignCoverage({ staffId, coverAreaId, returnToAreaId, actingAccountId, staffName, coverAreaName }) {
  const now = new Date().toISOString();
  const { error: covErr } = await supabase.from('coverage_assignments').upsert({
    staff_id: staffId, return_to_area_id: returnToAreaId,
    started_date: now.slice(0, 10), created_by: actingAccountId,
  });
  if (covErr) throw covErr;

  const { error: moveErr } = await supabase.from('assignments').upsert({
    staff_id: staffId, area_id: coverAreaId, updated_by: actingAccountId, updated_at: now,
  });
  if (moveErr) throw moveErr;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'move',
    description: `${staffName || staffId} started covering ${coverAreaName || 'an area'}`,
    staff_id: staffId,
    metadata: { coverAreaId, returnToAreaId },
  });
}

export async function returnFromCoverage({ staffId, returnToAreaId, actingAccountId, staffName }) {
  const { error: delErr } = await supabase.from('coverage_assignments').delete().eq('staff_id', staffId);
  if (delErr) throw delErr;

  const { error: moveErr } = await supabase.from('assignments').upsert({
    staff_id: staffId, area_id: returnToAreaId, updated_by: actingAccountId, updated_at: new Date().toISOString(),
  });
  if (moveErr) throw moveErr;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'move',
    description: `${staffName || staffId} returned from covering`,
    staff_id: staffId,
    metadata: { returnToAreaId },
  });
}

// A move or swap marked "just for today" or "for this rotation" —
// bookkeeping only. The actual board-position write and its audit_log
// entry already happen via the moveStaff()/swapStaff() call that runs
// alongside this one (attemptPlace()/doSwap() in index.html fire both);
// this just remembers where to snap the person back to and when: scope
// 'day' reverts on the next day's load (reconcileStaleTempMoves()), scope
// 'rotation' only at the next Rotate Now (endAllTempMoves()).
export async function createTempMove({ staffId, returnToAreaId, actingAccountId, scope }) {
  const { error } = await supabase.from('temp_moves').upsert({
    staff_id: staffId,
    return_to_area_id: returnToAreaId,
    started_date: new Date().toISOString().slice(0, 10),
    created_by: actingAccountId,
    scope: scope || 'day',
  });
  if (error) throw error;
}

// The revert side — unlike createTempMove above, this DOES also move the
// person back on the board and log it, the same all-in-one shape as
// returnFromCoverage(), since neither the next-day auto-revert nor a
// manual "return now" tap has some other call already doing that part.
export async function clearTempMove({ staffId, returnToAreaId, actingAccountId, staffName }) {
  const { error: delErr } = await supabase.from('temp_moves').delete().eq('staff_id', staffId);
  if (delErr) throw delErr;

  const { error: moveErr } = await supabase.from('assignments').upsert({
    staff_id: staffId, area_id: returnToAreaId, updated_by: actingAccountId, updated_at: new Date().toISOString(),
  });
  if (moveErr) throw moveErr;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'move',
    description: `${staffName || staffId} returned to their regular rotation spot`,
    staff_id: staffId,
    metadata: { returnToAreaId },
  });
}

export async function setTimeOffCoverage({ timeOffId, coveringStaffId }) {
  const { error } = await supabase.from('time_off').update({ covering_staff_id: coveringStaffId }).eq('id', timeOffId);
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Rotate Now (Step 4). Snapshots the CLOSING period's assignments into
// rotation_periods + rotation_period_assignments, mirroring the local
// state.history.push() the app already does. This is deliberate/infrequent
// like staff & area CRUD, so it's awaited by the caller for a definitive
// "did this persist?" answer rather than fired-and-forgotten.
// ---------------------------------------------------------------------------

export async function createRotationPeriod({ periodLabel, startDate, endDate, weeks, notes, actingAccountId, assignments }) {
  const { data: period, error: periodErr } = await supabase
    .from('rotation_periods')
    .insert({
      period_label: periodLabel,
      start_date: startDate,
      end_date: endDate,
      weeks,
      notes: notes || null,
      started_by: actingAccountId,
    })
    .select()
    .single();
  if (periodErr) throw periodErr;

  const rows = Object.entries(assignments || {}).map(([staffId, areaId]) => ({
    period_id: period.id,
    staff_id: staffId,
    area_id: areaId || null,
  }));
  if (rows.length) {
    const { error: rowsErr } = await supabase.from('rotation_period_assignments').insert(rows);
    if (rowsErr) throw rowsErr;
  }

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'rotate_period',
    description: `started period "${periodLabel}" (${weeks}wk rotation)`,
    metadata: { periodId: period.id, weeks },
  });

  return period;
}

// Reverts a Rotate Now that was just clicked by mistake — removes the
// rotation_period row (and its per-staff snapshot rows) createRotationPeriod
// just inserted. Only ever called within the same session, moments after
// creation, via the "Undo" banner — never for editing older history.
export async function deleteRotationPeriod({ periodId, actingAccountId }) {
  await supabase.from('rotation_period_assignments').delete().eq('period_id', periodId);
  const { error } = await supabase.from('rotation_periods').delete().eq('id', periodId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'undo_rotate_period',
    description: 'undid a rotation started moments earlier',
    metadata: { periodId },
  });
}

// Reads rotation_periods + their assignment snapshots back into the shape
// state.history already uses locally: [{period, assignments, startDate,
// endDate, weeks}], oldest..newest.
//
// restoreBoardState() now removes every rotation_periods row it's undoing
// at restore time, so a fresh "Restore to here" shouldn't orphan one
// anymore. This grouping is kept as a backstop anyway — for any stray row
// already in the database from before that fix, and because a dedup here
// is cheap insurance against the same "same start_date twice, possibly
// with different assignments" symptom however it might recur. Grouping by
// start_date and keeping only the latest-created row per date fixes both
// surfacing the same period twice in a staff's Rotation history timeline
// and a wrong "most recent rotation" for the repeat-streak badge.
export async function fetchRotationHistory({ limit = 24 } = {}) {
  const { data: periods, error: periodsErr } = await supabase
    .from('rotation_periods')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (periodsErr) throw periodsErr;
  if (!periods || !periods.length) return [];

  const latestByStartDate = new Map();
  periods.forEach((p) => {
    const key = p.start_date || p.period_label;
    const existing = latestByStartDate.get(key);
    if (!existing || new Date(p.created_at) > new Date(existing.created_at)) {
      latestByStartDate.set(key, p);
    }
  });
  const dedupedPeriods = Array.from(latestByStartDate.values())
    .sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : 0));

  const periodIds = dedupedPeriods.map((p) => p.id);
  const { data: assignmentRows, error: assignErr } = await supabase
    .from('rotation_period_assignments')
    .select('period_id, staff_id, area_id')
    .in('period_id', periodIds);
  if (assignErr) throw assignErr;

  const byPeriod = {};
  (assignmentRows || []).forEach((row) => {
    if (!byPeriod[row.period_id]) byPeriod[row.period_id] = {};
    byPeriod[row.period_id][row.staff_id] = row.area_id;
  });

  return dedupedPeriods.map((p) => ({
    period: p.period_label,
    assignments: byPeriod[p.id] || {},
    startDate: p.start_date,
    endDate: p.end_date,
    weeks: p.weeks,
  }));
}

// Reconstructs the board exactly as it was right before ANY given moment —
// what a "Restore to here" click on an Audit Log entry needs, whatever kind
// of entry it is. There's no snapshot taken at every single action, only at
// each rotation boundary, so this finds the most recent rotation_periods
// snapshot at or before that moment (the baseline) and replays every
// assignment-changing event between the baseline and the target moment on
// top of it — move (metadata.areaId, or .coverAreaId/.returnToAreaId for a
// coverage/temp-move start or return, all logged as a 'move') and swap
// (metadata.idA/idB/areaA/areaB). Anything before the very first rotation
// ever recorded has no baseline to replay from and can't be reconstructed.
export async function fetchBoardStateAt({ beforeTimestamp }) {
  const { data: baseline, error: baseErr } = await supabase
    .from('rotation_periods')
    .select('*')
    .lt('created_at', beforeTimestamp)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (baseErr) throw baseErr;
  if (!baseline) {
    throw new Error("Can't restore this far back — no rotation snapshot exists before this point.");
  }

  const { data: snapRows, error: snapErr } = await supabase
    .from('rotation_period_assignments')
    .select('staff_id, area_id')
    .eq('period_id', baseline.id);
  if (snapErr) throw snapErr;

  const assignments = {};
  (snapRows || []).forEach((r) => { assignments[r.staff_id] = r.area_id; });

  const { data: events, error: evErr } = await supabase
    .from('audit_log')
    .select('action, staff_id, metadata, created_at')
    .gt('created_at', baseline.created_at)
    .lt('created_at', beforeTimestamp)
    .in('action', ['move', 'swap'])
    .order('created_at', { ascending: true });
  if (evErr) throw evErr;

  (events || []).forEach((e) => {
    const md = e.metadata || {};
    if (e.action === 'move' && e.staff_id) {
      const targetArea = 'areaId' in md ? md.areaId : ('coverAreaId' in md ? md.coverAreaId : ('returnToAreaId' in md ? md.returnToAreaId : undefined));
      if (targetArea !== undefined) assignments[e.staff_id] = targetArea;
    } else if (e.action === 'swap') {
      if (md.idA) assignments[md.idA] = md.areaB ?? null;
      if (md.idB) assignments[md.idB] = md.areaA ?? null;
    }
  });

  return {
    periodLabel: baseline.period_label,
    startDate: baseline.start_date,
    weeks: baseline.weeks,
    assignments,
  };
}

// Point-in-time board restore, reachable from "Restore to here" on any
// Audit Log entry. `changedStaff` is computed client-side by diffing the
// reconstructed target state against the board as it stands right now — so
// this only ever moves staff whose position actually differs from the
// target; anyone placed, edited, or otherwise touched since stays exactly
// as they are. Also rolls the active rotation window back to what was in
// effect at that point, per the same reasoning.
//
// `beforeTimestamp` (the restored-to anchor entry's own created_at, same
// value passed to fetchBoardStateAt) drives cleanup of every Rotate Now
// this restore undoes — not just one. Every rotate_period audit entry at
// or after that moment (">=": the anchor entry's own rotate_period row
// counts too, if that's what's being restored to) has its rotation_periods
// snapshot removed, the same as the fresh-session "Undo" banner's
// deleteRotationPeriod(), generalized to cover restoring past more than
// one rotation in a single step. Without this, a mistaken rotation_periods
// snapshot stays behind even after assignments/active_rotation are put
// back: isRepeatArea() and every other reader of rotation history
// (best-fit ranking, the Rotation History screen) would keep comparing
// against it as if it really happened — and since it snapshots the
// *pre*-rotate assignments (see createRotationPeriod's caller), those
// snapshot values now equal the just-restored live ones, so it reads as
// "repeat" for literally everyone rather than just quietly being ignored.
export async function restoreBoardState({ changedStaff, periodLabel, startDate, weeks, restoredFromDescription, beforeTimestamp, actingAccountId }) {
  for (const { staffId, areaId } of changedStaff || []) {
    const { error } = await supabase
      .from('assignments')
      .upsert({ staff_id: staffId, area_id: areaId || null, updated_by: actingAccountId, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  const { error: activeErr } = await supabase.from('active_rotation').upsert({
    id: true,
    period_label: periodLabel,
    start_date: startDate,
    weeks,
    updated_by: actingAccountId,
    updated_at: new Date().toISOString(),
  });
  if (activeErr) throw activeErr;

  // Every Rotate Now at or after the moment being restored to is being
  // undone, not just the one directly tied to the anchor entry — restoring
  // further back than the most recent rotation otherwise leaves the
  // in-between ones' rotation_periods rows behind with nothing left
  // pointing at them (see fetchRotationHistory()'s comment on the orphaned
  // start_date this used to produce). ">=" on purpose: when the anchor
  // entry IS a rotate_period action, its own audit row's created_at is this
  // same beforeTimestamp, and its period must go too.
  let deletedPeriodIds = [];
  if (beforeTimestamp) {
    const { data: rotateEntries, error: rotateErr } = await supabase
      .from('audit_log')
      .select('metadata')
      .eq('action', 'rotate_period')
      .gte('created_at', beforeTimestamp);
    if (rotateErr) throw rotateErr;
    deletedPeriodIds = [...new Set((rotateEntries || []).map((e) => e.metadata?.periodId).filter(Boolean))];
    if (deletedPeriodIds.length) {
      await supabase.from('rotation_period_assignments').delete().in('period_id', deletedPeriodIds);
      const { error: delErr } = await supabase.from('rotation_periods').delete().in('id', deletedPeriodIds);
      if (delErr) throw delErr;
    }
  }

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId,
    action: 'restore_rotation',
    description: `restored the board to ${restoredFromDescription || 'an earlier point'} (${(changedStaff || []).length} staff moved back)`
      + (deletedPeriodIds.length ? ` and removed ${deletedPeriodIds.length} rotation record${deletedPeriodIds.length===1?'':'s'} it created` : ''),
    metadata: { weeks, movedCount: (changedStaff || []).length, deletedPeriodIds },
  });
}

// `isManager` decides the row's landing status — a manager's own
// evaluation is final immediately ('approved'), a team_lead's needs a
// supervisor to accept it ('pending'). This mirrors the eval_insert/
// eval_update_own RLS check in 0006_evaluation_review_workflow.sql, which
// enforces the same rule server-side — the client value is what the RLS
// check validates against, not what grants the access.
export async function submitEvaluation({ staffId, periodId, areaId, evaluatorId, productivity, performance, reliability, note, recommendation, isManager }) {
  const { error } = await supabase.from('evaluations').upsert({
    staff_id: staffId,
    period_id: periodId,
    area_id: areaId,
    evaluator_id: evaluatorId,
    productivity, performance, reliability, note, recommendation,
    status: isManager ? 'approved' : 'pending',
    review_note: null, reviewed_by: null, reviewed_at: null,
  }, { onConflict: 'staff_id,evaluator_id,period_id' });
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: evaluatorId,
    action: 'evaluation',
    description: isManager
      ? `submitted an evaluation — recommended "${recommendation}"`
      : `submitted an evaluation for review — recommended "${recommendation}"`,
    staff_id: staffId,
    metadata: { productivity, performance, reliability, recommendation, status: isManager ? 'approved' : 'pending' },
  });
}

// The supervisor/admin review action on a team_lead's pending evaluation —
// approve it as-is, or send it back with a note for the team lead to
// revise and resubmit (which returns it to 'pending', see submitEvaluation).
export async function reviewEvaluation({ evaluationId, staffId, status, reviewNote, reviewerId }) {
  const { error } = await supabase.from('evaluations').update({
    status, review_note: reviewNote || null, reviewed_by: reviewerId, reviewed_at: new Date().toISOString(),
  }).eq('id', evaluationId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: reviewerId,
    action: 'evaluation',
    description: status === 'approved' ? 'approved an evaluation' : 'sent an evaluation back for revision',
    staff_id: staffId,
    metadata: { evaluationId, status, reviewNote: reviewNote || null },
  });
}

export async function fetchPendingEvaluations() {
  const { data, error } = await supabase
    .from('evaluations')
    .select('*, staff:staff_id(name), evaluator:evaluator_id(name), area:area_id(name), period:period_id(period_label)')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function myEvaluationQueue() {
  const { data, error } = await supabase.from('my_evaluation_queue').select('*');
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------
// Reassignment requests — a team_lead proposing "move this candidate into
// that out person's area" without the write access to actually do it (see
// 0026_reassignment_requests.sql). requestReassignment() just files the
// row; the move itself only happens in reviewReassignment() when a
// supervisor/admin approves, same "the review action IS the write" pattern
// as assignCoverage() and reviewEvaluation().
// ---------------------------------------------------------------------------

export async function requestReassignment({ candidateStaffId, outStaffId, areaId, requestedBy, reason, candidateName, areaName }) {
  const { data, error } = await supabase.from('reassignment_requests').insert({
    candidate_staff_id: candidateStaffId, out_staff_id: outStaffId || null,
    area_id: areaId, requested_by: requestedBy, status: 'pending', reason: reason || null,
  }).select().single();
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: requestedBy,
    action: 'reassignment_request',
    description: `requested ${candidateName || 'a candidate'} cover ${areaName || 'an area'}`,
    staff_id: candidateStaffId,
    metadata: { areaId, outStaffId: outStaffId || null, requestId: data.id },
  });
  return data;
}

// The supervisor/admin decision on a pending request. Approving performs
// the actual coverage move (same two writes as assignCoverage()) in the
// same call — the caller re-checks capacity against current state right
// before calling this (see requestReassignment usage in index.html), so a
// request that's gone stale (area filled up since it was filed) surfaces
// as a normal capacity error here rather than silently applying anyway.
export async function reviewReassignment({ requestId, status, reviewerId, reviewNote, candidateStaffId, returnToAreaId, areaId, staffName, areaName }) {
  if (status === 'approved') {
    const now = new Date().toISOString();
    const { error: covErr } = await supabase.from('coverage_assignments').upsert({
      staff_id: candidateStaffId, return_to_area_id: returnToAreaId,
      started_date: now.slice(0, 10), created_by: reviewerId,
    });
    if (covErr) throw covErr;

    const { error: moveErr } = await supabase.from('assignments').upsert({
      staff_id: candidateStaffId, area_id: areaId, updated_by: reviewerId, updated_at: now,
    });
    if (moveErr) throw moveErr;
  }

  const { error } = await supabase.from('reassignment_requests').update({
    status, review_note: reviewNote || null, decided_by: reviewerId, decided_at: new Date().toISOString(),
  }).eq('id', requestId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: reviewerId,
    action: 'reassignment_request',
    description: status === 'approved'
      ? `approved a reassignment request — ${staffName || 'staff'} now covering ${areaName || 'an area'}`
      : 'denied a reassignment request',
    staff_id: candidateStaffId,
    metadata: { requestId, status, reviewNote: reviewNote || null },
  });
}

export async function fetchPendingReassignments() {
  const { data, error } = await supabase
    .from('reassignment_requests')
    .select('*, candidate:candidate_staff_id(name), out_staff:out_staff_id(name), area:area_id(name), requester:requested_by(name)')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function myReassignmentRequests(accountId) {
  const { data, error } = await supabase
    .from('reassignment_requests')
    .select('*, candidate:candidate_staff_id(name), out_staff:out_staff_id(name), area:area_id(name)')
    .eq('requested_by', accountId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------
// Position-change requests (0029_position_requests.sql). Unlike reassignment
// requests, both logging a request and deciding it are manager-only actions
// today — there's no staff self-service login in this app, so a supervisor
// logs a request on a staffer's behalf and a supervisor/admin later decides
// it. Approving performs the actual move in the same call, same
// "the review action IS the write" pattern as reviewReassignment().
// ---------------------------------------------------------------------------

export async function createPositionRequest({ staffId, fromAreaId, toAreaId, reason, requestedBy, staffName, toAreaName }) {
  const { data, error } = await supabase.from('position_requests').insert({
    staff_id: staffId, from_area_id: fromAreaId || null, to_area_id: toAreaId,
    reason: reason || null, requested_by: requestedBy, status: 'pending',
  }).select().single();
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: requestedBy,
    action: 'position_request',
    description: `logged a position request for ${staffName || 'staff'} → ${toAreaName || 'an area'}`,
    staff_id: staffId,
    metadata: { toAreaId, requestId: data.id },
  });
  return data;
}

export async function reviewPositionRequest({ requestId, status, reviewerId, staffId, toAreaId, staffName, toAreaName }) {
  if (status === 'approved') {
    const { error: moveErr } = await supabase.from('assignments').upsert({
      staff_id: staffId, area_id: toAreaId, updated_by: reviewerId, updated_at: new Date().toISOString(),
    });
    if (moveErr) throw moveErr;
  }

  const { error } = await supabase.from('position_requests').update({
    status, decided_by: reviewerId, decided_at: new Date().toISOString(),
  }).eq('id', requestId);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: reviewerId,
    action: 'position_request',
    description: status === 'approved'
      ? `approved a position request — ${staffName || 'staff'} moved to ${toAreaName || 'an area'}`
      : 'denied a position request',
    staff_id: staffId,
    metadata: { requestId, status },
  });
}

export async function fetchPendingPositionRequests() {
  const { data, error } = await supabase
    .from('position_requests')
    .select('*, staff:staff_id(name), from_area:from_area_id(name), to_area:to_area_id(name), requester:requested_by(name)')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------
// Proficiency ratings (0030_proficiency_ratings.sql). A durable append-only
// log, not a status workflow like reassignment/position requests — every
// caller (saveAreaRating() in index.html) already treats this as "add one
// more rating event, recompute the latest composite score from the whole
// history", so this is a plain insert with no review/decide step of its
// own. Fire-and-forget from the caller's side (syncBoardWrite), same as a
// board move, since it rides alongside an already-awaited action (Rotate
// Now's rotation-period creation, or the flow-feedback modal).
// ---------------------------------------------------------------------------

export async function createProficiencyRating({ staffId, areaId, period, teamLeadRating, teamLeadId, teamLeadNote, supervisorRating, supervisorId, supervisorApproved, overrideReason }) {
  const { error } = await supabase.from('proficiency_ratings').insert({
    staff_id: staffId, area_id: areaId, period: period || null,
    team_lead_rating: teamLeadRating || 0, team_lead_id: teamLeadId || null, team_lead_note: teamLeadNote || null,
    supervisor_rating: supervisorRating || 0, supervisor_id: supervisorId || null,
    supervisor_approved: !!supervisorApproved, override_reason: overrideReason || null,
  });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Team lead coverage events (0031_team_lead_coverage_events.sql) — auto-
// logged when a team lead is quick-marked out and no other team lead in
// their department is free to cover. One row per area (area_id is the
// primary key), matching the caller's own "only the first time" guard in
// index.html exactly — ignoreDuplicates makes a second insert for the same
// area a silent no-op instead of a constraint-violation error, covering
// the case where local state hasn't synced yet on a second device.
// ---------------------------------------------------------------------------

export async function createTeamLeadCoverageEvent({ areaId, outLeadId, coverLeadId, actingAccountId }) {
  const { error } = await supabase.from('team_lead_coverage_events')
    .upsert({
      area_id: areaId, out_lead_id: outLeadId, cover_lead_id: coverLeadId || null,
      event_date: new Date().toISOString().slice(0, 10), created_by: actingAccountId || null,
    }, { onConflict: 'area_id', ignoreDuplicates: true });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Staff performance profile (Phase 2 mockup screen 4) and Team dashboard
// (screen 5) — read-only aggregations over `evaluations`. RLS already scopes
// visibility (eval_select: managers see everyone, team leads only their own
// authored evaluations), so these just select and let the database enforce
// it rather than re-implementing that check client-side.
// ---------------------------------------------------------------------------

export async function fetchStaffEvaluationHistory(staffId) {
  const { data, error } = await supabase
    .from('evaluations')
    .select('*, evaluator:evaluator_id(name), area:area_id(name), period:period_id(period_label)')
    .eq('staff_id', staffId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------
// Disciplinary tracker — unlike evaluations, there's no submit/review split:
// acknowledgment is captured in person, in the same sitting the entry is
// created, so the row is only ever inserted once already fully resolved
// (see 0061_disciplinary_actions.sql). RLS scopes both read and write to
// admins and the staff member's own supervisor chain, so these just
// select/insert and let the database enforce that rather than re-checking it here
// — the client-side gating in index.html (canViewDisciplinary) only decides
// whether to show the tab at all, never the actual access boundary.
// ---------------------------------------------------------------------------

export async function fetchDisciplinaryHistory(staffId) {
  const { data, error } = await supabase
    .from('disciplinary_actions')
    .select('*, creator:created_by(name), witness:witness_supervisor_id(name)')
    .eq('staff_id', staffId)
    .order('incident_date', { ascending: false });
  if (error) throw error;
  return data;
}

export async function submitDisciplinaryAction({
  staffId, createdBy, witnessSupervisorId, step, category, incidentDate,
  description, correctiveAction, ackStatus,
}) {
  const { data, error } = await supabase.from('disciplinary_actions').insert({
    staff_id: staffId,
    created_by: createdBy,
    witness_supervisor_id: witnessSupervisorId || null,
    step, category, incident_date: incidentDate,
    description, corrective_action: correctiveAction,
    ack_status: ackStatus,
    acknowledged_at: ackStatus === 'unacknowledged' ? null : new Date().toISOString(),
  }).select().single();
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: createdBy,
    action: 'disciplinary_action',
    description: `logged a disciplinary action (${step.replace('_', ' ')}) — ${category.replace('_', ' ')}`,
    staff_id: staffId,
    metadata: { step, category, ackStatus },
  });

  return data;
}

// Corrects an already-logged entry's details — never touches ack_status
// or acknowledged_at, since an edit is a factual correction (wrong date,
// typo'd description), not a redo of the in-person acknowledgment.
export async function updateDisciplinaryAction({
  id, actingAccountId, witnessSupervisorId, step, category, incidentDate, description, correctiveAction,
}) {
  const { error } = await supabase.from('disciplinary_actions').update({
    witness_supervisor_id: witnessSupervisorId || null,
    step, category, incident_date: incidentDate,
    description, corrective_action: correctiveAction,
  }).eq('id', id);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId, action: 'disciplinary_action',
    description: `edited a disciplinary action (${step.replace('_', ' ')}) — ${category.replace('_', ' ')}`,
    metadata: { disciplinaryActionId: id, step, category },
  });
}

// Pulls an entry out of the progressive-discipline count (it stops
// suggesting a harsher next step and stops showing as "Active") while
// leaving it fully visible in history — the "keep it in history, just
// stop counting it" request. Reversible via restoreDisciplinaryActionToCount.
export async function removeDisciplinaryActionFromCount({ id, actingAccountId }) {
  const { error } = await supabase.from('disciplinary_actions').update({
    removed_from_count_at: new Date().toISOString(), removed_by: actingAccountId,
  }).eq('id', id);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId, action: 'disciplinary_action',
    description: 'removed a disciplinary action from the active count',
    metadata: { disciplinaryActionId: id },
  });
}

export async function restoreDisciplinaryActionToCount({ id, actingAccountId }) {
  const { error } = await supabase.from('disciplinary_actions').update({
    removed_from_count_at: null, removed_by: null,
  }).eq('id', id);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId, action: 'disciplinary_action',
    description: 'restored a disciplinary action to the active count',
    metadata: { disciplinaryActionId: id },
  });
}

// Permanent, hard delete — no soft-delete/undo. Kept available (not just
// admin-gated) because the same chain-of-trust that lets a supervisor log
// an entry for their own team lets them remove one they logged in error.
export async function deleteDisciplinaryAction({ id, actingAccountId, staffId, step, category }) {
  const { error } = await supabase.from('disciplinary_actions').delete().eq('id', id);
  if (error) throw error;

  await supabase.from('audit_log').insert({
    actor_id: actingAccountId, action: 'disciplinary_action',
    description: `permanently deleted a disciplinary action (${(step||'').replace('_', ' ')}) — ${(category||'').replace('_', ' ')}`,
    staff_id: staffId || null,
    metadata: { disciplinaryActionId: id },
  });
}

// Company-wide (RLS-scoped) feed for the "Disciplinary record" dashboard —
// every entry an admin or supervisor can see across their whole chain, not
// just one staff member's own tab.
export async function fetchAllDisciplinaryActions() {
  const { data, error } = await supabase
    .from('disciplinary_actions')
    .select('*, staff:staff_id(name), creator:created_by(name), witness:witness_supervisor_id(name)')
    .order('incident_date', { ascending: false });
  if (error) throw error;
  return data;
}

export async function fetchTeamPerformanceOverview() {
  const { data, error } = await supabase
    .from('evaluations')
    .select('staff_id, productivity, performance, reliability, recommendation, status, created_at, staff:staff_id(name)')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

export async function fetchAuditLog({ limit = 50, startDate, endDate } = {}) {
  let query = supabase
    .from('audit_log')
    .select('*, accounts:actor_id(name)')
    .order('created_at', { ascending: false });
  if (startDate) query = query.gte('created_at', `${startDate}T00:00:00`);
  if (endDate) query = query.lte('created_at', `${endDate}T23:59:59.999`);
  const { data, error } = await query.limit(limit);
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------
// Live sync (Supabase Realtime / Postgres Changes) — one shared channel
// subscribed to every table loadBoard() reads, plus reassignment_requests
// (not part of the board itself, but its own inbox that needs the same
// "something changed, come look" signal — see migration 0010 for the
// publication setup, and 0026 for reassignment_requests joining it).
// onChange fires on every insert/update/delete on any of them; the caller
// decides what to do (index.html re-runs loadBoard() AND re-checks
// reassignment badge counts/notifications — see scheduleRealtimeRefresh
// there). Deliberately dumb on this end: no diffing or per-table logic
// here, just "something changed, go refetch" — keeps this file from
// needing to know index.html's state shape.
// ---------------------------------------------------------------------------

const REALTIME_TABLES = [
  'areas', 'staff', 'assignments', 'departments', 'callouts', 'supervisors',
  'shifts', 'languages', 'positions', 'staff_language_certs', 'rotation_flows',
  'rotation_flow_stages', 'time_off', 'blocked_pairs', 'coverage_assignments',
  'lunch_times', 'break_times', 'staff_prior_experience', 'coverage_waivers',
  'attendance_events', 'active_rotation', 'temp_moves', 'reassignment_requests',
  'position_requests', 'proficiency_ratings', 'team_lead_coverage_events',
  // Weekly Time Review — already in the Postgres realtime publication
  // (0033/0034) but missing here, so two supervisors reviewing the same
  // team concurrently never saw each other's decisions land without
  // closing and reopening the modal.
  'time_review_punches', 'time_review_decisions', 'time_review_settings',
  // Self-service leave requests (0048) — so the pending-queue badge counts
  // and the public board's capacity math pick up a new submission (from
  // anyone, any device) without needing a manual refresh.
  'leave_requests', 'same_day_requests', 'leave_policy', 'company_holidays',
];

// ---------------------------------------------------------------------------
// Public, unauthenticated board snapshot (migration 0037) — works with no
// signed-in session at all, since public_board_snapshot() is a SECURITY
// DEFINER function the anon role is explicitly granted EXECUTE on. Never
// touches auth.setSession() or any sign-in state; safe to call from a
// completely separate, never-signed-in page load.
export async function fetchPublicBoardSnapshot() {
  const { data, error } = await supabase.rpc('public_board_snapshot');
  if (error) throw new Error(`[fetchPublicBoardSnapshot] ${error.message}`);
  return data;
}

// ---------------------------------------------------------------------------
// Self-service leave requests (migration 0048) — submitted from the public
// board with no signed-in session, same anon-callable SECURITY DEFINER
// pattern as public_board_snapshot(). The server (not this file) verifies
// the TDIS number against the chosen staff record and enforces the
// capacity rule, so this layer only has to translate the function's
// Postgres-side error into something the UI can show. "capacity_full:DATE"
// is the one error the caller needs to parse out specially, to show which
// date in the range hit the cap.
// ---------------------------------------------------------------------------

export async function submitLeaveRequest({ staffId, tdis, leaveType, startDate, endDate, hoursRequested, ptoBalance, sickBalance, remarks }) {
  const { data, error } = await supabase.rpc('submit_leave_request', {
    p_staff_id: staffId,
    p_tdis: tdis,
    p_leave_type: leaveType,
    p_start_date: startDate,
    p_end_date: endDate,
    p_hours_requested: hoursRequested ?? null,
    p_pto_balance: ptoBalance ?? null,
    p_sick_balance: sickBalance ?? null,
    p_remarks: remarks || null,
  });
  if (error) {
    const msg = error.message || '';
    if (msg.includes('tdis_mismatch')) throw new Error('That TDIS number doesn’t match the name you picked — double-check both.');
    if (msg.includes('staff_not_found')) throw new Error('Couldn’t find that staff member — try picking your name again.');
    const capMatch = msg.match(/capacity_full:(\d{4}-\d{2}-\d{2})/);
    if (capMatch) throw new Error(`No slots left for ${capMatch[1]} — try different dates or check with your supervisor.`);
    throw new Error(`[submitLeaveRequest] ${msg}`);
  }
  return data;
}

// Lets the public board check the status of someone's own past requests --
// same TDIS-verification pattern as submit_leave_request()/
// submit_same_day_request() (a SECURITY DEFINER RPC grantable to anon),
// so nobody can look up another person's requests by guessing a staff_id.
export async function checkMyRequests({ staffId, tdis }) {
  const { data, error } = await supabase.rpc('check_my_requests', {
    p_staff_id: staffId,
    p_tdis: tdis,
  });
  if (error) {
    const msg = error.message || '';
    if (msg.includes('tdis_mismatch')) throw new Error('That TDIS number doesn’t match the name you picked — double-check both.');
    if (msg.includes('staff_not_found')) throw new Error('Couldn’t find that staff member — try picking your name again.');
    throw new Error(`[checkMyRequests] ${msg}`);
  }
  return data;
}

export async function submitSameDayRequest({ staffId, tdis, requestType, actualTime, hoursImpact, ptoBalance, sickBalance, note }) {
  const { data, error } = await supabase.rpc('submit_same_day_request', {
    p_staff_id: staffId,
    p_tdis: tdis,
    p_request_type: requestType,
    p_pto_balance: ptoBalance ?? null,
    p_sick_balance: sickBalance ?? null,
    p_note: note || null,
    p_actual_time: actualTime || null,
    p_hours_impact: hoursImpact ?? null,
  });
  if (error) {
    const msg = error.message || '';
    if (msg.includes('tdis_mismatch')) throw new Error('That TDIS number doesn’t match the name you picked — double-check both.');
    if (msg.includes('staff_not_found')) throw new Error('Couldn’t find that staff member — try picking your name again.');
    throw new Error(`[submitSameDayRequest] ${msg}`);
  }
  return data;
}

// Supervisor/admin review side — same "the review action IS the write"
// pattern as reviewPositionRequest(): approving a leave request creates the
// actual time_off row in the same call (so it shows up on the existing
// Time Off calendar and Attendance Report immediately), and approving a
// same-day request creates the actual attendance_events row (so it shows
// up on the board chip and Attendance Report the same way a
// supervisor-entered one does, benefiting from the same duplicate-proof
// unique constraint migration 0047 added).

export async function fetchPendingLeaveRequests() {
  // Sorted by the day being requested first, not just submission time --
  // with capacity now capped per day, a supervisor needs to see every
  // request for the same date grouped together to judge fairly. Within a
  // date, created_at (ascending) breaks the tie: whoever asked first is
  // listed first, since that's the fair call when two people want a day
  // that can't fit both.
  const { data, error } = await supabase
    .from('leave_requests')
    .select('*, staff:staff_id(name, tdis_number)')
    .eq('status', 'pending')
    .order('start_date', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function reviewLeaveRequest({ requestId, status, reviewerId, staffId, leaveType, startDate, endDate, decisionNote, staffName }) {
  if (status === 'approved') {
    const { error: toErr } = await supabase.from('time_off').insert({
      staff_id: staffId,
      start_date: startDate,
      end_date: endDate,
      label: leaveType === 'sick' ? 'Sick' : 'PTO',
      created_by: reviewerId,
    });
    if (toErr) throw toErr;
  }
  const { error } = await supabase.from('leave_requests').update({
    status, decided_by: reviewerId, decided_at: new Date().toISOString(), decision_note: decisionNote || null,
  }).eq('id', requestId);
  if (error) throw error;

  // Every other request/approval workflow in this app (position_requests,
  // reassignment_requests, evaluations) logs its decision to audit_log —
  // this one didn't, which left approvals/denials from the public board
  // invisible to the Audit Log even though they're real supervisor
  // decisions. Reuses the 'time_off' action (already defined in
  // AUDIT_ACTION_ICONS/LABELS, previously unused by anything).
  const dateLabel = startDate === endDate ? startDate : `${startDate} to ${endDate}`;
  await supabase.from('audit_log').insert({
    actor_id: reviewerId,
    action: 'time_off',
    description: status === 'approved'
      ? `approved ${staffName || 'a staff member'}'s ${leaveType === 'sick' ? 'sick' : 'PTO'} request (${dateLabel})`
      : `denied ${staffName || 'a staff member'}'s leave request`,
    staff_id: staffId,
    metadata: { requestId, status, leaveType, startDate, endDate },
  });
}

export async function fetchPendingSameDayRequests() {
  const { data, error } = await supabase
    .from('same_day_requests')
    .select('*, staff:staff_id(name, tdis_number)')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function reviewSameDayRequest({ requestId, status, reviewerId, staffId, requestType, note, staffName, actualTime, hoursImpact }) {
  if (status === 'acknowledged') {
    // markAttendanceEvent() throws on a real failure and returns the row
    // otherwise (including the existing row on a 23505 race) — nothing
    // further to check here. Note: marking late/left-early straight from
    // the board chip (toggleAttendanceEvent in index.html) doesn't
    // audit-log either, so this isn't losing parity with anything — but
    // acknowledging a self-service request is a distinct reviewer
    // decision (like approving a leave request), so it gets its own
    // audit_log entry below the same way reviewLeaveRequest() does.
    // actualTime/hoursImpact (the requester's own time entry and the
    // estimate the public form showed them) carry over onto the
    // attendance_events row so the number a supervisor sees reconciling
    // timesheets later is the same one the requester saw submitting it.
    await markAttendanceEvent({
      staffId, eventType: requestType, eventDate: new Date().toISOString().slice(0, 10), note: note || '', actingAccountId: reviewerId, actualTime, hoursImpact,
    });
  }
  const { error } = await supabase.from('same_day_requests').update({
    status, decided_by: reviewerId, decided_at: new Date().toISOString(),
  }).eq('id', requestId);
  if (error) throw error;

  if (status === 'acknowledged') {
    const typeLabel = requestType === 'left_early' ? 'left-early' : 'late-arrival';
    await supabase.from('audit_log').insert({
      actor_id: reviewerId,
      action: 'same_day_request',
      description: `acknowledged ${staffName || 'a staff member'}'s ${typeLabel} notice`,
      staff_id: staffId,
      metadata: { requestId, requestType },
    });
  }
}

export async function fetchLeavePolicy() {
  const { data, error } = await supabase.from('leave_policy').select('*').eq('id', true).single();
  if (error) throw error;
  return data;
}

export async function setLeavePolicy({ ruleType, maxPercent, maxCount, actingAccountId }) {
  const { error } = await supabase.from('leave_policy').update({
    rule_type: ruleType, max_percent: maxPercent, max_count: maxCount,
    updated_by: actingAccountId, updated_at: new Date().toISOString(),
  }).eq('id', true);
  if (error) throw error;
}

export async function fetchCompanyHolidays() {
  const { data, error } = await supabase.from('company_holidays').select('*').order('holiday_date');
  if (error) throw error;
  return data;
}

export async function addCompanyHoliday({ date, label, actingAccountId }) {
  const { data, error } = await supabase.from('company_holidays').insert({
    holiday_date: date, label, created_by: actingAccountId,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function deleteCompanyHoliday({ holidayId }) {
  const { error } = await supabase.from('company_holidays').delete().eq('id', holidayId);
  if (error) throw error;
}

let realtimeChannel = null;

export function subscribeToBoardChanges(onChange) {
  if (realtimeChannel) return; // already subscribed — no-op, not an error
  let channel = supabase.channel('board-changes');
  for (const table of REALTIME_TABLES) {
    channel = channel.on('postgres_changes', { event: '*', schema: 'public', table }, onChange);
  }
  channel.subscribe();
  realtimeChannel = channel;
}

export function unsubscribeFromBoardChanges() {
  if (!realtimeChannel) return;
  supabase.removeChannel(realtimeChannel);
  realtimeChannel = null;
}

// ---------------------------------------------------------------------------
// index.html is a classic (non-module) script, so it can't `import` this
// file directly. Bridge everything through window.RC instead, and fire
// 'rc:ready' once it's populated so the classic script knows it's safe to
// call in.
// ---------------------------------------------------------------------------
window.RC = {
  supabase,
  signInWithPin,
  requestAccess,
  signOut,
  getCurrentAccount,
  loadBoard,
  moveStaff,
  unassignAllStaff,
  swapStaff,
  setCallout,
  clearCallout,
  waiveCoverage,
  unwaiveCoverage,
  markAttendanceEvent,
  clearAttendanceEvent,
  setActiveRotation,
  ensureDepartment,
  updateDepartmentOrder,
  updateAreaOrder,
  updateAssignmentOrder,
  createStaff,
  updateStaff,
  updateStaffBreakTime,
  archiveStaff,
  findArchivedStaffByTdis,
  reactivateStaff,
  createArea,
  updateArea,
  deleteArea,
  createRotationPeriod,
  deleteRotationPeriod,
  fetchRotationHistory,
  fetchBoardStateAt,
  restoreBoardState,
  submitEvaluation,
  reviewEvaluation,
  fetchPendingEvaluations,
  myEvaluationQueue,
  requestReassignment,
  reviewReassignment,
  fetchPendingReassignments,
  myReassignmentRequests,
  createPositionRequest,
  reviewPositionRequest,
  fetchPendingPositionRequests,
  createProficiencyRating,
  createTeamLeadCoverageEvent,
  fetchAuditLog,
  subscribeToBoardChanges,
  unsubscribeFromBoardChanges,
  grantAccess,
  changeMyPin,
  fetchAccounts,
  revokeAccess,
  setStaffLanguageCerts,
  createSupervisor,
  updateSupervisor,
  deleteSupervisor,
  createShift,
  updateShift,
  deleteShift,
  createLunchTime,
  updateLunchTime,
  deleteLunchTime,
  createBreakTime,
  updateBreakTime,
  deleteBreakTime,
  setPriorExperience,
  clearPriorExperience,
  createLanguage,
  updateLanguage,
  deleteLanguage,
  createPosition,
  updatePosition,
  deletePosition,
  createRotationFlow,
  updateRotationFlow,
  deleteRotationFlow,
  resetRotationFlows,
  resetAreasAndDepartments,
  checkDateCapacity,
  createTimeOff,
  updateTimeOff,
  deleteTimeOff,
  createBlockedPair,
  deleteBlockedPair,
  assignCoverage,
  returnFromCoverage,
  setTimeOffCoverage,
  createTempMove,
  clearTempMove,
  fetchStaffEvaluationHistory,
  fetchDisciplinaryHistory,
  submitDisciplinaryAction,
  updateDisciplinaryAction,
  removeDisciplinaryActionFromCount,
  restoreDisciplinaryActionToCount,
  deleteDisciplinaryAction,
  fetchAllDisciplinaryActions,
  fetchTeamPerformanceOverview,
  fetchTimeReviewWeekByStart,
  fetchLatestTimeReviewWeek,
  fetchTimeReviewWeeksList,
  saveTimeReviewPunches,
  deleteTimeReviewPunches,
  fetchTimeReviewDecisions,
  saveTimeReviewDecision,
  fetchTimeReviewSettings,
  saveTimeReviewSettings,
  fetchRecentTimeReviewPunches,
  fetchPublicBoardSnapshot,
  submitLeaveRequest,
  submitSameDayRequest,
  checkMyRequests,
  fetchPendingLeaveRequests,
  reviewLeaveRequest,
  fetchPendingSameDayRequests,
  reviewSameDayRequest,
  fetchLeavePolicy,
  setLeavePolicy,
  fetchCompanyHolidays,
  addCompanyHoliday,
  deleteCompanyHoliday,
};
window.dispatchEvent(new CustomEvent('rc:ready'));
