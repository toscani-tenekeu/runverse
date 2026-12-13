//! Fake rows and documents for a table or collection (port of `api/src/db/mock.ts`), with the `fake`
//! crate: values picked from a column's name first (email, phone, price…), then its type.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use mongodb::bson::{self, Bson, Document};
use chrono::{DateTime, Utc};
use fake::Fake;
use fake::faker::address::en::{BuildingNumber, CityName, CountryCode, CountryName, StateName, StreetName, TimeZone, ZipCode};
use fake::faker::company::en::CompanyName;
use fake::faker::currency::en::CurrencyCode;
use fake::faker::internet::en::{DomainSuffix, UserAgent, Username};
use fake::faker::job::en::Title as JobTitle;
use fake::faker::lorem::en::{Word, Words};
use fake::faker::name::en::{FirstName, LastName};
use rand::seq::{IndexedRandom, SliceRandom};
use regex::Regex;
use serde_json::{Value, json};

use super::errors::fail;
use super::sql_ops::{Column, columns, ident, placeholder, table_ref};
use super::sql_session::{Dialect, MAX_ROWS, Session, exec, value_text};

pub const MAX_MOCK: usize = 10_000;

/// A generator picked from a column name ("email", "first_name", …) or type: the value for row `i`.
pub struct Gen(Box<dyn Fn(i64) -> Value + Send + Sync>);

impl Gen {
    fn new(f: impl Fn(i64) -> Value + Send + Sync + 'static) -> Gen {
        Gen(Box::new(f))
    }
    pub fn call(&self, i: i64) -> Value {
        (self.0)(i)
    }
}

// ---- small fakers (what faker.js had and the `fake` crate lacks) ----

pub(super) fn int(min: i64, max: i64) -> i64 {
    if max <= min { min } else { rand::random_range(min..=max) }
}

pub(super) fn boolean() -> bool {
    rand::random_bool(0.5)
}

pub(super) fn pick<T: Clone>(list: &[T]) -> T {
    list.choose(&mut rand::rng()).cloned().expect("non-empty list")
}

/// `faker.helpers.arrayElements(list, n)`: `n` distinct elements in random order.
pub(super) fn pick_n<T: Clone>(list: &[T], n: usize) -> Vec<T> {
    let mut v = list.to_vec();
    v.shuffle(&mut rand::rng());
    v.truncate(n);
    v
}

/// `faker.number.float({ min, max, fractionDigits })`.
pub(super) fn float(min: f64, max: f64, digits: u32) -> f64 {
    let scale = 10f64.powi(digits as i32);
    let (lo, hi) = ((min * scale).ceil() as i64, (max * scale).floor() as i64);
    int(lo, hi.max(lo)) as f64 / scale
}

pub(super) fn json_num(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9e15 { json!(f as i64) } else { json!(f) }
}

const ALPHA_UPPER: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

fn chars_from(set: &[u8], len: usize) -> String {
    (0..len).map(|_| set[rand::random_range(0..set.len())] as char).collect()
}

fn hex(len: usize) -> String {
    chars_from(b"0123456789abcdef", len)
}

fn uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().collect::<String>() + c.as_str())
}

pub(super) fn words(min: usize, max: usize) -> String {
    Words(min..max + 1).fake::<Vec<String>>().join(" ")
}

/// `faker.lorem.sentence()`: capitalised, ending with a period.
pub(super) fn sentence(min: usize, max: usize) -> String {
    capitalize(&words(min, max)) + "."
}

/// `faker.lorem.paragraph()`: three sentences.
pub(super) fn paragraph() -> String {
    (0..3).map(|_| sentence(3, 10)).collect::<Vec<_>>().join(" ")
}

pub(super) fn full_name() -> String {
    format!("{} {}", FirstName().fake::<String>(), LastName().fake::<String>())
}

/// `faker.internet.email({ provider: 'example.com' })`.
fn email() -> String {
    let (first, last): (String, String) = (FirstName().fake(), LastName().fake());
    let local = match int(0, 2) {
        0 => format!("{first}.{last}"),
        1 => format!("{first}_{last}{}", int(1, 99)),
        _ => format!("{first}{}", int(1, 999)),
    };
    format!("{}@example.com", local.replace([' ', '\''], ""))
}

