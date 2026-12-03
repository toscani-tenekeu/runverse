// Realistic fake data: values picked from a column's name first (email, phone, price…), then its type.
import { faker } from '@faker-js/faker';
import { fail } from './errors.js';
import { columns, ident, placeholder, tableRef, type Column } from './sql-ops.js';
import type { Session } from './sql-session.js';

export const MAX_MOCK = 10_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** "2024-03-05 14:07:09" — accepted by MariaDB, PostgreSQL and SQLite alike. */
const sqlDateTime = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
const sqlDate = (d: Date) => sqlDateTime(d).slice(0, 10);

type Gen = (i: number) => unknown;

/** A generator chosen from the field name alone (also used for MongoDB documents). */
export function byName(rawName: string): Gen | null {
  const n = rawName.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const has = (...words: string[]) => words.some(w => new RegExp(`(^|_)${w}($|_)`).test(n) || n === w);
  const ends = (...words: string[]) => words.some(w => n.endsWith(w));
  if (has('email', 'mail', 'email_address')) return i => faker.internet.email({ provider: 'example.com' }).replace('@', `.${i}@`).toLowerCase();
  if (has('first_name', 'firstname', 'given_name', 'fname')) return () => faker.person.firstName();
  if (has('last_name', 'lastname', 'surname', 'family_name', 'lname')) return () => faker.person.lastName();
  if (has('username', 'user_name', 'login', 'handle', 'nickname')) return i => `${faker.internet.username().toLowerCase().replace(/[^a-z0-9_]/g, '')}${i}`;
  if (has('full_name', 'fullname', 'name', 'customer_name', 'author', 'contact_name', 'display_name')) return () => faker.person.fullName();
  if (has('phone', 'mobile', 'tel', 'telephone', 'phone_number', 'cell')) return () => faker.phone.number({ style: 'international' });
  if (has('address', 'street', 'address_line', 'address1', 'street_address')) return () => faker.location.streetAddress();
  if (has('city', 'town')) return () => faker.location.city();
  if (has('country_code')) return () => faker.location.countryCode();
  if (has('country')) return () => faker.location.country();
  if (has('state', 'province', 'region')) return () => faker.location.state();
  if (has('zip', 'zipcode', 'postal_code', 'postcode', 'zip_code')) return () => faker.location.zipCode();
  if (has('lat', 'latitude')) return () => faker.location.latitude();
  if (has('lng', 'lon', 'longitude')) return () => faker.location.longitude();
  if (has('company', 'company_name', 'organization', 'organisation', 'employer')) return () => faker.company.name();
  if (has('job', 'job_title', 'position', 'occupation', 'role')) return () => faker.person.jobTitle();
  if (has('product', 'product_name', 'item', 'item_name')) return () => faker.commerce.productName();
  if (has('category', 'department', 'genre')) return () => faker.commerce.department();
  if (has('sku', 'barcode', 'code', 'reference', 'ref')) return i => `${faker.string.alpha({ length: 3, casing: 'upper' })}-${String(10000 + i)}`;
  if (has('url', 'website', 'link', 'homepage', 'site')) return () => faker.internet.url();
  if (has('avatar', 'image', 'photo', 'picture', 'thumbnail', 'image_url', 'avatar_url', 'cover')) return () => faker.image.url({ width: 640, height: 480 });
  if (has('slug')) return i => `${faker.lorem.slug(3)}-${i}`;
  if (has('title', 'headline', 'subject')) return () => faker.lorem.sentence({ min: 3, max: 7 }).replace(/\.$/, '');
  if (has('description', 'body', 'content', 'bio', 'about', 'summary', 'text', 'comment', 'notes', 'note', 'message', 'excerpt')) return () => faker.lorem.paragraph();
  if (has('price', 'amount', 'total', 'cost', 'subtotal', 'balance', 'fee', 'salary', 'revenue')) return () => Number(faker.commerce.price({ min: 1, max: 999 }));
  if (has('quantity', 'qty', 'stock', 'count', 'inventory', 'units')) return () => faker.number.int({ min: 0, max: 100 });
  if (has('age')) return () => faker.number.int({ min: 18, max: 80 });
  if (has('rating', 'stars', 'score')) return () => faker.number.int({ min: 1, max: 5 });
  if (has('birthday', 'birthdate', 'birth_date', 'dob', 'date_of_birth')) return () => sqlDate(faker.date.birthdate());
  if (has('password', 'password_hash', 'pass', 'passwd')) return () => `$2y$10$${faker.string.alphanumeric(53)}`;
  if (has('remember_token', 'token', 'api_key', 'secret')) return () => faker.string.alphanumeric(40);
  if (has('color', 'colour')) return () => faker.color.human();
  if (has('currency', 'currency_code')) return () => faker.finance.currencyCode();
  if (has('ip', 'ip_address')) return () => faker.internet.ipv4();
  if (has('mac', 'mac_address')) return () => faker.internet.mac();
  if (has('user_agent')) return () => faker.internet.userAgent();
  if (has('gender', 'sex')) return () => faker.person.sex();
  if (has('status', 'state_name')) return () => faker.helpers.arrayElement(['active', 'pending', 'inactive']);
  if (has('uuid', 'guid')) return () => faker.string.uuid();
  if (has('iban')) return () => faker.finance.iban();
  if (has('language', 'locale', 'lang')) return () => faker.helpers.arrayElement(['en', 'fr', 'es', 'de', 'pt']);
  if (has('timezone', 'time_zone', 'tz')) return () => faker.location.timeZone();
  if (n.startsWith('is_') || n.startsWith('has_') || has('active', 'enabled', 'published', 'verified', 'visible', 'paid')) return () => faker.datatype.boolean();
  if (ends('_at', '_on', '_date', '_time') || has('date', 'created', 'updated', 'timestamp', 'deleted')) return () => sqlDateTime(faker.date.recent({ days: 365 }));
  return null;
}

