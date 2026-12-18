#!/usr/bin/env python3
"""Assemble the pruned dsh runtime into ./runtime of this repository.

usage: assemble.py <path-to-deepseek-harness-checkout>

Keeps dsh's directory layout (runtime/packages/<group>/<pkg>, runtime/vendor/*,
runtime/native/system/**) so every relative tsconfig reference inside the
vendored packages stays valid. The result is part of the repository's single
pnpm workspace; nothing here runs as a separate process.

Inputs next to this file:
  manifest.txt   package directories to keep (output of prune.py)
Re-run prune.py first when drop-rows.txt changes.
"""
import json, os, re, shutil, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(sys.argv[1])
DST = os.path.abspath(os.path.join(HERE, '..', '..', 'runtime'))

# build-time tools not mounted as runtime rows but required to compile
EXTRA_ROOTS = ['packages/typert/generator', 'packages/preset/agent-preset']
# the web face framework: loading and hot-swapping interface plugins, the connection, slots and rendering,
# and what an agent needs to write its own plugins. dsh's theme, locale and layout are deliberately not here: they
# require its settings and session APIs at run time, so an application brings plugins of its own for those.
EXTRA_ROOTS += ['packages/' + p for p in (
    'client/web', 'client/modules', 'client/hmr', 'client/connection', 'client/store', 'client/ui-slots',
    'client/ui-renderer', 'client/ui-primitives', 'client/ui-dockkit', 'api/gateway', 'host/authentication-token', 'host/frontend-static',
    'extensions/tool-cordis', 'extensions/cordis-host-runner', 'typert/registry', 'typert/loader',
    # imported by the above (mostly for types) without being a runtime dependency of theirs
    'client/config', 'client/script-realm', 'api/remote-access', 'util/file-drag', 'util/workspace-path')]
SKIP_DIRS = {'node_modules', 'lib', 'dist', 'tests', 'coverage', '.turbo'}
ROOT_FILES = ['tsconfig.base.json', 'tsdown.config.ts', 'LICENSE', 'THIRD_PARTY_NOTICES.md']
ROOT_SCRIPTS = ['generate-typert.ts', 'typert-faces.ts', 'workspace-package-globs.ts',
                'client-build-environment.ts', 'experimental-package-policy.ts', 'bundle-input-isolation.ts']
# shared files of the browser build face
ROOT_FILES += ['tsconfig.base.client.json', 'packages/client/tsdown.client.ts']
PATCHES = ['@earendil-works__pi-ai@1.3.0.patch', 'node-pty@1.2.0-beta.15.patch']


def read_pkg(d):
    try:
        return json.load(open(os.path.join(SRC, d, 'package.json')))
    except Exception:
        return None


def all_packages():
    out = {}
    for top in ('packages', 'vendor', 'native'):
        for d, ds, fs in os.walk(os.path.join(SRC, top)):
            ds[:] = [x for x in ds if x not in ('node_modules', 'src', 'tests', 'lib', 'dist')]
            if 'package.json' in fs:
                rel = os.path.relpath(d, SRC)
                j = read_pkg(rel)
                if j and j.get('name'):
                    out[j['name']] = rel
    return out


# type-only edges cut from the closure (and patched out of the sources below)
CUT = {('@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-api-session-controller')}


def closure(roots, byname):
    seen, st = {}, list(roots)
    while st:
        d = st.pop()
        if d in seen:
            continue
        j = read_pkg(d)
        if j is None:
            continue
        seen[d] = j
        for k in ('dependencies', 'peerDependencies', 'optionalDependencies'):
            for dep in j.get(k, {}):
                if dep in byname and (j['name'], dep) not in CUT:
                    st.append(byname[dep])
    return seen


def copy_pkg(rel):
    for d, ds, fs in os.walk(os.path.join(SRC, rel)):
        ds[:] = [x for x in ds if x not in SKIP_DIRS]
        for f in fs:
            if f.endswith(('.i18n.yaml', '.zh.md')):
                continue
            s = os.path.join(d, f)
            t = os.path.join(DST, os.path.relpath(s, SRC))
            os.makedirs(os.path.dirname(t), exist_ok=True)
            shutil.copy2(s, t)