/// `faker.phone.number({ style: 'international' })`: E.164.
pub(super) fn phone() -> String {
    format!("+1{}{}", int(201, 989), int(2_000_000, 9_999_999))
}

pub(super) fn street_address() -> String {
    format!("{} {}", BuildingNumber().fake::<String>(), StreetName().fake::<String>())
}

fn url() -> String {
    format!("https://{}.{}", Word().fake::<String>().to_lowercase(), DomainSuffix().fake::<String>())
}

/// `faker.commerce.productName()`.
pub(super) fn product_name() -> String {
    format!("{} {} {}", pick(PRODUCT_ADJECTIVES), pick(PRODUCT_MATERIALS), pick(PRODUCTS))
}

/// `faker.commerce.department()`.
pub(super) fn department() -> String {
    pick(DEPARTMENTS).to_string()
}

const PRODUCT_ADJECTIVES: &[&str] =
    &["Small", "Ergonomic", "Rustic", "Intelligent", "Gorgeous", "Incredible", "Fantastic", "Practical", "Sleek", "Awesome", "Generic", "Handcrafted", "Handmade", "Licensed", "Refined", "Unbranded", "Tasty", "Elegant", "Modern", "Recycled"];
const PRODUCT_MATERIALS: &[&str] = &["Steel", "Bronze", "Wooden", "Concrete", "Plastic", "Cotton", "Granite", "Rubber", "Metal", "Soft", "Fresh", "Frozen", "Silk", "Marble", "Bamboo"];
const PRODUCTS: &[&str] = &[
    "Chair", "Car", "Computer", "Keyboard", "Mouse", "Bike", "Ball", "Gloves", "Pants", "Shirt", "Table", "Shoes", "Hat", "Towels", "Soap", "Tuna", "Chicken", "Fish", "Cheese",
    "Bacon", "Pizza", "Salad", "Sausages", "Chips",
];
const DEPARTMENTS: &[&str] = &[
    "Books", "Movies", "Music", "Games", "Electronics", "Computers", "Home", "Garden", "Tools", "Grocery", "Health", "Beauty", "Toys", "Kids", "Baby", "Clothing", "Shoes", "Jewelery",
    "Sports", "Outdoors", "Automotive", "Industrial",
];
const COLORS: &[&str] = &[
    "red", "green", "blue", "yellow", "purple", "mint green", "teal", "white", "black", "orange", "pink", "grey", "maroon", "violet", "turquoise", "tan", "sky blue", "salmon", "plum",
    "orchid", "olive", "magenta", "lime", "ivory", "indigo", "gold", "fuchsia", "cyan", "azure", "lavender", "silver",
];

/// `faker.finance.iban()`: a valid checksum.
fn iban() -> String {
    let bank = chars_from(ALPHA_UPPER, 4);
    let account: String = (0..14).map(|_| char::from(b'0' + rand::random_range(0..10u8))).collect();
    let digits: String = format!("{bank}{account}GB00").chars().map(|c| if c.is_ascii_digit() { c.to_string() } else { (c as u32 - 'A' as u32 + 10).to_string() }).collect();
    let rem = digits.bytes().fold(0u32, |r, b| (r * 10 + (b - b'0') as u32) % 97);
    format!("GB{:02}{bank}{account}", 98 - rem)
}

const DAY_MS: i64 = 86_400_000;

fn now_ms() -> i64 {
    crate::config::now_ms()
}

/// `faker.date.recent({ days })`, in ms since the epoch.
pub(super) fn recent(days: i64) -> i64 {
    let now = now_ms();
    int(now - days * DAY_MS, now)
}

/// `faker.date.past({ years })`.
pub(super) fn past(years: i64) -> i64 {
    recent(years * 365)
}

/// `faker.date.birthdate()`: someone 18 to 80 years old.
fn birthdate() -> i64 {
    let now = now_ms();
    int(now - 81 * 365 * DAY_MS, now - 18 * 365 * DAY_MS)
}

/// `YYYY-MM-DD HH:MM:SS` (UTC), accepted by MariaDB, PostgreSQL and SQLite alike.
pub fn sql_date_time(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().format("%Y-%m-%d %H:%M:%S").to_string()
}