const INT_RANGE: Record<string, [number, number]> = {
  tinyint: [0, 127], smallint: [0, 32000], int2: [0, 32000], mediumint: [0, 8_000_000],
};

/** A generator for an SQL column, or null when the database fills it in. */
function forColumn(c: Column): Gen | null {
  const t = c.dataType;
  const full = c.type.toLowerCase();
  if (c.auto) return null;
  if (c.enumValues?.length) return () => faker.helpers.arrayElement(c.enumValues!);
  // Booleans are often tinyint(1) in MariaDB.
  if (t === 'bool' || t === 'boolean' || full === 'tinyint(1)') return () => (faker.datatype.boolean() ? 1 : 0);
  const named = byName(c.name);
  const isText = /char|text|clob|string|citext|name/.test(t);
  const isNum = /int|serial|numeric|decimal|real|double|float|money|number/.test(t);
  const isDate = /date|time|year/.test(t);
  if (named && (isText || !isNum && !isDate)) {
    return c.maxLength ? i => { const v = named(i); return typeof v === 'string' ? v.slice(0, c.maxLength!) : v; } : named;
  }
  if (named && isNum) {
    const sample = named(0);
    if (typeof sample === 'number') return named;
  }
  if (named && isDate && t !== 'year') {
    const sample = named(0);
    if (typeof sample === 'string' && /^\d{4}-\d\d-\d\d/.test(sample)) return t === 'date' ? i => String(named(i)).slice(0, 10) : named;
  }
  if (t === 'uuid') return () => faker.string.uuid();
  if (t === 'year') return () => faker.number.int({ min: 1990, max: 2026 });
  if (t === 'date') return () => sqlDate(faker.date.past({ years: 3 }));
  if (t === 'time' || t.startsWith('time ') || t === 'timetz') return () => sqlDateTime(faker.date.recent()).slice(11);
  if (isDate) return () => sqlDateTime(faker.date.past({ years: 2 }));
  if (/^(json|jsonb)$/.test(t)) return () => JSON.stringify({ tags: faker.helpers.arrayElements(['new', 'sale', 'popular', 'eco', 'limited'], 2), score: faker.number.int(100) });
  if (/int|serial/.test(t)) {
    const [min, max] = INT_RANGE[t] ?? [0, 100_000];
    return () => faker.number.int({ min, max });
  }
  if (/numeric|decimal|money/.test(t)) {
    const m = /\((\d+)\s*,\s*(\d+)\)/.exec(full);
    const p = m ? Number(m[1]) : 10, s = m ? Number(m[2]) : 2;
    const max = Math.min(10 ** (p - s) - 1, 100_000);
    return () => faker.number.float({ min: 0, max, fractionDigits: s });
  }
  if (/real|double|float/.test(t)) return () => faker.number.float({ min: 0, max: 1000, fractionDigits: 3 });
  if (t === 'inet' || t === 'cidr') return () => faker.internet.ipv4();
  if (/blob|bytea|binary|varbinary/.test(t)) return c.nullable ? () => null : () => `\\x${faker.string.hexadecimal({ length: 16, prefix: '' })}`;
  if (/text|clob/.test(t)) return () => faker.lorem.paragraph();
  if (/char|string|citext/.test(t) || !t) {
    const max = c.maxLength ?? 255;
    if (max <= 3) return () => faker.string.alpha({ length: max, casing: 'upper' });
    return () => faker.lorem.words({ min: 1, max: 4 }).slice(0, max);
  }
  return c.nullable ? () => null : () => faker.lorem.word();
}