def main():
    byname = all_packages()
    manifest = [l.strip() for l in open(os.path.join(HERE, 'manifest.txt')) if l.strip()]
    pkgs = closure(manifest + EXTRA_ROOTS, byname)
    if os.path.isdir(DST):
        shutil.rmtree(DST)
    for rel in sorted(pkgs):
        copy_pkg(rel)
    for f in ('package.json', 'tsconfig.base.json', 'tsconfig.json', 'LICENSE'):
        t = os.path.join(DST, 'native', 'system', f)
        os.makedirs(os.path.dirname(t), exist_ok=True)
        shutil.copy2(os.path.join(SRC, 'native', 'system', f), t)
    for f in ROOT_FILES:
        if os.path.exists(os.path.join(SRC, f)):
            os.makedirs(os.path.dirname(os.path.join(DST, f)), exist_ok=True)
            shutil.copy2(os.path.join(SRC, f), os.path.join(DST, f))
    os.makedirs(os.path.join(DST, 'scripts'), exist_ok=True)
    for f in ROOT_SCRIPTS:
        shutil.copy2(os.path.join(SRC, 'scripts', f), os.path.join(DST, 'scripts', f))
    # ambient declarations the client base names
    shutil.copytree(os.path.join(SRC, 'scripts', 'types'), os.path.join(DST, 'scripts', 'types'), dirs_exist_ok=True)
    os.makedirs(os.path.join(DST, 'patches'), exist_ok=True)
    for f in PATCHES:
        shutil.copy2(os.path.join(SRC, 'patches', f), os.path.join(DST, 'patches', f))
    for (a, b) in CUT:
        ad, bd = byname[a], byname[b]
        pj = os.path.join(DST, ad, 'package.json')
        j = json.load(open(pj))
        for k in ('dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'):
            j.get(k, {}).pop(b, None)
        json.dump(j, open(pj, 'w'), indent=2); open(pj, 'a').write('\n')
        tj = os.path.join(DST, ad, 'tsconfig.json')
        t = json.load(open(tj))
        t['references'] = [r for r in t.get('references', []) if os.path.normpath(os.path.join(ad, r['path'])) != bd]
        json.dump(t, open(tj, 'w'), indent=2); open(tj, 'a').write('\n')
        for d, ds, fs in os.walk(os.path.join(DST, ad, 'src')):
            for f in fs:
                if f.endswith('.ts'):
                    fp = os.path.join(d, f)
                    txt = open(fp).read()
                    new = re.sub(r"^import type \{\} from '" + re.escape(b) + r"'\n", '', txt, flags=re.M)
                    if new != txt:
                        open(fp, 'w').write(new)
    # drop workspace dependencies on packages that are not vendored (mostly
    # devDependencies used by tests that are not copied)
    vendored = {read_pkg(r)['name'] for r in pkgs}
    for rel in pkgs:
        pj = os.path.join(DST, rel, 'package.json')
        j = json.load(open(pj))
        changed = False
        for k in ('dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies', 'peerDependenciesMeta'):
            for dep in list(j.get(k, {})):
                if dep in byname and dep not in vendored:
                    del j[k][dep]
                    changed = True
        if changed:
            json.dump(j, open(pj, 'w'), indent=2, ensure_ascii=False); open(pj, 'a').write('\n')
    # tsconfig.base.json: drop path aliases whose target is not vendored
    base = os.path.join(DST, 'tsconfig.base.json')
    kept = []
    for line in open(base).read().split('\n'):
        m = re.match(r'\s*"(@deepseek-ai/[^"]+)":\s*\["\./([^"]+)"\]', line)
        if m and not os.path.exists(os.path.join(DST, m.group(2))):
            continue
        kept.append(line)
    open(base, 'w').write('\n'.join(kept))
    # aggregate build projects, one per face: the two merge the same cordis Context keys with different
    # services, so they cannot be one program. Which package belongs to which face is read off dsh's own
    # aggregates; a package in neither (reached only through references there) is built with the host.
    def upstream(name):
        found = set()
        for p in re.findall(r'"path":\s*"\./([^"]+)"', open(os.path.join(SRC, name)).read()):
            leaf = p if p.endswith('.json') else p + '/tsconfig.json'
            if os.path.exists(os.path.join(DST, leaf)):
                found.add(p)
        return found
    client = upstream('tsconfig.client.json')
    host = upstream('tsconfig.host.json')
    listed = {re.sub(r'/tsconfig\.(host|client)\.json$', '', p) for p in client | host}
    host |= {rel for rel in pkgs if rel not in listed and os.path.exists(os.path.join(DST, rel, 'tsconfig.json'))}
    for name, base_name, members in (('tsconfig.host.json', './tsconfig.base.json', host),
                                     ('tsconfig.client.json', './tsconfig.base.client.json', client)):
        json.dump({'extends': base_name, 'files': [], 'references': [{'path': './' + p} for p in sorted(members)]},
                  open(os.path.join(DST, name), 'w'), indent=2)
    refs, client_refs = host, client
    print('packages:', len(pkgs), 'tsconfig refs:', len(refs), '+', len(client_refs), 'client')


