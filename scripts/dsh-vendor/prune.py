import json,os,re,sys
S=os.path.dirname(os.path.abspath(__file__))
root=sys.argv[1]
pk={}
for top in ['packages','apps','native','vendor']:
    for d,ds,fs in os.walk(os.path.join(root,top)):
        ds[:]=[x for x in ds if x not in('node_modules','src','tests','dist','lib') and not x.startswith('.')]
        if 'package.json' in fs:
            try:
                j=json.load(open(os.path.join(d,'package.json')))
                if j.get('name'): pk[j['name']]=(d,j)
            except: pass
# rows: id -> package root
rows=[];cur=None
for l in open(S+'/sdk-profile.dump.yml'):
    m=re.match(r"- id: (\S+)",l)
    if m: cur=[m.group(1),None]; rows.append(cur)
    m=re.match(r"\s+name: '?([^']+)'?",l)
    if m and cur and cur[1] is None: cur[1]=m.group(1)
def rootpkg(n):
    while n and n not in pk and '/' in n: n=n.rsplit('/',1)[0]
    return n if n in pk else None
DROP=set(open(S+'/drop-rows.txt').read().split())
keep=[(i,rootpkg(n)) for i,n in rows if i not in DROP and rootpkg(n)]
drop=[(i,rootpkg(n)) for i,n in rows if i in DROP and rootpkg(n)]
CUT={('@deepseek-ai/dsh-schedule','@deepseek-ai/dsh-api-session-controller'),('@deepseek-ai/dsh-settings','@deepseek-ai/dsh-config-editor'),('@deepseek-ai/dsh-sdk-jsonrpc-server','@deepseek-ai/dsh-deepseek-auth')}
CUT_ALL=set(sys.argv[2:])
def deps(n):
    j=pk[n][1];o=[]
    for k in('dependencies','peerDependencies','optionalDependencies'):
        o+= [d for d in j.get(k,{}) if d in pk]
    return [d for d in o if (n,d) not in CUT]
LAUNCHER=['@deepseek-ai/dsh-app-boot','@deepseek-ai/dsh-official-bundles','@deepseek-ai/dsh-home-paths','@deepseek-ai/dsh-plugin-manager','@deepseek-ai/dsh-launch-environment','@deepseek-ai/dsh-http-proxy','@deepseek-ai/dsh-cmdline','@deepseek-ai/dsh-atomic-write','@deepseek-ai/cordis']
keep+= [(None,p) for p in LAUNCHER if p in pk]
parent={};seen=set();st=[]
for i,p in keep: 
    if p not in seen: seen.add(p);st.append(p);parent[p]=None
while st:
    n=st.pop()
    for d in deps(n):
        if d not in seen: seen.add(d);parent[d]=n;st.append(d)
def loc(n):
    d=pk[n][0];l=f=0
    for dd,ds,fs in os.walk(d):
        ds[:]=[x for x in ds if x not in('node_modules','tests','dist','lib')]
        for x in fs:
            if x.endswith(('.ts','.tsx')) and '.test.' not in x:
                f+=1;l+=sum(1 for _ in open(os.path.join(dd,x),errors='ignore'))
    return f,l
tf=tl=0
for n in seen: f,l=loc(n);tf+=f;tl+=l
print('with launcher; keep rows',len(keep),'closure pkgs',len(seen),'files',tf,'loc',tl)
dp={p for _,p in drop}
leak=[p for p in dp if p in seen]
for p in sorted(leak):
    chain=[];c=p
    while c: chain.append(c.replace('@deepseek-ai/dsh-',''));c=parent[c]
    print('PULLED BACK:',' <- '.join(chain[:4]))
open(S+'/manifest.txt','w').write('\n'.join(sorted(os.path.relpath(pk[n][0],root) for n in seen)))
