// MSW handlers for every endpoint in packages/contracts/openapi.yaml, backed by the demo seed.
import { delay, http, HttpResponse } from 'msw';
import errorCodes from '../../../packages/contracts/error-codes.json';
import rulesArtifact from '../../../packages/rules/rules-0.1-uncalibrated.json';
import exportColumns from '../../../packages/contracts/study-export-columns.json';
import { buildShareText } from './shareText';
import { createDb, MockDb } from './store';

type Row = Record<string, any>;
type Code = keyof typeof errorCodes;

interface Ctx {
  url: URL;
  params: Record<string, string>;
  body: any;
  user: Row | null;
  request: Request;
}
type Result = Response | Row | Row[] | null;
type Handler = (ctx: Ctx) => Result | Promise<Result>;

const BASE = '/api/v1';
// A 1 x 1 white PNG, so the preview loads in mock mode.
const MOCK_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  ),
  (c) => c.charCodeAt(0),
);
/** The calendar day in Nairobi (UTC+3, no daylight saving). */
const nairobiDay = (iso: string) =>
  new Date(Date.parse(iso) + 3 * 3600 * 1000).toISOString().slice(0, 10);

export interface MockOptions {
  /** Added latency in ms. Tests pass 0; dev uses 150 to 600 ms. */
  latency?: () => number;
  /** Failure injected by the dev panel, on top of the ?__fail=409 query. */
  failure?: () => number | null;
  now?: () => Date;
}

function newId(): string {
  return crypto.randomUUID();
}

const CODE_LIMIT = 10;
const WELL_FORMED_SECRET = /^[0-9a-f]{64}$/;

function problem(code: Code, extra: Row = {}): Response {
  const entry = errorCodes[code];
  return HttpResponse.json(
    { type: 'about:blank', title: entry.title, status: entry.status, code, ...extra },
    {
      status: entry.status,
      headers: {
        'Content-Type': 'application/problem+json',
        ...(entry.status === 429 ? { 'Retry-After': '60' } : {}),
      },
    },
  );
}