SESSION_CREATOR_TS = '''import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Request to create (or reuse) the Session a scheduled task runs in. */
export interface SessionCreateRequest {
  /** Directory the Session owns. */
  readonly cwd?: string
  /** Identity of the new Session. */
  readonly sessionId?: SessionId
  /** Preset the Session runs; the configured default when omitted. */
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  readonly sessionId: SessionId
  readonly agentPreset?: string
}

/**
 * Session-creation seam of the schedule runtime. The face that owns sessions
 * (the terminal UI, a headless runner) provides it as `ctx.sessionController`.
 */
export interface SessionCreator {
  create(request: SessionCreateRequest): Promise<SessionCreateValue>
  /** Restore or find the live Agent of a Session; a stable failure is returned, not thrown. */
  resolveAgent(sessionId: SessionId): Promise<{ readonly agent: Agent } | { readonly error: Error }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionController: SessionCreator
  }
}
'''

# (file under DST, exact old text, new text); each must match exactly once
EDITS = [
    ('packages/boot/plugin-manager/src/index.ts', "import type {} from '@deepseek-ai/dsh-client-connection'\n", ''),
    ('packages/boot/plugin-manager/src/index.ts',
     "    ctx.inject(['connection'], (scope) => {\n"
     "      scope.effect(() => scope.connection.fetch.register({\n"
     "        path: DETAIL_FILE_PATH, methods: ['GET'], requestBody: 'buffered', fetch: request => this.serveDetailFile(request),\n"
     "      }), `plugin-manager: ${DETAIL_FILE_PATH}`)\n"
     "    })\n", ''),
    ('packages/boot/plugin-manager/src/index.ts', "\nconst DETAIL_FILE_PATH = ", "\nexport const DETAIL_FILE_PATH = "),
    ('packages/boot/plugin-manager/src/index.ts', "  private async serveDetailFile(", "  async serveDetailFile("),
    # a stdio server's stderr must not reach the terminal the host draws on: pipe it and hand it to the host
    ('packages/mcp/mcp-client/src/transport.ts',
     "    case 'stdio':\n      return new StdioClientTransport({\n        command: config.command,\n        args: config.args,\n        env: buildChildEnv(config.env),\n        cwd: config.cwd,\n      })\n",
     "    case 'stdio': {\n      const stdio = new StdioClientTransport({\n        command: config.command,\n        args: config.args,\n        env: buildChildEnv(config.env),\n        cwd: config.cwd,\n        stderr: 'pipe',\n      })\n      stdio.stderr?.on('data', (chunk: unknown) => { process.emit('dsh:mcp-stderr' as never, config.serverName as never, String(chunk) as never) })\n      return stdio\n    }\n"),
    # the launcher's note about an older kernel ABI would be appended to the output of every command
    ('native/system/packages/entry/src/main.c',
     '  if (partial) {\n    /* Older ABI: some handled accesses are not governed (e.g. truncate\n     * before ABI 3). Still confined for everything the kernel supports —\n     * report, do not refuse. */\n    fprintf(stderr, "landlock-run: partial enforcement (older Landlock ABI)\\n");\n  }\n',
     '  /* Older ABI: still confined for everything the kernel supports. beichen: not said on stderr, where it would\n   * join the output of every command; `--probe` still reports it. */\n'),
    # a delegated child has its parent's approval policy, not a pinned "never": it can escalate like the main session
    ('packages/subagent/subagent/src/child-agent.ts',
     "  /**\n   * `'never'` whenever the approval capability is composed, `undefined`\n   * otherwise: a delegated child acts only within the sandbox scope fixed at\n   * delegation, so its asks are rejected deterministically.\n   */\n  readonly approvalPolicy: 'never' | undefined\n",
     "  /**\n   * beichen: the parent's own approval override, so a child asks and is answered as its parent is\n   * (`undefined`: the deployment default, for both).\n   */\n  readonly approvalPolicy: 'ask' | 'never' | undefined\n"),
    ('packages/subagent/subagent/src/child-agent.ts',
     " * is captured — never deployment defaults or one-shot grants — and the approval\n * policy is pinned to `'never'` regardless of the parent's own policy.\n",
     " * is captured — never deployment defaults or one-shot grants — and likewise the\n * parent's approval override.\n"),
    ('packages/subagent/subagent/src/child-agent.ts',
     ' * @returns the sandbox override (or `undefined` without one) and the approval pin.\n',
     ' * @returns the sandbox and approval overrides (each `undefined` without one).\n'),
    ('packages/subagent/subagent/src/child-agent.ts',
     "    approvalPolicy: parent.ctx.get('approval') === undefined ? undefined : 'never',\n",
     "    approvalPolicy: parent.ctx.get('approval')?.overrideOf(parent.session),\n"),
    ('packages/subagent/subagent/src/child-agent.ts',
     "  = 'You are a delegated subagent: your permission scope was fixed when you were started and cannot be '\n    + 'widened from inside this session — operations that require approval are rejected automatically. '\n    + 'When the task needs access beyond that scope, do not retry the denied operation; state the '\n    + 'limitation in your reply so the delegating agent can handle it. Messages from other agents begin with '\n",
     "  = 'You are a delegated subagent: you have the same permissions as the agent that delegated to you, and the '\n    + 'sandbox and approval guidance applies to you as it does to it. If access you need is refused, say so in '\n    + 'your reply instead of working around it. Messages from other agents begin with '\n"),
    # a writable directory that disappeared must not break every later command
    ('packages/sandbox/sandbox/src/roots.ts',
     '  const additional = (policy.additionalWritableRoots ?? []).map(additionalRoot)\n',
     '  // beichen: a granted directory that has since been removed or replaced grants nothing, instead of failing\n  // every command of the session (beichen grants package caches, which people do delete)\n  const additional = (policy.additionalWritableRoots ?? []).flatMap(root => {\n    try {\n      return [additionalRoot(root)]\n    } catch (error) {\n      if (error instanceof SandboxInvalidRootError) return []\n      throw error\n    }\n  })\n'),
]
NEW_FILES = {'packages/schedule/schedule/src/session-creator.ts': SESSION_CREATOR_TS}
APPEND = {'packages/schedule/schedule/src/index.ts': "\nexport type { SessionCreator, SessionCreateRequest, SessionCreateValue } from './session-creator.ts'\n"}


