// src/security/secret-names.ts — which file names and folders hold secrets: ONE list.
//
// Four places used to keep their own (the file detector that decides what may be attached or linked, the
// code-review file filter, the `@{file}` insert of a slash command, and this package's absolute-path list in
// sensitive-paths.ts — which stays separate: it names places on THIS machine, this names things that are
// secret wherever they are found). They drifted: a key type one list knew was a plain file to another.
// Matching is by name only and case-insensitive (a case-insensitive disk is `.SSH`).

/** Folders whose whole content is credentials. */
export const SECRET_DIRS: ReadonlySet<string> = new Set(['.ssh', '.aws', '.kube', '.gnupg', '.azure']);

const SECRET_BASENAME = new RegExp('^(?:'
  + '\\.env(?:\\..+)?|credentials(?:\\..+)?|secrets?\\.(?:json|ya?ml|toml)|service-account.*\\.json'
  + '|id_[a-z0-9]+|.*\\.(?:pem|key|p12|pfx|jks|keystore|ppk|tfstate|kdbx)'
  + '|\\.npmrc|\\.netrc|\\.pypirc|\\.pgpass|\\.htpasswd|\\.git-credentials|settings\\.local\\.json'
  + ')$', 'i');

/** Is this file NAME one that holds a secret? (`id_rsa`, `.env.production`, `deploy.pem`, `terraform.tfstate`…) */
export function isSecretBasename(name: string): boolean {
  return SECRET_BASENAME.test(name);
}

/** Is this path a secret by its name or by a folder it sits in (any separator, any letter case)? */
export function isSensitivePath(p: string): boolean {
  const segs = p.split(/[\\/]+/).filter(Boolean);
  const base = segs[segs.length - 1] ?? '';
  if (isSecretBasename(base)) return true;
  const low = segs.map((s) => s.toLowerCase());
  if (low.some((s) => SECRET_DIRS.has(s))) return true;
  const d = low.indexOf('.docker');
  return d >= 0 && low[low.length - 1] === 'config.json';
}
