import { consumerMri } from "../services/auth";
import { cdlAccountOid, whenCdl } from "../services/cdl";
import { get } from "./raw";

const DB_CACHE: Record<string, IDBDatabase> = {};

// Teams:<store>:react-web-client:<tenant>:<oid>:<locale>
const oidOf = (name: string) => name.split(":").at(-2) ?? "";
const localeOf = (name: string) => (name.split(":").at(-1) ?? "").toLowerCase();

// The origin keeps a DB set per account that ever signed in there, and one
// per UI locale. Pick the signed-in account (from Teams' worker context),
// then the page's locale; the first match only when nothing tells them apart.
async function findDb(fragment: string): Promise<string | undefined> {
  const names = (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => !!n);
  let hits = names.filter((n) => n.includes(`:${fragment}-manager:`));
  if (!hits.length) hits = names.filter((n) => n.includes(`:${fragment}:`));
  if (hits.length < 2) return hits[0];
  if (new Set(hits.map(oidOf)).size > 1) {
    if (!cdlAccountOid()) await whenCdl(3_000);
    const oid = cdlAccountOid();
    const mine = hits.filter((n) => oidOf(n) === oid);
    if (mine.length) hits = mine;
  }
  const lang = document.documentElement.lang.toLowerCase();
  return hits.find((n) => localeOf(n) === lang) ?? hits[0];
}

export async function open(fragment: string) {
  const cached = DB_CACHE[fragment];
  if (cached) return cached;
  const name = await findDb(fragment);
  if (!name) throw new Error(`IndexedDB not found for "${fragment}"`);
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open(name);
    // An upgrade means the DB is gone (Teams deleted it between databases() and
    // open): abort instead of creating an empty, store-less one under its name.
    r.onupgradeneeded = () => r.transaction?.abort();
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error ?? new Error(`IndexedDB "${fragment}" is being rebuilt`));
  });
  // Teams upgrades its schema (e.g. replychains -> replychains-2) on reload;
  // drop our handle so the next call reopens the new version.
  db.onversionchange = () => {
    db.close();
    delete DB_CACHE[fragment];
  };
  db.onclose = () => delete DB_CACHE[fragment];
  DB_CACHE[fragment] = db;
  if (name.split(":").length >= 3) CURRENT_OID = oidOf(name);
  return db;
}

// Drop a cached handle so the next open() looks the DB up again (it may have
// been deleted and rebuilt, or a newer account/locale DB may exist by now).
export function forget(fragment: string) {
  const db = DB_CACHE[fragment];
  delete DB_CACHE[fragment];
  try {
    db?.close();
  } catch {
    /* already closed */
  }
}

export let CURRENT_OID = "";
// Work accounts are "8:orgid:<oid>"; personal (MSA) ones "8:<skype id>", which
// the oid does not encode.
export const myMri = () => consumerMri() || (CURRENT_OID ? "8:orgid:" + CURRENT_OID : "");

function req(r: IDBRequest): Promise<unknown[]> {
  return new Promise((res) => {
    r.onsuccess = () => res((r.result as unknown[]) || []);
    r.onerror = () => res([]);
  });
}

export function getAll(db: IDBDatabase, store: string, limit?: number): Promise<unknown[]> {
  if (!db.objectStoreNames.contains(store)) return Promise.resolve([]);
  return req(db.transaction(store).objectStore(store).getAll(null, limit));
}

export function getByPrefix(db: IDBDatabase, store: string, prefix: string) {
  const os = db.transaction(store).objectStore(store);
  const range = IDBKeyRange.bound([prefix], [prefix, []]);
  for (const ix of os.indexNames) {
    const kp = os.index(ix).keyPath;
    if (Array.isArray(kp) && kp[0] === "conversationId") return req(os.index(ix).getAll(range));
  }
  if (Array.isArray(os.keyPath) && os.keyPath[0] === "conversationId") return req(os.getAll(range));
  return req(os.getAll()).then((rows) => rows.filter((r) => get(r, "conversationId") === prefix));
}
