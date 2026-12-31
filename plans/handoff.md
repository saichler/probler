# Handoff, 2026-12-31

Written so that the work can continue on another machine. All activity on the old machine is stopped.

## 1. Where things stand

- Done and pushed: a multicast from a vnet now reaches every instance of the service (l8bus `f0e3076`).
- The user rebuilt all 18 images on 2026-12-31. Each one has l8bus `f0e3076`, l8services `88acd57` and l8types
  `15b8136` (checked in the binaries). The web UI files match the repo.
- The request being worked on: "i rebuilt all the images, run the e2e tests on kind". Mobile finished, desktop was
  stopped about halfway, so **the desktop suite still has to run in full**.

All commits are pushed. No repo has an unpushed commit. `main` is at:

| Repo | Commit |
|---|---|
| probler | `3cda219`, plus the commit of this file |
| l8bus | `f0e3076` |
| l8services | `88acd57` |
| l8types | `15b8136` |
| l8ui | `925bf71` |
| l8ai | `c4c0728` |
| l8web | `3d84fbc` |

l8book has a local change to `go/layer8v2/Dockerfile` that this work did not make.

This file and the two plans (`chat-file-data-in-message.md`, `logs-ui-multi-node-fixes.md`) are in git, in `probler/plans/`.

### Files that are not in git, copy them by hand

- `probler/CLAUDE.md`
- Claude's memory folder: `~/.claude/projects/-home-saichler-proj-src-github-com-saichler-probler/memory/`
- probler has more untracked files (`git status`), for example `admin.conf`, `go/prob/prctl/lab.conf` and files in `docs/`
  and `plans/`. Some look like they hold credentials: do not commit them.

## 2. The fix (l8bus `f0e3076`)

- Bug: `VnicVnet.Multicast` addressed the message for another node to that node's vnet, which kept it. The pods there
  got nothing. It showed as "a new API key does not reach the browser" when a vnet was the leader of `ApiKeys`.
- Fix: one message per instance, with the instance's uuid as the destination. The source vnet field is now the sender.
- An empty destination was rejected: it makes vnets send the message again, or loses messages for services that run on
  the vnet itself, like logs.
- Tests: `l8bus/go/tests/TestVnetMulticast_test.go` (`TestVnetMulticast`, `TestVnetElection`). Both fail on the old
  code. All 18 l8bus tests pass on the new code.
- The l8services tests have not run with this l8bus.

## 3. Results on KIND (3 nodes, new images)

| Check | Result |
|---|---|
| API key push | Every push arrived, on all 3 nodes, including the 4 starts in which a vnet had the highest uuid |
| Message loops | None |
| Mobile suite, through node 2 (2444) | Finished: 92 passed, 0 failed, 2 flaky |
| Desktop suite, through node 1 (2443) | Stopped at about test 122 of 246: 1 real failure so far, a known one |
| Logs from every node | Not run |

- The 2 API key tests that failed on mobile yesterday (2, and 3-6) pass now.
- Flaky: the first two tests of each suite (`00-shell-integrity`: page errors, script list) failed once and passed on
  the retry. Some scripts of the page had not loaded. Both suites started at the same moment, which may be the reason;
  this was not checked. They did not fail yesterday, when the suites ran one at a time.
- Known desktop failures, same as yesterday: `14-system` "Security / credentials: Add saves a credential" (failed again),
  `32-api-keys` 10a and 10e (they need the test security image; not reached today). The keyless record test in
  `09-kubernetes` is marked as expected to fail; yesterday it counted as a failure because it passed.
- Tests of Hosts & VMs show a cross in the log but are expected failures (`test.fail`): there is no backend service.

## 4. Open problems found, nothing changed for them

### 4.1 Devices missing on some nodes after a start

- Seen in 1 of 3 full restarts on the new images: nodes 1 and 3 showed 0 network devices, node 2 had 19. It did not
  recover in 7 minutes. A restart fixed it.
- Cause, from the messages on the wire and the code: a pod announces its services to the other vnets only once, when it
  registers (`publishSystemMessage`, called from `l8bus/go/overlay/vnet/VNetSystem.go:60`). Vnets that are not connected
  yet miss it, and nothing sends it again. When a vnet connects, only its own services are announced again
  (`TriggerElections`, `SwitchTable.go:65`). Node 1's vnet did not know the pods of node 2 that registered early.