fn sql_date(ms: i64) -> String {
    sql_date_time(ms)[..10].to_string()
}

fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// The first `n` UTF-16 units of `s` (`s.slice(0, n)`).
fn utf16_head(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    if u.len() <= n { s.to_string() } else { String::from_utf16_lossy(&u[..n]) }
}

/// The last `n` UTF-16 units of `s` (`s.slice(-n)`; `slice(-0)` is the whole string).
fn utf16_tail(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    if n == 0 || u.len() <= n { s.to_string() } else { String::from_utf16_lossy(&u[u.len() - n..]) }
}

// ---- by name ----

/// A generator chosen from the field name alone (also used for MongoDB documents).
pub fn by_name(raw_name: &str) -> Option<Gen> {
    static NON_ALNUM: LazyLock<Regex> = LazyLock::new(|| Regex::new("[^a-z0-9]").expect("regex"));
    let n = NON_ALNUM.replace_all(&raw_name.to_lowercase(), "_").into_owned();
    let has = |list: &[&str]| {
        list.iter().any(|w| {
            n == *w
                || n.match_indices(w).any(|(at, _)| {
                    let before = at == 0 || n.as_bytes()[at - 1] == b'_';
                    let end = at + w.len();
                    before && (end == n.len() || n.as_bytes()[end] == b'_')
                })
        })
    };
    let ends = |list: &[&str]| list.iter().any(|w| n.ends_with(w));
    let s = |f: fn() -> String| Some(Gen::new(move |_| json!(f())));
    if has(&["email", "mail", "email_address"]) {
        return Some(Gen::new(|i| json!(email().replacen('@', &format!(".{i}@"), 1).to_lowercase())));
    }
    if has(&["first_name", "firstname", "given_name", "fname"]) {
        return s(|| FirstName().fake());
    }
    if has(&["last_name", "lastname", "surname", "family_name", "lname"]) {
        return s(|| LastName().fake());
    }
    if has(&["username", "user_name", "login", "handle", "nickname"]) {
        return Some(Gen::new(|i| {
            let u: String = Username().fake::<String>().to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_').collect();
            json!(format!("{u}{i}"))
        }));
    }
    if has(&["full_name", "fullname", "name", "customer_name", "author", "contact_name", "display_name"]) {
        return s(full_name);
    }
    if has(&["phone", "mobile", "tel", "telephone", "phone_number", "cell"]) {
        return s(phone);
    }
    if has(&["address", "street", "address_line", "address1", "street_address"]) {
        return s(street_address);
    }
    if has(&["city", "town"]) {
        return s(|| CityName().fake());
    }
    if has(&["country_code"]) {
        return s(|| CountryCode().fake());
    }
    if has(&["country"]) {
        return s(|| CountryName().fake());
    }
    if has(&["state", "province", "region"]) {
        return s(|| StateName().fake());
    }
    if has(&["zip", "zipcode", "postal_code", "postcode", "zip_code"]) {
        return s(|| ZipCode().fake());
    }
    if has(&["lat", "latitude"]) {
        return Some(Gen::new(|_| json_num(float(-90.0, 90.0, 4))));
    }
    if has(&["lng", "lon", "longitude"]) {
        return Some(Gen::new(|_| json_num(float(-180.0, 180.0, 4))));
    }
    if has(&["company", "company_name", "organization", "organisation", "employer"]) {
        return s(|| CompanyName().fake());
    }
    if has(&["job", "job_title", "position", "occupation", "role"]) {
        return s(|| JobTitle().fake());
    }
    if has(&["product", "product_name", "item", "item_name"]) {
        return s(product_name);
    }
    if has(&["category", "department", "genre"]) {
        return s(department);
    }
    if has(&["sku", "barcode", "code", "reference", "ref"]) {
        return Some(Gen::new(|i| json!(format!("{}-{}", chars_from(ALPHA_UPPER, 3), 10000 + i))));
    }
    if has(&["url", "website", "link", "homepage", "site"]) {
        return s(url);
    }
    if has(&["avatar", "image", "photo", "picture", "thumbnail", "image_url", "avatar_url", "cover"]) {
        return s(|| format!("https://picsum.photos/seed/{}/640/480", chars_from(ALNUM, 10)));
    }
    if has(&["slug"]) {
        return Some(Gen::new(|i| json!(format!("{}-{i}", Words(3..4).fake::<Vec<String>>().join("-")))));
    }
    if has(&["title", "headline", "subject"]) {
        return s(|| sentence(3, 7).trim_end_matches('.').to_string());
    }
    if has(&["description", "body", "content", "bio", "about", "summary", "text", "comment", "notes", "note", "message", "excerpt"]) {
        return s(paragraph);
    }
    if has(&["price", "amount", "total", "cost", "subtotal", "balance", "fee", "salary", "revenue"]) {
        return Some(Gen::new(|_| json_num(float(1.0, 999.0, 2))));
    }
    if has(&["quantity", "qty", "stock", "count", "inventory", "units"]) {
        return Some(Gen::new(|_| json!(int(0, 100))));
    }
    if has(&["age"]) {
        return Some(Gen::new(|_| json!(int(18, 80))));
    }
    if has(&["rating", "stars", "score"]) {
        return Some(Gen::new(|_| json!(int(1, 5))));
    }
    if has(&["birthday", "birthdate", "birth_date", "dob", "date_of_birth"]) {
        return s(|| sql_date(birthdate()));
    }
    if has(&["password", "password_hash", "pass", "passwd"]) {
        return s(|| format!("$2y$10${}", chars_from(ALNUM, 53)));
    }
    if has(&["remember_token", "token", "api_key", "secret"]) {
        return s(|| chars_from(ALNUM, 40));
    }
    if has(&["color", "colour"]) {
        return s(|| pick(COLORS).to_string());
    }
    if has(&["currency", "currency_code"]) {
        return s(|| CurrencyCode().fake());
    }
    if has(&["ip", "ip_address"]) {
        return s(|| format!("{}.{}.{}.{}", int(0, 255), int(0, 255), int(0, 255), int(0, 255)));
    }
    if has(&["mac", "mac_address"]) {
        return s(|| (0..6).map(|_| hex(2)).collect::<Vec<_>>().join(":"));
    }
    if has(&["user_agent"]) {
        return s(|| UserAgent().fake());
    }
    if has(&["gender", "sex"]) {
        return s(|| pick(&["female", "male"]).to_string());
    }
    if has(&["status", "state_name"]) {
        return s(|| pick(&["active", "pending", "inactive"]).to_string());
    }
    if has(&["uuid", "guid"]) {
        return s(uuid);
    }
    if has(&["iban"]) {
        return s(iban);
    }
    if has(&["language", "locale", "lang"]) {
        return s(|| pick(&["en", "fr", "es", "de", "pt"]).to_string());
    }
    if has(&["timezone", "time_zone", "tz"]) {
        return s(|| TimeZone().fake());
    }
    if n.starts_with("is_") || n.starts_with("has_") || has(&["active", "enabled", "published", "verified", "visible", "paid"]) {
        return Some(Gen::new(|_| json!(boolean())));
    }
    if ends(&["_at", "_on", "_date", "_time"]) || has(&["date", "created", "updated", "timestamp", "deleted"]) {
        return s(|| sql_date_time(recent(365)));
    }
    None
}

