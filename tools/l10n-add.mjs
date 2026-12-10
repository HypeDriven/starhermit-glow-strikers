// Merges translation batches into assets/strings.json and regenerates the per-locale
// tables the game loads (assets/l10n/strings/<locale>.json).
//   node tools/l10n-add.mjs out/l10n/A.json out/l10n/B.json ...
// Each batch is { "<locale>": { "<English source key>": "<text>" } }. Regional locales
// that share a language table (ALIAS) take the parent's text unless the batch gives their own.
// Every key of the batches must end up in every locale or the merge stops.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tablesPath = `${root}assets/strings.json`;
const tables = JSON.parse(readFileSync(tablesPath, 'utf8'));

export const ALIAS = {
  'en-SG': 'en-GB', 'en-HK': 'en-GB', 'en-BQ': 'en-GB',
  'es-CO': 'es-419', 'es-CL': 'es-419', 'es-AR': 'es-419', 'es-EC': 'es-419',
  'de-BE': 'de-DE', 'de-BR': 'de-DE', 'de-IT': 'de-DE',
  'fr-BE': 'fr-FR', 'fr-IT': 'fr-FR', 'nl-BE': 'nl-NL', 'ru-FI': 'ru-EE',
  'ca-FR': 'ca-ES', 'ca-IT': 'ca-ES', 'eu-FR': 'eu-ES', 'oc-IT': 'oc-FR',
};

const added = {};
for (const file of process.argv.slice(2)) {
  const batch = JSON.parse(readFileSync(file, 'utf8'));
  for (const [locale, kv] of Object.entries(batch)) {
    if (!tables[locale]) throw new Error(`${file}: unknown locale ${locale}`);
    Object.assign((added[locale] ??= {}), kv);
  }
}
const keys = [...new Set(Object.values(added).flatMap((kv) => Object.keys(kv)))];
for (const locale of Object.keys(tables)) {
  if (!added[locale] && ALIAS[locale]) added[locale] = {};
  if (!added[locale]) throw new Error(`no translations for ${locale}`);
  for (const key of keys) {
    if (!(key in added[locale]) && ALIAS[locale] && key in (added[ALIAS[locale]] ?? {})) added[locale][key] = added[ALIAS[locale]][key];
    if (!(key in added[locale])) throw new Error(`missing ${locale}: ${key}`);
    const holes = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
    if (holes(added[locale][key]) !== holes(key)) throw new Error(`placeholders ${locale}: ${key}`);
    tables[locale][key] = added[locale][key];
  }
}
const json = (v) => `${JSON.stringify(v)}\n`;
writeFileSync(tablesPath, json(tables));
for (const locale of Object.keys(tables)) writeFileSync(`${root}assets/l10n/strings/${locale}.json`, json(tables[locale]));
console.log(`merged ${keys.length} keys into ${Object.keys(tables).length} locales`);