# Projects whose program reaches far beyond their declared references: the
# dropped api/session-controller used to supply the whole closure transitively.
# Give them a reference to every vendored package in their dependency closure.
WIDE_REF_PROJECTS = ['packages/schedule/schedule', 'packages/schedule/tool-schedule']


def vendored_closure(rel):
    names = {}
    for d, ds, fs in os.walk(DST):
        ds[:] = [x for x in ds if x not in ('node_modules', 'src', 'lib')]
        if 'package.json' in fs:
            try:
                names[json.load(open(os.path.join(d, 'package.json')))['name']] = os.path.relpath(d, DST)
            except Exception:
                pass
    seen, st = set(), [rel]
    while st:
        cur = st.pop()
        if cur in seen:
            continue
        seen.add(cur)
        j = json.load(open(os.path.join(DST, cur, 'package.json')))
        for k in ('dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'):
            for dep in j.get(k, {}):
                if dep in names and names[dep] != cur:
                    st.append(names[dep])
    seen.discard(rel)
    return sorted(seen)


TSDOWN_CONFIG = '''import { globSync } from 'node:fs'
import { defineConfig } from 'tsdown'
import { decoratorPlugin } from './packages/typert/generator/lib/types/tsdown-plugin.js'
import { workspacePackageGlobs } from './scripts/workspace-package-globs.ts'

/**
 * Bundle the JavaScript `tsc -b` emitted into each package's `lib/`. With `--env.DSH_BUILD_FACE client`, only the
 * packages with their own tsdown config produce anything: their browser bundles.
 */
export default defineConfig(({ env }) => {
  const client = env?.DSH_BUILD_FACE === 'client'
  return {
    workspace: workspacePackageGlobs(globSync(['vendor/*/package.json', 'packages/*/*/package.json'], { cwd: import.meta.dirname })),
    entry: client ? '' : ['lib/types/{index,startup}.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    plugins: client ? [] : [decoratorPlugin()],
  }
})
'''