// ---- SQL columns ----

fn int_range(t: &str) -> (i64, i64) {
    match t {
        "tinyint" => (0, 127),
        "smallint" | "int2" => (0, 32000),
        "mediumint" => (0, 8_000_000),
        _ => (0, 100_000),
    }
}

static IS_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new("char|text|clob|string|citext|name").expect("regex"));
static IS_NUM: LazyLock<Regex> = LazyLock::new(|| Regex::new("int|serial|numeric|decimal|real|double|float|money|number").expect("regex"));
static IS_DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new("date|time|year").expect("regex"));
static DATE_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d\d-\d\d").expect("regex"));
static PRECISION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\((\d+)\s*,\s*(\d+)\)").expect("regex"));

/// A generator for an SQL column, or None when the database fills it in.
fn for_column(c: &Column) -> Option<Gen> {
    let t = c.data_type.clone();
    let full = c.kind.to_lowercase();
    if c.auto {
        return None;
    }
    if let Some(list) = c.enum_values.clone().filter(|l| !l.is_empty()) {
        return Some(Gen::new(move |_| json!(pick(&list))));
    }
    // Booleans are often tinyint(1) in MariaDB.
    if t == "bool" || t == "boolean" || full == "tinyint(1)" {
        return Some(Gen::new(|_| json!(if boolean() { 1 } else { 0 })));
    }
    let named = by_name(&c.name);
    let (is_text, is_num, is_date) = (IS_TEXT.is_match(&t), IS_NUM.is_match(&t), IS_DATE.is_match(&t));
    let max_len = c.max_length.filter(|m| *m != 0.0 && !m.is_nan());
    if let Some(named) = named {
        if is_text || (!is_num && !is_date) {
            return Some(match max_len {
                Some(m) => Gen::new(move |i| match named.call(i) {
                    Value::String(s) => json!(utf16_head(&s, m.max(0.0) as usize)),
                    v => v,
                }),
                None => named,
            });
        }
        if is_num && named.call(0).is_number() {
            return Some(named);
        }
        if is_date && t != "year" && named.call(0).as_str().is_some_and(|s| DATE_START.is_match(s)) {
            return Some(if t == "date" { Gen::new(move |i| json!(value_text(&named.call(i)).chars().take(10).collect::<String>())) } else { named });
        }
    }
    if t == "uuid" {
        return Some(Gen::new(|_| json!(uuid())));
    }
    if t == "year" {
        return Some(Gen::new(|_| json!(int(1990, 2026))));
    }
    if t == "date" {
        return Some(Gen::new(|_| json!(sql_date(past(3)))));
    }
    if t == "time" || t.starts_with("time ") || t == "timetz" {
        return Some(Gen::new(|_| json!(sql_date_time(recent(1))[11..].to_string())));
    }
    if is_date {
        return Some(Gen::new(|_| json!(sql_date_time(past(2)))));
    }
    if t == "json" || t == "jsonb" {
        return Some(Gen::new(|_| json!(json!({"tags": pick_n(&["new", "sale", "popular", "eco", "limited"], 2), "score": int(0, 100)}).to_string())));
    }
    if t.contains("int") || t.contains("serial") {
        let (min, max) = int_range(&t);
        return Some(Gen::new(move |_| json!(int(min, max))));
    }
    if t.contains("numeric") || t.contains("decimal") || t.contains("money") {
        let (p, s) = PRECISION.captures(&full).map_or((10, 2), |m| (m[1].parse::<i32>().unwrap_or(10), m[2].parse::<i32>().unwrap_or(2)));
        let max = (10f64.powi(p - s) - 1.0).clamp(0.0, 100_000.0);
        return Some(Gen::new(move |_| json_num(float(0.0, max, s.max(0) as u32))));
    }
    if t.contains("real") || t.contains("double") || t.contains("float") {
        return Some(Gen::new(|_| json_num(float(0.0, 1000.0, 3))));
    }
    if t == "inet" || t == "cidr" {
        return Some(Gen::new(|_| json!(format!("{}.{}.{}.{}", int(0, 255), int(0, 255), int(0, 255), int(0, 255)))));
    }
    if ["blob", "bytea", "binary", "varbinary"].iter().any(|k| t.contains(k)) {
        return Some(if c.nullable { Gen::new(|_| Value::Null) } else { Gen::new(|_| json!(format!("\\x{}", hex(16)))) });
    }
    if t.contains("text") || t.contains("clob") {
        return Some(Gen::new(|_| json!(paragraph())));
    }
    if t.contains("char") || t.contains("string") || t.contains("citext") || t.is_empty() {
        let max = c.max_length.map_or(255, |m| if m.is_nan() { 0 } else { m.max(0.0) as usize });
        if max <= 3 {
            return Some(Gen::new(move |_| json!(chars_from(ALPHA_UPPER, max))));
        }
        return Some(Gen::new(move |_| json!(utf16_head(&words(1, 4), max))));
    }
    Some(if c.nullable { Gen::new(|_| Value::Null) } else { Gen::new(|_| json!(Word().fake::<String>())) })
}