- Is it from `f0e3076`? The announcing code was not touched, so probably not, but this is **not proven**. To prove it:
  several full starts with the vnet image of 2026-12-30 (l8bus `172016e`) and with the current one.
  That image is only on the old machine (tag `yday` in its local registry).

### 4.2 Two leaders at the same time

- After some starts two nodes both act as leader of the `System` group (it includes `ApiKeys`), so requests of
  different nodes can go to different leaders.
- Not from this change: images of 2026-12-30 had two leaders in 3 of 5 starts, the new ones in 0 of 5. On the new images
  requests were split in 1 of 5 starts of an earlier round, and probably in one more, and there were two in the bad start of 4.1.
- In the bad start of 4.1 the vnets did not know all the pods. That may be the cause here too; not checked.

## 5. Next steps

1. Bring up KIND on the new machine (section 6).
2. Run the full desktop suite. Run the suites one at a time, to rule out the flaky first tests.
3. Run the logs test of every node: `e2e/tests/leader/03-logs-every-node.spec.ts` (it restarts pods, run it alone).
4. Compare starts for 4.1, if an old vnet image is available.
5. Report to the user. Fix 4.1 or 4.2 only if the user asks.

Waiting for the user, not started:
- l8erp: update its l8ui and add `shared/layer8-clipboard.js` to `app.html` and `m/app.html`, then T10 of the chat file
  plan. Do not rebuild the l8erp images before that. Its KIND cluster uses port 4443, like probler's.