function statusProblem(status: number): Response {
  const match = (Object.keys(errorCodes) as Code[]).find((c) => errorCodes[c].status === status);
  if (match) return problem(match);
  return HttpResponse.json(
    { type: 'about:blank', title: 'Injected failure', status, code: 'injected' },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}

function csv(text: string): Response {
  return new HttpResponse(text, { headers: { 'Content-Type': 'text/csv' } });
}

function page(url: URL, rows: Row[]): Row {
  const pageNo = Number(url.searchParams.get('page') ?? 1);
  const size = Number(url.searchParams.get('page_size') ?? 25);
  return {
    items: rows.slice((pageNo - 1) * size, pageNo * size),
    page: pageNo,
    page_size: size,
    total: rows.length,
  };
}

function flagCounts(profile: Row): Row {
  const counts = { pass: 0, check: 0, fail: 0 };
  for (const row of profile.measurements)
    counts[row.confidence_flag as 'pass' | 'check' | 'fail'] += 1;
  return counts;
}

function audit(
  db: MockDb,
  user: Row | null,
  action: string,
  type: string,
  id: string,
  summary: string,
): void {
  db.audit.push({
    log_id: `L${String(db.audit.length + 1).padStart(5, '0')}`,
    occurred_at: new Date().toISOString(),
    actor_type: user ? 'user' : 'client',
    user_email: user?.email ?? null,
    role: user?.role ?? null,
    action,
    entity_type: type,
    entity_id: id,
    summary,
  });
}

function toUser(row: Row, listing?: Row): Row {
  const { created_at: _created, trained_on: _trained, ...user } = row;
  if (row.role !== 'tailor') return user;
  return {
    ...user,
    directory_listed: listing?.listed ?? false,
    directory_show_phone: listing?.show_phone ?? false,
    directory_specialties: listing?.specialties ?? [],
    directory_description: listing?.description ?? null,
  };
}

function toAccount(row: Row): Row {
  const { locale: _locale, unit_pref: _unit, ...account } = row;
  return account;
}

const STATUS_RANK = ['new', 'cutting', 'fitting', 'ready', 'collected'];

export function createHandlers(options: MockOptions = {}) {
  const now = options.now ?? (() => new Date());
  const db = createDb(rulesArtifact, now());

  const clientsOf = (user: Row) =>
    user.role === 'admin' ? db.clients : db.clients.filter((c) => c.tailor_id === user.user_id);
  const directoryClients = (user: Row) =>
    clientsOf(user).filter((c) => c.source === 'directory' && !c.deleted_at);
  const unusedClient = (client: Row) =>
    !db.profiles.some((p) => p.client_id === client.client_id) &&
    !db.orders.some((o) => o.client_id === client.client_id) &&
    !db.participants.some((p) => p.client_code === client.client_code);
  const ownsClient = (user: Row, client: Row) =>
    user.role === 'admin' || client.tailor_id === user.user_id;
  const clientById = (id: string) => db.clients.find((c) => c.client_id === id);
  const roundOf = (client: Row) => db.claimRounds[client.client_id] ?? 0;
  const rowRound = (profile: Row) => db.profileRounds[profile.profile_id] ?? 0;
  const freeClaim = (client: Row) => {
    delete db.clientSecrets[client.client_code];
    db.claimRounds[client.client_id] = roundOf(client) + 1;
  };
  const claimView = (client: Row) => ({
    claimed: Boolean(db.clientSecrets[client.client_code]),
    claim_round: roundOf(client),
    profiles: db.profiles
      .filter((p) => p.client_id === client.client_id)
      .map((p) => ({
        profile_id: p.profile_id,
        version: p.version,
        captured_at: p.captured_at,
        received_at: p.received_at,
        status: p.status,
        claim_round: rowRound(p),
        on_order: db.orders.some((o) => o.profile_id === p.profile_id),
      })),
    withdrawals: db.withdrawals
      .filter((w) => w.client_id === client.client_id)
      .map(({ client_id: _client, ...row }) => row),
    deletion_requests: db.deletionRequests
      .filter((r) => r.client_id === client.client_id)
      .map((r) => ({
        request_id: r.request_id,
        reason: r.reason,
        status: r.status,
        received_at: r.received_at,
        details_cleared: Boolean(r.details_cleared),
      })),
  });
  const olderVersion = (version: string, minimum: string) => {
    const parts = (text: string) => text.split('.').map(Number);
    const [a, b] = [parts(version), parts(minimum)];
    if (a.some(Number.isNaN)) return true;
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
    }
    return false;
  };
  const clientByCode = (code: string) =>
    db.clients.find((c) => c.client_code === code && !c.deleted_at);
  const profileById = (id: string) => db.profiles.find((p) => p.profile_id === id);
  const orderOf = (user: Row, id: string) => {
    const order = db.orders.find((o) => o.order_id === id);
    if (!order) return null;
    return clientById(order.client_id)?.tailor_id === user.user_id ? order : null;
  };
  const participant = (code: string) => db.participants.find((p) => p.participant_code === code);
  // D44 default: a participant whose client withdrew consent is kept but not used.
  const withdrawnParticipant = (row: Row) => {
    if (row.withdrawn_at) return true;
    const client = db.clients.find((c) => c.client_code === row.client_code);
    return Boolean(client && db.withdrawals.some((w) => w.client_id === client.client_id));
  };
  const listingOf = (tailorId: string) => db.listings.find((l) => l.tailor_id === tailorId);
  const asUser = (row: Row) => toUser(row, listingOf(row.user_id));
  const issued: number[] = [];
  /** Listed means opted in and active (D27): the same rule as the API. */
  const listedRows = () =>
    db.listings.flatMap((listing) => {
      const tailor = db.users.find((u) => u.user_id === listing.tailor_id);
      return listing.listed && tailor?.status === 'active' ? [{ listing, tailor }] : [];
    });
  const newCode = () => {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const pick = () => letters[Math.floor(Math.random() * letters.length)];
    for (;;) {
      const code = `${pick()}${pick()}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;
      if (!db.clients.some((c) => c.client_code === code)) return code;
    }
  };

  /** D58: the rows the server stores for typed-in values. */
  const enteredRows = (values: Row[], flag: 'pass' | 'check') => ({
    status: 'final',
    session: null,
    rules_version: null,
    landmarks_front: null,
    landmarks_side: null,
    marker_front: null,
    marker_side: null,
    silhouette_front: null,
    silhouette_side: null,
    measurements: values.map((v: Row) => ({
      site_code: v.site_code,
      value_mm: v.value_mm,
      method: 'manual',
      confidence_flag: v.value_mm === null ? 'fail' : flag,
      flag_reasons:
        v.value_mm === null ? ['not_entered'] : flag === 'check' ? ['self_reported'] : [],
    })),
  });

  function route(
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    roles: string[] | null,
    fn: Handler,
  ) {
    return http[method](`*${BASE}${path}`, async ({ request, params }) => {
      const url = new URL(request.url);
      await delay(options.latency?.() ?? 0);
      const injected = Number(url.searchParams.get('__fail')) || options.failure?.() || null;
      if (injected) return statusProblem(injected);

      const token = request.headers.get('Authorization')?.replace('Bearer ', '') ?? '';
      const user = db.users.find((u) => `mock.${u.user_id}` === token) ?? null;
      if (roles) {
        if (!user) return problem('unauthorized');
        if (!roles.includes(user.role)) return problem('forbidden');
      }
      const type = request.headers.get('Content-Type') ?? '';
      const text = method === 'get' ? '' : await request.text();
      // Like the API: only a body that is really there has to be JSON.
      if (method !== 'delete' && text && !type.includes('json')) {
        return problem('unsupported_media_type');
      }
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        return problem('validation_failed');
      }
      const result = await fn({
        url,
        params: params as Record<string, string>,
        body,
        user,
        request,
      });
      if (result instanceof Response) return result;
      if (result === null) return new HttpResponse(null, { status: 204 });
      return HttpResponse.json(result);
    });
  }

  const created = (row: Row, status = 201) => HttpResponse.json(row, { status });
  const staff = ['tailor', 'admin'];
  const all = ['tailor', 'admin', 'measurer'];

  const syncProfile: Handler = ({ body, request }) => {
    if (request.headers.get('Idempotency-Key') !== body.profile_id)
      return problem('validation_failed');
    if (JSON.stringify(body).includes('data:image')) return problem('image_content_rejected');
    const client = clientByCode(body.client_code);
    if (!client) return problem('code_not_found');
    const secret = request.headers.get('X-Client-Secret');
    const held = db.clientSecrets[client.client_code];
    if (held ? secret !== held : !WELL_FORMED_SECRET.test(secret ?? ''))
      return problem('client_secret_refused');
    const claim = () => {
      db.clientSecrets[client.client_code] = secret!;
    };
    const round = roundOf(client);
    const rowsThisRound = () =>
      db.profiles.filter(
        (p) =>
          p.client_id === client.client_id && rowRound(p) === round && p.source !== 'tailor_entry',
      );
    const replay = profileById(body.profile_id);
    const text = JSON.stringify(body);
    if (
      replay &&
      replay.client_id === client.client_id &&
      db.profileBodies[body.profile_id] === text
    ) {
      // As on the server: a replay proves only its own row (D45).
      if (!held && rowRound(replay) === round && rowsThisRound().length === 1) claim();
      return created({
        profile_id: replay.profile_id,
        version: replay.version,
        server_checks: replay.server_checks,
      });
    }
    // As on the server: data in this round is never claimed by an upload (D45).
    if (!held && rowsThisRound().length) return problem('client_secret_refused');
    const reused = () =>
      problem('validation_failed', {
        errors: [{ field: 'profile_id', code: 'profile_id_reused' }],
      });
    const deletedFrom = db.deletedProfiles[body.profile_id];
    if (deletedFrom && deletedFrom !== client.client_id) return reused();
    if (deletedFrom) return problem('profile_deleted');
    if (replay) return reused();
    if (body.source !== 'client_entry' && body.measurements?.some((m: Row) => m.method !== 'auto'))
      return problem('validation_failed', {
        errors: [{ field: 'measurements', code: 'not_auto' }],
      });
    const profiles = [
      body.silhouette_front?.half_width_mm,
      body.silhouette_front?.centre_x_px,
      body.silhouette_side?.half_depth_mm,
      body.silhouette_side?.anterior_mm,
    ];
    const exactTenth = (v: number | null) => v === null || Number(v.toFixed(1)) === v;
    if (profiles.some((list) => list && !list.every(exactTenth)))
      return problem('validation_failed', {
        errors: [{ field: 'silhouette', code: 'value_error' }],
      });
    const sending = request.headers.get('X-App-Version') ?? body.session?.app_version ?? '';
    if (olderVersion(sending, db.settings.min_app_version)) return problem('stale_app_version');
    if (
      !body.consent?.scope?.includes('measure') ||
      body.consent?.withdrawn_at ||
      db.withdrawals.some((w) => w.client_id === client.client_id && w.withdrawn_at)
    )
      return problem('consent_missing');
    if (body.session && db.profiles.some((p) => p.session?.session_id === body.session.session_id))
      return problem('validation_failed', {
        errors: [{ field: 'session.session_id', code: 'session_id_reused' }],
      });
    if (
      body.source === 'client_entry' &&
      db.participants.some((p) => p.client_code === client.client_code)
    )
      return problem('validation_failed', {
        errors: [{ field: 'client_code', code: 'study_not_allowed' }],
      });
    const hourAgo = Date.now() - 3_600_000;
    const recent = (db.codeUploads[client.client_code] ?? []).filter((at) => at > hourAgo);
    if (recent.length >= CODE_LIMIT) return problem('rate_limited');
    db.codeUploads[client.client_code] = [...recent, Date.now()];
    claim();
    db.profileBodies[body.profile_id] = text;
    db.profileRounds[body.profile_id] = round;
    if (
      !db.consentRecords.some(
        (c) => c.client_id === client.client_id && c.given_at === body.consent?.given_at,
      )
    )
      db.consentRecords.push({ client_id: client.client_id, ...body.consent });
    const versions = db.profiles
      .filter((p) => p.client_id === client.client_id && p.status === 'final')
      .map((p) => p.version);
    const max = versions.length ? Math.max(...versions) : 0;
    const stored = {
      ...body,
      source: body.source ?? 'capture',
      client_id: client.client_id,
      received_at: new Date().toISOString(),
      server_checks: [],
    };
    audit(db, null, 'profile_ingest', 'profile', body.profile_id, 'Synced');
    if (body.version <= max) {
      const server = db.profiles.find(
        (p) => p.client_id === client.client_id && p.version === max && p.status === 'final',
      )!;
      stored.status = 'conflict';
      db.profiles.push(stored);
      const conflictId = newId();
      const side = (p: Row) => ({
        profile_id: p.profile_id,
        version: p.version,
        captured_at: p.captured_at,
        measurements: p.measurements,
      });
      db.conflicts.push({
        conflict_id: conflictId,
        client_id: client.client_id,
        client_code: client.client_code,
        server_profile: side(server),
        incoming_profile: side(stored),
        created_at: new Date().toISOString(),
        resolved_at: null,
        resolution: null,
      });
      // An earlier round is the tailor's to settle, so this phone learns nothing of it.
      if (rowRound(server) !== roundOf(client))
        return created({ profile_id: body.profile_id, version: body.version, server_checks: [] });
      return problem('profile_version_conflict', {
        server_version: max,
        conflict_id: conflictId,
      });
    }
    db.profiles.push(stored);
    return created({ profile_id: body.profile_id, version: body.version, server_checks: [] });
  };

  return [
    route('get', '/health', null, () => ({ status: 'ok' })),
    route('get', '/ready', null, () => ({ status: 'ok' })),
    route('get', '/settings/public', null, () => ({
      study_mode: db.settings.study_mode,
      consent_version: db.settings.consent_version,
      min_app_version: db.settings.min_app_version,
      current_rules_version: db.settings.current_rules_version,
    })),
    route(
      'get',
      '/rules/current',
      null,
      () =>
        db.rules.find((r) => r.rules_version === db.settings.current_rules_version) ?? db.rules[0],
    ),
    route(
      'get',
      '/rules/:version',
      null,
      ({ params }) =>
        db.rules.find((r) => r.rules_version === params.version) ??
        problem('rules_version_unknown'),
    ),
    route('get', '/client-codes/:code', null, ({ params }) => {
      const client = clientByCode(params.code);
      if (!client) return problem('code_not_found');
      const tailor = db.users.find((u) => u.user_id === client.tailor_id);
      return {
        valid: true,
        tailor_business_name: tailor?.business_name ?? '',
        height_mm: client.height_mm,
      };
    }),
    route('get', '/tailors', null, ({ url }) => {
      const words = url.searchParams.get('search')?.trim().toLowerCase() ?? '';
      const area = url.searchParams.get('area')?.trim().toLowerCase() ?? '';
      const specialty = url.searchParams.get('specialty');
      const everyone = listedRows();
      const rows = everyone
        .filter(
          ({ listing, tailor }) =>
            !words ||
            [tailor.business_name, tailor.area, listing.description].some((text) =>
              text?.toLowerCase().includes(words),
            ),
        )
        .filter(({ tailor }) => !area || tailor.area.toLowerCase() === area)
        .filter(({ listing }) => !specialty || listing.specialties.includes(specialty))
        .sort((a, b) => a.tailor.business_name.localeCompare(b.tailor.business_name))
        .map(({ listing, tailor }) => ({
          listing_id: listing.listing_id,
          business_name: tailor.business_name,
          area: tailor.area,
          specialties: listing.specialties,
          description: listing.description,
          phone: listing.show_phone ? tailor.phone : null,
        }));
      return {
        ...page(url, rows),
        areas: [...new Set(everyone.map(({ tailor }) => tailor.area))].filter(Boolean).sort(),
      };
    }),
    route('post', '/tailors/:listing_id/codes', null, ({ params }) => {
      const hit = listedRows().find(({ listing }) => listing.listing_id === params.listing_id);
      if (!hit) return problem('not_found');
      const hourAgo = now().getTime() - 3_600_000;
      while (issued.length && issued[0] < hourAgo) issued.shift();
      if (issued.length >= 10) return problem('rate_limited');
      issued.push(now().getTime());
      const client = {
        client_id: newId(),
        client_code: newCode(),
        tailor_id: hit.tailor.user_id,
        display_name: null,
        height_mm: null,
        created_at: now().toISOString(),
        deletion_requested: false,
        source: 'directory',
      };
      db.clients.push(client);
      audit(db, null, 'code_issue', 'client', client.client_id, 'Code issued from the directory');
      return created({
        client_code: client.client_code,
        tailor_business_name: hit.tailor.business_name,
      });
    }),
    route('post', '/profiles', null, syncProfile),
    // D58: stored like a capture, with no capture; the server sets the method and the flags.
    route('post', '/profiles/manual', null, (context) => {
      const { values, ...rest } = context.body;
      if (!Array.isArray(values) || values.length !== 9) return problem('validation_failed');
      return syncProfile({
        ...context,
        body: { ...rest, ...enteredRows(values, 'check'), source: 'client_entry' },
      });
    }),
    route('post', '/deletion-requests', null, ({ body, request: incoming }) => {
      const client = clientByCode(body.client_code);
      const secret = incoming.headers.get('X-Client-Secret');
      const holds = client && db.profiles.some((p) => p.client_id === client.client_id);
      if (client && !db.clientSecrets[client.client_code]) {
        if (!holds && !client.display_name && client.height_mm == null)
          return created(
            { request_id: newId(), status: 'done', note: 'Nothing is held for this code.' },
            202,
          );
        // As on the server: passed to the tailor, and nothing changes (D45).
        const note = 'Your tailor has been told. Nothing changes until they act.';
        const waiting = db.deletionRequests.find(
          (r) =>
            r.client_id === client.client_id && r.status === 'received' && r.reason === body.reason,
        );
        const row = waiting ?? {
          request_id: newId(),
          client_id: client.client_id,
          reason: body.reason,
          received_at: new Date().toISOString(),
          status: 'received',
          completed_at: null,
          details_cleared: false,
        };
        if (!waiting) db.deletionRequests.push(row);
        client.deletion_requested = true;
        return created({ request_id: row.request_id, status: 'received', note }, 202);
      }
      if (!client || !secret || db.clientSecrets[client.client_code] !== secret)
        return problem('client_secret_refused');
      const onOrder = new Set(
        db.orders.filter((o) => o.client_id === client.client_id).map((o) => o.profile_id),
      );
      const round = roundOf(client);
      const leaving = db.profiles.filter(
        (p) =>
          p.client_id === client.client_id && rowRound(p) === round && !onOrder.has(p.profile_id),
      );
      leaving.forEach((p) => {
        db.deletedProfiles[p.profile_id] = client.client_id;
      });
      db.profiles = db.profiles.filter((p) => !leaving.includes(p));
      const retained = db.profiles.some((p) => p.client_id === client.client_id);
      const note = 'Copies leave the backups within 30 days.';
      if (body.reason === 'withdraw_consent') {
        const stamp = new Date().toISOString();
        const mine = db.consentRecords.filter((c) => c.client_id === client.client_id);
        for (const consent of mine) {
          const row = {
            consent_id: consent.consent_id ?? newId(),
            client_id: client.client_id,
            consent_version: consent.consent_version,
            given_at: consent.given_at,
            withdrawn_at: stamp,
          };
          consent.consent_id = row.consent_id;
          db.withdrawals = db.withdrawals.filter((w) => w.consent_id !== row.consent_id);
          db.withdrawals.push(row);
        }
      }
      const detailsCleared = Boolean(client.display_name) || client.height_mm != null;
      client.display_name = null;
      client.height_mm = null;
      client.deletion_requested = true;
      const request = {
        request_id: newId(),
        client_id: client.client_id,
        details_cleared: detailsCleared,
        reason: body.reason,
        received_at: new Date().toISOString(),
        status: retained ? 'partially_done' : 'done',
        completed_at: retained ? null : new Date().toISOString(),
      };
      db.deletionRequests.push(request);
      audit(db, null, 'deletion_request', 'client', client.client_id, 'Client asked for deletion');
      return created({ request_id: request.request_id, status: request.status, note }, 202);
    }),
    route('post', '/data-requests/access', null, ({ body, request }) => {
      const client = clientByCode(body.client_code);
      const secret = request.headers.get('X-Client-Secret');
      if (!client || !secret || db.clientSecrets[client.client_code] !== secret)
        return problem('client_secret_refused');
      const profiles = db.profiles.filter(
        (p) => p.client_id === client.client_id && rowRound(p) === roundOf(client),
      );
      audit(db, null, 'access_request', 'client', client.client_id, 'Client asked for a copy');
      return {
        client_code: client.client_code,
        profiles,
        consents: profiles.map((p) => p.consent),
        order_count: db.orders.filter((o) => o.client_id === client.client_id).length,
      };
    }),

    route('post', '/auth/register', null, ({ body }) => {
      if (db.users.some((u) => u.email === body.email)) return problem('validation_failed');
      const user = {
        user_id: newId(),
        email: body.email,
        role: 'tailor',
        status: 'pending',
        locale: body.locale,
        unit_pref: 'cm',
        business_name: body.business_name,
        phone: body.phone,
        area: body.area,
        created_at: new Date().toISOString(),
      };
      db.users.push(user);
      db.passwords[body.email] = body.password;
      audit(db, null, 'register', 'user', user.user_id, 'A tailor registered');
      return created({ status: 'pending' });
    }),
    route('post', '/auth/login', null, ({ body }) => {
      const user = db.users.find((u) => u.email === body.email);
      if (!user || db.passwords[body.email] !== body.password) {
        audit(db, null, 'login_failed', 'user', 'unknown', 'Wrong password');
        return problem('invalid_credentials');
      }
      if (user.status === 'pending') return problem('account_pending');
      if (user.status === 'disabled') return problem('account_disabled');
      if (user.status === 'rejected') return problem('account_rejected');
      audit(db, user, 'login', 'user', user.user_id, 'Signed in');
      return {
        access_token: `mock.${user.user_id}`,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        user: asUser(user),
      };
    }),
    route('post', '/auth/logout', all, ({ user }) => {
      audit(db, user, 'logout', 'user', user!.user_id, 'Signed out');
      return null;
    }),
    route('get', '/me', all, ({ user }) => asUser(user!)),
    route('patch', '/me', all, ({ user, body }) => {
      const {
        directory_listed: listed,
        directory_show_phone: showPhone,
        directory_specialties: specialties,
        directory_description: description,
        ...rest
      } = body;
      const touched = [listed, showPhone, specialties, description].some((v) => v !== undefined);
      if (touched) {
        if (user!.role !== 'tailor') return problem('validation_failed');
        let listing = listingOf(user!.user_id);
        if (!listing) {
          listing = {
            tailor_id: user!.user_id,
            listing_id: newId(),
            listed: false,
            show_phone: false,
            specialties: [],
            description: null,
          };
          db.listings.push(listing);
        }
        if (listed !== undefined) listing.listed = listed;
        if (showPhone !== undefined) listing.show_phone = showPhone;
        if (specialties !== undefined) listing.specialties = specialties;
        if (description !== undefined) listing.description = description.trim() || null;
      }
      Object.assign(user!, rest);
      audit(db, user, 'settings_change', 'user', user!.user_id, 'Changed settings');
      return asUser(user!);
    }),
    route('post', '/me/password', all, ({ user, body }) => {
      if (db.passwords[user!.email] !== body.current_password)
        return problem('invalid_credentials');
      db.passwords[user!.email] = body.new_password;
      audit(db, user, 'settings_change', 'user', user!.user_id, 'Changed password');
      return null;
    }),
    route('get', '/me/ease-presets', ['tailor'], ({ user }) => db.easePresets[user!.user_id] ?? []),
    route('put', '/me/ease-presets', ['tailor'], ({ user, body }) => {
      db.easePresets[user!.user_id] = body;
      audit(db, user, 'settings_change', 'ease_preset', user!.user_id, 'Changed ease presets');
      return body;
    }),

    route('get', '/me/directory-clients', ['tailor'], ({ user, url }) => {
      const rows = directoryClients(user!);
      return {
        ...page(
          url,
          rows
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .map((c) => ({
              client_id: c.client_id,
              client_code: c.client_code,
              created_at: c.created_at,
              has_profile: db.profiles.some((p) => p.client_id === c.client_id),
            })),
        ),
        unused_total: rows.filter(unusedClient).length,
      };
    }),
    route('post', '/me/directory-clients/remove-unused', ['tailor'], ({ user }) => {
      const rows = directoryClients(user!).filter(unusedClient);
      for (const client of rows) client.deleted_at = new Date().toISOString();
      if (rows.length) {
        audit(
          db,
          user,
          'deletion',
          'tailor',
          user!.user_id,
          `Removed unused codes: ${rows.length}`,
        );
      }
      return { removed: rows.length };
    }),
    route('get', '/clients', staff, ({ user, url }) => {
      const search = url.searchParams.get('search')?.toLowerCase() ?? '';
      const filter = url.searchParams.get('filter');
      const rows = clientsOf(user!)
        .filter((c) => !c.deleted_at)
        .map((client) => {
          const own = db.profiles
            .filter((p) => p.client_id === client.client_id && p.status !== 'superseded')
            .sort((a, b) => b.captured_at.localeCompare(a.captured_at));
          const latest = own.find((p) => p.status === 'final') ?? own[0];
          const counts = latest ? flagCounts(latest) : null;
          return {
            client_id: client.client_id,
            client_code: client.client_code,
            display_name: client.display_name,
            source: client.source,
            last_capture_at: latest?.captured_at ?? null,
            flag_counts: counts,
            open_orders: db.orders.filter(
              (o) => o.client_id === client.client_id && o.status !== 'collected',
            ).length,
            has_new: Boolean(latest) && !db.orders.some((o) => o.profile_id === latest.profile_id),
            has_conflict: db.conflicts.some(
              (c) => c.client_id === client.client_id && !c.resolved_at,
            ),
          };
        })
        .filter(
          (c) =>
            !search ||
            c.client_code.toLowerCase().includes(search) ||
            c.display_name?.toLowerCase().includes(search),
        )
        .filter((c) => {
          if (filter === 'has_new') return c.has_new;
          if (filter === 'has_flags')
            return Boolean(c.flag_counts && c.flag_counts.check + c.flag_counts.fail);
          if (filter === 'no_profiles') return !c.last_capture_at;
          return true;
        })
        .sort((a, b) => (b.last_capture_at ?? '').localeCompare(a.last_capture_at ?? ''));
      return page(url, rows);
    }),
    route('post', '/clients', ['tailor'], ({ user, body }) => {
      const code = `VT${String(1000 + db.clients.length).slice(-4)}`;
      const client = {
        client_id: newId(),
        client_code: code,
        tailor_id: user!.user_id,
        display_name: body.display_name ?? null,
        height_mm: body.height_mm ?? null,
        created_at: new Date().toISOString(),
        deletion_requested: false,
        source: 'tailor',
      };
      db.clients.push(client);
      audit(db, user, 'code_issue', 'client', client.client_id, 'Issued a client code');
      return created({
        client_id: client.client_id,
        client_code: code,
        deep_link: `/start?code=${code}`,
      });
    }),
    route('get', '/clients/:client_id', staff, ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      return ownsClient(user!, client) ? client : problem('forbidden');
    }),
    route('patch', '/clients/:client_id', staff, ({ user, params, body }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      Object.assign(client, body);
      audit(db, user, 'client_update', 'client', client.client_id, 'Changed client details');
      return client;
    }),
    route('delete', '/clients/:client_id', staff, ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      if (db.orders.some((o) => o.client_id === client.client_id && o.status !== 'collected')) {
        return problem('client_has_orders');
      }
      if (
        db.orders.some((o) => o.client_id === client.client_id) ||
        db.participants.some((p) => p.client_code === client.client_code)
      ) {
        return problem('client_records_retained');
      }
      client.deleted_at = new Date().toISOString();
      audit(db, user, 'deletion', 'client', client.client_id, 'Marked for deletion');
      return null;
    }),
    route('post', '/clients/:client_id/rotate-code', ['tailor'], ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      freeClaim(client);
      client.client_code = `RT${String(1000 + db.audit.length).slice(-4)}`;
      audit(db, user, 'code_rotate', 'client', client.client_id, 'Replaced a client code');
      return { client_code: client.client_code };
    }),
    route('get', '/clients/:client_id/profiles', staff, ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      return db.profiles
        .filter((p) => p.client_id === client.client_id)
        .sort((a, b) => b.captured_at.localeCompare(a.captured_at))
        .map((p) => ({
          profile_id: p.profile_id,
          version: p.version,
          captured_at: p.captured_at,
          status: p.status,
          source: p.source ?? 'capture',
          capture_mode: p.session?.capture_mode ?? null,
          claim_round: rowRound(p),
          flag_counts: flagCounts(p),
          server_check_count: p.server_checks.length,
        }));
    }),
    route('post', '/clients/:client_id/profiles/manual', ['tailor'], ({ user, params, body }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      if (
        body?.consent_confirmed !== true ||
        !Array.isArray(body.values) ||
        body.values.length !== 9
      )
        return problem('validation_failed');
      const replay = profileById(body.profile_id);
      if (replay)
        return replay.source === 'tailor_entry'
          ? created({ profile_id: replay.profile_id, version: replay.version, server_checks: [] })
          : problem('validation_failed', {
              errors: [{ field: 'profile_id', code: 'profile_id_reused' }],
            });
      if (db.withdrawals.some((w) => w.client_id === client.client_id && w.withdrawn_at))
        return problem('consent_missing');
      if (db.participants.some((p) => p.client_code === client.client_code))
        return problem('validation_failed', {
          errors: [{ field: 'client_code', code: 'study_not_allowed' }],
        });
      const mine = db.profiles.filter((p) => p.client_id === client.client_id);
      const version = Math.max(0, ...mine.map((p) => p.version)) + 1;
      const now = new Date().toISOString();
      const stature = body.values.find((v: Row) => v.site_code === 'stature')?.value_mm;
      const consent = {
        consent_version: db.settings.consent_version ?? '1.0',
        language: user!.locale ?? 'en',
        scope: ['measure', 'measurements_only'],
        given_at: now,
      };
      db.consentRecords.push({ client_id: client.client_id, ...consent });
      db.profileRounds[body.profile_id] = roundOf(client);
      db.profiles.push({
        profile_id: body.profile_id,
        client_id: client.client_id,
        client_code: client.client_code,
        version,
        captured_at: now,
        received_at: now,
        source: 'tailor_entry',
        covariates: {
          height_mm_entered: stature,
          sex: ['female', 'male'].includes(client.sex) ? client.sex : 'unspecified',
          clothing_fit: client.clothing_fit === 'loose' ? 'loose' : 'fitted',
          code_verified: true,
        },
        consent,
        ...enteredRows(body.values, 'pass'),
        server_checks: [],
      });
      audit(db, user, 'profile_ingest', 'profile', body.profile_id, 'Entered by hand');
      return created({ profile_id: body.profile_id, version, server_checks: [] });
    }),
    route('get', '/clients/:client_id/claim', ['tailor'], ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      return ownsClient(user!, client) ? claimView(client) : problem('forbidden');
    }),
    route('post', '/clients/:client_id/claim/free', ['tailor'], ({ user, params }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      freeClaim(client);
      audit(db, user, 'code_reset', 'client', client.client_id, 'Freed a client code');
      return claimView(client);
    }),
    route('post', '/clients/:client_id/claim/review', ['tailor'], ({ user, params, body }) => {
      const client = clientById(params.client_id);
      if (!client) return problem('not_found');
      if (!ownsClient(user!, client)) return problem('forbidden');
      const refuse = (field: string, code: string) =>
        problem('validation_failed', { errors: [{ field, code }] });
      if (db.clientSecrets[client.client_code]) return refuse('client_id', 'claim_not_freed');
      for (const id of body.supersede_profile_ids ?? []) {
        const row = profileById(id);
        if (!row || row.client_id !== client.client_id)
          return refuse('supersede_profile_ids', 'not_this_client');
        if (db.orders.some((o) => o.profile_id === id))
          return refuse('supersede_profile_ids', 'profile_on_order');
      }
      for (const id of body.supersede_profile_ids ?? []) profileById(id)!.status = 'superseded';
      db.withdrawals = db.withdrawals.filter(
        (w) => !(body.clear_consent_ids ?? []).includes(w.consent_id),
      );
      for (const id of body.close_request_ids ?? []) {
        const row = db.deletionRequests.find((r) => r.request_id === id);
        if (row?.status === 'received') row.status = 'rejected';
      }
      client.deletion_requested = db.deletionRequests.some(
        (r) => r.client_id === client.client_id && r.status !== 'rejected',
      );
      audit(db, user, 'claim_review', 'client', client.client_id, 'Reviewed a freed code');
      return claimView(client);
    }),
    route('get', '/profiles/:profile_id', staff, ({ user, params }) => {
      const profile = profileById(params.profile_id);
      if (!profile) return problem('not_found');
      if (!ownsClient(user!, clientById(profile.client_id)!)) return problem('forbidden');
      audit(db, user, 'profile_view', 'profile', profile.profile_id, 'Opened a profile');
      return profile;
    }),
    route('get', '/conflicts', ['tailor'], ({ user }) =>
      db.conflicts.filter(
        (c) => !c.resolved_at && clientById(c.client_id)?.tailor_id === user!.user_id,
      ),
    ),
    route('post', '/conflicts/:conflict_id/resolve', ['tailor'], ({ user, params, body }) => {
      const conflict = db.conflicts.find((c) => c.conflict_id === params.conflict_id);
      if (!conflict) return problem('not_found');
      if (clientById(conflict.client_id)?.tailor_id !== user!.user_id) return problem('forbidden');
      const server = profileById(conflict.server_profile.profile_id)!;
      const incoming = profileById(conflict.incoming_profile.profile_id)!;
      if (body.keep === 'newer') {
        const [newer, older] =
          incoming.captured_at > server.captured_at ? [incoming, server] : [server, incoming];
        newer.status = 'final';
        newer.version = Math.max(server.version, incoming.version) + 1;
        older.status = 'superseded';
      } else {
        incoming.status = 'superseded';
      }
      conflict.resolved_at = new Date().toISOString();
      conflict.resolution = body.keep;
      audit(db, user, 'conflict_resolve', 'conflict', conflict.conflict_id, `Kept ${body.keep}`);
      return conflict;
    }),

    route('get', '/orders', ['tailor'], ({ user, url }) => {
      const status = url.searchParams.get('status');
      const rows = db.orders
        .filter((o) => clientById(o.client_id)?.tailor_id === user!.user_id)
        .filter((o) => !status || o.status === status)
        .sort((a, b) => a.due_date.localeCompare(b.due_date))
        .map((o) => ({
          order_id: o.order_id,
          order_no: o.order_no,
          client_id: o.client_id,
          client_code: o.client_code,
          display_name: o.display_name,
          profile_version: o.profile_version,
          garment_type: o.garment_type,
          status: o.status,
          due_date: o.due_date,
          flagged_sites: o.items.filter((i: Row) => i.confidence_flag !== 'pass').length,
          has_conflict: db.conflicts.some((c) => c.client_id === o.client_id && !c.resolved_at),
        }));
      return page(url, rows);
    }),
    route('post', '/orders', ['tailor'], ({ user, body }) => {
      const client = clientById(body.client_id);
      const profile = profileById(body.profile_id);
      if (!client || !profile) return problem('not_found');
      if (client.tailor_id !== user!.user_id) return problem('forbidden');
      if (profile.status === 'conflict')
        return problem('validation_failed', {
          errors: [{ field: 'profile_id', code: 'profile_in_conflict' }],
        });
      if (body.due_date < db.today) return problem('due_date_past');
      const flags = Object.fromEntries(
        profile.measurements.map((m: Row) => [m.site_code, m.confidence_flag]),
      );
      const mine = db.orders.filter((o) => clientById(o.client_id)?.tailor_id === user!.user_id);
      const stamp = new Date().toISOString();
      const order = {
        order_id: newId(),
        order_no: `ORD-${String(mine.length + 1).padStart(4, '0')}`,
        client_id: client.client_id,
        client_code: client.client_code,
        display_name: client.display_name,
        profile_id: profile.profile_id,
        profile_version: profile.version,
        garment_type: body.garment_type,
        status: 'new',
        due_date: body.due_date,
        notes: body.notes ?? '',
        items: body.items.map((item: Row) => ({
          ...item,
          finished_mm: item.body_mm === null ? null : item.body_mm + item.ease_mm,
          confidence_flag: flags[item.site_code],
        })),
        created_at: stamp,
        updated_at: stamp,
        status_history: [{ status: 'new', at: stamp }],
      };
      db.orders.push(order);
      audit(db, user, 'order_create', 'order', order.order_id, `Created ${order.order_no}`);
      return created(order);
    }),
    route('get', '/orders/:order_id', ['tailor'], ({ user, params }) => {
      if (!db.orders.some((o) => o.order_id === params.order_id)) return problem('not_found');
      return orderOf(user!, params.order_id) ?? problem('forbidden');
    }),
    route('patch', '/orders/:order_id', ['tailor'], ({ user, params, body }) => {
      if (!db.orders.some((o) => o.order_id === params.order_id)) return problem('not_found');
      const order = orderOf(user!, params.order_id);
      if (!order) return problem('forbidden');
      const stamp = new Date().toISOString();
      if (body.status && body.status !== order.status) {
        order.status_history.push({ status: body.status, at: stamp });
        audit(
          db,
          user,
          'status_change',
          'order',
          order.order_id,
          `${order.order_no} moved to ${body.status}`,
        );
      }
      if (body.items) {
        const flags = Object.fromEntries(
          order.items.map((i: Row) => [i.site_code, i.confidence_flag]),
        );
        body.items = body.items.map((item: Row) => ({
          ...item,
          finished_mm: item.body_mm === null ? null : item.body_mm + item.ease_mm,
          confidence_flag: flags[item.site_code] ?? 'pass',
        }));
      }
      Object.assign(order, body, { updated_at: stamp });
      audit(db, user, 'order_update', 'order', order.order_id, `Changed ${order.order_no}`);
      return order;
    }),
    route('delete', '/orders/:order_id', ['tailor'], ({ user, params }) => {
      if (!db.orders.some((o) => o.order_id === params.order_id)) return problem('not_found');
      const order = orderOf(user!, params.order_id);
      if (!order) return problem('forbidden');
      if (STATUS_RANK.indexOf(order.status) > 0) return problem('validation_failed');
      db.orders.splice(db.orders.indexOf(order), 1);
      audit(db, user, 'order_delete', 'order', order.order_id, `Deleted ${order.order_no}`);
      return null;
    }),
    route('get', '/ease-suggestions', ['tailor'], ({ user, url }) => {
      const presets = db.easePresets[user!.user_id] ?? [];
      const garment = url.searchParams.get('garment_type');
      return presets
        .filter((p) => p.garment_type === garment)
        .map((p) => ({ site_code: p.site_code, ease_mm: p.ease_mm, source: 'preset', n: 0 }));
    }),
    route('post', '/orders/:order_id/sheets', ['tailor'], ({ user, params, body }) => {
      if (!db.orders.some((o) => o.order_id === params.order_id)) return problem('not_found');
      const order = orderOf(user!, params.order_id);
      if (!order) return problem('forbidden');
      const sheetId = newId();
      db.sheets.push({ sheet_id: sheetId, order_id: order.order_id });
      audit(db, user, 'export', 'sheet', sheetId, 'Generated a sheet');
      const expires = Math.floor(Date.now() / 1000) + 600;
      const sig = '0'.repeat(64);
      const profile = db.profiles.find((p) => p.profile_id === order.profile_id);
      const share = buildShareText({
        locale: user!.locale === 'sw' ? 'sw' : 'en',
        unit: user!.unit_pref === 'in' ? 'in' : 'cm',
        client_code: order.client_code,
        name: body.include_name ? (clientById(order.client_id)?.display_name ?? null) : null,
        profile_version: order.profile_version,
        captured_on: nairobiDay(profile?.captured_at ?? order.created_at),
        garment_type: order.garment_type,
        due_date: order.due_date,
        items: (order.items as Row[]).map((item) => ({
          site_code: item.site_code,
          body_mm: item.body_mm,
          flag: item.confidence_flag,
          pending_fitting: Boolean(item.pending_fitting),
        })),
      });
      return created({
        sheet_id: sheetId,
        png_url: `${BASE}/files/sheets/${sheetId}.png?exp=${expires}&sig=${sig}`,
        pdf_url: `${BASE}/files/sheets/${sheetId}.pdf?exp=${expires}&sig=${sig}`,
        share_text: share,
        generated_at: new Date().toISOString(),
      });
    }),
    route('get', '/files/sheets/:sheet_file', null, ({ params, url }) => {
      if (Number(url.searchParams.get('exp')) < Date.now() / 1000)
        return problem('sheet_link_invalid');
      const stem = params.sheet_file.split('.')[0];
      if (!db.sheets.some((s) => s.sheet_id === stem)) return problem('not_found');
      const pdf = params.sheet_file.endsWith('.pdf');
      // Stand-ins: the mock does not render. The real sheet comes from the API (M10).
      const bytes = pdf ? new TextEncoder().encode('%PDF-1.4\n%mock sheet\n%%EOF\n') : MOCK_PNG;
      return new HttpResponse(bytes, {
        headers: {
          'Content-Type': pdf ? 'application/pdf' : 'image/png',
          'Cache-Control': 'no-store',
        },
      });
    }),
    route('post', '/sheets/:sheet_id/shares', ['tailor'], ({ user, params, body }) => {
      if (!db.sheets.some((s) => s.sheet_id === params.sheet_id)) return problem('not_found');
      audit(db, user, 'share', 'sheet', params.sheet_id, `Shared by ${body.via}`);
      return null;
    }),

    route('get', '/audit', all, ({ user, url }) => {
      const action = url.searchParams.get('action');
      const rows = db.audit
        .filter((a) => user!.role === 'admin' || a.user_email === user!.email)
        .filter((a) => !action || a.action === action)
        .slice()
        .reverse();
      return page(url, rows);
    }),
    route('get', '/admin/audit.csv', ['admin'], ({ user }) => {
      audit(db, user, 'export', 'audit', 'audit.csv', 'Exported the audit log');
      const lines = db.audit.map((a) =>
        [a.occurred_at, a.user_email ?? '', a.action, a.entity_type, a.entity_id].join(','),
      );
      return csv(['occurred_at,user_email,action,entity_type,entity_id', ...lines].join('\n'));
    }),
    route('get', '/admin/accounts', ['admin'], ({ url }) => {
      const status = url.searchParams.get('status');
      return page(url, db.users.filter((u) => !status || u.status === status).map(toAccount));
    }),
    ...(
      [
        ['approve', 'active', 'approve'],
        ['reject', 'rejected', 'account_reject'],
        ['disable', 'disabled', 'account_disable'],
        ['enable', 'active', 'account_enable'],
      ] as const
    ).map(([verb, status, action]) =>
      route('post', `/admin/accounts/:user_id/${verb}`, ['admin'], ({ user, params }) => {
        const target = db.users.find((u) => u.user_id === params.user_id);
        if (!target) return problem('not_found');
        target.status = status;
        audit(db, user, action, 'user', target.user_id, `Account ${status}`);
        return toAccount(target);
      }),
    ),
    route('post', '/admin/measurers', ['admin'], ({ user, body }) => {
      const account = {
        user_id: newId(),
        email: body.email,
        role: 'measurer',
        status: 'active',
        locale: 'en',
        unit_pref: 'cm',
        measurer_code: body.measurer_code,
        trained_on: body.trained_on,
        created_at: new Date().toISOString(),
      };
      db.users.push(account);
      db.passwords[body.email] = body.password;
      audit(db, user, 'account_create', 'user', account.user_id, 'Added a measurer');
      return created(toAccount(account));
    }),
    route('get', '/admin/settings', ['admin'], () => db.settings),
    route('put', '/admin/settings', ['admin'], ({ user, body }) => {
      const { confirm_study_deletion: confirmed, ...changes } = body;
      if (
        changes.study_collection_end &&
        changes.study_collection_end !== db.settings.study_collection_end &&
        !confirmed
      )
        return problem('validation_failed', {
          errors: [{ field: 'confirm_study_deletion', code: 'required' }],
        });
      if (changes.approvals) {
        // As on the server: who confirmed, and when, come from the signed-in admin.
        const filled =
          changes.approvals.ierc_ref &&
          changes.approvals.nacosti_licence_no &&
          changes.approvals.dpia_submitted_on;
        changes.approvals = {
          ...changes.approvals,
          approvals_confirmed_by: filled ? user!.email : null,
          confirmed_at: filled ? new Date().toISOString() : null,
        };
      }
      Object.assign(db.settings, changes);
      if (body.approvals) {
        const required = [
          'ierc_ref',
          'nacosti_licence_no',
          'dpia_submitted_on',
          'approvals_confirmed_by',
          'confirmed_at',
        ];
        db.settings.approvals_missing = required.filter((k) => !db.settings.approvals[k]);
      }
      audit(db, user, 'settings_change', 'settings', 'admin', 'Changed admin settings');
      return db.settings;
    }),
    route('get', '/admin/deletion-requests', ['admin'], () =>
      db.deletionRequests.map(({ client_id, details_cleared: _cleared, ...row }) => ({
        ...row,
        client_code: db.clients.find((c) => c.client_id === client_id)?.client_code ?? null,
      })),
    ),
    // As on the server: every round's free profiles go, the typed details go, withdrawal is recorded.
    route('post', '/admin/deletion-requests/:request_id/honour', ['admin'], ({ user, params }) => {
      const request = db.deletionRequests.find((r) => r.request_id === params.request_id);
      if (!request) return problem('not_found');
      const client = db.clients.find((c) => c.client_id === request.client_id);
      if (!client || !['received', 'partially_done'].includes(request.status))
        return problem('forbidden');
      const onOrder = new Set(
        db.orders.filter((o) => o.client_id === client.client_id).map((o) => o.profile_id),
      );
      const leaving = db.profiles.filter(
        (p) => p.client_id === client.client_id && !onOrder.has(p.profile_id),
      );
      leaving.forEach((p) => {
        db.deletedProfiles[p.profile_id] = client.client_id;
      });
      db.profiles = db.profiles.filter((p) => !leaving.includes(p));
      if (request.reason === 'withdraw_consent') {
        const stamp = new Date().toISOString();
        for (const consent of db.consentRecords.filter((c) => c.client_id === client.client_id)) {
          consent.consent_id = consent.consent_id ?? newId();
          db.withdrawals = db.withdrawals.filter((w) => w.consent_id !== consent.consent_id);
          db.withdrawals.push({
            consent_id: consent.consent_id,
            client_id: client.client_id,
            consent_version: consent.consent_version,
            given_at: consent.given_at,
            withdrawn_at: stamp,
          });
        }
      }
      client.display_name = null;
      client.height_mm = null;
      const person = db.participants.find((p) => p.client_code === client.client_code);
      if (person && !person.withdrawn_at) person.withdrawn_at = new Date().toISOString();
      const retained = db.profiles.some((p) => p.client_id === client.client_id);
      request.status = retained ? 'partially_done' : 'done';
      request.completed_at = retained ? null : new Date().toISOString();
      audit(db, user, 'deletion', 'client', client.client_id, 'Carried out a deletion request');
      const { client_id: _client, details_cleared: _cleared, ...row } = request;
      return { ...row, client_code: client.client_code };
    }),
    route('get', '/admin/capture-stats', ['admin'], () => {
      const groups = new Map<string, (typeof db.profiles)[number]['session'][]>();
      for (const p of db.profiles) {
        if (!p.session) continue;
        const key = `${p.session.capture_mode}|${p.session.camera_facing}|${p.session.guidance_mode}`;
        groups.set(key, [...(groups.get(key) ?? []), p.session]);
      }
      const modes = [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, sessions]) => {
          const [capture_mode, camera_facing, guidance_mode] = key.split('|');
          const within = sessions.filter((x) => x.retake_count <= 2).length;
          return {
            capture_mode,
            camera_facing,
            guidance_mode,
            sessions: sessions.length,
            within_three_attempts: within,
            within_three_attempts_pct: Math.round((1000 * within) / sessions.length) / 10,
            mean_retake_count:
              Math.round(
                (100 * sessions.reduce((sum, x) => sum + x.retake_count, 0)) / sessions.length,
              ) / 100,
            level_unchecked: sessions.filter((x) => x.level_unchecked).length,
            capture_fallback: sessions.filter((x) => x.capture_fallback).length,
          };
        });
      return { sessions: db.profiles.length, modes };
    }),
    route('get', '/admin/rules', ['admin'], () =>
      db.rules.map((r) => ({
        rules_version: r.rules_version,
        status: r.status,
        checksum: r.checksum,
        parent: r.parent,
        frozen_at: r.frozen_at ?? null,
        created_at: r.created_at,
        is_current: r.rules_version === db.settings.current_rules_version,
      })),
    ),
    route('post', '/admin/rules', ['admin'], ({ user, body }) => {
      db.rules.push(body);
      audit(db, user, 'rules_register', 'rules', body.rules_version, 'Registered rules');
      return created({
        rules_version: body.rules_version,
        status: 'draft',
        checksum: body.checksum,
        parent: body.parent ?? null,
        frozen_at: null,
        created_at: body.created_at ?? new Date().toISOString(),
        is_current: false,
      });
    }),
    route('post', '/admin/rules/:version/freeze', ['admin'], ({ user, params }) => {
      const rules = db.rules.find((r) => r.rules_version === params.version);
      if (!rules) return problem('rules_version_unknown');
      rules.status = 'frozen';
      rules.frozen_at = new Date().toISOString();
      audit(db, user, 'rules_freeze', 'rules', params.version, 'Froze rules');
      return {
        rules_version: rules.rules_version,
        status: rules.status,
        checksum: rules.checksum,
        parent: rules.parent,
        frozen_at: rules.frozen_at,
        created_at: rules.created_at,
        is_current: rules.rules_version === db.settings.current_rules_version,
      };
    }),
    route('post', '/admin/rederive', ['admin'], ({ user, url }) => {
      const version = url.searchParams.get('rules_version')!;
      const cohort = url.searchParams.get('cohort')!;
      const rules = db.rules.find((r) => r.rules_version === version);
      if (!rules) return problem('rules_version_unknown');
      if (rules.status !== 'frozen') return problem('rules_not_frozen');
      audit(db, user, 'rederive', 'rules', version, `Re-derived ${cohort}`);
      return {
        rules_version: version,
        cohort,
        profiles_processed: db.participants.filter((p) => p.cohort === cohort).length,
      };
    }),
    route('get', '/admin/study/reference-readings', ['admin'], ({ url }) => {
      const code = url.searchParams.get('participant_code')!;
      if (!participant(code)) return problem('not_found');
      return db.readings.filter((r) => r.participant_code === code);
    }),
    route(
      'post',
      '/admin/study/reference-readings/:ref_id/corrections',
      ['admin'],
      ({ user, params, body }) => {
        const reading = db.readings.find((r) => r.ref_id === params.ref_id);
        if (!reading) return problem('not_found');
        reading.correction = {
          value_mm: body.value_mm,
          reason: body.reason,
          corrected_at: new Date().toISOString(),
        };
        audit(db, user, 'reference_correction', 'reference', reading.ref_id, 'Corrected a reading');
        return created(reading);
      },
    ),

    // As on the server: the list stays readable when study mode is off; writes need it on.
    route('get', '/study/participants', ['admin'], () =>
      db.participants.map(({ withdrawn_at: _w, ...p }) => ({
        ...p,
        withdrawn: withdrawnParticipant(p),
      })),
    ),
    route('post', '/study/participants', ['admin'], ({ user, body }) => {
      if (!db.settings.study_mode) return problem('study_mode_off');
      if (participant(body.participant_code))
        return problem('validation_failed', {
          errors: [{ field: 'participant_code', code: 'taken' }],
        });
      // As on the server: a new code of the admin's own, holding only the participant's sex.
      const client = {
        client_id: newId(),
        client_code: newCode(),
        tailor_id: user!.user_id,
        display_name: null,
        height_mm: null,
        created_at: new Date().toISOString(),
        deletion_requested: false,
      };
      db.clients.push(client);
      const row = {
        participant_id: newId(),
        participant_code: body.participant_code,
        client_code: client.client_code,
        sex: body.sex,
        age_band: body.age_band,
        venue: body.venue,
        cohort: 'pilot',
        enrolled_at: new Date().toISOString(),
        sets_captured: 0,
        readings_entered: 0,
        withdrawn: false,
      };
      db.participants.push(row);
      audit(
        db,
        user,
        'participant_create',
        'participant',
        row.participant_id,
        'Enrolled a participant',
      );
      return created(row);
    }),
    route('patch', '/study/participants/:participant_id', ['admin'], ({ user, params, body }) => {
      const row = db.participants.find((p) => p.participant_id === params.participant_id);
      if (!row) return problem('not_found');
      if (body.cohort && body.cohort !== row.cohort && row.readings_entered > 0)
        return problem('cohort_locked');
      Object.assign(row, body);
      audit(
        db,
        user,
        'participant_update',
        'participant',
        row.participant_id,
        'Changed a participant',
      );
      return row;
    }),
    route('post', '/study/participants/:participant_id/withdraw', ['admin'], ({ user, params }) => {
      const row = db.participants.find((p) => p.participant_id === params.participant_id);
      if (!row) return problem('not_found');
      if (!row.withdrawn_at) {
        row.withdrawn_at = new Date().toISOString();
        audit(
          db,
          user,
          'participant_update',
          'participant',
          row.participant_id,
          'Withdrew a participant',
        );
      }
      const { withdrawn_at: _w, ...shown } = row;
      return { ...shown, withdrawn: true };
    }),
    route('post', '/study/reference-readings', ['measurer'], ({ user, body }) => {
      if (!db.settings.study_mode) return problem('study_mode_off');
      const row = participant(body.participant_code);
      if (!row) return problem('not_found');
      // D44 default: a participant who withdrew gets no new readings.
      if (withdrawnParticipant(row)) return problem('consent_missing');
      const taken = db.readings.some(
        (r) =>
          r.participant_code === body.participant_code &&
          r.measurer_code === user!.measurer_code &&
          r.reading_no === body.reading_no,
      );
      if (taken) return problem('reading_locked');
      const outOfOrder =
        body.reading_no === 2 &&
        !db.readings.some(
          (r) =>
            r.participant_code === body.participant_code &&
            r.measurer_code === user!.measurer_code &&
            r.reading_no === 1,
        );
      for (const [site, value] of Object.entries(body.values)) {
        db.readings.push({
          ref_id: newId(),
          participant_code: body.participant_code,
          measurer_code: user!.measurer_code,
          reading_no: body.reading_no,
          site_code: site,
          value_mm: value,
          taken_at: body.taken_at,
          out_of_order: outOfOrder,
          correction: null,
        });
      }
      row.readings_entered += 1;
      audit(db, user, 'reference_entry', 'participant', row.participant_id, 'Saved tape readings');
      return created({
        participant_code: body.participant_code,
        reading_no: body.reading_no,
        measurer_code: user!.measurer_code,
        out_of_order: outOfOrder,
      });
    }),
    route('get', '/study/reference-readings/mine', ['measurer'], ({ user, url }) => {
      const code = url.searchParams.get('participant_code');
      return db.readings
        .filter((r) => r.participant_code === code && r.measurer_code === user!.measurer_code)
        .map((r) => ({
          participant_code: r.participant_code,
          reading_no: r.reading_no,
          site_code: r.site_code,
          value_mm: r.value_mm,
          taken_at: r.taken_at,
        }));
    }),
    // The server's columns exactly (backend-spec 12.1); the mock holds no capture sets, so no rows.
    route('get', '/study/export/captures.csv', ['admin'], ({ user }) => {
      audit(db, user, 'export', 'study', 'captures.csv', 'Exported captures');
      return csv(`${exportColumns.captures.join(',')}\n`);
    }),
    route('get', '/study/export/reference.csv', ['admin'], ({ user }) => {
      audit(db, user, 'export', 'study', 'reference.csv', 'Exported tape readings');
      const kept = db.readings.filter((r) => {
        const person = participant(r.participant_code);
        return person && !withdrawnParticipant(person);
      });
      const lines = kept.map((r) => {
        const person = participant(r.participant_code)!;
        const mm = r.correction?.value_mm ?? r.value_mm;
        return [
          r.participant_code,
          person.cohort,
          r.site_code,
          r.measurer_code,
          r.reading_no,
          (mm / 10).toFixed(1),
          r.taken_at,
        ].join(',');
      });
      return csv([exportColumns.reference.join(','), ...lines].join('\n') + '\n');
    }),
  ];
}