/// Inserts `count` fake rows into a table; foreign keys pick existing rows of the referenced table:
/// `{ inserted, columns }`. `count` is the number the panel sent.
pub async fn mock_rows(s: &mut dyn Session, db: &str, table: &str, count: f64) -> anyhow::Result<Value> {
    if count.fract() != 0.0 || !count.is_finite() || count < 1.0 || count > MAX_MOCK as f64 {
        return fail(format!("Pick between 1 and {MAX_MOCK} rows."), 400);
    }
    let count = count as usize;
    let d = s.dialect();
    let cols = columns(s, db, table).await?;
    let mut gens: Vec<(Column, Gen)> = Vec::new();
    for c in cols {
        if let Some(fk) = &c.fk {
            let sql = format!("SELECT {} FROM {} LIMIT 1000", ident(d, &fk.column)?, table_ref(d, &fk.table)?);
            let ids: Vec<Value> = s.run(&sql, &[], 1000).await?.rows.into_iter().map(|r| r.into_iter().next().unwrap_or(Value::Null)).collect();
            if ids.is_empty() {
                if c.nullable {
                    gens.push((c, Gen::new(|_| Value::Null)));
                    continue;
                }
                return fail(format!("{table}.{} points to {}, which is empty. Add rows to {} first.", c.name, fk.table, fk.table), 400);
            }
            gens.push((c, Gen::new(move |_| pick(&ids))));
            continue;
        }
        match for_column(&c) {
            Some(g) => gens.push((c, g)),
            None if !c.auto && !c.nullable && c.default.is_none() => return fail(format!("Can't invent values for {} ({}).", c.name, c.kind), 400),
            None => {}
        }
    }
    if gens.is_empty() {
        return fail(format!("{table} has no columns to fill."), 400);
    }
    // Unique columns get a suffix when the generator repeats itself.
    let mut seen: HashMap<String, HashSet<String>> = gens.iter().filter(|(c, _)| c.unique || c.primary).map(|(c, _)| (c.name.clone(), HashSet::new())).collect();
    let start = now_ms() % 100_000;
    let mut value = |c: &Column, g: &Gen, i: usize| {
        let i = i as i64;
        let mut v = g.call(start + i);
        if let Some(set) = seen.get_mut(&c.name)
            && !v.is_null()
        {
            let mut tries = 0;
            while set.contains(&value_text(&v)) && tries < 20 {
                tries += 1;
                v = g.call(start + i + tries * 7919);
            }
            if set.contains(&value_text(&v))
                && let Value::String(t) = &v
            {
                let max = c.max_length.map_or(255, |m| if m.is_nan() { 0 } else { m.max(0.0) as usize });
                v = json!(utf16_tail(&format!("{t}-{i}"), max));
            }
            set.insert(value_text(&v));
        }
        v
    };
    let names = gens.iter().map(|(c, _)| ident(d, &c.name)).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
    let t = table_ref(d, table)?;
    let batch = (30_000 / gens.len()).clamp(1, 200);
    exec(s, if d == Dialect::Mysql { "START TRANSACTION" } else { "BEGIN" }).await?;
    let res: anyhow::Result<()> = async {
        let mut i = 0;
        while i < count {
            let n = batch.min(count - i);
            let mut params: Vec<Value> = Vec::new();
            let mut values: Vec<String> = Vec::new();
            for k in 0..n {
                let marks: Vec<String> = gens
                    .iter()
                    .map(|(c, g)| {
                        params.push(value(c, g, i + k));
                        placeholder(d, params.len())
                    })
                    .collect();
                values.push(format!("({})", marks.join(", ")));
            }
            s.run(&format!("INSERT INTO {t} ({names}) VALUES {}", values.join(", ")), &params, *MAX_ROWS).await?;
            i += batch;
        }
        exec(s, "COMMIT").await?;
        Ok(())
    }
    .await;
    if let Err(e) = res {
        let _ = exec(s, "ROLLBACK").await;
        return Err(e);
    }
    Ok(json!({ "inserted": count, "columns": gens.iter().map(|(c, _)| c.name.clone()).collect::<Vec<_>>() }))
}