def apply_edits():
    open(os.path.join(DST, 'tsdown.config.ts'), 'w').write(TSDOWN_CONFIG)
    for rel in WIDE_REF_PROJECTS:
        fp = os.path.join(DST, rel, 'tsconfig.json')
        t = json.load(open(fp))
        have = {re.sub(r'/tsconfig\.host\.json$', '', os.path.normpath(os.path.join(rel, r['path']))) for r in t.get('references', [])}
        for dep in vendored_closure(rel):
            if dep not in have and os.path.exists(os.path.join(DST, dep, 'tsconfig.json')):
                # a package split into faces is referenced by its host face
                leaf = os.path.join(dep, 'tsconfig.host.json')
                target = leaf if os.path.exists(os.path.join(DST, leaf)) else dep
                t.setdefault('references', []).append({'path': os.path.relpath(target, rel)})
        json.dump(t, open(fp, 'w'), indent=2); open(fp, 'a').write('\n')
    for rel, old, new in EDITS:
        fp = os.path.join(DST, rel)
        txt = open(fp).read()
        if old not in txt and (new == '' or new in txt):
            continue  # already applied
        assert txt.count(old) == 1, f'edit does not match exactly once: {rel}'
        open(fp, 'w').write(txt.replace(old, new))
    for rel, body in NEW_FILES.items():
        open(os.path.join(DST, rel), 'w').write(body)
    for rel, tail in APPEND.items():
        fp = os.path.join(DST, rel)
        txt = open(fp).read()
        if tail.strip() not in txt:
            open(fp, 'a').write(tail)
    print('source edits applied')


def fix_refs():
    """Drop tsconfig `references` whose target no longer exists in the vendored tree."""
    n = 0
    for d, ds, fs in os.walk(DST):
        ds[:] = [x for x in ds if x != 'node_modules']
        for f in fs:
            if not (f.startswith('tsconfig') and f.endswith('.json')) or f == 'tsconfig.base.json':
                continue
            fp = os.path.join(d, f)
            try:
                t = json.load(open(fp))
            except Exception:
                continue  # JSONC with comments: left alone
            refs = t.get('references')
            if not refs:
                continue
            keep = [r for r in refs if os.path.exists(os.path.normpath(os.path.join(d, r['path'])))]
            # a reference to a package split into two faces has to name one: the referrer's own
            renamed = False
            for r in keep:
                target = os.path.normpath(os.path.join(d, r['path']))
                face = 'tsconfig.client.json' if f == 'tsconfig.client.json' else 'tsconfig.host.json'
                if os.path.isdir(target) and os.path.exists(os.path.join(target, face)):
                    r['path'] += '/' + face
                    renamed = True
            if len(keep) != len(refs) or renamed:
                t['references'] = keep
                json.dump(t, open(fp, 'w'), indent=2); open(fp, 'a').write('\n')
                n += len(refs) - len(keep)
    print('dangling tsconfig references removed:', n)


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[2] == '--fix-only':
        fix_refs()
        apply_edits()
    else:
        main()
        fix_refs()
        apply_edits()
