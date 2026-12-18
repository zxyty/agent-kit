#!/usr/bin/env python3
"""Rebuild ../../pnpm-lock.yaml from dsh's lockfile so every vendored package keeps
dsh's tested versions. usage: seed-lock.py <dsh-checkout>

Importers are re-keyed under runtime/ and filtered to what exists in ./runtime;
pnpm then prunes unused entries (`pnpm install --lockfile-only`).
"""
import os, sys, yaml

dsh = yaml.safe_load(open(os.path.join(sys.argv[1], 'pnpm-lock.yaml')))
repo = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
imp = {}
for k, v in dsh['importers'].items():
    nk = 'runtime/' + k if k.startswith(('packages/', 'vendor/', 'native/')) else None
    if nk and os.path.isdir(os.path.join(repo, nk)):
        imp[nk] = v
dsh['importers'] = imp
for k in ('patchedDependencies', 'overrides'):
    dsh.pop(k, None)
yaml.safe_dump(dsh, open(os.path.join(repo, 'pnpm-lock.yaml'), 'w'), sort_keys=False, width=10**6)
print('importers:', len(imp))