// ---- documents (MongoDB) ----

/// A JavaScript value as the Node driver stores it: integers that fit in 32 bits as Int32, other numbers as Double.
pub(super) fn to_bson(v: Value) -> Bson {
    match v {
        Value::Null => Bson::Null,
        Value::Bool(b) => Bson::Boolean(b),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.fract() == 0.0 && f >= i32::MIN as f64 && f <= i32::MAX as f64 { Bson::Int32(f as i32) } else { Bson::Double(f) }
        }
        Value::String(s) => Bson::String(s),
        Value::Array(a) => Bson::Array(a.into_iter().map(to_bson).collect()),
        Value::Object(m) => Bson::Document(m.into_iter().map(|(k, v)| (k, to_bson(v))).collect()),
    }
}

fn js_num(f: f64) -> Bson {
    to_bson(json_num(f))
}

fn date(ms: i64) -> Bson {
    Bson::DateTime(bson::DateTime::from_millis(ms))
}

/// A fake document shaped like the sample (field names and value kinds), or a person when there is none.
pub fn mock_document(sample: Option<&Document>, i: i64) -> Document {
    let Some(sample) = sample else {
        let tags = pick_n(&["new", "vip", "beta", "newsletter"], int(0, 3) as usize);
        let mut d = Document::new();
        d.insert("name", full_name());
        d.insert("email", by_name("email").map_or(Value::Null, |g| g.call(i)).as_str().unwrap_or("").to_string());
        d.insert("phone", phone());
        d.insert("address", bson::doc! { "street": street_address(), "city": CityName().fake::<String>(), "country": CountryName().fake::<String>() });
        d.insert("tags", tags);
        d.insert("active", boolean());
        d.insert("createdAt", date(recent(365)));
        return d;
    };
    sample.iter().filter(|(k, _)| k.as_str() != "_id").map(|(k, v)| (k.clone(), mock_like(k, v, i))).collect()
}