/** Inserts `count` fake rows into a table; foreign keys pick existing rows of the referenced table. */
export async function mockRows(s: Session, db: string, table: string, count: number) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_MOCK) fail(`Pick between 1 and ${MAX_MOCK} rows.`);
  const cols = await columns(s, db, table);
  const gens: { col: Column; gen: Gen }[] = [];
  for (const c of cols) {
    if (c.fk) {
      const ref = await s.run(`SELECT ${ident(s.dialect, c.fk.column)} FROM ${tableRef(s.dialect, c.fk.table)} LIMIT 1000`, [], 1000);
      const ids = ref.rows.map(r => r[0]);
      if (!ids.length) {
        if (c.nullable) { gens.push({ col: c, gen: () => null }); continue; }
        fail(`${table}.${c.name} points to ${c.fk.table}, which is empty. Add rows to ${c.fk.table} first.`);
      }
      gens.push({ col: c, gen: () => faker.helpers.arrayElement(ids) });
      continue;
    }
    const g = forColumn(c);
    if (g) gens.push({ col: c, gen: g });
    else if (!c.auto && !c.nullable && c.default === null) fail(`Can't invent values for ${c.name} (${c.type}).`);
  }
  if (!gens.length) fail(`${table} has no columns to fill.`);
  // Unique columns get a suffix when the generator repeats itself.
  const seen = new Map<string, Set<string>>(gens.filter(g => g.col.unique || g.col.primary).map(g => [g.col.name, new Set<string>()]));
  const start = Date.now() % 100000;
  const value = (g: { col: Column; gen: Gen }, i: number) => {
    let v = g.gen(start + i);
    const set = seen.get(g.col.name);
    if (set && v !== null) {
      let tries = 0;
      while (set.has(String(v)) && tries++ < 20) v = g.gen(start + i + tries * 7919);
      if (set.has(String(v)) && typeof v === 'string') v = `${v}-${i}`.slice(-(g.col.maxLength ?? 255));
      set.add(String(v));
    }
    return v;
  };
  const names = gens.map(g => ident(s.dialect, g.col.name)).join(', ');
  const t = tableRef(s.dialect, table);
  const batch = Math.max(1, Math.min(200, Math.floor(30000 / gens.length)));
  await s.run(s.dialect === 'mysql' ? 'START TRANSACTION' : 'BEGIN');
  try {
    for (let i = 0; i < count; i += batch) {
      const n = Math.min(batch, count - i);
      const params: unknown[] = [];
      const values: string[] = [];
      for (let k = 0; k < n; k++) {
        values.push(`(${gens.map(g => { params.push(value(g, i + k)); return placeholder(s.dialect, params.length); }).join(', ')})`);
      }
      await s.run(`INSERT INTO ${t} (${names}) VALUES ${values.join(', ')}`, params);
    }
    await s.run('COMMIT');
  } catch (err) {
    await s.run('ROLLBACK').catch(() => {});
    throw err;
  }
  return { inserted: count, columns: gens.map(g => g.col.name) };
}

// ---- documents (MongoDB) ----
/** A fake document shaped like the sample (field names and value kinds), or a person when there is none. */
export function mockDocument(sample: Record<string, unknown> | null, i: number): Record<string, unknown> {
  if (!sample) {
    return {
      name: faker.person.fullName(), email: (byName('email')!(i) as string), phone: faker.phone.number({ style: 'international' }),
      address: { street: faker.location.streetAddress(), city: faker.location.city(), country: faker.location.country() },
      tags: faker.helpers.arrayElements(['new', 'vip', 'beta', 'newsletter'], { min: 0, max: 3 }),
      active: faker.datatype.boolean(), createdAt: faker.date.recent({ days: 365 }),
    };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sample)) {
    if (k === '_id') continue;
    out[k] = mockLike(k, v, i);
  }
  return out;
}

function mockLike(key: string, v: unknown, i: number): unknown {
  const named = byName(key);
  if (v instanceof Date) return faker.date.recent({ days: 365 });
  if (typeof v === 'number') return named && typeof named(i) === 'number' ? named(i) : Number.isInteger(v) ? faker.number.int({ min: 0, max: Math.max(100, v * 2) }) : faker.number.float({ min: 0, max: Math.max(100, v * 2), fractionDigits: 2 });
  if (typeof v === 'boolean') return faker.datatype.boolean();
  if (typeof v === 'string') {
    if (named) { const x = named(i); return typeof x === 'string' ? x : String(x); }
    if (/^\d{4}-\d\d-\d\d/.test(v)) return faker.date.recent({ days: 365 }).toISOString();
    return v.length > 60 ? faker.lorem.paragraph() : faker.lorem.words({ min: 1, max: 3 });
  }
  if (Array.isArray(v)) {
    const first = v[0];
    return Array.from({ length: faker.number.int({ min: 0, max: Math.max(3, v.length) }) }, (_, k) => (first === undefined ? faker.lorem.word() : mockLike(key, first, i + k)));
  }
  if (v && typeof v === 'object' && !('_bsontype' in (v as object))) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mockLike(k, x, i)]));
  }
  return v;
}

export { faker, sqlDateTime };