- Logs plan: bug 4 must **not** be fixed (the user's decision). Bugs 5 and 6 were not reviewed.
  The plan file is out of date for bugs 3 and 4.
- The user wants all l8services unit tests to pass. Not passing: `TestBaseService` (recovery is disabled on purpose),
  `TestSecretGet` and `TestSecretTransactionalGet` (no admin/admin in `loader.so`), `TestMapReduce` and `TestReplication`
  (random).
- The e2e stack suite stopped at test 8 of 22 and the leader suite never ran in full.

## 6. KIND on the new machine

- `k8s/kind-start.sh` creates 3 nodes and deploys everything. It also starts the device simulator from `../l8opensim`
  (needs sudo). Nodes 1, 2 and 3 are `https://localhost:2443`, `2444` and `2445`. Context: `kind-probler`.
- The user builds and pushes the images to `registry.layer-8.dev:44443/probler/*`.
- On the old machine the KIND nodes pull through a local registry. This is **not in the repo**: container
  `probler-e2e-registry` (`registry:2`, `127.0.0.1:5001`, on the `kind` network), and on each node a `hosts.toml` in
  `/etc/containerd/certs.d/registry.layer-8.dev:44443/`:

  ```
  server = "http://probler-e2e-registry:5000"
  [host."http://probler-e2e-registry:5000"]
    capabilities = ["pull", "resolve"]
  ```

  With it, each new image has to be pulled, tagged `localhost:5001/probler/<name>:latest` and pushed there.
- Run a suite from `e2e/` (after `npm install`):

  ```
  PROBLER_BASE_URL=https://localhost:2443 npx playwright test --project=desktop
  PROBLER_BASE_URL=https://localhost:2444 npx playwright test --project=mobile
  ```

- Before a suite, check the start with `start75.sh` (section 8): every node must have 19 devices and 3 GPUs.

## 7. How the user wants the work done

- Read the code and prove it before stating a cause. No guessing. Say plainly what is not proven.
- Do only what was asked. No extra changes or additions. A question gets an answer, not a change.
- Implement, commit and push only on an explicit go, and only what it names. Then the user rebuilds the images.
  Never build images.
- Fix order: change the repo, push `main`, then vendor in the consumer the way its `test.sh` does. Never edit `vendor/`.
- No workarounds, and no copies of repos or files.
- Tests are mandatory, in `go/tests`, through the system API. l8* code must compile with `-gcflags=-lang=go1.16`.
- Follow `../l8book/ai`. Mobile parity for every UI change. `imagePullPolicy: Always`.
- Do not touch the live cluster. No `kubectl delete` unless the user asks for it.

## 8. Check scripts

They were in a temporary folder of the old machine. Save them in one folder to use them.
The login in them is the test account of `e2e/fixtures/env.ts`.

### start75.sh

Restarts everything and checks 19 devices and 3 GPUs on each node: `./start75.sh check :latest 1`

```bash
#!/bin/bash
# start.sh <label> <image suffix> <cycles>: start everything at once (web last), then ask each node for its devices, 5 min max
K="kubectl --context kind-probler -n probler"; R=registry.layer-8.dev:44443/probler/probler-vnet
three="probler-vnet probler-logs probler-box probler-gpu probler-k8s probler-log-agent probler-chat-users"
one="l8collector-admission probler-alarms probler-chat probler-chat-agent probler-chat-orm probler-chat-router probler-collector probler-orm probler-parser probler-topo"
count(){ T=$(curl -sk -m 10 -X POST https://localhost:$1/auth -H 'Content-Type: application/json' -d '{"user":"operator","pass":"Oper123!"}' | python3 -c 'import json,sys;print(json.load(sys.stdin).get("token",""))' 2>/dev/null)
 for e in 0/NCache:NetworkDevice 2/GCache:GpuDevice; do curl -sk -m 12 -G https://localhost:$1/probler/${e%%:*} -H "Authorization: Bearer $T" --data-urlencode "body={\"text\":\"select * from ${e#*:} limit 500 page 0\"}" | python3 -c 'import json,sys
try: print(len(json.load(sys.stdin).get("list",[])),end=" ")
except Exception: print("err",end=" ")'; done; }
all3(){ for p in 2443 2444 2445; do echo "$p: $(count $p)" & done | sort | xargs; }
for c in $(seq $3); do
 $K scale sts $three $one probler-webui2 --replicas=0 >/dev/null
 while [ -n "$($K get pods --no-headers 2>/dev/null | grep -v Completed)" ]; do sleep 2; done
 $K set image sts/probler-vnet probler-vnet=$R$2 >/dev/null
 $K scale sts $three --replicas=3 >/dev/null; $K scale sts $one --replicas=1 >/dev/null
 for s in $three $one; do $K rollout status sts/$s --timeout=280s >/dev/null || echo "not ready $s"; done
 $K scale sts probler-webui2 --replicas=3 >/dev/null; $K rollout status sts/probler-webui2 --timeout=280s >/dev/null
 t0=$SECONDS; ok=0; while [ $((SECONDS-t0)) -lt 75 ]; do r=$(all3); if [ "$r" = "2443: 19 3 2444: 19 3 2445: 19 3" ]; then ok=$((ok+1)); [ $ok -ge 2 ] && break; else ok=0; fi; sleep 5; done
 [ $ok -ge 2 ] && echo "$1 #$c PASS $((SECONDS-t0))s" || echo "$1 #$c FAIL $r"
done
```

### keyprobe.js

Creates 3 API keys through each node, counts the pushes and deletes the keys: `node keyprobe.js`

```js
// for each node: register with a list query, create 3 keys, count add pushes that arrive with the key
process.env.NODE_TLS_REJECT_UNAUTHORIZED='0'; process.removeAllListeners('warning'); process.on('warning',()=>{});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function node(p){ const B=`https://localhost:${p}`; try{
 const t=(await (await fetch(B+'/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"user":"operator","pass":"Oper123!"}'})).json()).token;
 const H={'Content-Type':'application/json',Authorization:'Bearer '+t}, U=B+'/probler/71/ApiKeys';
 const got=[]; const ws=new WebSocket(`wss://localhost:${p}/ws?token=${encodeURIComponent(t)}`);
 await new Promise((r,j)=>{ws.onopen=r;ws.onerror=()=>j(new Error('ws'));}); ws.onmessage=e=>{try{got.push(JSON.parse(e.data))}catch{}};
 let st=[],ok=0; for(let i=0;i<3;i++){ const name=`probe-${p}-${Date.now()}`;
  const g=await fetch(U+'?body='+encodeURIComponent(JSON.stringify({text:`select * from L8ApiKey where name='${name}'`,register:'L8_REGISTER_REGISTER',registerId:'probe'+i})),{headers:H});
  const r=await fetch(U,{method:'POST',headers:H,body:JSON.stringify({userId:'operator',name})}); st.push(g.status+'/'+r.status);
  let m; for(let k=0;k<30&&!m;k++){ await sleep(200); m=got.find(x=>x.action==='add'&&x.record&&x.record.name===name&&x.record.key);} if(m)ok++; }
 const l=(await (await fetch(U+'?body='+encodeURIComponent(JSON.stringify({text:'select * from L8ApiKey limit 50 page 0'})),{headers:H})).json()).list||[];
 for(const k of l) if((k.name||'').startsWith('probe-'+p)) await fetch(U,{method:'DELETE',headers:H,body:JSON.stringify({text:`select * from L8ApiKey where keyId='${k.keyId}'`})});
 ws.close(); return `${p}: ${ok}/3 pushes (list/create status ${st.join(' ')})`; }catch(e){return `${p}: ERROR ${e.message} ${e.cause||''}`} }