fn mock_like(key: &str, v: &Bson, i: i64) -> Bson {
    let named = by_name(key);
    match v {
        Bson::DateTime(_) => date(recent(365)),
        Bson::Int32(_) | Bson::Int64(_) | Bson::Double(_) => {
            if let Some(x) = named.as_ref().map(|g| g.call(i)).filter(Value::is_number) {
                return to_bson(x);
            }
            let n = match v {
                Bson::Int32(n) => *n as f64,
                Bson::Int64(n) => *n as f64,
                Bson::Double(f) => *f,
                _ => 0.0,
            };
            let max = (n * 2.0).max(100.0);
            if n.fract() == 0.0 { js_num(int(0, max as i64) as f64) } else { js_num(float(0.0, max, 2)) }
        }
        Bson::Boolean(_) => Bson::Boolean(boolean()),
        Bson::String(s) => {
            if let Some(g) = named {
                return Bson::String(value_text(&g.call(i)));
            }
            if DATE_START.is_match(s) {
                return Bson::String(iso(recent(365)));
            }
            Bson::String(if s.encode_utf16().count() > 60 { paragraph() } else { words(1, 3) })
        }
        Bson::Array(a) => {
            let len = int(0, a.len().max(3) as i64);
            Bson::Array((0..len).map(|k| a.first().map_or_else(|| Bson::String(Word().fake()), |first| mock_like(key, first, i + k))).collect())
        }
        Bson::Document(d) => Bson::Document(d.iter().map(|(k, x)| (k.clone(), mock_like(k, x, i))).collect()),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::sql_session::SqliteSession;
    use super::*;

    #[test]
    fn picks_by_name() {
        let e = by_name("Email").unwrap().call(7);
        let e = e.as_str().unwrap();
        assert!(e.ends_with(".7@example.com") && e == e.to_lowercase(), "{e}");
        assert!(by_name("user-email").is_some());
        assert!(by_name("emails").is_none());
        assert!(by_name("first_name").unwrap().call(0).is_string());
        assert!(by_name("price").unwrap().call(0).is_number());
        assert!(by_name("is_admin").unwrap().call(0).is_boolean());
        assert!(DATE_START.is_match(by_name("created_at").unwrap().call(0).as_str().unwrap()));
        assert!(by_name("sku").unwrap().call(5).as_str().unwrap().ends_with("-10005"));
        assert_eq!(by_name("uuid").unwrap().call(0).as_str().unwrap().len(), 36);
        assert!(by_name("zebra").is_none());
        let lat = by_name("lat").unwrap().call(0).as_f64().unwrap();
        assert!((-90.0..=90.0).contains(&lat));
    }

    #[test]
    fn small_fakers() {
        assert_eq!(sql_date_time(0), "1970-01-01 00:00:00");
        assert_eq!(sql_date_time(1_709_647_629_000), "2024-03-05 14:07:09");
        let i = iban();
        let moved = format!("{}{}", &i[4..], &i[..4]);
        let digits: String = moved.chars().map(|c| if c.is_ascii_digit() { c.to_string() } else { (c as u32 - 'A' as u32 + 10).to_string() }).collect();
        assert_eq!(digits.bytes().fold(0u32, |r, b| (r * 10 + (b - b'0') as u32) % 97), 1);
        assert!(sentence(3, 7).ends_with('.'));
        assert_eq!(utf16_tail("abcdef", 3), "def");
        assert_eq!(utf16_tail("abc", 0), "abc");
        for _ in 0..200 {
            // At most two decimals (compared with a tolerance: 12.34 * 100 is not exactly 1234 in binary).
            let cents = float(1.0, 999.0, 2) * 100.0;
            assert!((cents - cents.round()).abs() < 1e-6, "{cents}");
        }
    }

    #[test]
    fn documents_follow_the_sample() {
        let none = mock_document(None, 3);
        assert_eq!(none.keys().collect::<Vec<_>>(), ["name", "email", "phone", "address", "tags", "active", "createdAt"]);
        assert!(matches!(none.get("createdAt"), Some(Bson::DateTime(_))));
        let sample = bson::doc! { "_id": bson::oid::ObjectId::new(), "email": "x", "n": 5, "f": 1.5, "at": "2024-01-01", "meta": { "ok": true }, "list": [1, 2], "oid": bson::oid::ObjectId::new() };
        let d = mock_document(Some(&sample), 1);
        assert!(!d.contains_key("_id"));
        assert!(d.get_str("email").unwrap().ends_with(".1@example.com"));
        assert!(matches!(d.get("n"), Some(Bson::Int32(_))));
        assert!(matches!(d.get("f"), Some(Bson::Double(_)) | Some(Bson::Int32(_))));
        assert!(d.get_str("at").unwrap().ends_with('Z'));
        assert!(d.get_document("meta").unwrap().get_bool("ok").is_ok());
        assert!(d.get_array("list").unwrap().iter().all(|x| matches!(x, Bson::Int32(_))));
        assert_eq!(d.get("oid"), sample.get("oid"));
    }

    #[tokio::test]
    async fn fills_a_table() {
        let mut s = SqliteSession::local(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        s.script(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(40) UNIQUE NOT NULL, age INT, born DATE, code CHAR(2), active BOOLEAN, price DECIMAL(5,2));
             CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), body TEXT)",
        )
        .await
        .unwrap();
        assert_eq!(mock_rows(&mut s, "", "posts", 3.0).await.unwrap_err().to_string(), "posts.user_id points to users, which is empty. Add rows to users first.");
        let out = mock_rows(&mut s, "", "users", 250.0).await.unwrap();
        assert_eq!(out, json!({"inserted": 250, "columns": ["email", "age", "born", "code", "active", "price"]}));
        mock_rows(&mut s, "", "posts", 10.0).await.unwrap();
        let r = exec(&mut s, "SELECT COUNT(DISTINCT email), MAX(LENGTH(email)) <= 40, MAX(LENGTH(code)), MAX(price) < 1000 FROM users").await.unwrap();
        assert_eq!(r.rows[0], vec![json!(250), json!(1), json!(2), json!(1)]);
        let r = exec(&mut s, "SELECT COUNT(*) FROM posts WHERE user_id IN (SELECT id FROM users)").await.unwrap();
        assert_eq!(r.rows[0][0], json!(10));
        assert_eq!(mock_rows(&mut s, "", "users", 1.5).await.unwrap_err().to_string(), "Pick between 1 and 10000 rows.");
    }
}