(async()=>{ for(const p of [2443,2444,2445]) console.log(await node(p)); process.exit(0)})();
```

### leader.js

The 3 highest uuids each node knows. The highest should be the leader: `node leader.js`

```js
// who leads the System group (highest uuid wins) as seen from each node's health list
process.env.NODE_TLS_REJECT_UNAUTHORIZED='0'; process.removeAllListeners('warning'); process.on('warning',()=>{});
(async()=>{ for(const p of [2443,2444,2445]){ try{ const B=`https://localhost:${p}`;
 const t=(await (await fetch(B+'/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"user":"operator","pass":"Oper123!"}'})).json()).token;
 const l=(await (await fetch(B+'/probler/0/Health?body='+encodeURIComponent(JSON.stringify({text:'select * from L8Health limit 500 page 0'})),{headers:{Authorization:'Bearer '+t}})).json()).list||[];
 l.sort((a,b)=>a.aUuid<b.aUuid?1:-1); console.log(p,'nodes',l.length,'highest uuid:',l.slice(0,3).map(x=>`${x.alias}${x.isVnet?'(vnet)':''} ${x.aUuid.slice(0,8)}`).join(' | ')); }catch(e){console.log(p,'ERR',e.message)} } process.exit(0)})();
```

### detect.sh

Looks for circling messages for 5 seconds, needs `det.pl`: `./detect.sh 5`

```bash
#!/bin/bash
S=$(dirname $0); for n in control-plane worker worker2; do docker exec -i probler-$n perl - $n $1 < $S/det.pl > $S/det-$n.out 2>&1 & done; wait; cat $S/det-*.out
```

### det.pl

Used by `detect.sh`.

```perl
use Socket; my($node,$dur)=@ARGV; socket(my $s,17,3,unpack("n",pack("S",3))) or die $!; setsockopt($s,1,33,pack("i",256<<20));
my @M=qw(All RoundRobin Proximity Local Leader); my(%c,%d,$n); my $end=time+$dur; my $u='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
while(time<$end){ my $r='';vec($r,fileno($s),1)=1; next unless select($r,undef,undef,.2); my $a=recv($s,my $p,65535,0); next if ord(substr($a,10,1))==4; next if length($p)<200;
 next unless unpack("n",substr($p,12,2))==0x800&&ord(substr($p,23,1))==6; my($sp,$dp)=unpack("nn",substr($p,34,4)); next unless grep{$_==26000||$_==27000}($sp,$dp);
 my $f=join(".",unpack("C4",substr($p,26,4))); my $o=join(".",unpack("C4",substr($p,30,4))); next unless $f=~/^172/&&$o=~/^172/&&$f ne $o;
 while($p=~/($u)($u|.{36})(.{36})(.{10})/gs){ my($src,$dst,$sv,$at)=($1,$3,$4,$-[0]); next if $at+168>length($p); $n++; my $id=unpack("H*",substr($p,$at+121,48)); my $m=ord(substr($p,$at+119,1))&15; my $ar=ord(substr($p,$at+118,1)); s/[^ -~]//g for($dst,$sv);
  my $k="$f->$o $id"; $c{$k}++; $d{$k}="service=$sv area=$ar mode=".($M[$m]//$m)." dest=".(substr($dst,0,8)||"-")." src=".substr($src,0,8); } }
my @l=grep{$c{$_}>6}sort{$c{$b}<=>$c{$a}}keys %c; print "$node: $n messages from other nodes in ${dur}s, circling: ".@l."\n"; print "   $c{$_}x ".(split/ /)[0]." $d{$_}\n" for @l[0..($#l>14?14:$#l)];
```

### split.sh

Restarts only vnets, logs and web servers on an image tag, then shows who sends leader heartbeats. Needs `leader.js` and `cap2.pl`. Afterwards run `start75.sh`: `./split.sh latest 1`

```bash
#!/bin/bash
# split.sh <tag> <run>: restart vnets+web on <tag>, then: who sends System heartbeats, and which leader answers each node's ApiKeys GET
S=$(dirname $0); cd $S; K="kubectl --context kind-probler -n probler"; P=registry.layer-8.dev:44443/probler
$K scale sts --all --replicas=0 >/dev/null
while [ -n "$($K get pods --no-headers 2>/dev/null | grep -v Completed)" ]; do sleep 1; done
$K set image sts/probler-vnet probler-vnet=$P/probler-vnet:$1 >/dev/null
$K set image sts/probler-webui2 probler-webui2=$P/probler-webui2:$1 wait-for-vnet=$P/probler-webui2:$1 >/dev/null
$K scale sts probler-vnet probler-logs probler-webui2 --replicas=3 >/dev/null
$K rollout status sts/probler-vnet --timeout=120s >/dev/null; $K rollout status sts/probler-webui2 --timeout=120s >/dev/null
sleep 20; node leader.js 2>/dev/null | head -1 > sp-l.txt
for n in control-plane worker worker2; do docker exec -i probler-$n perl - 8 < cap2.pl > sp-$n.txt 2>&1 & done; sleep 1
python3 - > sp-get.txt <<'P'
import json,ssl,urllib.request as u,urllib.parse as q
c=ssl._create_unverified_context()
for p in (2443,2444,2445):
    t=json.load(u.urlopen(u.Request(f'https://localhost:{p}/auth',b'{"user":"operator","pass":"Oper123!"}',{'Content-Type':'application/json'}),context=c,timeout=10))['token']
    for i in range(3):
        u.urlopen(u.Request(f'https://localhost:{p}/probler/71/ApiKeys?body='+q.quote('{"text":"select * from L8ApiKey limit 5 page 0"}'),headers={'Authorization':'Bearer '+t}),context=c,timeout=10).read()
P
wait
echo "$1 #$2 | $(sed 's/.*uuid: //' sp-l.txt)"
echo "   heartbeat senders: $(cat sp-*.txt | grep 'service=System' | grep -o 'src=[0-9a-f]*' | sort | uniq -c | awk '{printf "%s(%s) ",$2,$1}')"
echo "   ApiKeys crossing nodes: $(cat sp-c*.txt sp-w*.txt | grep 'service=ApiKeys' | sed -E 's/^([0-9]+) ([0-9.]+)->([0-9.]+) (src=\S+).*/\2>\3 \4/' | sort -u | sed 's/172.18.0.//g' | paste -sd';')"
```

### cap2.pl

Used by `split.sh`.

```perl
use Socket;
socket(my $s,17,3,unpack("n",pack("S",3))) or die $!;
setsockopt($s,1,33,pack("i",64<<20)); my $end=time+$ARGV[0]; my(%c,%n,$t);
my $u='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
while(time<$end){ my $r='';vec($r,fileno($s),1)=1; next unless select($r,undef,undef,.2); my $a=recv($s,my $p,65535,0); next if length($p)<54;
 next unless unpack("n",substr($p,12,2))==0x800 && ord(substr($p,23,1))==6; my($sp,$dp)=unpack("nn",substr($p,34,4)); next unless $sp==26000||$dp==26000;
 my $from=join(".",unpack("C4",substr($p,26,4))); my $to=join(".",unpack("C4",substr($p,30,4))); next unless $from=~/^172/&&$to=~/^172/&&$from ne $to;
 while($p=~/($u)($u|.{36})(.{36})(.{10})/gs){ my($src,$vn,$d,$sv)=($1,$2,$3,$4); s/[^ -~]//g for($vn,$d,$sv); $c{"$from->$to src=".substr($src,0,8)." srcVnet=".substr($vn,0,8)." dest=[".substr($d,0,14)."] service=$sv"}++; } }
for(keys %c){ print "$c{$_} $_\n" if /service=(ApiKeys|System)/ }
```
